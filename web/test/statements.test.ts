import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { encodeAbiParameters, encodeEventTopics, type Address, type Hex, type Log, type PublicClient } from 'viem';

import { checkoutAbi } from '../src/abi.ts';
import { isSaid, readStatement, type Asked } from '../src/statements.ts';

const CHECKOUT: Address = '0x1b852693855373d43D2C0E169e37D6aD88E44855';
const ANOTHER: Address = '0x567367cca4F5177E1af2fCfF92CDEbfEf7b31190';
const TOKEN: Address = '0xbD875FBC6048461f703691793049Da082CeF9e78';
const merchant: Address = '0x174506eb85F75BEf489cD080DB89E325766Be570';
const reader: Address = '0xc44c11228d29b6F553EB4744E774e3942519df30';
const HANDLE: Hex = `0x${'5a'.repeat(32)}`;
const HASH: Hex = `0x${'cd'.repeat(32)}`;
const december = 2026 * 12 + 11;

const months = [{ type: 'address' }, { type: 'uint32' }, { type: 'uint32' }] as const;
const proved = {
  topics: encodeEventTopics({ abi: checkoutAbi, eventName: 'TotalProved', args: { merchant } }),
  data: encodeAbiParameters(
    [...months, { type: 'uint64' }, { type: 'bytes32' }],
    [TOKEN, december - 1, december, 1_000_000_000n, HANDLE],
  ),
};
const shared = {
  topics: encodeEventTopics({ abi: checkoutAbi, eventName: 'TotalShared', args: { merchant, reader } }),
  data: encodeAbiParameters([...months, { type: 'bytes32' }], [TOKEN, december, december, HANDLE]),
};

/** A node whose one transaction left these logs, by the contract `address`. */
function nodeWith(logs: object[], address: Address = CHECKOUT) {
  return {
    getTransactionReceipt: ({ hash }: { hash: Hex }) => {
      assert.equal(hash, HASH);
      return Promise.resolve({ blockNumber: 7n, logs: logs.map((log) => ({ ...log, address })) });
    },
    getBlock: ({ blockNumber }: { blockNumber: bigint }) => {
      assert.equal(blockNumber, 7n);
      return Promise.resolve({ timestamp: BigInt(Date.UTC(2026, 11, 30, 9) / 1000) });
    },
  } as unknown as Pick<PublicClient, 'getBlock' | 'getTransactionReceipt'>;
}

void describe('what a store says about its books', () => {
  const about = { merchant, token: TOKEN, last: december, until: new Date('2026-12-30T09:00:00Z') };

  void it('is a proof that everyone may read', async () => {
    assert.deepEqual(await readStatement(nodeWith([proved]), CHECKOUT, HASH), {
      ...about,
      kind: 'proof',
      first: december - 1,
      atLeast: 1_000_000_000n,
      answer: HANDLE,
    });
  });

  void it('is a sum for one reader', async () => {
    assert.deepEqual(await readStatement(nodeWith([shared]), CHECKOUT, HASH), {
      ...about,
      kind: 'sum',
      first: december,
      reader,
      sum: HANDLE,
    });
  });

  void it('is the first thing when it says several at once, as a smart account can', async () => {
    assert.equal((await readStatement(nodeWith([shared, proved]), CHECKOUT, HASH))?.kind, 'sum');
    assert.equal((await readStatement(nodeWith([proved, shared]), CHECKOUT, HASH))?.kind, 'proof');
  });

  void it('is nothing when another contract says it, or the transaction is about something else', async () => {
    assert.equal(await readStatement(nodeWith([proved, shared], ANOTHER), CHECKOUT, HASH), undefined);
    assert.equal(await readStatement(nodeWith([{ topics: [HANDLE], data: '0x' }]), CHECKOUT, HASH), undefined);
  });

  void it('is what it asked for, and not what another transaction in its place says', () => {
    const logs = (address: Address, ...said: object[]) => said.map((log) => ({ ...log, address })) as unknown as Log[];
    const proof = { kind: 'proof', merchant, token: TOKEN, first: december - 1, last: december } as const;
    const asked: Asked = { ...proof, atLeast: 1_000_000_000n };
    const sum: Asked = { kind: 'sum', merchant, token: TOKEN, first: december, last: december, reader };

    assert.ok(isSaid(asked, logs(CHECKOUT, proved), CHECKOUT));
    assert.ok(isSaid(sum, logs(CHECKOUT, shared), CHECKOUT));
    assert.ok(isSaid(sum, logs(CHECKOUT, proved, shared), CHECKOUT));

    assert.ok(!isSaid(asked, [], CHECKOUT), 'a transaction that was cancelled');
    assert.ok(!isSaid(asked, logs(CHECKOUT, shared), CHECKOUT));
    assert.ok(!isSaid(asked, logs(ANOTHER, proved), CHECKOUT));
    assert.ok(!isSaid({ ...proof, atLeast: 1_000_000_001n }, logs(CHECKOUT, proved), CHECKOUT));
    assert.ok(!isSaid({ ...asked, first: december }, logs(CHECKOUT, proved), CHECKOUT));
    assert.ok(!isSaid({ ...asked, merchant: reader }, logs(CHECKOUT, proved), CHECKOUT));
    assert.ok(!isSaid({ ...sum, reader: ANOTHER }, logs(CHECKOUT, shared), CHECKOUT));
  });
});
