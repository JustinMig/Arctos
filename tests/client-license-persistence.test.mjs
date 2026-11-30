import test from 'node:test';
import assert from 'node:assert/strict';
import { clientFixture } from './helpers/client-performance-fixture.mjs';

test('editing a driver license keeps it through both protected saves and reopening the client', async () => {
  const f = await clientFixture();
  let reopened;
  try {
    const before = structuredClone(f.vault.sensitive);
    f.fill('license_number', 'UPDATED-SYNTHETIC-LICENSE');
    await f.save();
    const writes = f.requests.filter(r => r.table === 'client-sensitive' && r.action === 'save');
    assert.equal(writes.length, 2, 'Exercise both existing protected-data save paths');
    assert.equal(writes[0].payload.sensitive.drivers_license_number, 'UPDATED-SYNTHETIC-LICENSE');
    assert.equal(writes[1].payload.sensitive.drivers_license_number, 'UPDATED-SYNTHETIC-LICENSE');
    assert.deepEqual(f.vault.sensitive, { ...before, drivers_license_number: 'UPDATED-SYNTHETIC-LICENSE' });
    assert.equal(f.db.clients[0].drivers_license_number, null, 'The ordinary client row must not store plaintext');

    reopened = new f.api.Dialogs();
    const record = await f.repo.getClient(f.db.clients[0].id);
    const controller = reopened.open({kind:'client-dialog',clientId:record.id,body:f.api.clientForm(true)});
    const form = controller.node.querySelector('form');
    f.api.hydrate(form, record);
    controller.attachForm(form);
    while (form.dataset.clientBackgroundLoads) await new Promise(resolve => setTimeout(resolve, 1));
    assert.equal(form.elements.namedItem('license_number').value, 'UPDATED-SYNTHETIC-LICENSE');
    assert.deepEqual(f.errors, []);
  } finally {
    reopened?.destroy();
    f.close();
  }
});

test('editing another protected identifier preserves the existing driver license', async () => {
  const f = await clientFixture();
  try {
    const license = f.vault.sensitive.drivers_license_number;
    f.fill('medicaid_number', 'UPDATED-SYNTHETIC-MEDICAID');
    await f.save();
    assert.equal(f.vault.sensitive.medicaid_number, 'UPDATED-SYNTHETIC-MEDICAID');
    assert.equal(f.vault.sensitive.drivers_license_number, license);
    f.requests.length = 0;
    f.fill('phone', '555-0199');
    await f.save();
    assert.equal(f.vault.sensitive.drivers_license_number, license);
    assert.equal(f.requests.some(r => r.table === 'client-sensitive' && r.action === 'save'), false);
    assert.deepEqual(f.errors, []);
  } finally { f.close(); }
});

test('intentionally clearing a driver license still clears the encrypted value', async () => {
  const f = await clientFixture();
  try {
    const before = structuredClone(f.vault.sensitive);
    f.fill('license_number', '');
    await f.save();
    assert.deepEqual(f.vault.sensitive, { ...before, drivers_license_number: '' });
    assert.deepEqual(f.errors, []);
  } finally { f.close(); }
});
