import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAddress, type Hex, type PublicClient } from 'viem';

import { logsInBlock } from '../src/block-logs.ts';

const CHECKOUT = getAddress('0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae');
const OTHER = '0xbd875fbc6048461f703691793049da082cef9e78';

/** A node with one block: its transactions, and the addresses whose logs each of them left. */
function node(transactions: Readonly<Record<Hex, { to: Hex | null; input: Hex; logs: readonly Hex[] }>>) {
  const asked: Hex[] = [];
  const client = {
    getBlock: () =>
      Promise.resolve({
        transactions: Object.entries(transactions).map(([hash, { to, input }]) => ({ hash, to, input })),
      }),
    getTransactionReceipt({ hash }: { hash: Hex }) {
      asked.push(hash);
      const logs = transactions[hash]?.logs.map((address, logIndex) => ({ address, transactionHash: hash, logIndex }));
      return Promise.resolve({ logs });
    },
  };
  return { asked, client: client as unknown as PublicClient };
}

void describe('logsInBlock', () => {
  void it("finds the contract's logs in the transactions that call it, straight or by way of another", async () => {
    const lower = CHECKOUT.toLowerCase() as Hex;
    const { asked, client } = node({
      '0x01': { to: lower, input: '0x1234', logs: [OTHER, lower] },
      '0x02': { to: OTHER, input: '0xffff', logs: [OTHER] },
      '0x03': { to: OTHER, input: `0xabcd${'0'.repeat(24)}${lower.slice(2)}00`, logs: [lower, OTHER, lower] },
      '0x04': { to: null, input: '0x6080', logs: [] },
    });
    const logs = await logsInBlock(client, CHECKOUT, 7n);
    assert.deepEqual(
      logs.map(({ transactionHash, logIndex }) => [transactionHash, logIndex]),
      [
        ['0x01', 1],
        ['0x03', 0],
        ['0x03', 2],
      ],
    );
    assert.deepEqual(asked, ['0x01', '0x03']);
  });

  void it('fails when a receipt is missing', async () => {
    const { client } = node({ '0x01': { to: CHECKOUT, input: '0x', logs: [] } });
    client.getTransactionReceipt = () => Promise.reject(new Error('not found'));
    await assert.rejects(logsInBlock(client, CHECKOUT, 7n), /not found/);
  });
});
