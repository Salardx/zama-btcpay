import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import type { Hex } from 'viem';

import { DecryptFailure, type DecryptRequest, type Decryptor, type FailureKind } from '../src/decryptor.ts';
import { createHelperServer, MAX_HANDLES } from '../src/server.ts';

const TOKEN = 'a-shared-secret-that-is-long-enough-1234';
const DELEGATE = '0x1111111111111111111111111111111111111111';
const MERCHANT = '0x8eb07abf793505f38adba6302e021aacd4815dbd';
const TOKEN_CONTRACT = '0xbd875fbc6048461f703691793049da082cef9e78';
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

void describe('helper HTTP API', () => {
  const decryptor = new FakeDecryptor();
  const logLines: string[] = [];
  const server = createHelperServer(decryptor, TOKEN, (line) => logLines.push(line));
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
    assert.deepEqual(await response.json(), { delegate: DELEGATE, chainId: 97 });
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
    for (const secret of ['4000000', HANDLE_A, TOKEN, MERCHANT]) assert.ok(!all.includes(secret), secret);
    assert.ok(logLines.some((line) => line.startsWith('POST /v1/decrypt 200') && line.endsWith('handles=2')));
  });
});
