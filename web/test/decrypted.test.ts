import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { clearValue } from '../src/decrypted.ts';

const HANDLE = `0x${'Ab'.repeat(32)}`;

void describe('decrypted values', () => {
  void it('finds a handle in any letter case', () => {
    assert.equal(clearValue({ [HANDLE.toLowerCase()]: 7n }, HANDLE), 7n);
    assert.equal(clearValue({ [HANDLE]: 7n }, HANDLE.toLowerCase()), 7n);
  });

  void it('returns undefined for a missing handle or a value that is not a number', () => {
    assert.equal(clearValue({}, HANDLE), undefined);
    assert.equal(clearValue({ [HANDLE]: true }, HANDLE), undefined);
    assert.equal(clearValue({ [`0x${'cd'.repeat(32)}`]: 1n }, HANDLE), undefined);
  });
});
