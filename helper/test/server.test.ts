import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import type { Hex } from 'viem';

import { DecryptFailure, type DecryptRequest, type Decryptor, type FailureKind } from '../src/decryptor.ts';
import type { Route, RouteStatus } from '../src/route.ts';
import { createHelperServer, MAX_HANDLES } from '../src/server.ts';

const TOKEN = 'a-shared-secret-that-is-long-enough-1234';
const DELEGATE = '0x1111111111111111111111111111111111111111';
const MERCHANT = '0x8eb07abf793505f38adba6302e021aacd4815dbd';
const TOKEN_CONTRACT = '0xbd875fbc6048461f703691793049da082cef9e78';
const NODE = 'https://node.example/key-in-the-path';
const BLOCKS_NODE = 'https://blocks.example/';
const HANDLE_A = `0x${'aa'.repeat(32)}` as const;
const HANDLE_B = `0x${'BB'.repeat(32)}` as const;

class FakeDecryptor implements Decryptor {
  readonly delegate = DELEGATE;
  readonly chainId = 97;
  readonly requests: DecryptRequest[] = [];
  failWith: FailureKind | undefined;

  decrypt(request: DecryptRequest) {
    this.requests.push(request);
    if (this.failWith) return Promise.reject(new DecryptFailure(this.failWith, 'refused'));
    return Promise.resolve(Object.fromEntries(request.handles.map((h, i) => [h, 4_000_000n + BigInt(i)])));
  }

  close() {
    // Nothing to release.
  }
}

/** A way out whose far end is this test. */
class FakeRoute implements Route {
  name: 'direct' | 'nym' = 'nym';
  readonly requests: { url: string; method: string; type: string | null; body: string }[] = [];
  answer: (caller: AbortSignal) => Response | Promise<Response> = () =>
    new Response('{"jsonrpc":"2.0","id":1,"result":"0x61"}');

  readonly fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { url, method, headers, signal } = request;
    this.requests.push({ url, method, type: headers.get('content-type'), body: await request.text() });
    return this.answer(signal);
  };

  status(): RouteStatus {
    if (this.name === 'direct') return { name: 'direct' };
    return {
      name: 'nym',
      state: 'ready',
      since: '2026-12-29T00:00:00.000Z',
      exit: '203.0.113.7',
      tunnels: 1,
      answered: 0,
      unanswered: 0,
      connections: [],
      refused: [],
      lastProblem: null,
    };
  }

  close() {
    // Nothing to release.
  }
}

