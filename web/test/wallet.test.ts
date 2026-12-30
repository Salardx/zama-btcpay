import assert from 'node:assert/strict';
import { after, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { getAddress, type EIP1193Provider } from 'viem';

import { takeRoute } from '../src/route.ts';

const PAYER = '0x6e9879336610da8a0328f79244e6fe90040afe91';

// Filled in at build time (vite.config.ts).
Object.assign(globalThis, { __CHECKOUT_ADDRESS__: null, __CHECKOUT_BLOCK__: null });

after(() => {
  mock.restoreAll();
});

void it('asks each node for what it has, and puts the calls of one moment into few requests', async () => {
  const batch = { batchSize: 50, wait: 200 };
  const encryption = () => Promise.resolve({});
  takeRoute({ name: 'nym', transport: { retryCount: 0, batch }, amountsAtOnce: 1, encryption });
  const [{ BLOCKS_RPC_URL, RPC_URL }, { blocksClient, logsClient, publicClient }] = await Promise.all([
    import('../src/config.ts'),
    import('../src/wallet.ts'),
  ]);
  const asked: { url: string; calls: number }[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const calls = (await request.json()) as { id: number }[];
    asked.push({ url: request.url, calls: calls.length });
    return Response.json(calls.map(({ id }) => ({ jsonrpc: '2.0', id, result: '0x61' })));
  });

  for (const client of [publicClient, logsClient, blocksClient])
    await Promise.all(
      Array.from({ length: 25 }, async (_, block) => {
        await sleep(10 * (block % 5)); // One after the other, as Zama's worker asks.
        await client.getTransactionCount({ address: PAYER, blockNumber: BigInt(block) });
      }),
    );
  assert.notEqual(RPC_URL, BLOCKS_RPC_URL);
  assert.deepEqual(asked, [
    { url: `${RPC_URL}/`, calls: 25 },
    { url: `${RPC_URL}/`, calls: 25 },
    ...[10, 10, 5].map((calls) => ({ url: `${BLOCKS_RPC_URL}/`, calls })),
  ]);
});

void it('adds the testnet to a wallet that does not know it, however the wallet says so', async () => {
  const { connect } = await import('../src/wallet.ts');
  const added = async (error: object): Promise<string[]> => {
    const asked: string[] = [];
    const request = ({ method }: { method: string }): Promise<unknown> => {
      asked.push(method);
      if (method === 'eth_requestAccounts') return Promise.resolve([PAYER]);
      if (method === 'eth_chainId') return Promise.resolve('0x1');
      if (method === 'wallet_switchEthereumChain') return Promise.reject(Object.assign(new Error('No.'), error));
      return Promise.resolve(null);
    };
    const wallet = await connect({ request } as unknown as EIP1193Provider);
    assert.equal(wallet.address, getAddress(PAYER));
    return asked.slice(-2);
  };
  const steps = ['wallet_switchEthereumChain', 'wallet_addEthereumChain'];
  assert.deepEqual(await added({ code: 4902 }), steps);
  assert.deepEqual(await added({ code: -32_603, data: { originalError: { code: 4902 } } }), steps);
  await assert.rejects(added({ code: 4001 }), { code: 4001 });
  await assert.rejects(added({ code: -32_603, data: null }), { code: -32_603 });
});
