import test from 'node:test';
import assert from 'node:assert/strict';
import {dueDates} from '../dashboard-bills.js';
const dates=(frequency,first_due,month)=>dueDates({frequency,first_due},month);
test('weekly and biweekly bills count real payment dates across month boundaries',()=>{
  assert.equal(dates('weekly','2026-11-24','2026-12').length,5);
  assert.deepEqual(dates('biweekly','2026-11-17','2026-12'),['2026-12-01','2026-12-15','2026-12-29']);
  assert.deepEqual(dates('weekly','2026-12-28','2026-12'),['2026-12-28']);
  assert.deepEqual(dates('monthly','2027-01-10','2026-12'),[]);
});
test('monthly schedules return to the original due day after short months',()=>{
  assert.deepEqual(dates('monthly','2023-01-31','2024-02'),['2024-02-29']);
  assert.deepEqual(dates('monthly','2023-01-31','2025-02'),['2025-02-28']);
  assert.deepEqual(dates('monthly','2023-01-31','2025-03'),['2025-03-31']);
});

test('one-time bills count only in the month of their due date',()=>{
  assert.deepEqual(dates('once','2026-12-31','2026-11'),[]);
  assert.deepEqual(dates('once','2026-12-31','2026-12'),['2026-12-31']);
  assert.deepEqual(dates('once','2026-12-31','2027-01'),[]);
  assert.deepEqual(dates('once','2026-12-31','2027-12'),[]);
});
