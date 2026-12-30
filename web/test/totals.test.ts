import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { zeroHash, type Hex } from 'viem';

import { monthTotals, sumOf } from '../src/totals.ts';

const handle = (byte: string): Hex => `0x${byte.repeat(32)}`;
const november = 2026 * 12 + 10;
const december = november + 1;

void describe("a store's totals", () => {
  void it('are those of the months that something was paid in', () => {
    assert.deepEqual(monthTotals(november - 1, [zeroHash, handle('aa'), handle('bb')], []), [
      { month: november, amount: handle('aa') },
      { month: december, amount: handle('bb') },
    ]);
    assert.deepEqual(monthTotals(november, [zeroHash, zeroHash], []), []);
  });

  void it('stay decrypted when they are read again, until a payment changes them', () => {
    const before = monthTotals(november, [handle('aa'), handle('bb')], []);
    // Read again while the first reading is being decrypted: what comes of that still counts.
    const again = monthTotals(november, [handle('aa'), handle('bb')], before);
    for (const [i, total] of before.entries()) total.clear = [400n, 100n][i] ?? 0n;
    assert.equal(sumOf(again, november, december), 500n);

    const later = monthTotals(november, [handle('aa'), handle('cc')], again);
    assert.deepEqual(later, [
      { month: november, amount: handle('aa'), clear: 400n },
      { month: december, amount: handle('cc') },
    ]);
    assert.equal(sumOf(later, november, november), 400n);
    assert.equal(sumOf(later, november, december), undefined);
  });

  void it('add up only over the months that were chosen', () => {
    const totals = [
      { month: november - 5, amount: handle('aa'), clear: 1n },
      { month: november, amount: handle('bb'), clear: 0n },
      { month: december, amount: handle('cc'), clear: 30n },
    ];
    assert.equal(sumOf(totals, november - 5, december), 31n);
    assert.equal(sumOf(totals, november, december), 30n);
    assert.equal(sumOf(totals, november, november), 0n);
  });
});
