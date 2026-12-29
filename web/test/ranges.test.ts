import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fromTwoNodes, readRanges, type ReadRange } from '../src/ranges.ts';

const numbers = (start: bigint, end: bigint) =>
  Array.from({ length: Number(end - start) + 1 }, (_, i) => start + BigInt(i));

void describe('readRanges', () => {
  void it('reads every block once, and returns what it found in order', async () => {
    const asked: [bigint, bigint][] = [];
    const shares: number[] = [];
    const found = await readRanges(
      7n,
      41n,
      async (start, end) => {
        asked.push([start, end]);
        // The later ranges answer first.
        await new Promise((resolve) => setTimeout(resolve, Number(41n - start)));
        return numbers(start, end);
      },
      { width: 10n, atOnce: 3, onProgress: (share) => shares.push(share) },
    );
    assert.deepEqual(found, numbers(7n, 41n));
    assert.deepEqual(asked, [
      [7n, 16n],
      [17n, 26n],
      [27n, 36n],
      [37n, 41n],
    ]);
    assert.deepEqual(shares, [0.25, 0.5, 0.75, 1]);
  });

  void it('has no more requests under way than told', async () => {
    let underWay = 0;
    let most = 0;
    await readRanges(
      0n,
      99n,
      async () => {
        most = Math.max(most, ++underWay);
        await new Promise((resolve) => setTimeout(resolve, 1));
        underWay--;
        return [];
      },
      { width: 10n, atOnce: 4 },
    );
    assert.equal(most, 4);
  });

  void it('fails with the first refusal, and is silent and still after it', async () => {
    const asked: bigint[] = [];
    const shares: number[] = [];
    const reading = readRanges(
      0n,
      999n,
      async (start) => {
        asked.push(start);
        if (start === 0n) throw new Error('refused');
        await new Promise((resolve) => setTimeout(resolve, 5));
        return [];
      },
      { width: 10n, atOnce: 2, onProgress: (share) => shares.push(share) },
    );
    await assert.rejects(reading, /refused/);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(asked, [0n, 10n]);
    assert.deepEqual(shares, []);
  });

  void it('asks for nothing when there is no block', async () => {
    assert.deepEqual(await readRanges(5n, 4n, () => Promise.reject(new Error('asked')), { width: 10n }), []);
  });
});

void describe('fromTwoNodes', () => {
  /** Every block holds one entry; the first node refuses each range with one of `dropped`. */
  function nodes(dropped: readonly bigint[]) {
    const old: [bigint, bigint][] = [];
    const read: ReadRange<bigint> = (start, end) =>
      dropped.some((block) => block >= start && block <= end)
        ? Promise.reject(new Error('pruned history unavailable'))
        : Promise.resolve(numbers(start, end));
    const readOld: ReadRange<bigint> = (start, end) => {
      old.push([start, end]);
      return Promise.resolve(numbers(start, end));
    };
    const isDropped = (error: unknown) => (error as Error).message.startsWith('pruned');
    return { old, options: { read, isDropped, readOld, oldWidth: 4n } };
  }

  void it('asks the other node only for the blocks around those the first has dropped', async () => {
    const { old, options } = nodes([5n, 60n]);
    assert.deepEqual(await fromTwoNodes(options)(0n, 63n), numbers(0n, 63n));
    assert.deepEqual(old, [
      [4n, 7n],
      [60n, 63n],
    ]);
  });

  void it('does without the other node when the first has everything', async () => {
    const { old, options } = nodes([]);
    assert.deepEqual(await fromTwoNodes(options)(0n, 63n), numbers(0n, 63n));
    assert.deepEqual(old, []);
  });

  void it('passes on any other refusal', async () => {
    const { options } = nodes([]);
    const read = () => Promise.reject(new Error('Rate limit exceeded'));
    await assert.rejects(fromTwoNodes({ ...options, read })(0n, 63n), /Rate limit/);
  });
});
