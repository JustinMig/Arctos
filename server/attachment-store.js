import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {createClient} from '@supabase/supabase-js';

const limit=4*1024*1024;
const ttl=7*86400;
const uuid=id=>/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id||'');
function fail(status,message='Attachment unavailable.'){throw Object.assign(new Error(message),{status});}

const formats={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',pdf:'application/pdf',
  csv:'text/csv',txt:'text/plain',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};
function officeDocument(bytes,main){
  // Check central directory entries without extracting or inflating user data.
  const end=bytes.lastIndexOf(Buffer.from([80,75,5,6]));
  if(end<0||end+22>bytes.length||end+22+bytes.readUInt16LE(end+20)!==bytes.length)return false;
  let pos=bytes.readUInt32LE(end+16);
  const names=new Set();
  while(pos+46<=end&&bytes.readUInt32LE(pos)===0x02014b50){
    const size=bytes.readUInt16LE(pos+28), next=pos+46+size+bytes.readUInt16LE(pos+30)+bytes.readUInt16LE(pos+32);
    if(next>end||names.size>=4096)return false;
    const name=bytes.toString('utf8',pos+46,pos+46+size);
    if(/vbaproject\.bin$|(^|\/)\.\.(\/|$)|^[/\\]/i.test(name)||names.has(name))return false;
    names.add(name);
    pos=next;
  }
  return pos===end&&names.size===bytes.readUInt16LE(end+10)&&names.has('[Content_Types].xml')&&names.has(main);
}
export function attachmentType(bytes,name){
  const ext=name.slice(name.lastIndexOf('.')+1).toLowerCase(), mime=formats[ext];
  const prefix=bytes.subarray(0,12).toString('hex');
  let valid=false;
  if(mime==='image/jpeg')valid=prefix.startsWith('ffd8ff');
  else if(ext==='png')valid=prefix.startsWith('89504e470d0a1a0a');
  else if(ext==='gif')valid=['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6));
  else if(ext==='pdf')valid=bytes.toString('ascii',0,5)==='%PDF-';
  else if(ext==='docx'||ext==='xlsx')valid=officeDocument(bytes,ext==='docx'?'word/document.xml':'xl/workbook.xml');
  else if(ext==='txt'||ext==='csv'){
    try{valid=!new TextDecoder('utf-8',{fatal:true}).decode(bytes).includes('\0');}catch{}
  }
  if(!valid||!name.includes('.')||!Object.hasOwn(formats,ext))fail(400,'Choose a valid JPG, PNG, GIF, PDF, DOCX, XLSX, TXT or CSV file.');
  return mime;
}
async function readFile(request){
  if(request.headers.get('content-type')?.split(';')[0]!=='application/octet-stream'||!request.body)fail(415);
  if(Number(request.headers.get('content-length'))>limit)fail(413,'File exceeds 4 MB.');
  const reader=request.body.getReader(),chunks=[];
  let size=0;
  for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    size+=value.byteLength;
    if(size>limit){await reader.cancel();fail(413,'File exceeds 4 MB.');}
    chunks.push(value);
  }
  if(!size)fail(400,'Empty attachment.');
  let name;
  try{name=decodeURIComponent(request.headers.get('x-file-name')||'');}catch{fail(400);}
  name=name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g,'').trim();
  if(!name||name.length>150)fail(400,'Choose a shorter file name.');
  const bytes=Buffer.concat(chunks);
  return {name,bytes,mime:attachmentType(bytes,name)};
}
const safeOrigin=value=>{
  try{const u=new URL(value);return u.origin===value&&u.protocol==='https:'&&!/[*.]$/.test(u.hostname)&&!u.hostname.includes('*');}
  catch{return false;}
};
export function createAttachmentStore({supabaseUrl,scope,origin},factory=createClient){
  if(!['arctos','platinum'].includes(scope)||!safeOrigin(origin)||!safeOrigin(supabaseUrl))fail(503);
  const signing=process.env.CRM_ATTACHMENT_SIGNING_KEY, secret=process.env.SUPABASE_SECRET_KEY;
  if(!signing||Buffer.byteLength(signing)<32||!secret)fail(503,'Attachment delivery is not configured.');
  const db=factory(supabaseUrl,secret,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(url,init)=>fetch(url,{...init,redirect:'error',signal:AbortSignal.timeout(15000)})}});
  const bucket=db.storage.from(scope+'-sms-files');
  const table=()=>db.from('outbound_text_attachments');
  const signature=(id,expires)=>createHmac('sha256',signing).update([origin,scope,id,expires].join('|')).digest('hex');
  const now=()=>Math.floor(Date.now()/1000);
  async function record(id,owner){
    if(!uuid(id))fail(404);
    let query=table().select('id,owner_id,filename,mime,object_path,expires,revoked_at').eq('id',id)
      .eq('scope',scope).is('revoked_at',null).gt('expires',now());
    if(owner)query=query.eq('owner_id',owner);
    const {data,error}=await query.maybeSingle();
    if(error)fail(502);
    if(!data||data.id!==id||data.revoked_at||!uuid(data.owner_id)||data.object_path!==data.owner_id+'/'+id||
       (owner&&data.owner_id!==owner)||!(data.expires>now()))fail(404);
    return data;
  }
  return {
    async upload(request,owner){
      if(!uuid(owner)||request.headers.get('x-crm-scope')!==scope)fail(403);
      const {name,bytes,mime}=await readFile(request);
      const id=randomUUID(),path=owner+'/'+id;
      const sent=await bucket.upload(path,bytes,{contentType:mime,upsert:false});
      if(sent.error)fail(502);
      const {error}=await table().insert({id,scope,owner_id:owner,filename:name,mime,object_path:path,expires:now()+ttl});
      if(error){await bucket.remove([path]);fail(502);}
      return {id};
    },
    async resolve(id,owner){
      if(!uuid(owner))fail(403);
      const row=await record(id,owner), expires=String(row.expires);
      const query=new URLSearchParams({file:id,expires,signature:signature(id,expires),scope});
      const url=origin+'/api/crm-text-attachments?'+query;
      const kind=row.mime.startsWith('image/')?'photo':'file';
      return {attachment:{id,name:row.filename,kind,url},mediaUrl:kind==='photo'?url:''};
    },
    async download(request){
      const url=new URL(request.url),args=url.searchParams;
      if(url.origin!==origin||url.pathname!=='/api/crm-text-attachments'||args.size!==4||
        url.hash||url.username||url.password||request.method!=='GET')fail(404);
      const id=args.get('file'),expires=args.get('expires'),actual=args.get('signature')||'';
      if(!uuid(id)||scope!==args.get('scope')||!/^\d{10}$/.test(expires)||+expires<=now()||+expires>now()+ttl||
        !/^[a-f0-9]{64}$/.test(actual)||!timingSafeEqual(Buffer.from(signature(id,expires)),Buffer.from(actual)))fail(404);
      const row=await record(id);
      if(String(row.expires)!==expires)fail(404);
      const {data,error}=await bucket.download(row.object_path);
      if(error||!data||!data.size||data.size>limit||data.type.split(';')[0]!==row.mime)fail(404);
      const bytes=Buffer.from(await data.arrayBuffer());
      if(attachmentType(bytes,row.filename)!==row.mime)fail(404);
      const current=await record(id);
      if(current.expires!==row.expires||current.object_path!==row.object_path||current.mime!==row.mime||current.filename!==row.filename)fail(404);
      const name=encodeURIComponent(row.filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
      return new Response(bytes,{headers:{'Content-Length':String(bytes.length),'Content-Type':row.mime,'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':"attachment; filename*=UTF-8''"+name}});
    }
  };
}
