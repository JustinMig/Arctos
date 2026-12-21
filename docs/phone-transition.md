# Arctos phone-only transition

This candidate builds on the live [call handoff](ringcentral-handoff.md) at `8f40998c` and incorporates the phone handlers from the independent Arctos release `e547a1d3`. The provider adapter is byte-identical to the reviewed release. The new phone wrapper uses a paged, narrow directory, request-bound authentication, viewer row policies and deadlines. Previously unverified events are left unchanged during native synchronization. The live release still uses the original imports and playback.

## Server-side modes

| ARCTOS_PHONE_MODE | Automatic sync | Audio |
| --- | --- | --- |
| Unset, both native flags false or absent | Existing protected M&M call and voicemail importers | Existing guarded M&M readers |
| `drain` | Both writers return 503 | Labeled unverified old calls use the prior protected reader. Verified events require the independent reader and enabled credentials. |
| `mixed` | Independent importers only when both native flags are true | Same rules as drain |
| `native` | Independent importers only when both native flags are true | Independent verified events only |
| Empty string, unknown or inconsistent unset mode | Closed | Closed |

Only the server environment selects a mode. `RINGCENTRAL_ENABLED` controls independent playback. `RINGCENTRAL_SYNC_ENABLED` is an additional requirement for native writes. Use the approved Arctos app, verified account and numeric extension IDs, independent client ID fingerprint, shared mailbox pins and extension number 101. Never reuse the M&M app or authorize a caller-selected extension.

The transition reader checks a single visible event under the caller's session. Its designated reader repeats authorization before and after downloading. A denial, ambiguous identifier, unverified native call, wrong extension or changed mode closes the request. No denial retries against another mailbox. Only a call explicitly labeled `mayer_ringcentral` with a null extension can reach the legacy bridge in drain or mixed mode. Voicemail has no equivalent source marker. Reconfirm that no legacy voicemails depend on the old reader before leaving the default mode.

## Call handoff

The existing sync route accepts a separate POST request for a saved client's
phone target. It checks the signed-in viewer, client row policies, active
assignment, unambiguous number, current shared-line permission and campaign
restrictions twice. Only an explicit click opens RingCentral. Confirm extension
101 and the Arctos line there before placing a call. The browser cannot choose
the account signed into the external app. No call, import or database write is
performed by this POST. The release does not change the GET mode.

## Release and reversal

1. Test a protected deployment with synthetic data. Confirm the actual serving Vercel project has its own server-only settings. The independent and current primary Arctos projects are distinct. Preserve the current domain and settings until a planned transition.
2. Confirm current assignments, hidden records, RLS, extension pins and dated event eligibility. Test the authorized application flows and recovery build. Run `node --test tests/phone-transition.test.mjs tests/legacy-audio.test.mjs tests/ringcentral-call-review.test.mjs tests/audit-fixes.test.mjs` and `node scripts/build.mjs` in the isolated Node 24 fixture environment.
3. Enter drain with sync off. Confirm both current and older agency writer deployments, imports and in-flight requests are stopped. Environment changes alone cannot stop requests on a prior deployment. Keep M&M's own service operating. Follow the Office release's `tools/reconciliation/line/ownership/fence/README.md` for the restricted service grants and the database fence. Verify both under lock before enabling a writer.
4. Test mixed playback first with sync disabled. Verify an authenticated user, extension 101 and the correct client, including negative privacy checks. Enable native synchronization only after the database transition passes. Check idempotence, visibility, voicemail and media. Mixed mode still needs M&M for explicitly labeled older calls. Keep historical ownership and media evidence separate from current provider checks. Never backdate authorization.
5. Move to native only once every authorized historical item can be preserved independently. Verify with the legacy connection unavailable to the candidate. Keep all records, including hidden and disputed ones.
6. On uncertainty, return to drain with sync disabled. Investigate and reconcile any verified writes before changing permissions or writer behavior. Retain the database guards once any verified event exists. Use the recorded prior release and database reversal only when the fence runbook permits that reversal. Never retry denied native media against the legacy reader.
