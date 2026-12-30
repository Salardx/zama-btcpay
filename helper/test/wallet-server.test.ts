import assert from 'node:assert/strict';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { keccak256 } from 'viem';

import { createWalletServer } from '../src/wallet-server.ts';

const NODE = 'https://node.example/';
const RAW = '0xf86c0a85';
const HASH = keccak256(RAW);

interface RpcCall {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}
type Answer = { readonly result: unknown } | { readonly error: { readonly code: number; readonly message: string } };

void describe('the wallet node', () => {
  const asked: { url: string; body: string }[] = [];
  const logLines: string[] = [];
  /** What the chain's node answers, or undefined when no answer comes back. */
  let answer: (call: RpcCall) => Answer | undefined = () => ({ result: '0x61' });
  /** What it answers to a single call in place of JSON-RPC, if anything. */
  let raw: (call: RpcCall, wallet: AbortSignal) => Response | undefined | Promise<Response> = () => undefined;
  const route = {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const sent = new Request(input, init);
      const { url, body } = { url: sent.url, body: await sent.text() };
      asked.push({ url, body });
      const calls = JSON.parse(body) as RpcCall | RpcCall[];
      const other = Array.isArray(calls) ? undefined : await raw(calls, sent.signal);
      if (other !== undefined) return other;
      const answered = [calls].flat().map((call) => {
        const said = answer(call);
        if (said === undefined) throw new TypeError('No answer through Nym: it took too long');
        return { jsonrpc: '2.0', id: call.id, ...said };
      });
      return Response.json(Array.isArray(calls) ? answered : answered[0]);
    },
    status: () => ({ name: 'direct' }) as const,
  };
  const server = createWalletServer({ route, nodeUrl: NODE, log: (line) => logLines.push(line) });
  let port = 0;

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address() as AddressInfo);
  });
  after(() => {
    server.close();
  });
  beforeEach(() => {
    asked.length = 0;
    logLines.length = 0;
    answer = () => ({ result: '0x61' });
    raw = () => undefined;
  });

  /** By node:http, since fetch sets Host and Origin itself. */
  function call(body: unknown, headers: IncomingHttpHeaders = {}, method = 'POST') {
    return new Promise<{ status: number | undefined; body: unknown; allowed?: string }>((resolve, reject) => {
      const sent = request({ host: '127.0.0.1', port, method, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          const allowed = response.headers['access-control-allow-origin'];
          resolve({
            status: response.statusCode,
            body: text === '' ? undefined : JSON.parse(text),
            ...(allowed !== undefined && { allowed }),
          });
        });
      });
      sent.once('error', reject);
      sent.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  }
  const rpc = (method: string, ...params: unknown[]) => ({ jsonrpc: '2.0', id: 7, method, params });
  const nonceTooLow = { error: { code: -32000, message: 'nonce too low: next nonce 30, tx nonce 29' } };

  void it("passes a wallet's requests on to the chain's node, and the answers back as they came", async () => {
    const read = rpc('eth_getBalance', '0x8eb07abf793505f38adba6302e021aacd4815dbd', 'latest');
    assert.deepEqual(await call(read), { status: 200, body: { jsonrpc: '2.0', id: 7, result: '0x61' } });
    assert.deepEqual(asked, [{ url: NODE, body: JSON.stringify(read) }]);

    const batch = [
      { ...read, id: 1 },
      { ...read, id: 2 },
    ];
    const { body } = await call(batch);
    assert.deepEqual(body, [
      { jsonrpc: '2.0', id: 1, result: '0x61' },
      { jsonrpc: '2.0', id: 2, result: '0x61' },
    ]);
  });

  void it('sends a signed transaction once, when the node takes it', async () => {
    answer = () => ({ result: HASH });
    const { body } = await call(rpc('eth_sendRawTransaction', RAW));
    assert.deepEqual(body, { jsonrpc: '2.0', id: 7, result: HASH });
    assert.equal(asked.length, 1);
  });

  void it('tells the wallet that a transaction went out, when the node refuses it because it has it', async () => {
    answer = ({ method, params }) => {
      if (method === 'eth_sendRawTransaction') return nonceTooLow;
      assert.deepEqual([method, params], ['eth_getTransactionByHash', [HASH]]);
      return { result: { hash: HASH } };
    };
    assert.deepEqual(await call(rpc('eth_sendRawTransaction', RAW)), {
      status: 200,
      body: { jsonrpc: '2.0', id: 7, result: HASH },
    });
  });

  void it('does so as well when no answer came back, and the node of the pool that has it answers second', async () => {
    let lookups = 0;
    answer = ({ method }) => {
      if (method === 'eth_sendRawTransaction') return undefined;
      lookups += 1;
      return { result: lookups === 1 ? null : { hash: HASH } };
    };
    const { body } = await call(rpc('eth_sendRawTransaction', RAW));
    assert.deepEqual(body, { jsonrpc: '2.0', id: 7, result: HASH });
    assert.equal(lookups, 2);
  });

  void it('does not wait for a node that gives no answer at all', async () => {
    answer = () => undefined;
    const { body } = await call(rpc('eth_sendRawTransaction', RAW));
    const message = 'No answer through Nym: it took too long';
    assert.deepEqual(body, { jsonrpc: '2.0', id: 7, error: { code: -32603, message } });
    assert.equal(asked.length, 2);
  });

  void it('passes a refusal on, when the node does not have the transaction', async () => {
    answer = ({ method }) => (method === 'eth_sendRawTransaction' ? nonceTooLow : { result: null });
    const { body } = await call(rpc('eth_sendRawTransaction', RAW));
    assert.deepEqual(body, { jsonrpc: '2.0', id: 7, ...nonceTooLow });
  });

  void it('looks a transaction up that comes in a batch, whose calls then go one by one', async () => {
    const batch = [
      { ...rpc('eth_blockNumber'), id: 1 },
      { ...rpc('eth_sendRawTransaction', RAW), id: 2 },
      { ...rpc('eth_getTransactionCount'), id: 3 },
    ];
    answer = ({ method }) => {
      if (method === 'eth_sendRawTransaction') return undefined;
      if (method === 'eth_getTransactionCount') return { error: { code: -32602, message: 'missing value' } };
      return { result: method === 'eth_blockNumber' ? '0x10' : { hash: HASH } };
    };
    assert.deepEqual(await call(batch), {
      status: 200,
      body: [
        { jsonrpc: '2.0', id: 1, result: '0x10' },
        { jsonrpc: '2.0', id: 2, result: HASH },
        { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'missing value' } },
      ],
    });
    assert.equal(asked.length, 4);
    assert.match(logLines[0] ?? '', /^batch 200 \d+ms$/);
  });

  void it('answers each call of such a batch, also where the node says something else than JSON-RPC', async () => {
    const batch = [
      { ...rpc('eth_sendRawTransaction', RAW), id: 1 },
      { ...rpc('eth_blockNumber'), id: 2 },
    ];
    raw = ({ method }) =>
      method === 'eth_blockNumber' ? new Response('<p>Slow down.</p>', { status: 429 }) : undefined;
    answer = () => ({ result: HASH });
    const { status, body } = await call(batch);
    assert.equal(status, 200);
    const message = "The chain's node answered with HTTP 429.";
    assert.deepEqual(body, [
      { jsonrpc: '2.0', id: 1, result: HASH },
      { jsonrpc: '2.0', id: 2, error: { code: -32603, message } },
    ]);
  });

  void it('lets go of a question when the wallet has left, and of no transaction', async () => {
    const wallets = new Map<string, AbortSignal>();
    raw = ({ method }, wallet) => {
      wallets.set(method, wallet);
      return new Promise((_, reject) => {
        wallet.addEventListener('abort', () => {
          reject(new Error('nobody waits for it any more'));
        });
      });
    };
    const url = `http://127.0.0.1:${port}/`;
    const methods = ['eth_blockNumber', 'eth_sendRawTransaction'];
    for (const method of methods) {
      const body = JSON.stringify(rpc(method, RAW));
      const signal = AbortSignal.timeout(100);
      await assert.rejects(fetch(url, { method: 'POST', body, signal }), { name: 'TimeoutError' });
    }
    await sleep(100);
    assert.deepEqual(
      methods.map((method) => wallets.get(method)?.aborted),
      [true, false],
    );
  });

  void it('tells the wallet in its own language when no answer comes back', async () => {
    answer = () => undefined;
    const { status, body } = await call(rpc('eth_blockNumber'));
    assert.equal(status, 200);
    assert.deepEqual(body, {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32603, message: 'No answer through Nym: it took too long' },
    });
  });

  void it('refuses websites, by their name in Origin or in Host, and takes extensions', async () => {
    const read = rpc('eth_accounts');
    for (const headers of [
      { origin: 'https://shop.example' },
      { origin: 'null' },
      { origin: `http://127.0.0.1:${port}` },
      { host: `shop.example:${port}` },
      { host: `127.0.0.1.shop.example:${port}` },
    ]) {
      for (const method of ['POST', 'GET', 'OPTIONS']) {
        const { status, allowed } = await call(method === 'POST' ? read : '', headers, method);
        assert.deepEqual([status, allowed], [403, undefined], `${method} ${JSON.stringify(headers)}`);
      }
    }
    assert.equal(asked.length, 0);
    // Without a permission of its own for this address, an extension asks whether it may, and reads what it is allowed.
    for (const origin of ['chrome-extension://abcdef', 'moz-extension://1b2c']) {
      assert.deepEqual(await call('', { origin }, 'OPTIONS'), { status: 204, body: undefined, allowed: origin });
      const { status, allowed } = await call(read, { origin });
      assert.deepEqual([status, allowed], [200, origin]);
    }
    assert.equal((await call(read, { host: 'localhost' })).status, 200);
  });

  void it('tells how the route is doing, and refuses what is no JSON-RPC', async () => {
    assert.deepEqual(await call('', {}, 'GET'), { status: 200, body: { name: 'direct' } });
    assert.equal((await call('', {}, 'DELETE')).status, 405);
    assert.equal((await call('nonsense')).status, 400);
    assert.equal((await call('"text"')).status, 400);
    assert.equal((await call(' '.repeat(600_000))).status, 413);
    assert.equal(asked.length, 0);
  });

  void it('logs which method was asked and how long it took, and nothing else', async () => {
    await call(rpc('eth_getBalance', '0x8eb07abf793505f38adba6302e021aacd4815dbd', 'latest'));
    await call(rpc('eth_sendRawTransaction', RAW));
    await call('', {}, 'GET');
    assert.equal(logLines.length, 2);
    assert.match(logLines[0] ?? '', /^eth_getBalance 200 \d+ms$/);
    assert.match(logLines[1] ?? '', /^eth_sendRawTransaction 200 \d+ms$/);
  });
});