void describe('helper HTTP API', () => {
  const decryptor = new FakeDecryptor();
  const route = new FakeRoute();
  const logLines: string[] = [];
  const log = (line: string) => logLines.push(line);
  const config = { rpcUrl: NODE, blocksUrl: BLOCKS_NODE, token: TOKEN };
  const server = createHelperServer({ decryptor, route, config, log });
  let base = '';

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
  });

  const auth = { authorization: `Bearer ${TOKEN}` };
  async function decrypt(body: unknown, headers: Record<string, string> = auth) {
    const response = await fetch(`${base}/v1/decrypt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  void it('answers /health without the secret', async () => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });

  void it('names the address merchants delegate to, to callers with the secret only', async () => {
    assert.equal((await fetch(`${base}/v1/info`)).status, 401);
    assert.equal((await fetch(`${base}/v1/info`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const response = await fetch(`${base}/v1/info`, { headers: auth });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { delegate: DELEGATE, chainId: 97, route: route.status() });
  });

  async function rpc(body: unknown, headers: Record<string, string> = auth, path = '/v1/rpc') {
    const init = { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const response = await fetch(`${base}${path}`, init);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  void it("passes the plugin's reads on to the chain's node, and the answer back as it came", async () => {
    const read = { jsonrpc: '2.0', id: 7, method: 'eth_getLogs', params: [{ fromBlock: '0x1' }] };
    const { status, body } = await rpc(read);
    assert.equal(status, 200);
    assert.deepEqual(body, { jsonrpc: '2.0', id: 1, result: '0x61' });
    assert.deepEqual(route.requests.at(-1), {
      url: NODE,
      method: 'POST',
      type: 'application/json',
      body: JSON.stringify(read),
    });
  });

  void it('asks the node that has every block when the plugin says so', async () => {
    const read = { jsonrpc: '2.0', id: 8, method: 'eth_getBlockReceipts', params: ['0x1234'] };
    assert.equal((await rpc(read, auth, '/v1/rpc/blocks')).status, 200);
    const { url, body } = route.requests.at(-1) ?? {};
    assert.deepEqual([url, body], [BLOCKS_NODE, JSON.stringify(read)]);
  });

  void it('sends the node what it has checked, not the text it was given', async () => {
    const twice = '"method":"eth_sendRawTransaction","METHOD":"eth_sendRawTransaction","method":"eth_chainId"';
    assert.equal((await rpc(`{"id":7,${twice},"params":[],"more":1}`)).status, 200);
    assert.equal(route.requests.at(-1)?.body, '{"jsonrpc":"2.0","id":7,"method":"eth_chainId","params":[]}');
  });

  void it('passes on nothing but those reads, and only for callers with the secret', async () => {
    const before = route.requests.length;
    assert.equal((await rpc({ method: 'eth_chainId' }, {})).status, 401);
    assert.equal((await rpc({ method: 'eth_sendRawTransaction', params: ['0x'] })).status, 403);
    assert.equal((await rpc([{ method: 'eth_chainId' }])).status, 403);
    assert.equal((await rpc('nonsense')).status, 400);
    assert.equal(route.requests.length, before);
  });

  void it("says so when the node refuses or nothing comes back, without the node's address", async () => {
    route.answer = () => new Response('slow down', { status: 429 });
    const refused = await rpc({ method: 'eth_chainId' });
    route.answer = () => {
      throw new TypeError('No answer through Nym: no tunnel stands');
    };
    const silent = await rpc({ method: 'eth_chainId' });
    route.answer = new FakeRoute().answer;
    assert.deepEqual(refused, {
      status: 502,
      body: { error: 'upstream_failed', message: "The chain's node answered with HTTP 429." },
    });
    assert.deepEqual(silent, {
      status: 502,
      body: { error: 'upstream_failed', message: 'No answer through Nym: no tunnel stands' },
    });
  });

  void it('lets go of a question whose caller has left', { timeout: 10_000 }, async () => {
    const left = Promise.withResolvers<undefined>();
    route.answer = (caller) =>
      new Promise((_, reject) => {
        caller.addEventListener('abort', () => {
          reject(new Error('nobody waits for it any more'));
          left.resolve(undefined);
        });
      });
    const signal = AbortSignal.timeout(100);
    const body = JSON.stringify({ method: 'eth_chainId' });
    await assert.rejects(fetch(`${base}/v1/rpc`, { method: 'POST', headers: auth, body, signal }), {
      name: 'TimeoutError',
    });
    await left.promise;
    route.answer = new FakeRoute().answer;
    assert.equal((await rpc({ method: 'eth_chainId' })).status, 200);
  });

  void it('serves a caller that asks for Nym only while that is its route', async () => {
    const asksForNym = { ...auth, 'helper-route': 'nym' };
    const good = { delegator: MERCHANT, contract: TOKEN_CONTRACT, handles: [HANDLE_A] };
    assert.equal((await decrypt(good, asksForNym)).status, 200);
    route.name = 'direct';
    const [decryptions, reads] = [decryptor.requests.length, route.requests.length];
    for (const reply of [await decrypt(good, asksForNym), await rpc({ method: 'eth_chainId' })]) {
      assert.equal(reply.status, 409);
      assert.equal(reply.body.error, 'wrong_route');
    }
    assert.equal((await fetch(`${base}/v1/info`, { headers: asksForNym })).status, 409);
    assert.equal(decryptor.requests.length, decryptions);
    assert.equal(route.requests.length, reads);
    assert.equal((await decrypt(good)).status, 200);
    route.name = 'nym';
  });

  void it('decrypts for a delegator, with checksummed addresses and each handle once', async () => {
    decryptor.failWith = undefined;
    const { status, body } = await decrypt({
      delegator: MERCHANT,
      contract: TOKEN_CONTRACT,
      handles: [HANDLE_A, HANDLE_B, HANDLE_A],
    });

    assert.equal(status, 200);
    const lowerB = HANDLE_B.toLowerCase() as Hex;
    assert.deepEqual(body, { values: { [HANDLE_A]: '4000000', [lowerB]: '4000001' } });
    const request = decryptor.requests.at(-1);
    assert.deepEqual(request, {
      delegator: '0x8EB07ABf793505F38Adba6302E021AACd4815dBd',
      contract: '0xbD875FBC6048461f703691793049Da082CeF9e78',
      handles: [HANDLE_A, lowerB],
    });
  });

  void it('refuses a decryption without the secret', async () => {
    const { status } = await decrypt({ delegator: MERCHANT, contract: TOKEN_CONTRACT, handles: [HANDLE_A] }, {});
    assert.equal(status, 401);
  });

  void it('refuses malformed requests', async () => {
    const good = { delegator: MERCHANT, contract: TOKEN_CONTRACT, handles: [HANDLE_A] };
    const cases: unknown[] = [
      'not json',
      '[]',
      { ...good, delegator: 'merchant' },
      { ...good, contract: undefined },
      { ...good, handles: [] },
      { ...good, handles: ['0x1234'] },
      { ...good, handles: HANDLE_A },
      { ...good, handles: Array.from({ length: MAX_HANDLES + 1 }, (_, i) => `0x${i.toString(16).padStart(64, '0')}`) },
    ];
    for (const body of cases) {
      const { status, body: reply } = await decrypt(body);
      assert.equal(status, 400, JSON.stringify(body).slice(0, 80));
      assert.match(String(reply.error), /^bad_/);
    }
  });

  void it('refuses a body over 64 KiB', async () => {
    const { status } = await decrypt({ padding: 'x'.repeat(70_000) });
    assert.equal(status, 413);
  });

  void it('tells the caller what to do when the decryption fails', async () => {
    const expected: Record<FailureKind, number> = {
      not_delegated: 403,
      not_entitled: 403,
      retry_later: 503,
      upstream_failed: 502,
    };
    for (const [kind, status] of Object.entries(expected) as [FailureKind, number][]) {
      decryptor.failWith = kind;
      const reply = await decrypt({ delegator: MERCHANT, contract: TOKEN_CONTRACT, handles: [HANDLE_A] });
      assert.equal(reply.status, status, kind);
      assert.equal(reply.body.error, kind);
    }
    decryptor.failWith = undefined;
  });

  void it('answers unknown paths and wrong methods', async () => {
    assert.equal((await fetch(`${base}/v1/other`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${base}/v1/decrypt`, { headers: auth })).status, 405);
    assert.equal((await fetch(`${base}/v1/info`, { method: 'POST', headers: auth })).status, 405);
  });

  void it('logs no amount, handle or secret', () => {
    assert.ok(logLines.length > 0);
    const all = logLines.join('\n');
    for (const secret of ['4000000', HANDLE_A, TOKEN, MERCHANT, NODE]) assert.ok(!all.includes(secret), secret);
    assert.ok(logLines.some((line) => line.startsWith('POST /v1/decrypt 200') && line.endsWith('handles=2')));
    assert.ok(logLines.some((line) => line.startsWith('POST /v1/rpc 200') && line.endsWith('eth_getLogs')));
  });
});
