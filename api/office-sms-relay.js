import {handleRelay} from '../server/office-sms-relay.js';
export async function POST(request) {
  return handleRelay(request);
}
