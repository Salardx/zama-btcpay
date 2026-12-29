// The script of nym-tunnel.html: holds one tunnel for the page around it, which removes the frame when the tunnel is of
// no more use.
import { getTunnelState, mixFetch, setupMixTunnel } from '@nymproject/mix-fetch';

import type { FromTunnel, ToTunnel } from '../../../helper/src/nym/messages.ts';
import { serveTunnel } from '../../../helper/src/nym/tunnel.ts';
import { watchRefusals } from './refusals.ts';

window.addEventListener('message', ({ source, origin, ports: [port] }) => {
  if (source !== window.parent || origin !== location.origin || port === undefined) return;
  const tell = (message: FromTunnel): void => {
    if (message.kind === 'ready') void forgetClients().catch(() => undefined);
    port.postMessage(message);
  };
  const receive = serveTunnel({ getTunnelState, mixFetch, setupMixTunnel }, tell);
  port.onmessage = ({ data }) => {
    receive(data as ToTunnel);
  };
  watchRefusals(document, (to) => {
    tell({ kind: 'refused', to });
  });
});

/**
 * Nym's module keeps the keys of each client in a database of its own, and leaves it in the browser. No client is used
 * twice, so all of them may go: the ones of earlier visits at once, and one in use when its page is closed.
 */
async function forgetClients(): Promise<void> {
  for (const { name } of await indexedDB.databases()) {
    if (name?.startsWith('wasm-client-storage-')) indexedDB.deleteDatabase(name);
  }
}
