import assert from 'node:assert/strict';
import { after, beforeEach, describe, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { serveWorker } from '../src/nym/worker-calls.ts';

const NODE = 'https://node.example/';

/** What the page's end was told that the browser refused. */
const refused: string[] = [];
let pageEnd: MessagePort | undefined;
// Both ends run in this process. `self` is the worker, which reaches nobody by itself.
const worker = Object.assign(new EventTarget(), {
  fetch: (input: string, init?: RequestInit): Promise<Response> =>
    Promise.reject(new Error(`the worker asked ${input} itself (${init?.method ?? 'GET'})`)),
  postMessage(_hello: unknown, { transfer: [port] }: { transfer: [MessagePort] }) {
    pageEnd = port;
    serveWorker(port, (to) => refused.push(to));
  },
});
Object.assign(globalThis, { self: worker });
await import('../src/nym/worker-bridge.ts');

/** Messages take a moment from one end to the other. */
async function until(probe: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!probe()) {
    assert.ok(Date.now() < end, 'it never came');
    await sleep(1);
  }
}

/** The requests of the page, and how each one is answered. */
let asked: Request[] = [];
let answer: (request: Request) => Promise<Response>;
mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => {
  const request = new Request(input, init);
  asked.push(request);
  return answer(request);
});
beforeEach(() => {
  asked = [];
});
after(() => {
  mock.restoreAll();
  pageEnd?.close();
});

void describe("the bridge between Zama's worker and the page", () => {
  void it("passes a request to the page's fetch, and the answer back", async () => {
    answer = async (request) => new Response(`${request.method} ${await request.text()}`, { status: 201 });
    const response = await worker.fetch(NODE, { method: 'POST', body: 'a question' });
    assert.deepEqual([response.status, await response.text()], [201, 'POST a question']);
    assert.deepEqual(
      asked.map(({ url }) => url),
      [NODE],
    );
  });

  void it('passes a failure on as fetch reports one', async () => {
    answer = () => Promise.reject(new TypeError('No answer through Nym: it took too long'));
    await assert.rejects(worker.fetch(NODE), { name: 'TypeError', message: 'No answer through Nym: it took too long' });
  });

  void it('has the page give up what the worker gives up, and nothing else', async () => {
    const answers: ((response: Response) => void)[] = [];
    answer = () => new Promise((resolve) => answers.push(resolve));
    const patience = new AbortController();
    const left = worker.fetch(`${NODE}left`, { signal: patience.signal });
    const kept = worker.fetch(`${NODE}kept`);
    await until(() => answers.length === 2);
    patience.abort();
    await assert.rejects(left, { name: 'AbortError' });
    await until(() => asked[0]?.signal.aborted === true);
    assert.equal(asked[1]?.signal.aborted, false);
    answers[1]?.(new Response('here'));
    assert.equal(await (await kept).text(), 'here');
  });

  void it('does not send what was given up before', async () => {
    await assert.rejects(worker.fetch(NODE, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.deepEqual(asked, []);
  });

  void it('tells the page what the browser refused in the worker', async () => {
    worker.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), { blockedURI: NODE }));
    await until(() => refused.length > 0);
    assert.deepEqual(refused, [NODE]);
  });
});
