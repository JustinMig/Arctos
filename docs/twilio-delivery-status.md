# Twilio delivery receipts on the original line

The existing senders specify the callback on each message. This change leaves the number, Messaging Service, outgoing requests, bridge verifier, carrier routes and default callback untouched. It requires no new database object or setting. Signed delivery updates can arrive while incoming messages and new sends are paused.

| Book | Signed POST | Storage |
| --- | --- | --- |
| Arctos | `https://mh.mayerig.com/api/twilio-status` | Arctos only |
| Platinum Financial | `https://mh.mayerig.com/api/platinum-twilio-status` | Existing restricted Platinum SMS bridge |

Platinum also accepts the two existing forwarding origins. The signature must match the complete original `/api/twilio-status` URL on `pf.mayerig.com` or `platinum-financial-crm.vercel.app`. Only the Platinum handler accepts the forwarding header. Both routes check the canonical gateway URL and the original account. Supplied sender, service and recipient fields must agree. The update is always limited to the configured sender, outbound direction and exact signed message ID. An absent recipient on an older signed form leaves the sender and identity filters intact.

Status updates can only advance from an earlier state. A failure cannot replace a delivery, and replay cannot reopen a failure or overwrite the stored timestamp. The existing Platinum Edge service must preserve the predicates in its final PATCH. The verified v5 implementation does so. Do not redeploy an older Edge snapshot with this release. An unmatched or already settled callback returns 200 without creating a row. A database failure returns a generic 503. Keep the existing service available for late receipts. An uncertain submission requires reconciliation by provider ID before any further send.

## History refresh

Both existing polling handlers continue discovering incoming messages while the shared gateway remains inactive. New rows use the existing unique provider ID with insert-once semantics. A replay cannot replace the saved client, body, attachment or read state. Both scopes reject conflicting representations of the same provider message on overlapping pages. Arctos now checks for duplicate numbers even during a single-client refresh.

A callback that precedes the sender's database update cannot find the saved provider ID. On a later refresh, reuse the existing provider list to repair a missed delivery update. The saved client, message ID, both parties and direction must agree. A single conditional update checks these fields, the saved row ID, exact earlier status and visible flag again. No additional Twilio request is made. A recent open two-minute reservation for that recipient defers a competing outgoing insert. A submitted message whose ID was never saved cannot be safely linked back to an operation by phone or body alone. Preserve it for review and never resend automatically.

The Platinum v5 bridge limits its read to 1,000 rows. The refresh checks groups of up to 75 provider IDs, rejects truncated or malformed responses and limits simultaneous queries to four. If an outbound lookup fails or the reconciliation budget expires, leave the affected records for the next refresh. The API can return `statusRepairPending` alongside the existing counts. This does not stop newly discovered incoming messages from being saved.

## Verification and rollback

Run `node --test tests/twilio-delivery.test.mjs tests/twilio-history.test.mjs tests/twilio-texting.test.mjs tests/platinum-sms.test.mjs` with IP sockets disabled. To exercise the current handlers against the companion Platinum release and its Edge implementation, run the following under the same isolation from the Arctos root with the trusted sibling checkouts.

```sh
TEST_PLATINUM_V5=1 node --test tests/twilio-history.test.mjs
cd tests
PLATINUM_CRM_ROOT=../../Platinum-Financial-CRM node --input-type=module < ../../Arctos-Standalone/tests/cross-agency-status.mjs
```

Verify that both live paths deny unsigned forms without revealing request or database details. Test valid reports only against controlled test messages. Check the stored agency and state after duplicate, late and interrupted delivery. Reconcile unsettled sends before transferring writers. Older polling deployments can still overwrite delivery status and must be drained. The callback checks do not establish independent incoming delivery, STOP propagation or attachment recovery.

If the release regresses, pause affected sends, preserve message IDs and receipts, and restore the previous Arctos deployment on both existing addresses. Recheck callback availability and reconcile all in-flight receipts. This callback change needs no carrier or database rollback.
