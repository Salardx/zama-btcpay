import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { patiently, readUntil, waitAtMost } from '../src/retry.ts';

/** A read that returns `answers` in turn, and the delays it was made to wait. */
function reads(answers: bigint[]) {
  const waits: number[] = [];
  let calls = 0;
  const read = () => Promise.resolve(answers[Math.min(calls++, answers.length - 1)] ?? 0n);
  const sleep = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };
  return { read, sleep, waits, calls: () => calls };
}

void describe('reading until a confirmed step shows', () => {
  void it('takes the first answer when it already shows the step', async () => {
    const r = reads([100n]);
    assert.equal(await readUntil(r.read, (usdc) => usdc >= 100n, { sleep: r.sleep }), 100n);
    assert.equal(r.calls(), 1);
    assert.deepEqual(r.waits, []);
  });

  void it('reads again while a node behind the newest block answers with the old balance', async () => {
    const r = reads([0n, 0n, 100n]);
    assert.equal(await readUntil(r.read, (usdc) => usdc >= 100n, { delayMs: 10, sleep: r.sleep }), 100n);
    assert.equal(r.calls(), 3);
    assert.deepEqual(r.waits, [10, 10]);
  });

  void it("gives up after the tries and returns the chain's last answer", async () => {
    const r = reads([0n]);
    assert.equal(await readUntil(r.read, (usdc) => usdc >= 100n, { tries: 3, sleep: r.sleep }), 0n);
    assert.equal(r.calls(), 3);
    assert.equal(r.waits.length, 2);
  });
});

void describe('waiting with an end', () => {
  void it('brings what comes in time, a failure too', async () => {
    assert.equal(await waitAtMost(5_000, Promise.resolve('in time')), 'in time');
    await assert.rejects(waitAtMost(5_000, Promise.reject(new Error('refused'))), /refused/);
  });

  void it('goes on without what never comes', async () => {
    assert.equal(await waitAtMost(10, new Promise(() => undefined)), undefined);
  });
});

/** Fails `times` times, and then answers with how often it was asked. */
function failing(times: number, message = 'Rate limit exceeded') {
  let calls = 0;
  return () => (++calls <= times ? Promise.reject(new Error(message)) : Promise.resolve(calls));
}

void describe('patiently', () => {
  void it('asks again after each pause', async () => {
    assert.equal(await patiently(failing(2), { pausesMs: [0, 0] }), 3);
  });

  void it('passes on the last failure', async () => {
    const ask = failing(3);
    await assert.rejects(patiently(ask, { pausesMs: [0, 0] }), /Rate limit/);
    assert.equal(await ask(), 4);
  });

  void it('does not ask again after a failure for good', async () => {
    const ask = failing(1, 'pruned');
    const isFinal = (error: unknown) => (error as Error).message === 'pruned';
    await assert.rejects(patiently(ask, { isFinal, pausesMs: [0] }), /pruned/);
    assert.equal(await ask(), 2);
  });
});
