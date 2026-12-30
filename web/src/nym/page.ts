import { bscTestnet } from '@zama-fhe/sdk/chains';

import { createNymRoute } from '../../../helper/src/nym/route.ts';
import { RPC_URL } from '../config.ts';
import { takeRoute } from '../route.ts';
import { showNymRoute, type RoutedPage } from '../route-card.ts';
import { tunnelFrame } from './frame.ts';
import { watchRefusals } from './refusals.ts';
import { shippedZamaKey } from './zama-key.ts';
import { bridgedZamaWorker } from './zama-worker.ts';

/**
 * How much one connection may have under way. Every 5 ms Nym's module sends eight packets from its queue and drops the
 * rest (https://github.com/nymtech/nym/issues/7569), so the encrypted amount and its proof (38 KB) would need several
 * rounds of time-outs. 8 KB are six packets: nothing is dropped. Nym's own choice is 64 KB.
 */
const TCP_BUFFER = 8_192;

/** With that, the answer for one amount takes four round trips, five to eight seconds, and a call through the tunnel has 45. */
const AMOUNTS_AT_ONCE = 3;

/**
 * Puts this page on the route through Nym's mixnet, before any other module of the page runs: viem, Zama's SDK and its
 * worker look `fetch` up at each call, so they get the tunnel's. The page's policy (vite.config.ts) lets it connect to
 * its own server alone, so what would go around the tunnel is refused by the browser.
 */
export function goThroughNym(page: RoutedPage): void {
  const { relayerUrl, id } = bscTestnet;
  const route = createNymRoute({
    open: tunnelFrame,
    nodeUrl: RPC_URL,
    relayerUrl,
    tcpBufferSize: TCP_BUFFER,
    ownOrigin: location.origin,
    log: (line) => {
      console.info(line);
    },
    onChange: (status) => {
      showNymRoute(page, status);
    },
    // A customer sees what the page waits for, and may be reading the wallet's question meanwhile.
    limits: { patienceMs: 300_000 },
  });
  globalThis.fetch = route.fetch;
  watchRefusals(document, route.noteRefused);

  let key: ReturnType<typeof shippedZamaKey> | undefined;
  takeRoute({
    name: 'nym',
    // The route waits for a tunnel, and asks again by itself. It has one connection to the node, on which an answer takes
    // most of a second, however many calls it is for. What Zama's worker asks at one moment gets here call by call, some
    // milliseconds apart.
    transport: { timeout: 330_000, retryCount: 0, batch: { batchSize: 50, wait: 10 } },
    amountsAtOnce: AMOUNTS_AT_ONCE,
    async encryption() {
      key ??= shippedZamaKey(relayerUrl, id);
      return {
        fheEncryptionKey: await key,
        offloadWorker: () => bridgedZamaWorker(route.noteRefused),
        // The worker's file is 5 MB.
        offloadTimeouts: { spawn: 60_000 },
      };
    },
  });
}
