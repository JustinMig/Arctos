import {adminRest} from '../server/communications.js';
import {checkSendGate} from '../server/emergency-gate.js';
import { handleOfficeSmsPermit } from '../server/office-sms-permit.js';
import { sharedLinePolicy } from '../server/shared-line-policy.js';

// Never pass a runtime-supplied context or a browser token as the policy.
export async function POST(request) {
  return handleOfficeSmsPermit(request,async(input,options)=>{
    const result=await sharedLinePolicy(input,options);
    const permission=await checkSendGate(adminRest,null,options.signal);
    return {...result,gateRevision:permission};
  });
}
