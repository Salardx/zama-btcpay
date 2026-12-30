import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { inPeriod, monthName, monthOf, periodName } from '../src/months.ts';

// West of UTC, where a month that is counted or named in local time shows.
process.env.TZ = 'America/Los_Angeles';

const month = (iso: string) => monthOf(new Date(iso));
const december = 2026 * 12 + 11;

void describe('months', () => {
  void it('are counted in UTC, from the year 0', () => {
    assert.equal(month('2026-12-31T23:59:59.999Z'), december);
    assert.equal(month('2027-01-01T00:00:00Z'), december + 1);
    assert.equal(month('2027-01-01T01:30:00+02:00'), december);
  });

  void it('have names', () => {
    assert.equal(monthName(december), 'December 2026');
    assert.equal(monthName(december + 1), 'January 2027');
  });

  void it('name a period by its first and last', () => {
    assert.equal(periodName(december, december), 'December 2026');
    assert.equal(periodName(december - 2, december), 'October to December 2026');
    assert.equal(periodName(december, december + 1), 'December 2026 to January 2027');
    assert.equal(inPeriod(december, december), 'in December 2026');
    assert.equal(inPeriod(december - 2, december), 'from October to December 2026');
  });
});
