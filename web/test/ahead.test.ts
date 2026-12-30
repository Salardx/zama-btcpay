import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ahead } from '../src/ahead.ts';

/** Makes 1, 2, 3 and so on; `fails` names the ones that fail. */
function maker(...fails: number[]) {
  let made = 0;
  return {
    make: async () => {
      const mine = ++made;
      await Promise.resolve();
      if (fails.includes(mine)) throw new Error(`no. ${mine} failed`);
      return mine;
    },
    made: () => made,
  };
}

void describe('something made ahead', () => {
  void it('is made once, for whoever asks while it is made and after', async () => {
    const { make, made } = maker();
    const thing = ahead(make);
    assert.equal(made(), 0);
    assert.deepEqual(await Promise.all([thing(), thing()]), [1, 1]);
    assert.equal(await thing(), 1);
    assert.equal(made(), 1);
  });

  void it('tells whoever waits that it failed, and tries again for the next', async () => {
    const thing = ahead(maker(1).make);
    await assert.rejects(thing(), /no\. 1 failed/);
    assert.equal(await thing(), 2);
  });

  void it('fails quietly while nobody waits', async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', note);
    const thing = ahead(maker(1).make);
    void thing();
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off('unhandledRejection', note);
    assert.deepEqual(unhandled, []);
    assert.equal(await thing(), 2);
  });
});
