import type { Call, FromTunnel, ToTunnel } from './messages.ts';

export interface NymStatus {
  readonly name: 'nym';
  /** `starting` while no tunnel stands: requests wait for the next one, and none goes another way. */
  readonly state: 'starting' | 'ready';
  readonly since: string;
  /** The address that the chain's node and the relayer see, as an echo service told it: Nym's exit. */
  readonly exit: string | null;
  /** How many tunnels were started: one more for each dead exit and each planned change. */
  readonly tunnels: number;
  readonly answered: number;
  readonly unanswered: number;
  /** What the tunnels' processes connected to by themselves, also those that are gone: Nym's directory and gateways. */
  readonly connections: readonly string[];
  /** Direct connections that something tried and that were refused. Anything here is a bug worth a report. */
  readonly refused: readonly string[];
  /** Why the last tunnel ended or did not come up. */
  readonly lastProblem: string | null;
}

export interface NymRoute {
  /** `fetch` through the tunnel. An answer, or an error: there is no other way out. */
  readonly fetch: typeof globalThis.fetch;
  readonly status: () => NymStatus;
  /** Notes a direct connection that was refused outside the tunnel's place. */
  readonly noteRefused: (to: string) => void;
  readonly close: () => void;
}

/** Where one tunnel lives: a process next to the helper, a frame in the pay page. */
interface TunnelPlace {
  send(message: ToTunnel): void;
  /** Ends it at once, with all that it holds; `ended` follows. */
  close(): void;
}

/** Opens a place. `said` gets its messages; `ended` its end, whoever brought it about. */
export type OpenPlace = (on: { said(message: FromTunnel): void; ended(reason: string): void }) => TunnelPlace;

export interface RouteLimits {
  /** For a tunnel to stand, its first answer included, before its place is closed. */
  readonly standMs: number;
  /** How long a request may take in all, the wait for a tunnel and a second try included. */
  readonly patienceMs: number;
  /** For an answer from the tunnel's place, which has a shorter limit of its own. */
  readonly answerMs: number;
  /** How long a call has its host to itself; after that the next one goes there as well. */
  readonly aloneMs: number;
  /** The same for a host that has not answered yet: its name has to be looked up, and a connection opened. */
  readonly newHostMs: number;
  /** A tunnel is replaced at this age: Nym's Node client stops after about nine hours (nymtech/nym#7557). */
  readonly maxAgeMs: number;
  /** The pause before the next try, after one, two… tunnels in a row that did not come to stand. */
  readonly pausesMs: readonly number[];
  /** The pauses before a node, of the chain or another, is asked again when it says that it is busy. */
  readonly busyPausesMs: readonly number[];
}

const LIMITS: RouteLimits = {
  standMs: 150_000,
  patienceMs: 120_000,
  answerMs: 60_000,
  aloneMs: 2_500,
  newHostMs: 10_000,
  maxAgeMs: 6 * 3_600_000,
  pausesMs: [0, 0, 5_000, 15_000, 60_000],
  busyPausesMs: [500, 1_000, 2_000, 4_000],
};

export interface NymRouteOptions {
  readonly open: OpenPlace;
  /** The chain's node: the first question through a new tunnel goes there. */
  readonly nodeUrl: string;
  readonly relayerUrl?: string | undefined;
  /** How many bytes a connection may have under way; Nym's own choice when absent. */
  readonly tcpBufferSize?: number;
  /** The one origin that `fetch` reaches without the tunnel: the server that a page came from. */
  readonly ownOrigin?: string;
  readonly log: (line: string) => void;
  /** Told whenever the status says something new. */
  readonly onChange?: (status: NymStatus) => void;
  readonly limits?: Partial<RouteLimits>;
}

/**
 * Keeps one tunnel through Nym's mixnet standing and sends requests through it. A tunnel that dies is replaced at once,
 * and an old one before it can: its successor takes over while the old one finishes its calls. The helper and the pay
 * page share this; what differs is the place that holds a tunnel.
 */
