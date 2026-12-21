import { adminRest } from './phone-access.js';
import { eligibleSyncEvents, eventPhone } from './ringcentral-shared.js';

// A caller must have authorized each client and checked the extension first.
// Never move or overwrite a saved event if the provider reuses an identifier.
export async function saveHistory(kind,rows,request=adminRest,verify=()=>{}) {
  if (!['calls','voicemails'].includes(kind)) throw new Error('Invalid history type');
  const calls=kind==='calls';
  const table='/rest/v1/ringcentral_'+kind;
  const key=calls?'source_call_id':'source_voicemail_id', time=calls?'started_at':'received_at';
  const media=calls?'recording_id':'audio_attachment_id', phone=calls?'contact_phone':'from_phone';
  const detail=calls?'result':'read_status';
  const fields=[key,time,media,phone,detail,'client_id','duration_seconds','hidden_at','verified_extension_id','updated_at'];
  if(calls) fields.push('direction','from_phone','to_phone');
  // Resolve every batch before allowing a single history write or returning counts.
  rows=await eligibleSyncEvents(kind,rows,request);
  verify();
  const matched=[];
  for(let i=0;i<rows.length;i+=50) {
    const batch=rows.slice(i,i+50);
    if (batch.some(row=>typeof row[key]!=="string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row[key]) ||
        !/^[0-9]{1,30}$/.test(row.verified_extension_id) || !eventPhone(kind,row))) {
      throw new Error('Invalid event metadata');
    }
    const prior=await request(table+'?select='+fields.join(',')+'&'+key+'=in.('+batch.map(r=>r[key]).join(',')+')');
    const byKey=new Map(prior.map(row=>[String(row[key]),row]));
    const fresh=batch.filter(row=>!byKey.has(row[key]));
    if(fresh.length) {
      // Another worker may have inserted an event since our read. Never merge
      // into that unseen row. Count only the rows confirmed by the database.
      verify();
      const inserted=await request(table+'?on_conflict='+key+'&select='+key,{
        method:'POST',body:fresh,prefer:'resolution=ignore-duplicates,return=representation'
      });
      const added=new Set(inserted.map(row=>String(row[key])));
      matched.push(...fresh.filter(row=>added.has(row[key])));
    }
    const known=batch.filter(row=>byKey.has(row[key]));
    for(let offset=0;offset<known.length;offset+=5) {
      await Promise.all(known.slice(offset,offset+5).map(async row=>{
        const saved=byKey.get(row[key]);
        if (saved.hidden_at || saved.client_id!==row.client_id ||
            saved.verified_extension_id!==row.verified_extension_id ||
            (saved[media]!=null && String(saved[media])!==row[media]) ||
            (calls && saved.direction!==row.direction) ||
            Date.parse(saved[time])!==Date.parse(row[time]) ||
            eventPhone(kind,saved)!==eventPhone(kind,row)) return;

        const changes={};
        // Reviewed historical rows require a separate, dated evidence process.
        if (row[media] && !saved[media]) changes[media]=row[media];
        if (row[detail] && row[detail]!==saved[detail]) changes[detail]=row[detail];
        if (row.duration_seconds>Number(saved.duration_seconds||0)) changes.duration_seconds=row.duration_seconds;
        if (Object.keys(changes).length) {
          // Keep identity, review notes and hidden state immutable. If a concurrent
          // refresh or review changed the row, re-evaluate it on the next sync.
          const match=new URLSearchParams({select:key,hidden_at:'is.null'});
          for(const field of [key,'client_id',time,media,'verified_extension_id','updated_at']) {
            match.set(field,saved[field]==null?'is.null':'eq.'+saved[field]);
          }
          match.set(phone,'eq.'+saved[phone]);
          if(calls) {
            const party=row.direction==='Inbound'?'from_phone':'to_phone';
            match.set('direction','eq.'+row.direction);
            match.set(party,'eq.'+saved[party]);
          }
          verify();
          const changed=await request(table+'?'+match,{
            method:'PATCH',body:{...changes,updated_at:new Date().toISOString()},prefer:'return=representation'
          });
          if (changed.length!==1 || String(changed[0][key])!==row[key]) return;
        }
        matched.push(row);
      }));
    }
  }
  return matched;
}
