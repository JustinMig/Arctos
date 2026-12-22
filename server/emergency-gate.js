// Read the current owner decision on every attempt, including individual bulk
// recipients. A pause followed by a resume invalidates an older reservation.
export async function checkSendGate(read, previous=null,signal=AbortSignal.timeout(4500)){
  let state;
  try{
    state=await read('/rest/v1/rpc/crm_message_gate',{method:'POST',body:{},signal});
    signal.throwIfAborted();
  }catch{}
  const stopped=state?.paused===true;
  if(signal.aborted || state?.paused!==false || typeof state.revision!=='string' ||
     !/^[1-9][0-9]{0,18}$/.test(state.revision) ||
     (previous!==null && state.revision!==previous)) {
    throw Object.assign(Error(stopped?'CRM texting has been paused by the owner.':
      'Texting authorization changed or is unavailable. No submission was made.'),{status:503});
  }
  return state.revision;
}
