import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createWalletClient, custom, zeroAddress } from 'viem';
import { bscTestnet } from 'viem/chains';

import { mintAbi } from '../src/abi.ts';
import { describeError } from '../src/describe-error.ts';

const viemError = (shortMessage: string, details?: string) =>
  Object.assign(new Error(`${shortMessage}\n\nVersion: viem@2`), { shortMessage, details });

void describe('describeError', () => {
  void it('says when the person said no', () => {
    assert.equal(describeError({ code: 4001, message: 'User rejected the request.' }), 'Cancelled in the wallet.');
    assert.equal(
      describeError(Object.assign(new Error('x'), { code: 'SIGNING_REJECTED' })),
      'Cancelled in the wallet.',
    );
  });

  void it('says so too when viem has wrapped the no, and of nothing else', async () => {
    const thrownBy = (code: number, message: string): Promise<unknown> => {
      const wallet = createWalletClient({
        account: zeroAddress,
        chain: bscTestnet,
        transport: custom({
          request: ({ method }: { method: string }) =>
            method === 'eth_chainId'
              ? Promise.resolve('0x61')
              : Promise.reject(Object.assign(new Error(message), { code })),
        }),
      });
      const mint = { address: zeroAddress, abi: mintAbi, functionName: 'mint', args: [zeroAddress, 1n] } as const;
      return wallet.writeContract(mint).catch((thrown: unknown) => thrown);
    };
    const refused = await thrownBy(4001, 'User rejected the request.');
    assert.equal((refused as { code?: unknown }).code, undefined);
    assert.equal(describeError(refused), 'Cancelled in the wallet.');
    assert.match(describeError(await thrownBy(-32_000, 'The node is busy.')), /The node is busy\./);
  });

  void it('keeps the reason that viem writes on a line of its own', () => {
    assert.equal(
      describeError(viemError('The contract function "pay" reverted with the following reason:\nInvoice already paid')),
      'The contract function "pay" reverted with the following reason: Invoice already paid',
    );
  });

  void it("adds the node's own words", () => {
    assert.equal(
      describeError(viemError('RPC Request failed.', 'txpool is full')),
      'RPC Request failed. (txpool is full)',
    );
    assert.equal(describeError(viemError('Said: txpool is full', 'txpool is full')), 'Said: txpool is full');
    assert.equal(describeError(viemError('RPC Request failed.', 'x'.repeat(200))), 'RPC Request failed.');
  });

  void it('takes anything thrown', () => {
    assert.equal(
      describeError(new Error('The encryption returned nothing.\nat x')),
      'The encryption returned nothing.',
    );
    assert.equal(describeError('plain text'), 'plain text');
    assert.equal(describeError(undefined), 'undefined');
    assert.equal(describeError(null), 'null');
  });
});