export function createNymRoute(options: NymRouteOptions): NymRoute {
  const { open, relayerUrl, tcpBufferSize, ownOrigin, log } = options;
  const nodeUrl = new URL(options.nodeUrl).href;
  const relayer = relayerUrl === undefined ? undefined : new URL(relayerUrl).origin;
  const limits = { ...LIMITS, ...options.limits };
  const directFetch = globalThis.fetch.bind(globalThis);

  let current: Tunnel | undefined;
  let coming: Tunnel | undefined;
  /** For whoever needs a tunnel while none stands. */
  let standing = awaited<Tunnel>();
  let since = new Date();
  let failedStarts = 0;
  let nextStart: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let lastProblem: string | null = null;
  let tunnels = 0;
  let answered = 0;
  let unanswered = 0;
  const connections = new Set<string>();
  const refused = new Set<string>();

  const status = (): NymStatus => ({
    name: 'nym',
    state: current === undefined ? 'starting' : 'ready',
    since: since.toISOString(),
    exit: current?.exit ?? null,
    tunnels,
    answered,
    unanswered,
    connections: [...connections],
    refused: [...refused],
    lastProblem,
  });
  const changed = (): void => options.onChange?.(status());

  function noteRefused(to: string): void {
    refused.add(to);
    changed();
  }

  function startIn(delayMs: number): void {
    clearTimeout(nextStart);
    nextStart = setTimeout(start, delayMs);
  }

  function start(): void {
    if (closed || coming !== undefined) return;
    const startedAt = performance.now();
    const tunnel = new Tunnel(open, { kind: 'start', nodeUrl, relayerUrl, tcpBufferSize }, limits, {
      ready() {
        const before = current;
        current = tunnel;
        coming = undefined;
        failedStarts = 0;
        since = new Date();
        standing.resolve(tunnel);
        standing = awaited();
        log(`Nym: a tunnel stands after ${Math.round((performance.now() - startedAt) / 1000)} s.`);
        before?.retire();
        startIn(limits.maxAgeMs);
        changed();
      },
      exit() {
        if (tunnel === current) changed();
      },
      connected(to) {
        connections.add(to);
      },
      refused: noteRefused,
      ended(reason) {
        if (tunnel === current) {
          current = undefined;
          since = new Date();
          startIn(0);
        } else if (tunnel === coming) {
          coming = undefined;
          startIn(limits.pausesMs[Math.min(failedStarts++, limits.pausesMs.length - 1)] ?? 0);
        } else {
          return; // It had been replaced.
        }
        if (closed) return;
        lastProblem = reason;
        log(`Nym: a tunnel ended: ${reason}.`);
        changed();
      },
    });
    coming = tunnel;
    tunnels += 1;
    changed();
  }

  const routedFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { protocol, origin } = new URL(request.url);
    if (protocol === 'data:' || protocol === 'blob:' || origin === ownOrigin) return directFetch(request);
    // The exit reads whatever is not encrypted to the other side.
    if (protocol !== 'https:') throw new TypeError(`Only https goes through Nym, not ${protocol}`);
    const { url, method, headers } = request;
    const body = method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(await request.arrayBuffer());
    const call: Call = { url, method, headers: Object.fromEntries(headers), body };

    // By way of `request` to the last line: in Node its signal hears of the caller's abort only as long as it exists.
    const patience = AbortSignal.any([request.signal, AbortSignal.timeout(limits.patienceMs)]);
    let response = await ask(call, patience, request.signal);
    // A public node counts the calls of an address, and others use Nym's exit as well. The relayer's refusals are for
    // Zama's SDK to judge.
    for (const pause of origin === relayer ? [] : limits.busyPausesMs) {
      if (response.status !== 429 && response.status < 500) break;
      await orAborted(new Promise((resolve) => setTimeout(resolve, pause)), patience).catch(() => undefined);
      if (patience.aborted) break;
      response = await ask(call, patience, request.signal);
    }
    request.signal.throwIfAborted();
    return response;
  };

  /** Sends one request through the tunnel that stands, or through the next. `patience` includes the caller's `signal`. */
  async function ask(call: Call, patience: AbortSignal, signal: AbortSignal): Promise<Response> {
    const isOver = () => patience.aborted;
    let problem: unknown = new Error('no tunnel stands');
    // Twice, since a connection that the other side has closed fails the first request sent on it; a tunnel that ended
    // under the request does not count. All that goes this way can go again: questions, and a wallet's signed
    // transactions, which count once.
    for (let failures = 0; failures < 2 && !isOver();) {
      try {
        const tunnel = current ?? (await orAborted(standing.promise, patience));
        problem = new Error('it took too long');
        const response = await orAborted(tunnel.call(call, patience), patience);
        answered += 1;
        return response;
      } catch (error) {
        if (isOver()) break;
        problem = error;
        if (!(error instanceof TunnelEnded)) failures += 1;
      }
    }
    signal.throwIfAborted();
    unanswered += 1;
    const reason = problem instanceof Error ? problem.message : String(problem);
    throw new TypeError(`No answer through Nym: ${reason}`, { cause: problem });
  }

  start();
  return {
    fetch: routedFetch,
    status,
    noteRefused,
    close() {
      closed = true;
      clearTimeout(nextStart);
      standing.reject(new Error('the route is closed'));
      current?.end('the route is closed');
      coming?.end('the route is closed');
    },
  };
}

interface TunnelEvents {
  ready(): void;
  exit(): void;
  connected(to: string): void;
  refused(to: string): void;
  ended(reason: string): void;
}

type Start = Extract<ToTunnel, { kind: 'start' }>;

class TunnelEnded extends Error {}

