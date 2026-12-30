import { createServer, type IncomingMessage, type Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import { isHex, keccak256, type Hex } from 'viem';

import type { Route } from './route.ts';

/** Room for a contract to deploy, the largest thing a wallet sends. */
const MAX_BODY_BYTES = 512 * 1024;
const JSON_TYPE = { 'content-type': 'application/json' };
/** How often the node is asked for a transaction that it refused, a second apart: a public node is a pool of nodes. */
const LOOKUPS = 3;

interface Reply {
  readonly status: number;
  /** JSON, but for the empty answer to a browser that asks whether it may ask. */
  readonly body: string;
  /** For the log: what was asked. None for the status, which is asked for again and again while a tunnel comes up. */
  readonly note?: string;
}

export interface WalletServerOptions {
  readonly route: Pick<Route, 'fetch' | 'status'>;
  /** The chain's node that the wallet's requests go to. */
  readonly nodeUrl: string;
  readonly log: (line: string) => void;
}

/**
 * The chain's node for the wallets on this machine: a wallet that has this address as its network's RPC URL reads the
 * chain and sends its signed transactions by the route. No key comes near it. `POST /` takes any JSON-RPC, `GET /` tells
 * how the route is doing.
 *
 * It is for programs and for wallets in the browser, which are extensions. A website that finds the port is refused: the
 * browser names the site in the Origin header, or in Host when the site has pointed its own name at this machine. The
 * log carries names of methods and durations: never an address or a transaction.
 */
export function createWalletServer({ route, nodeUrl, log }: WalletServerOptions): Server {
  async function ask(body: string, signal: AbortSignal | null = null): Promise<Reply> {
    const response = await route.fetch(nodeUrl, { method: 'POST', headers: JSON_TYPE, body, signal });
    return { status: response.status, body: await response.text() };
  }

  /** Whether the node has a transaction, whatever it said when it got it. */
  async function has(hash: Hex): Promise<boolean> {
    const question = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [hash] });
    for (let lookup = 1; ; lookup++) {
      const reply = await ask(question).catch(() => undefined);
      if (reply === undefined) return false;
      const answer = parse(reply.body);
      if (isObject(answer) && isObject(answer.result)) return true;
      if (lookup === LOOKUPS) return false;
      await sleep(1_000);
    }
  }

  /**
   * Passes one request on. The answer to a transaction can be lost on its way back: the route then asks again, and a node
   * refuses what it already has ("already known", or "nonce too low" once it is in a block). A wallet that took this for a
   * failure might have its owner pay twice, so what counts is whether the node has the transaction. A question ends when
   * the wallet has `left`; a transaction goes out all the same.
   */
  async function pass(call: unknown, left: AbortSignal, text = JSON.stringify(call)): Promise<Reply> {
    const id = idOf(call);
    const raw = transactionIn(call);
    const reply = await ask(text, raw === undefined ? left : null).catch((error: unknown) => failure(id, error));
    const answer = parse(reply.body);
    if (raw === undefined || (isObject(answer) && typeof answer.result === 'string')) return reply;
    const hash = keccak256(raw);
    return (await has(hash)) ? { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: hash }) } : reply;
  }

  /** Passes a batch on, whole; with a transaction in it call by call, so that it is looked up as well. */
  async function passBatch(calls: readonly unknown[], left: AbortSignal, text: string): Promise<Reply> {
    if (!calls.some(transactionIn)) return ask(text, left).catch((error: unknown) => failure(null, error));
    const replies = await Promise.all(
      calls.map(async (call) => {
        const reply = await pass(call, left);
        const answer = parse(reply.body);
        if (isObject(answer) && ('result' in answer || isObject(answer.error))) return reply;
        return failure(idOf(call), new Error(`The chain's node answered with HTTP ${reply.status}.`));
      }),
    );
    return { status: 200, body: `[${replies.map(({ body }) => body).join(',')}]` };
  }

  async function answer(req: IncomingMessage, left: AbortSignal): Promise<Reply> {
    if (!isFromThisMachine(req)) return { status: 403, body: '{"error":"Not for websites."}', note: 'a website' };
    if (req.method === 'GET') return { status: 200, body: JSON.stringify(route.status()) };
    if (req.method === 'OPTIONS') return { status: 204, body: '' };
    if (req.method !== 'POST') return { status: 405, body: '{"error":"Use POST."}', note: 'not a request' };
    const text = await readBody(req);
    if (text === undefined) return { status: 413, body: '{"error":"Too large."}', note: 'too large' };
    const call = parse(text);
    if (typeof call !== 'object' || call === null) {
      return { status: 400, body: '{"error":"Send JSON-RPC."}', note: 'not a request' };
    }
    const reply = Array.isArray(call) ? await passBatch(call, left, text) : await pass(call, left, text);
    const { method } = isObject(call) ? call : { method: 'batch' };
    return { ...reply, note: typeof method === 'string' && /^\w{1,60}$/.test(method) ? method : 'a request' };
  }

  return createServer((req, res) => {
    const started = performance.now();
    const wallet = new AbortController();
    res.once('close', () => {
      wallet.abort();
    });
    answer(req, wallet.signal)
      .then(({ status, body, note }) => {
        const headers = { ...JSON_TYPE, 'cache-control': 'no-store', ...(status !== 403 && leaveFor(req)) };
        res.writeHead(status, headers).end(body);
        if (note !== undefined) log(`${note} ${status} ${Math.round(performance.now() - started)}ms`);
      })
      .catch(() => {
        res.destroy();
      });
  });
}

/** The signed transaction that a request sends, if it sends one. */
function transactionIn(call: unknown): Hex | undefined {
  if (!isObject(call) || call.method !== 'eth_sendRawTransaction' || !Array.isArray(call.params)) return undefined;
  const raw: unknown = call.params[0];
  return isHex(raw) ? raw : undefined;
}

function idOf(call: unknown): unknown {
  return isObject(call) ? (call.id ?? null) : null;
}

/** What a wallet gets when nothing came back: a JSON-RPC error, which it can show. */
function failure(id: unknown, error: unknown): Reply {
  const message = error instanceof Error ? error.message : String(error);
  return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } }) };
}

/** A program sends no Origin, and an extension its own. */
function isFromThisMachine({ headers: { host = '', origin } }: IncomingMessage): boolean {
  return (
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host) &&
    (origin === undefined || /^(chrome|moz|safari-web)-extension:/.test(origin))
  );
}

/** Lets an extension read the answers, for the ones that have no permission of their own for this address. */
function leaveFor({ headers: { origin } }: IncomingMessage): Record<string, string> {
  if (origin === undefined) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'content-type',
    'access-control-allow-private-network': 'true',
  };
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
