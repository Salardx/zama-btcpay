import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';

import { getAddress, isAddress, type Address, type Hex } from 'viem';

import type { HelperConfig } from './config.ts';
import { DecryptFailure, type Decryptor, type FailureKind } from './decryptor.ts';
import type { Route } from './route.ts';

/** The most handles one request may ask for. */
export const MAX_HANDLES = 50;
const MAX_BODY_BYTES = 64 * 1024;
const HANDLE = /^0x[0-9a-fA-F]{64}$/;
/** What the plugin asks the chain's node: reads, and only the ones it makes. */
const CHAIN_READS = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_getBlockByNumber',
  'eth_getBlockReceipts',
  'eth_getLogs',
]);

const STATUS_BY_KIND: Readonly<Record<FailureKind, number>> = {
  not_delegated: 403,
  not_entitled: 403,
  retry_later: 503,
  upstream_failed: 502,
};

interface Reply {
  readonly status: number;
  /** JSON to be: a value, or bytes that hold JSON already. */
  readonly body: unknown;
  /** What the log line says of the request beyond its path: how many handles, or which read. Never a value. */
  readonly note?: string;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface HelperServices {
  readonly decryptor: Decryptor;
  readonly route: Route;
  /** The shared secret, and the nodes for `/v1/rpc` and `/v1/rpc/blocks`. */
  readonly config: Pick<HelperConfig, 'token' | 'rpcUrl' | 'blocksUrl'>;
  readonly log: (line: string) => void;
}

/**
 * The helper's HTTP API, for the BTCPay Server plugin next to it:
 * - `GET /health`: liveness, no secret needed;
 * - `GET /v1/info`: the address merchants delegate to, the chain, and the route with its state;
 * - `POST /v1/decrypt` with `{ delegator, contract, handles }`: the clear amounts, as decimal strings;
 * - `POST /v1/rpc` with a JSON-RPC read of the chain, while the route is Nym: the plugin's way into the mixnet;
 * - `POST /v1/rpc/blocks` likewise, to a node that has the blocks whose logs the first one has dropped.
 *
 * Everything but `/health` needs `Authorization: Bearer <token>`. A caller that sends `Helper-Route: nym` is refused
 * unless that is the helper's route, so a helper set up otherwise cannot take its requests around the mixnet. The log
 * carries the method, path, status, duration, the number of handles and the name of a read: never an amount, a handle,
 * an address or the token.
 */
export function createHelperServer(services: HelperServices): Server {
  const { decryptor, route: way, config, log } = services;
  const expected = digest(config.token);
  const nodes = new Map([
    ['/v1/rpc', config.rpcUrl],
    ['/v1/rpc/blocks', config.blocksUrl],
  ]);

  /** `left` aborts when the caller has gone. */
  async function route(req: IncomingMessage, left: AbortSignal): Promise<Reply> {
    const path = new URL(req.url ?? '/', 'http://helper').pathname;
    if (path === '/health') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
      return { status: 200, body: { ok: true } };
    }
    const node = nodes.get(path);
    if (path !== '/v1/info' && path !== '/v1/decrypt' && node === undefined) {
      throw new HttpError(404, 'not_found', 'No such endpoint.');
    }
    if (!authorized(req.headers.authorization, expected)) {
      throw new HttpError(401, 'unauthorized', 'Send the shared secret as a bearer token.');
    }
    const status = way.status();
    const asked = node === undefined ? (req.headers['helper-route'] ?? status.name) : 'nym';
    if (asked !== status.name) {
      throw new HttpError(
        409,
        'wrong_route',
        `This needs a helper with HELPER_ROUTE=nym; its route is ${status.name}.`,
      );
    }
    if (path === '/v1/info') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
      return { status: 200, body: { delegate: decryptor.delegate, chainId: decryptor.chainId, route: status } };
    }
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    if (node !== undefined) return readChain(node, await readBody(req), left);
    const request = parseDecryptRequest(await readBody(req));
    const decrypted = await decryptor.decrypt(request);
    const values: Record<Hex, string> = {};
    for (const handle of request.handles) {
      const value = decrypted[handle];
      if (value === undefined) throw new DecryptFailure('upstream_failed', `No value came back for ${handle}.`);
      values[handle] = value.toString();
    }
    return { status: 200, body: { values }, note: `handles=${request.handles.length}` };
  }

  /** Passes one read on to a node of the chain, while the caller waits for it, and its answer back as it came. */
  async function readChain(node: string, text: string, signal: AbortSignal): Promise<Reply> {
    const { id = null, method, params } = parseObject(text);
    if (typeof method !== 'string' || !CHAIN_READS.has(method)) {
      throw new HttpError(403, 'not_a_read', `Only these pass: ${[...CHAIN_READS].join(', ')}.`);
    }
    const headers = { 'content-type': 'application/json' };
    // Made of what was checked, not `text` itself: a node might read that differently when it names a field twice.
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    try {
      const response = await way.fetch(node, { method: 'POST', headers, body, signal });
      if (response.ok) return { status: 200, body: new Uint8Array(await response.arrayBuffer()), note: method };
      const message = `The chain's node answered with HTTP ${response.status}.`;
      return { status: 502, body: { error: 'upstream_failed', message }, note: method };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: 502, body: { error: 'upstream_failed', message }, note: method };
    }
  }

  return createServer((req, res) => {
    const started = performance.now();
    const caller = new AbortController();
    res.once('close', () => {
      caller.abort();
    });
    route(req, caller.signal)
      .catch((error: unknown): Reply => {
        if (error instanceof HttpError) {
          return { status: error.status, body: { error: error.code, message: error.message } };
        }
        if (error instanceof DecryptFailure) {
          return { status: STATUS_BY_KIND[error.kind], body: { error: error.kind, message: error.message } };
        }
        return { status: 500, body: { error: 'internal', message: 'Unexpected error.' } };
      })
      .then((reply) => {
        const payload = reply.body instanceof Uint8Array ? reply.body : JSON.stringify(reply.body);
        res.writeHead(reply.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(payload);
        const path = new URL(req.url ?? '/', 'http://helper').pathname;
        const note = reply.note === undefined ? '' : ` ${reply.note}`;
        log(`${req.method ?? '?'} ${path} ${reply.status} ${Math.round(performance.now() - started)}ms${note}`);
      })
      .catch(() => {
        res.destroy();
      });
  });
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function authorized(header: string | undefined, expected: Buffer): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  return match?.[1] !== undefined && timingSafeEqual(digest(match[1]), expected);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES)
      throw new HttpError(413, 'too_large', `The body may hold at most ${MAX_BODY_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseObject(text: string): Readonly<Record<string, unknown>> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad_json', 'The body is not JSON.');
  }
  if (typeof body !== 'object' || body === null) throw new HttpError(400, 'bad_request', 'Send a JSON object.');
  return body as Record<string, unknown>;
}

function parseDecryptRequest(text: string): { delegator: Address; contract: Address; handles: Hex[] } {
  const { delegator, contract, handles } = parseObject(text);
  const address = (value: unknown, name: string): Address => {
    if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
      throw new HttpError(400, 'bad_request', `"${name}" must be an address.`);
    }
    return getAddress(value);
  };
  if (!Array.isArray(handles) || handles.length === 0 || handles.length > MAX_HANDLES) {
    throw new HttpError(400, 'bad_request', `"handles" must list 1 to ${MAX_HANDLES} handles.`);
  }
  const unique = new Set<Hex>();
  for (const handle of handles) {
    if (typeof handle !== 'string' || !HANDLE.test(handle)) {
      throw new HttpError(400, 'bad_request', 'Each handle must be 0x and 64 hex digits.');
    }
    unique.add(handle.toLowerCase() as Hex);
  }
  return { delegator: address(delegator, 'delegator'), contract: address(contract, 'contract'), handles: [...unique] };
}
