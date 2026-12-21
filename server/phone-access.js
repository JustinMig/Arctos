// Keep the existing SMS directory and other service callers unchanged. Only
// phone operations use this narrower directory and request-bound auth.
import {adminRest as rest,requireCrmUser as authenticate} from './communications.js';
export {canAccessClient} from './communications.js';

export async function requireCrmUser(request, {signal=request.signal, namedOnly=false}={}) {
  if(!/^Bearer \S+$/i.test(request.headers.get('authorization')||''))throw Object.assign(Error(),{status:401});
  const user=await authenticate(request,{signal,namedOnly});
  if(!user.id||user.profile?.id!==user.id||user.profile.active!==true)throw Object.assign(Error(),{status:403});
  return user;
}

// Passing a signal also disables redirects on this application's REST helper.
export function adminRest(path,opts={}) {
  return rest(path,{...opts,signal:opts.signal||AbortSignal.timeout(10000)});
}

export async function getAllClientPhones(signal) {
  const clients=[],seen=new Set();
  for(let offset=0;offset<50000;offset+=500){
    const rows=await adminRest('/rest/v1/clients?select=id,phone,assigned_agent_id&phone=not.is.null&order=id&limit=500&offset='+offset,{signal});
    if(!Array.isArray(rows)||rows.length>500)throw Error('Invalid phone directory');
    for(const row of rows){
      if(!row?.id||seen.has(row.id)||typeof row.phone!=='string')throw Error('Incomplete phone directory');
      seen.add(row.id);clients.push(row);
    }
    if(rows.length<500)return clients;
  }
  throw Object.assign(Error(),{status:503});
}
