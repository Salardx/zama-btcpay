import zamaWorkerUrl from '@zama-fhe/sdk/encrypt.worker.js?worker&url';

import bridgeUrl from './worker-bridge.ts?worker&url';
import { serveWorker } from './worker-calls.ts';
import { HELLO } from './zama-worker-messages.ts';

/**
 * Zama's encryption worker, whose requests this page does for it. It starts from a blob: URL that loads the bridge and
 * then Zama's script: a worker from a file would come with the file's own policy, and none on a plain web server.
 * `import()` rather than `import`: browsers hold a worker's static imports to worker-src, which lets in blob: alone.
 */
export function bridgedZamaWorker(noteRefused: (to: string) => void): Worker {
  const [bridge, zama] = [bridgeUrl, zamaWorkerUrl].map((url) => JSON.stringify(new URL(url, document.baseURI).href));
  // Thrown outside the promise, a failure becomes the worker's error event, and the SDK encrypts in the page instead.
  const start = `import(${bridge}).then(() => import(${zama})).catch((error) => setTimeout(() => { throw error; }));`;
  const worker = new Worker(URL.createObjectURL(new Blob([start], { type: 'text/javascript' })), {
    type: 'module',
    name: 'zama-encryption',
  });
  worker.addEventListener('message', (event) => {
    const [port] = event.ports;
    if (event.data !== HELLO || port === undefined) return;
    // The SDK listens on the same channel.
    event.stopImmediatePropagation();
    serveWorker(port, noteRefused);
  });
  return worker;
}
