import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { after, afterEach, before, describe, it } from 'node:test';
import { connect as connectTls } from 'node:tls';

import { guardConnections } from '../src/nym/guard.ts';

void describe('the guard on direct connections', () => {
  const server = createServer((_, res) => res.end('hello'));
  let port = 0;
  let asked: string[] = [];
  let lift: () => void = () => undefined;

  before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  afterEach(() => {
    lift();
    asked = [];
  });

  const guard = () => {
    lift = guardConnections((host, to) => {
      asked.push(`${host}:${to ?? ''}`);
      return host === '127.0.0.1';
    });
  };

  void it('lets through what it allows', async () => {
    guard();
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'hello');
    assert.deepEqual(asked, [`127.0.0.1:${port}`]);
  });

  void it('refuses fetch, sockets, TLS and WebSocket before a name is looked up', async () => {
    guard();
    const refusal = /Refused a direct connection to (localhost|chain\.invalid)/;
    await assert.rejects(fetch('https://chain.invalid/'), (error: unknown) => {
      assert.ok(error instanceof TypeError && error.cause instanceof Error);
      assert.match(error.cause.message, refusal);
      return true;
    });
    for (const open of [
      () => connect(port, 'localhost'),
      () => connect(port),
      () => connect({ host: 'chain.invalid', port: 443 }),
      () => connectTls({ host: 'chain.invalid', port: 443 }),
      () => connectTls(443, 'chain.invalid'),
    ]) {
      const error = await new Promise<Error>((failed) => open().once('error', failed));
      assert.match(error.message, refusal);
    }
    const webSocket = new WebSocket('wss://chain.invalid/');
    await new Promise((failed) => {
      webSocket.onerror = failed;
    });
    assert.equal(asked.length, 7);
  });

  void it('is gone once lifted', async () => {
    guard();
    lift();
    assert.equal((await fetch(`http://localhost:${port}/`)).status, 200);
    assert.deepEqual(asked, []);
  });
});
