import assert from 'node:assert/strict';
import { after, it, mock } from 'node:test';

import { takeRoute } from '../src/route.ts';

const PAYER = '0x6e9879336610da8a0328f79244e6fe90040afe91';

after(() => {
  mock.restoreAll();
});

void it('asks each node for what it has, and puts the calls of one moment into few requests', async () => {
  // Filled in at build time (vite.config.ts).
  Object.assign(globalThis, { __CHECKOUT_ADDRESS__: null, __CHECKOUT_BLOCK__: null });
  const batch = { batchSize: 50 };
  takeRoute({ name: 'nym', transport: { retryCount: 0, batch }, encryption: () => Promise.resolve({}) });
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
      Array.from({ length: 25 }, (_, block) =>
        client.getTransactionCount({ address: PAYER, blockNumber: BigInt(block) }),
      ),
    );
  assert.notEqual(RPC_URL, BLOCKS_RPC_URL);
  assert.deepEqual(asked, [
    { url: `${RPC_URL}/`, calls: 25 },
    { url: `${RPC_URL}/`, calls: 25 },
    ...[10, 10, 5].map((calls) => ({ url: `${BLOCKS_RPC_URL}/`, calls })),
  ]);
});
