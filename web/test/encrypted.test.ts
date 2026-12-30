import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ZamaSDK } from '@zama-fhe/sdk';
import type { Address, Hex } from 'viem';

import { encryptsFor } from '../src/encrypted.ts';

const CHECKOUT: Address = '0x1b852693855373d43D2C0E169e37D6aD88E44855';
const [ONE, OTHER]: [Address, Address] = [
  '0xc44c11228d29b6F553EB4744E774e3942519df30',
  '0xBbc864282D2bf934B59E73aC7acc65FBE0706a0e',
];
const invoice = { amount: 12_500_000n, checkout: CHECKOUT };

/** An SDK that numbers what it encrypts, once `failures` calls have failed. */
function numbering(failures = 0) {
  const asked: Parameters<ZamaSDK['encrypt']>[0][] = [];
  let left = failures;
  const encrypt = (what: Parameters<ZamaSDK['encrypt']>[0]) => {
    if (left-- > 0) return Promise.reject(new Error('Zama is away'));
    asked.push(what);
    const handle: Hex = `0x${asked.length.toString().padStart(64, '0')}`;
    return Promise.resolve({ encryptedValues: [handle], inputProof: '0x01' });
  };
  return { asked, sdk: { encrypt } as unknown as Pick<ZamaSDK, 'encrypt'> };
}

void describe('the encrypted amount', () => {
  void it('is made once for each address that may pay', async () => {
    const { asked, sdk } = numbering();
    const encryptedFor = encryptsFor(invoice, () => Promise.resolve(sdk));

    const [first, again] = await Promise.all([encryptedFor(ONE), encryptedFor(ONE)]);
    const other = await encryptedFor(OTHER);

    assert.equal(first, again);
    assert.equal(await encryptedFor(ONE), first);
    assert.notEqual(other.handle, first.handle);
    assert.deepEqual(
      asked,
      [ONE, OTHER].map((userAddress) => ({
        values: [{ type: 'euint64', value: 12_500_000n }],
        contractAddress: CHECKOUT,
        userAddress,
      })),
    );
  });

  void it('asks at once for what it takes, and again after a failure', async () => {
    let calls = 0;
    const { sdk } = numbering();
    const encryptedFor = encryptsFor(invoice, () => {
      calls++;
      return calls === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(sdk);
    });
    assert.equal(calls, 1);

    await assert.rejects(encryptedFor(ONE), /offline/);
    assert.equal((await encryptedFor(ONE)).inputProof, '0x01');
    assert.equal(calls, 2);
  });

  void it('tries a second time, since the first may have waited for a tunnel', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { asked, sdk } = numbering(1);
    const made = encryptsFor(invoice, () => Promise.resolve(sdk))(ONE);
    for (let i = 0; i < 20 && asked.length === 0; i++) {
      await new Promise((done) => {
        setImmediate(done);
      });
      t.mock.timers.tick(500);
    }

    assert.equal((await made).inputProof, '0x01');
    assert.equal(asked.length, 1);
  });
});
