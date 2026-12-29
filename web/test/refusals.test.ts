import assert from 'node:assert/strict';
import { it } from 'node:test';

import { watchRefusals } from '../src/nym/refusals.ts';

void it('tells of the connections that a policy refuses, and of nothing else that it does', () => {
  const page = new EventTarget();
  const told: string[] = [];
  watchRefusals(page, (to) => told.push(to));
  const blocked = ['https://node.example/', 'inline', 'wss://node.example/', 'wasm-eval', 'chrome-extension'];
  for (const blockedURI of blocked) {
    page.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), { blockedURI }));
  }
  assert.deepEqual(told, ['https://node.example/', 'wss://node.example/']);
});
