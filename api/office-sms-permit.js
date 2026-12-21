import { handleOfficeSmsPermit } from '../server/office-sms-permit.js';
import { sharedLinePolicy } from '../server/shared-line-policy.js';

// Never pass a runtime-supplied context or a browser token as the policy.
export async function POST(request) {
  return handleOfficeSmsPermit(request,sharedLinePolicy);
}
