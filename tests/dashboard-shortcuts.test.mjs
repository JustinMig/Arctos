import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { dailyDashboardMarkup, navigationMarkup, calendarMarkup } from '../views.js';

test('Dashboard omits redundant work and calendar shortcuts but retains the other controls', () => {
  const date = new Date(2026, 11, 10, 12);
  const rows = [{event_date:'2026-12-10',start_time:'09:00',title:'Sample appointment',status:'scheduled'},{event_date:'2026-12-09',title:'Sample follow-up',status:'needs_reschedule'}];
  for (const loaded of [false,true]) {
    const dom = new JSDOM(dailyDashboardMarkup(rows, loaded, date));
    const d = dom.window.document;
    assert.equal(d.querySelector('[data-daily-open-calendar], .daily-work-footer, .daily-work-link'), null);
    assert.doesNotMatch(d.body.textContent, /Open (?:Work Queue|(?:monthly )?calendar)/i);
    for (const selector of ['[data-new-appointment]','[data-add-client]','[data-open-bills]','[data-daily-open-today]','[data-daily-open-followups]']) assert.ok(d.querySelector(selector), selector);
    if (loaded) {
      assert.match(d.body.textContent, /Sample appointment/);
      assert.match(d.body.textContent, /Sample follow-up/);
    }
    dom.window.close();
  }
  assert.match(navigationMarkup('dashboard'), /#\/work/);
  assert.ok(calendarMarkup(date).length > 0);
});
