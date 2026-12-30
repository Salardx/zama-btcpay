import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readRanges, workThrough } from '../src/ranges.ts';

const numbers = (start: bigint, end: bigint) =>
  Array.from({ length: Number(end - start) + 1 }, (_, i) => start + BigInt(i));
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

void describe('workThrough', () => {
  void it('returns the results in the order of the items, whichever comes first', async () => {
    const counts: number[] = [];
    const work = async (item: number) => {
      await after(30 - item);
      return item * 2;
    };
    const onDone = (count: number) => counts.push(count);
    assert.deepEqual(await workThrough([1, 10, 20, 30], { work, atOnce: 3, onDone }), [2, 20, 40, 60]);
    assert.deepEqual(counts, [1, 2, 3, 4]);
  });

  void it('has no more items under way than told', async () => {
    let underWay = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++underWay);
      await after(1);
      underWay--;
    };
    await workThrough(numbers(1n, 10n), { work, atOnce: 4 });
    assert.equal(most, 4);
  });

  void it('fails with the first failure, and is silent and still after it', async () => {
    const begun: bigint[] = [];
    const counts: number[] = [];
    const work = async (item: bigint) => {
      begun.push(item);
      if (item === 1n) throw new Error('refused');
      await after(5);
    };
    const working = workThrough(numbers(1n, 9n), { work, atOnce: 2, onDone: (count) => counts.push(count) });
    await assert.rejects(working, /refused/);
    await after(15);
    assert.deepEqual(begun, [1n, 2n]);
    assert.deepEqual(counts, []);
  });
});

void describe('readRanges', () => {
  /** A node on which every block holds one entry, and which has dropped some. */
  function node(...dropped: bigint[]) {
    const asked: [bigint, bigint][] = [];
    const read = (start: bigint, end: bigint) => {
      asked.push([start, end]);
      return dropped.some((block) => block >= start && block <= end)
        ? Promise.reject(new Error('pruned history unavailable'))
        : Promise.resolve(numbers(start, end));
    };
    const isDropped = (error: unknown) => (error as Error).message.startsWith('pruned');
    return { asked, read, isDropped };
  }

  void it('reads every block once, in ranges', async () => {
    const { asked, read } = node();
    const shares: number[] = [];
    const onProgress = (share: number) => shares.push(share);
    const reading = await readRanges(7n, 46n, { read, width: 10n, atOnce: 1, onProgress });
    assert.deepEqual(reading, { found: numbers(7n, 46n), dropped: [] });
    assert.deepEqual(asked, [
      [7n, 16n],
      [17n, 26n],
      [27n, 36n],
      [37n, 46n],
    ]);
    assert.deepEqual(shares, [0.25, 0.5, 0.75, 1]);
  });

  void it('tells the dropped blocks, and finds what all others hold', async () => {
    const dropped = [3n, 5n, 997n, 998n];
    for (const [from, to] of [
      [0n, 9_999n],
      [3n, 1_020n],
      [990n, 1_000n],
      [997n, 998n],
      [998n, 998n],
      [6n, 996n],
    ] as const) {
      const shares: number[] = [];
      const onProgress = (share: number) => shares.push(share);
      const reading = await readRanges(from, to, { ...node(...dropped), width: 400n, onProgress });
      const missing = dropped.filter((block) => block >= from && block <= to);
      assert.deepEqual(reading.dropped, missing);
      assert.deepEqual(
        reading.found,
        numbers(from, to).filter((block) => !missing.includes(block)),
      );
      assert.equal(shares.at(-1), 1);
      assert.deepEqual(
        shares,
        shares.toSorted((a, b) => a - b),
      );
    }
  });

  void it('finds a dropped block in few requests, which a node counts, and few rounds, which each take their time', async () => {
    const { asked, read, isDropped } = node(4_321n);
    await readRanges(0n, 9_999n, { read, isDropped, width: 10_000n });
    assert.equal(asked.filter(([start, end]) => start <= 4_321n && end >= 4_321n).length, 8);
    assert.ok(asked.length <= 29, `${asked.length} requests`);
  });

  void it('asks for nothing when there is no block', async () => {
    const { asked, read } = node();
    assert.deepEqual(await readRanges(5n, 4n, { read, width: 10n }), { found: [], dropped: [] });
    assert.deepEqual(asked, []);
  });

  void it('fails with any other refusal, and with this one when nobody told it apart', async () => {
    const { read, isDropped } = node(3n);
    const busy = () => Promise.reject(new Error('Rate limit exceeded'));
    await assert.rejects(readRanges(0n, 63n, { read: busy, isDropped, width: 10n }), /Rate limit/);
    await assert.rejects(readRanges(0n, 63n, { read, width: 10n }), /pruned/);
  });
});
