import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ConfigError, readConfig } from '../src/config.ts';

const KEY = `0x${'11'.repeat(32)}`;
const TOKEN = 'x'.repeat(32);

void describe('readConfig', () => {
  void it('fills in the defaults', () => {
    assert.deepEqual(readConfig({ HELPER_DELEGATE_KEY: KEY, HELPER_TOKEN: TOKEN }), {
      delegateKey: KEY,
      token: TOKEN,
      host: '127.0.0.1',
      port: 8790,
      rpcUrl: 'https://bsc-testnet.bnbchain.org',
      blocksUrl: 'https://bsc-testnet.bnbchain.org',
      route: 'direct',
    });
  });

  void it('treats empty variables as unset', () => {
    const config = readConfig({ HELPER_DELEGATE_KEY: KEY, HELPER_TOKEN: TOKEN, HELPER_HOST: ' ', HELPER_PORT: '' });
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 8790);
  });

  void it('takes the host, port and RPC URL', () => {
    const config = readConfig({
      HELPER_DELEGATE_KEY: KEY,
      HELPER_TOKEN: TOKEN,
      HELPER_HOST: '0.0.0.0',
      HELPER_PORT: '9000',
      HELPER_RPC_URL: 'https://bsc-testnet.example',
    });
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.port, 9000);
    assert.equal(config.rpcUrl, 'https://bsc-testnet.example');
  });

  void it('takes the route through Nym, with a node that is reached over https', () => {
    const env = { HELPER_DELEGATE_KEY: KEY, HELPER_TOKEN: TOKEN, HELPER_ROUTE: 'nym' };
    assert.equal(readConfig(env).route, 'nym');
    // The plugin reads its payment logs from this node, by way of the helper; the default of the direct route has none.
    assert.equal(readConfig(env).rpcUrl, 'https://bsc-testnet-rpc.publicnode.com');
    // Which has every block, though; and a node that was named is the only one asked.
    assert.equal(readConfig(env).blocksUrl, 'https://bsc-testnet.bnbchain.org');
    const { rpcUrl, blocksUrl } = readConfig({ ...env, HELPER_RPC_URL: 'https://node.example' });
    assert.deepEqual([rpcUrl, blocksUrl], ['https://node.example', 'https://node.example']);
    assert.throws(() => readConfig({ ...env, HELPER_RPC_URL: 'http://node.example' }), /https with HELPER_ROUTE=nym/);
    assert.throws(() => readConfig({ ...env, HELPER_ROUTE: 'tor' }), /HELPER_ROUTE must be "direct" or "nym"/);
  });

  void it('reports every problem at once, without echoing the key', () => {
    const badKey = `0x${'zz'.repeat(32)}`;
    assert.throws(
      () =>
        readConfig({
          HELPER_DELEGATE_KEY: badKey,
          HELPER_TOKEN: 'short',
          HELPER_PORT: '70000',
          HELPER_RPC_URL: 'ftp://x',
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /HELPER_DELEGATE_KEY/);
        assert.match(error.message, /HELPER_TOKEN/);
        assert.match(error.message, /HELPER_PORT/);
        assert.match(error.message, /HELPER_RPC_URL/);
        assert.ok(!error.message.includes(badKey));
        return true;
      },
    );
  });
});