/** One tunnel in its place, from its start to its end. */
class Tunnel {
  /** The exit's address, once the echo service has told it. */
  exit: string | undefined;
  readonly #place: TunnelPlace;
  readonly #limits: RouteLimits;
  readonly #waiting = new Map<number, PromiseWithResolvers<Response>>();
  /** By host: when the next call may go there. */
  readonly #turns = new Map<string, Promise<void>>();
  /** The hosts that have answered. A tunnel stands once the chain's node has. */
  readonly #known: Set<string>;
  #nextId = 1;
  #retired = false;
  #reason: string | undefined;

  constructor(open: OpenPlace, start: Start, limits: RouteLimits, on: TunnelEvents) {
    this.#limits = limits;
    this.#known = new Set([new URL(start.nodeUrl).host]);
    const slow = setTimeout(() => {
      this.end(`it did not stand within ${limits.standMs / 1000} s`);
    }, limits.standMs);

    const said = (message: FromTunnel): void => {
      switch (message.kind) {
        case 'ready':
          clearTimeout(slow);
          on.ready();
          break;
        case 'exit':
          this.exit = message.address;
          on.exit();
          break;
        case 'connection':
          on.connected(message.to);
          break;
        case 'refused':
          on.refused(message.to);
          break;
        case 'leaving':
          this.end(message.reason);
          break;
        case 'answer':
          this.#settle(message.id, (call) => {
            const { status, statusText } = message;
            const body = NO_BODY.has(status) ? null : message.body;
            call.resolve(new Response(body, { status, statusText, headers: [...message.headers] }));
          });
          break;
        case 'failure':
          this.#settle(message.id, (call) => {
            call.reject(new Error(message.reason));
          });
          break;
      }
    };
    let isOpen = true;
    const ended = (reason: string): void => {
      if (!isOpen) return;
      isOpen = false;
      clearTimeout(slow);
      this.#reason ??= reason;
      for (const id of [...this.#waiting.keys()]) {
        this.#settle(id, (call) => {
          call.reject(new TunnelEnded(`the tunnel ended: ${this.#reason ?? reason}`));
        });
      }
      on.ended(this.#reason);
    };
    this.#place = open({ said, ended });
    this.#place.send(start);
  }

  /**
   * Sends `call` once the one before it to the same host is answered, or late. Nym's module keeps one idle connection for
   * each host. For whoever finds it in use it opens another, one at a time and in some 2.5 s; most answers come sooner.
   */
  call(call: Call, patience: AbortSignal): Promise<Response> {
    const id = this.#nextId++;
    const answer = Promise.withResolvers<Response>();
    this.#waiting.set(id, answer);
    const { host } = new URL(call.url);
    const turn = this.#turns.get(host) ?? Promise.resolve();
    this.#turns.set(
      host,
      turn.then(() => this.#send(id, host, call, patience)),
    );
    return answer.promise;
  }

  /** Sends a call whose turn has come, if it is still wanted. Resolves when the next one to its host may go. */
  #send(id: number, host: string, call: Call, patience: AbortSignal): Promise<void> {
    const answer = this.#waiting.get(id);
    if (answer === undefined) return Promise.resolve(); // The tunnel has ended.
    if (patience.aborted) {
      this.#settle(id, ({ reject }) => {
        reject(new Error('nobody waits for it any more'));
      });
      return Promise.resolve();
    }
    return new Promise((next) => {
      const late = setTimeout(next, this.#known.has(host) ? this.#limits.aloneMs : this.#limits.newHostMs);
      const hung = setTimeout(() => {
        this.end('it no longer reacts');
      }, this.#limits.answerMs);
      const done = () => {
        clearTimeout(late);
        clearTimeout(hung);
        next();
      };
      answer.promise.then(() => {
        this.#known.add(host);
        done();
      }, done);
      this.#place.send({ kind: 'call', id, call });
    });
  }

  /** Lets the calls under way finish, then ends the tunnel. */
  retire(): void {
    this.#retired = true;
    if (this.#waiting.size === 0) this.end('it was replaced');
  }

  end(reason: string): void {
    this.#reason ??= reason;
    this.#place.close();
  }

  #settle(id: number, settle: (call: PromiseWithResolvers<Response>) => void): void {
    const call = this.#waiting.get(id);
    if (call === undefined) return;
    this.#waiting.delete(id);
    settle(call);
    if (this.#retired && this.#waiting.size === 0) this.end('it was replaced');
  }
}

/** The Response constructor refuses a body with these. */
const NO_BODY = new Set([204, 205, 304]);

/** A promise that may fail without anyone waiting for it. */
function awaited<T>(): PromiseWithResolvers<T> {
  const later = Promise.withResolvers<T>();
  later.promise.catch(() => undefined);
  return later;
}

/** `work`, unless `signal` aborts first. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}
