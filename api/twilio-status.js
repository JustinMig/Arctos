import { adminRest, publicRequestUrl, validateTwilioRequest } from '../server/communications.js';
import { deliveryCallback } from '../server/twilio-delivery.js';

export async function POST(request) {
  return deliveryCallback(request, {
    expected:'https://mh.mayerig.com/api/twilio-status',
    signature:request.headers.get('x-twilio-signature'),
    publicRequestUrl, validateTwilioRequest, adminRest
  });
}
