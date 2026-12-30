import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { guardConnections } from '../src/nym/guard.ts';
import { tunnelProcess } from '../src/nym/process.ts';
import { createNymRoute, type NymRoute, type RouteLimits } from '../src/nym/route.ts';
import { ECHO } from '../src/nym/tunnel.ts';

const NODE = 'https://node.invalid/rpc';
const RELAYER = 'https://relayer.invalid';
const EXIT = '203.0.113.7';

/** A request as it left the stand-in for Nym, and the tunnel (its process) it came through. */
interface Arrival {
  readonly tunnel: string;
  readonly url: string;
  readonly method: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

type Answer = 'silence' | 'cut' | { readonly status?: number; readonly body: string | Uint8Array };

/** The answers of a chain's node, a relayer and an echo service that work. */
function usual({ url }: Arrival): Answer {
  if (url.startsWith(NODE)) return { body: '{"jsonrpc":"2.0","id":1,"result":"0x61"}' };
  return { body: url.startsWith(RELAYER) ? '{}' : `{"ip":"${EXIT}"}` };
}

void describe('the route through Nym', () => {
  let arrivals: Arrival[] = [];
  let answer: (arrival: Arrival) => Answer | Promise<Answer> = usual;
  const world = createServer((req, res) => void receive(req, res));
  let worldHost = '';
  /** Where the tunnels of the test that runs find the world. */
  let worldPath = '/0';
  let route: NymRoute | undefined;
  /** What this process, the helper's place, connected to by itself. */
  let direct: string[] = [];
  let liftGuard: () => void = () => undefined;

  async function receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await text(req).catch(() => undefined);
    // Cut off with its tunnel, or from a tunnel of the test before.
    if (body === undefined || req.url !== worldPath) {
      res.destroy();
      return;
    }
    const { headers } = req;
    const [url, method, tunnel] = [headers['x-url'], headers['x-method'], headers['x-tunnel']].map(String);
    assert.ok(url !== undefined && method !== undefined && tunnel !== undefined);
    const arrival = { tunnel, url, method, headers, body };
    arrivals.push(arrival);
    const reply = await answer(arrival);
    if (reply === 'silence') return;
    if (reply === 'cut') {
      req.socket.destroy();
      return;
    }
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(reply.body);
  }

  /** Only what was asked for, without the route's own questions. */
  const asked = (url: string) => arrivals.filter((arrival) => arrival.url === url);
  const tunnelsSeen = () => [...new Set(arrivals.map(({ tunnel }) => tunnel))];

  function open(limits: Partial<RouteLimits> = {}): NymRoute {
    const pausesMs = [0, 50];
    route = createNymRoute({
      open: tunnelProcess(new URL('./fixtures/tunnel-without-nym.ts', import.meta.url)),
      nodeUrl: NODE,
      relayerUrl: RELAYER,
      log: () => undefined,
      limits: { standMs: 10_000, patienceMs: 10_000, answerMs: 5_000, pausesMs, busyPausesMs: [0, 0], ...limits },
    });
    return route;
  }

  async function until(condition: () => boolean, what: string): Promise<void> {
    const started = Date.now();
    while (!condition()) {
      assert.ok(Date.now() - started < 10_000, `never came: ${what}`);
      await sleep(20);
    }
  }

  before(async () => {
    world.listen(0, '127.0.0.1');
    await once(world, 'listening');
    worldHost = `127.0.0.1:${(world.address() as AddressInfo).port}`;
    process.env.HELPER_TOKEN = 'a secret of the helper';
  });
  after(() => {
    delete process.env.WORLD_URL;
    delete process.env.HELPER_TOKEN;
    world.closeAllConnections();
    world.close();
  });
  beforeEach(() => {
    worldPath = `/${Number(worldPath.slice(1)) + 1}`;
    process.env.WORLD_URL = `http://${worldHost}${worldPath}`;
    arrivals = [];
    answer = usual;
    direct = [];
    liftGuard = guardConnections((host) => {
      direct.push(host);
      return false;
    });
  });
  afterEach(() => {
    route?.close();
    route = undefined;
    liftGuard();
    delete process.env.WORLD_LEAK;
    assert.deepEqual(direct, [], 'something in this process went around the tunnel');
  });

  void it('carries a request and its answer unchanged, and says where it left the mixnet', async () => {
    const { fetch, status } = open();
    assert.equal(status().state, 'starting');
    answer = (arrival) =>
      arrival.url === `${RELAYER}/v2/job` ? { status: 202, body: Uint8Array.of(0, 255, 10, 13) } : usual(arrival);

    const response = await fetch(`${RELAYER}/v2/job`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: '{"proof":"é"}',
    });

    assert.equal(response.status, 202);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(0, 255, 10, 13));
    const [arrival] = asked(`${RELAYER}/v2/job`);
    assert.equal(arrival?.method, 'POST');
    assert.equal(arrival.body, '{"proof":"é"}');
    assert.equal(arrival.headers['content-type'], 'application/json');
    assert.equal(arrival.headers['x-api-key'], 'k');

    await until(() => status().exit !== null, "the exit's address");
    const { since: _, ...rest } = status();
    assert.deepEqual(rest, {
      name: 'nym',
      state: 'ready',
      exit: EXIT,
      tunnels: 1,
      answered: 1,
      unanswered: 0,
      connections: [worldHost],
      refused: [],
      lastProblem: null,
    });
  });

  void it('asks again where a tunnel ends when the echo service does not say', async () => {
    const { status } = open();
    answer = (arrival) =>
      arrival.url === ECHO && asked(ECHO).length < 3 ? { status: 503, body: 'busy' } : usual(arrival);
    await until(() => status().exit !== null, "the exit's address");
    assert.equal(status().exit, EXIT);
    assert.equal(asked(ECHO).length, 3);
  });

  void it("gives the tunnel's process none of the helper's settings", async () => {
    await open().fetch(NODE);
    assert.ok(arrivals.length > 0);
    for (const { headers } of arrivals) assert.equal(headers['x-secrets'], '');
  });

  void it('passes an HTTP error on as the answer it is', async () => {
    const job = `${RELAYER}/v2/job`;
    answer = (arrival) => (arrival.url === job ? { status: 429, body: 'slow down' } : usual(arrival));
    const { fetch, status } = open();
    const response = await fetch(job);
    assert.equal(response.status, 429);
    assert.equal(await response.text(), 'slow down');
    assert.equal(asked(job).length, 1);
    assert.equal(status().tunnels, 1);
  });

  void it('asks a node again when it is busy, and passes on what it says in the end', async () => {
    const { fetch, status } = open();
    await fetch(NODE);
    const question = { method: 'POST', body: 'question' };
    // The chain's node, and the one that keeps every block.
    for (const node of [NODE, 'https://blocks.invalid/']) {
      const questions = () => asked(node).filter(({ body }) => body === 'question').length;
      const isQuestion = (arrival: Arrival) => arrival.url === node && arrival.body === 'question';
      answer = (arrival) => (isQuestion(arrival) && questions() < 3 ? { status: 503, body: 'busy' } : usual(arrival));
      assert.equal((await fetch(node, question)).status, 200);
      assert.equal(questions(), 3);

      answer = (arrival) => (isQuestion(arrival) ? { status: 429, body: 'slow down' } : usual(arrival));
      const response = await fetch(node, question);
      assert.deepEqual([response.status, await response.text()], [429, 'slow down']);
      assert.equal(questions(), 6);
    }
    assert.equal(status().tunnels, 1);
  });

  void it('asks a second time when the other side had closed the connection', async () => {
    answer = (arrival) =>
      arrival.url === `${NODE}?closed` && asked(`${NODE}?closed`).length === 1 ? 'cut' : usual(arrival);
    const { fetch, status } = open();
    assert.equal((await fetch(`${NODE}?closed`)).status, 200);
    assert.equal(asked(`${NODE}?closed`).length, 2);
    assert.equal(status().tunnels, 1);
  });

  void it('asks one host one question at a time, and another host meanwhile', async () => {
    const { fetch } = open();
    await fetch(NODE);
    let underWay = 0;
    let most = 0;
    answer = async (arrival) => {
      if (!arrival.url.startsWith(`${NODE}?`)) return usual(arrival);
      most = Math.max(most, ++underWay);
      await sleep(100);
      underWay -= 1;
      return usual(arrival);
    };
    const [job, ...questions] = [`${RELAYER}/v2/job`, `${NODE}?1`, `${NODE}?2`, `${NODE}?3`];
    assert.deepEqual(await answeredInTurn([...questions, job], fetch), [job, ...questions]);
    assert.equal(most, 1);
  });

  void it('lets the next question go when one takes too long', async () => {
    const { fetch } = open({ aloneMs: 100 });
    answer = async (arrival) => {
      if (arrival.url === `${NODE}?slow`) await sleep(400);
      return usual(arrival);
    };
    const urls = [`${NODE}?slow`, `${NODE}?next`];
    assert.deepEqual(await answeredInTurn(urls, fetch), urls.toReversed());
  });

  void it('gives a host longer until it has answered once, and not without end', async () => {
    answer = async (arrival) => {
      if (arrival.url.endsWith('/slow')) await sleep(400);
      return usual(arrival);
    };
    const urls = [`${RELAYER}/slow`, `${RELAYER}/next`];
    const { fetch } = open({ aloneMs: 100 });
    assert.deepEqual(await answeredInTurn(urls, fetch), urls);
    assert.deepEqual(await answeredInTurn(urls, fetch), urls.toReversed());
    route?.close();
    assert.deepEqual(await answeredInTurn(urls, open({ aloneMs: 10, newHostMs: 100 }).fetch), urls.toReversed());
  });

  void it('does not send what nobody waits for any more', async () => {
    const { fetch, status } = open();
    await fetch(NODE);
    answer = async (arrival) => {
      if (arrival.url === `${NODE}?slow`) await sleep(300);
      return usual(arrival);
    };
    const slow = fetch(`${NODE}?slow`);
    await assert.rejects(fetch(`${NODE}?left`, { signal: AbortSignal.timeout(50) }), { name: 'TimeoutError' });
    const last = fetch(`${NODE}?last`);
    assert.deepEqual([(await slow).status, (await last).status], [200, 200]);
    assert.deepEqual([asked(`${NODE}?left`).length, asked(`${NODE}?last`).length], [0, 1]);
    assert.equal(status().unanswered, 0);
  });

  void it('ends an old tunnel although somebody had left while waiting for it', async () => {
    const { fetch, status } = open({ maxAgeMs: 400 });
    await fetch(NODE);
    const [first] = tunnelsSeen();
    answer = async (arrival) => {
      if (arrival.url === `${NODE}?slow`) await sleep(200);
      return usual(arrival);
    };
    const slow = fetch(`${NODE}?slow`);
    await assert.rejects(fetch(`${NODE}?left`, { signal: AbortSignal.timeout(50) }), { name: 'TimeoutError' });
    assert.equal((await slow).status, 200);
    await until(() => status().tunnels > 1, 'a second tunnel');
    await until(() => !isRunning(Number(first)), "the end of the first tunnel's process");
  });

  void it('keeps a tunnel that has answered in time', async () => {
    const { fetch, status } = open({ answerMs: 400 });
    await fetch(NODE);
    await sleep(700);
    assert.equal(status().tunnels, 1);
    assert.equal((await fetch(`${NODE}?later`)).status, 200);
  });

  void it('starts another tunnel when nothing comes back through the first', async () => {
    answer = (arrival) => (arrival.tunnel === tunnelsSeen()[0] ? 'silence' : usual(arrival));
    const { fetch, status } = open();
    assert.equal((await fetch(`${NODE}?q`)).status, 200);
    assert.equal(asked(`${NODE}?q`).length, 1);
    assert.equal(status().tunnels, 2);
    assert.match(status().lastProblem ?? '', /node does not answer through it/);
  });

  void it("starts another tunnel when the chain's node refuses the exit of the first", async () => {
    answer = (arrival) =>
      arrival.tunnel === tunnelsSeen()[0] ? { status: 403, body: 'not from there' } : usual(arrival);
    const { fetch, status } = open();
    assert.equal((await fetch(NODE)).status, 200);
    assert.equal(status().tunnels, 2);
    assert.match(status().lastProblem ?? '', /node refuses its exit \(HTTP 403\)/);
  });

  void it('leaves an exit that the node keeps refusing, and not one that it refuses for a moment', async () => {
    const { fetch, status } = open();
    await fetch(NODE);
    const [first] = tunnelsSeen();
    const refusing = (arrival: Arrival): Answer =>
      arrival.tunnel === first && arrival.url === NODE ? { status: 429, body: 'slow down' } : usual(arrival);
    answer = refusing;
    assert.equal((await fetch(NODE)).status, 429);
    await sleep(200);
    answer = usual;
    await sleep(700);
    assert.equal(status().tunnels, 1);

    answer = refusing;
    assert.equal((await fetch(NODE)).status, 429);
    await until(() => status().tunnels > 1, 'a tunnel with another exit');
    assert.equal((await fetch(NODE)).status, 200);
    assert.match(status().lastProblem ?? '', /node refuses its exit \(HTTP 429\)/);
  });

  void it('replaces a tunnel that dies under a request, which the next one answers', async () => {
    const { fetch, status } = open();
    assert.equal((await fetch(`${NODE}?1`)).status, 200);
    const [first] = tunnelsSeen();
    answer = (arrival) => (arrival.tunnel === first ? 'silence' : usual(arrival));
    // The third waits for its turn behind the second.
    const answers = await Promise.all([fetch(`${NODE}?2`), fetch(`${NODE}?3`)]);
    assert.deepEqual(
      answers.map((response) => response.status),
      [200, 200],
    );
    for (const question of ['2', '3']) assert.notEqual(asked(`${NODE}?${question}`).at(-1)?.tunnel, first);
    assert.equal(status().tunnels, 2);
    assert.equal(status().unanswered, 0);
  });

  void it('fails a request when no tunnel comes to stand, and sends it no other way', async () => {
    answer = () => 'silence';
    const { fetch, status } = open({ patienceMs: 1_500 });
    await assert.rejects(fetch(`${NODE}?q`), /No answer through Nym: no tunnel stands/);
    assert.equal(asked(`${NODE}?q`).length, 0);
    assert.equal(status().state, 'starting');
    assert.equal(status().unanswered, 1);
  });

  void it('stops at once when the caller gives up', async () => {
    answer = (arrival) => (arrival.url === `${NODE}?q` ? 'silence' : usual(arrival));
    const { fetch, status } = open();
    await assert.rejects(fetch(`${NODE}?q`, { signal: AbortSignal.timeout(50) }), { name: 'TimeoutError' });
    assert.equal(status().unanswered, 0);
  });

  void it('changes the tunnel before it is too old, and lets the old one finish', async () => {
    const { fetch, status } = open({ maxAgeMs: 1_000 });
    await fetch(NODE);
    const [first] = tunnelsSeen();
    // Under way until the next tunnel is there.
    answer = async (arrival) => {
      if (arrival.url === `${NODE}?slow`) await until(() => tunnelsSeen().length > 1, 'a second tunnel');
      return usual(arrival);
    };
    const slow = await Promise.all(Array.from({ length: 5 }, () => fetch(`${NODE}?slow`)));
    assert.deepEqual(
      slow.map((response) => response.status),
      [200, 200, 200, 200, 200],
    );
    assert.deepEqual([...new Set(asked(`${NODE}?slow`).map(({ tunnel }) => tunnel))], [first]);
    await until(() => !isRunning(Number(first)), "the end of the first tunnel's process");
    await fetch(`${NODE}?next`);
    assert.notEqual(asked(`${NODE}?next`)[0]?.tunnel, first);
    assert.equal(status().unanswered, 0);
  });

  void it('names what each of its tunnels connected to, also those that are gone', async () => {
    const { fetch, status } = open({ maxAgeMs: 200 });
    await fetch(NODE);
    const [first] = tunnelsSeen();
    // The same world, by another name for the tunnels to come.
    const otherName = worldHost.replace('127.0.0.1', 'localhost');
    process.env.WORLD_URL = `http://${otherName}${worldPath}`;
    await until(() => !isRunning(Number(first)), "the end of the first tunnel's process");
    await until(() => status().connections.length > 1, 'a tunnel that connects to the other name');
    assert.deepEqual(status().connections, [worldHost, otherName]);
  });

  void it('asks through a quiet tunnel, so that the exit keeps it', async () => {
    const { fetch, status } = open();
    await fetch(NODE);
    const before = asked(NODE).length;
    await sleep(1_500);
    assert.ok(asked(NODE).length - before >= 2, `${asked(NODE).length - before} questions`);
    assert.equal(status().tunnels, 1);
  });

  void it("refuses a connection around the tunnel in the tunnel's process, and reports it", async () => {
    process.env.WORLD_LEAK = 'https://node.invalid/direct';
    const { fetch, status } = open();
    assert.equal((await fetch(NODE)).status, 200);
    assert.deepEqual(status().refused, ['node.invalid:443']);
    assert.deepEqual(status().connections, [worldHost]);
    // A host that only a call names belongs in the mixnet as much as the ones known from the start.
    assert.equal((await fetch('https://other.invalid/?around')).status, 200);
    assert.deepEqual(status().refused, ['node.invalid:443', 'other.invalid:443']);
    assert.deepEqual(status().connections, [worldHost]);
  });

  void it('sends nothing that the exit could read', async () => {
    await assert.rejects(open().fetch('http://node.invalid/'), /Only https/);
  });

  void it('ends the process of its tunnel when it closes', async () => {
    const opened = open();
    await opened.fetch(NODE);
    const [pid] = tunnelsSeen();
    assert.ok(isRunning(Number(pid)));
    opened.close();
    await until(() => !isRunning(Number(pid)), "the end of the tunnel's process");
  });
});

/** Asks for all of them at once, and returns them in the order in which the answers came. */
async function answeredInTurn(urls: readonly string[], fetch: NymRoute['fetch']): Promise<string[]> {
  const answered: string[] = [];
  await Promise.all(urls.map((url) => fetch(url).then(() => answered.push(url))));
  return answered;
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
