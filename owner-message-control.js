// Visibility is a convenience. Only the pinned owner's active login can
// authorize a change, and the database rejects stale confirmations.
export async function mountMessageControl(host,repo,db){
  const id=repo.user?.id;
  const current=()=>id&&repo.user?.id===id&&repo.profile?.id===id&&
    repo.profile.role==='owner'&&repo.profile.active===true&&host.isConnected;
  if(!current())return;
  const box=document.createElement('span'),button=document.createElement('button');
  const label=document.createElement('span');
  label.setAttribute('role','status');
  button.type='button';button.className='btn secondary';button.dataset.messageControl='';
  box.append(label,button);
  let state;
  const run=async(action,revision)=>{
    if(!current())return box.remove();
    button.disabled=true;
    try{
      const {data,error}=await db.rpc('crm_emergency_control',{p_action:action,p_revision:revision});
      if(!current()||error?.code==='42501')return box.remove();
      if(error||typeof data?.paused!=='boolean'||typeof data.revision!=='string'||
        !/^[1-9]\d{0,18}$/.test(data.revision))throw Error();
      state=data;
      label.textContent=state.paused?'Sending paused. ':'';
      button.textContent=state.paused?'Resume CRM texts':'Pause CRM texts';
    }catch{
      state=null;
      label.textContent='Texting status unknown. ';
      button.textContent='Check again';
    }finally{button.disabled=false;}
    if(current()&&!box.isConnected)host.append(box);
  };
  button.onclick=async()=>{
    if(button.disabled||!current())return;
    if(!state)return run('read',null);
    const question=state.paused?'Resume new CRM texts and picture messages? Paused messages will not be resent.':
      'Pause new Arctos, Platinum and connected Office text and picture messages? Incoming replies, messages already submitted and M&M’s own service will continue.';
    if(window.confirm(question))await run(state.paused?'resume':'pause',state.revision);
  };
  await run('read',null);
}
