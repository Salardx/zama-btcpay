import type { Call, FromTunnel, ToTunnel } from './messages.ts';

/** What a tunnel needs of `@nymproject/mix-fetch`; the tests bring a stand-in. */
export interface MixnetClient {
  setupMixTunnel(options: { clientId: string; forceTls: boolean; tcpBufferSize?: number }): Promise<void>;
  getTunnelState(): Promise<{ state: string }>;
  mixFetch(url: string, init: RequestInit): Promise<Response>;
}

export interface TunnelLimits {
  readonly setupMs: number;
  /** For the first answer through a new tunnel, which includes the first name lookup and the first connection. */
  readonly firstMs: number;
  /** For one call: Nym's module sets no limit of its own. */
  readonly callMs: number;
  /** A call without an answer for this long has the tunnel checked. */
  readonly slowMs: number;
  /** For the question whether the tunnel still answers. */
  readonly checkMs: number;
  /** An exit forgets a tunnel that sends nothing for a minute (nymtech/nym#7558): a quiet one is asked this often. */
  readonly quietMs: number;
}

const LIMITS: TunnelLimits = {
  setupMs: 90_000,
  firstMs: 40_000,
  callMs: 45_000,
  slowMs: 10_000,
  checkMs: 20_000,
  quietMs: 35_000,
};

/** Answers with the address it was asked from: Nym's exit. */
export const ECHO = 'https://api.ipify.org/?format=json';

/** What a server says to an address that it does not serve, or that has asked too much. Others use Nym's exit as well. */
const REFUSALS = new Set([403, 429]);

/**
 * Brings one tunnel up and does calls through it, told by the messages that the returned function takes. Nym's module
 * makes one tunnel per process or page, and some exits give no answer. So each tunnel has a place of its own, a process
 * next to the helper or a frame in the pay page, and a tunnel of no use says that it leaves: its place is closed, and
 * another one opened.
 */
export function serveTunnel(
  nym: MixnetClient,
  tell: (message: FromTunnel) => void,
  limits: TunnelLimits = LIMITS,
): (message: ToTunnel) => void {
  let lastAnswer = Date.now();
  let node = '';
  /** Since when the chain's node has refused the exit's address, with no other answer in between. */
  let refusedSince: number | undefined;
  let checking: Promise<void> | undefined;

  const leave = (reason: string): void => {
    tell({ kind: 'leaving', reason });
  };

  async function through({ url, method, headers, body }: Call, limitMs: number) {
    const init = { method, headers, body, signal: AbortSignal.timeout(limitMs) };
    const response = await nym.mixFetch(url, init);
    const { status, statusText } = response;
    const answer = {
      status,
      statusText,
      headers: [...response.headers],
      body: new Uint8Array(await response.arrayBuffer()),
    };
    lastAnswer = Date.now();
    if (url === node) refusedSince = REFUSALS.has(status) ? (refusedSince ?? lastAnswer) : undefined;
    return answer;
  }

  /** Asks the chain's node a small question. Returns the HTTP status it answers with, or undefined without an answer. */
  function askNode(limitMs: number): Promise<number | undefined> {
    const question: Call = {
      url: node,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'),
    };
    return through(question, limitMs).then(
      ({ status }) => status,
      () => undefined,
    );
  }

  /**
   * Leaves a tunnel through which the node does not answer twice in a row, since once can be a connection that the other
   * side had closed; and one whose exit the node keeps refusing. What it refuses for a moment passes by itself.
   */
  function check(): Promise<void> {
    checking ??= (async () => {
      const status = (await askNode(limits.checkMs)) ?? (await askNode(limits.checkMs));
      if (status === undefined) leave(NO_ANSWER);
      else if (refusedSince !== undefined && Date.now() - refusedSince > limits.quietMs) leave(refusal(status));
    })().finally(() => {
      checking = undefined;
    });
    return checking;
  }

  async function start({ nodeUrl, relayerUrl, tcpBufferSize }: Extract<ToTunnel, { kind: 'start' }>): Promise<void> {
    node = nodeUrl;
    // A new client each time: a gateway refuses a second connection of a client whose first one it still holds.
    const options = { clientId: crypto.randomUUID(), forceTls: true, ...(tcpBufferSize && { tcpBufferSize }) };
    try {
      await within(nym.setupMixTunnel(options), limits.setupMs);
    } catch (error) {
      leave(`it did not come up: ${reasonOf(error)}`);
      return;
    }
    const first = await askNode(limits.firstMs);
    if (first === undefined || REFUSALS.has(first)) {
      leave(first === undefined ? NO_ANSWER : refusal(first));
      return;
    }
    tell({ kind: 'ready' });

    setInterval(() => {
      void nym.getTunnelState().then(({ state }) => {
        if (state !== 'ready') leave(`it is ${state}`);
        else if (refusedSince !== undefined || Date.now() - lastAnswer > limits.quietMs) void check();
      });
    }, limits.quietMs / 5);

    const get = (url: string) =>
      through({ url, method: 'GET', headers: {}, body: undefined }, limits.callMs).catch(() => undefined);
    // The first encryption or decryption then finds the relayer's connection open.
    if (relayerUrl !== undefined) await get(`${relayerUrl}/v2/keyurl`);
    // The echo service may be busy or refuse this exit: it is asked until it answers, ever less often.
    for (let pause = limits.quietMs / 5; ; pause *= 2) {
      const echo = await get(ECHO);
      const address = echo && /"ip":"([0-9a-f.:]+)"/i.exec(new TextDecoder().decode(echo.body))?.[1];
      if (address) {
        tell({ kind: 'exit', address });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }

  async function serve(id: number, call: Call): Promise<void> {
    const slow = setTimeout(() => void check(), limits.slowMs);
    try {
      tell({ kind: 'answer', id, ...(await through(call, limits.callMs)) });
    } catch (error) {
      tell({ kind: 'failure', id, reason: reasonOf(error) });
      void check();
    } finally {
      clearTimeout(slow);
    }
  }

  return (message) => {
    if (message.kind === 'start') void start(message);
    else void serve(message.id, message.call);
  };
}

const NO_ANSWER = "the chain's node does not answer through it";
const refusal = (status: number): string => `the chain's node refuses its exit (HTTP ${status})`;

/** `work`, or an error once `limitMs` have passed. */
function within<T>(work: Promise<T>, limitMs: number): Promise<T> {
  const limit = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    limit.reject(new Error(`no answer in ${limitMs / 1000} s`));
  }, limitMs);
  return Promise.race([work, limit.promise]).finally(() => {
    clearTimeout(timer);
  });
}

/** What Nym's module threw, which is not always an Error, in one line. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0]?.slice(0, 200) ?? '';
}
