import assert from 'node:assert/strict';
import { it } from 'node:test';

import { pageRoute, takeRoute } from '../src/route.ts';

void it('takes a route until something of the page uses it, and none after that', () => {
  const nym = {
    name: 'nym',
    transport: { timeout: 1 },
    amountsAtOnce: 1,
    encryption: () => Promise.resolve({}),
  } as const;
  takeRoute(nym);
  assert.equal(pageRoute(), nym);
  assert.throws(() => {
    takeRoute(nym);
  }, /already uses the direct route/);
});
