// A tunnel's process with a stand-in for Nym: every call goes to one local server, the test's "outside world", which
// learns which tunnel it came through.
import { serveTunnelProcess } from '../../src/nym/process.ts';

const { WORLD_URL = '', WORLD_LEAK } = process.env;

serveTunnelProcess(
  {
    async setupMixTunnel() {
      // Something in the process that would talk to the chain's node around the tunnel.
      if (WORLD_LEAK !== undefined) await fetch(WORLD_LEAK).catch(() => undefined);
    },
    getTunnelState: () => Promise.resolve({ state: 'ready' }),
    async mixFetch(url, { method = 'GET', headers, body, signal }) {
      // Something that would answer a call from around the tunnel.
      if (url.endsWith('?around')) await fetch(url).catch(() => undefined);
      const secrets = Object.keys(process.env).filter((name) => name.startsWith('HELPER_'));
      return fetch(WORLD_URL, {
        method: 'POST',
        headers: {
          ...(headers as Record<string, string>),
          'x-url': url,
          'x-method': method,
          'x-tunnel': String(process.pid),
          'x-secrets': secrets.join(),
        },
        body: body ?? '',
        signal: signal ?? null,
      });
    },
  },
  { setupMs: 2_000, firstMs: 1_000, callMs: 600, slowMs: 200, checkMs: 300, quietMs: 500 },
);
