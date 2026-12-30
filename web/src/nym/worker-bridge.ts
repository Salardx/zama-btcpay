// Runs in Zama's encryption worker before Zama's own script: from then on the worker's fetch hands each request to the
// page (worker-calls.ts), whose fetch goes through the tunnel. The worker itself could not reach anyone: it starts from
// a blob: URL, so the page's policy binds it.
import { watchRefusals } from './refusals.ts';
import {
  HELLO,
  type WorkerAnswer,
  type WorkerCall,
  type WorkerLeaving,
  type WorkerRefusal,
} from './zama-worker-messages.ts';

/** The Response constructor refuses a body with these. */
const NO_BODY = new Set([204, 205, 304]);

const directFetch = self.fetch.bind(self);
const { port1: page, port2: forThePage } = new MessageChannel();
const waiting = new Map<number, PromiseWithResolvers<Response>>();
let nextId = 1;

page.onmessage = ({ data }) => {
  const answer = data as WorkerAnswer;
  const call = waiting.get(answer.id);
  waiting.delete(answer.id);
  if (answer.error !== undefined) call?.reject(new TypeError(answer.error));
  else call?.resolve(new Response(NO_BODY.has(answer.status) ? null : answer.body, answer));
};
self.postMessage(HELLO, { transfer: [forThePage] });
watchRefusals(self, (refused) => {
  page.postMessage({ refused } satisfies WorkerRefusal);
});

self.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { url, method, headers, signal } = request;
  // WebAssembly comes from data: URLs.
  if (!url.startsWith('http')) return directFetch(request);
  const body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
  signal.throwIfAborted();
  const id = nextId++;
  const answer = Promise.withResolvers<Response>();
  waiting.set(id, answer);
  const call: WorkerCall = { id, url, method, headers: [...headers], body };
  page.postMessage(call, body === undefined ? [] : [body]);
  // Zama's SDK gives up on a node after ten seconds and asks again. What it gave up must not stand in the new one's way.
  signal.addEventListener('abort', () => {
    if (!waiting.delete(id)) return;
    page.postMessage({ left: id } satisfies WorkerLeaving);
    answer.reject(signal.reason);
  });
  return answer.promise;
};
