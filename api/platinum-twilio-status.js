import { adminRest, publicRequestUrl, validateTwilioRequest } from '../server/platinum-sms.js';
import { deliveryCallback } from '../server/twilio-delivery.js';

// Preserve status reports already in flight via Platinum's original proxies.
// Verify their original provider signature before using the restricted bridge.
const forwardedUrls = [
  'https://pf.mayerig.com/api/twilio-status',
  'https://platinum-financial-crm.vercel.app/api/twilio-status'
];

export async function POST(request) {
  return deliveryCallback(request, {
    expected:'https://mh.mayerig.com/api/platinum-twilio-status',
    signature:request.headers.get('x-twilio-signature'),
    publicRequestUrl, validateTwilioRequest, adminRest, forwardedUrls
  });
}
