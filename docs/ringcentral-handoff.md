# Call handoff

The existing sync route accepts a separate POST request for a saved client's
phone target. It checks the signed-in viewer, client row policies, active
assignment, unambiguous number, current shared-line permission and campaign
restrictions twice. Only an explicit click opens RingCentral. Confirm extension
101 and the Arctos line there before placing a call. The browser cannot choose
the account signed into the external app. No call, import or database write is
performed by this POST. The release does not change the GET mode.

This release keeps the current phone imports and recording readers. It does not activate independent synchronization or change messaging routes.
