import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';

import { getAddress, isAddress, type Address, type Hex } from 'viem';

import { DecryptFailure, type Decryptor, type FailureKind } from './decryptor.ts';

/** The most handles one request may ask for. */
export const MAX_HANDLES = 50;
const MAX_BODY_BYTES = 64 * 1024;
const HANDLE = /^0x[0-9a-fA-F]{64}$/;

const STATUS_BY_KIND: Readonly<Record<FailureKind, number>> = {
  not_delegated: 403,
  not_entitled: 403,
  retry_later: 503,
  upstream_failed: 502,
};

interface Reply {
  readonly status: number;
  readonly body: unknown;
  /** How many handles the request carried, for the log line. Never the values. */
  readonly handles?: number;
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

/**
 * The helper's HTTP API, for the BTCPay Server plugin next to it:
 * - `GET /health`: liveness, no secret needed;
 * - `GET /v1/info`: the address merchants delegate to, and the chain;
 * - `POST /v1/decrypt` with `{ delegator, contract, handles }`: the clear amounts, as decimal strings.
 *
 * Everything but `/health` needs `Authorization: Bearer <token>`. The log carries the method, path, status,
 * duration and number of handles: never an amount, a handle or the token.
 */
export function createHelperServer(
  decryptor: Decryptor,
  token: string,
  log: (line: string) => void = (line) => {
    console.log(line);
  },
): Server {
  const expected = digest(token);

  async function route(req: IncomingMessage): Promise<Reply> {
    const path = new URL(req.url ?? '/', 'http://helper').pathname;
    if (path === '/health') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
      return { status: 200, body: { ok: true } };
    }
    if (path !== '/v1/info' && path !== '/v1/decrypt') throw new HttpError(404, 'not_found', 'No such endpoint.');
    if (!authorized(req.headers.authorization, expected)) {
      throw new HttpError(401, 'unauthorized', 'Send the shared secret as a bearer token.');
    }
    if (path === '/v1/info') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
      return { status: 200, body: { delegate: decryptor.delegate, chainId: decryptor.chainId } };
    }
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const request = parseDecryptRequest(await readBody(req));
    const decrypted = await decryptor.decrypt(request);
    const values: Record<Hex, string> = {};
    for (const handle of request.handles) {
      const value = decrypted[handle];
      if (value === undefined) throw new DecryptFailure('upstream_failed', `No value came back for ${handle}.`);
      values[handle] = value.toString();
    }
    return { status: 200, body: { values }, handles: request.handles.length };
  }

  return createServer((req, res) => {
    const started = performance.now();
    route(req)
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
        const payload = JSON.stringify(reply.body);
        res.writeHead(reply.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(payload);
        const path = new URL(req.url ?? '/', 'http://helper').pathname;
        const handles = reply.handles === undefined ? '' : ` handles=${reply.handles}`;
        log(`${req.method ?? '?'} ${path} ${reply.status} ${Math.round(performance.now() - started)}ms${handles}`);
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

function parseDecryptRequest(text: string): { delegator: Address; contract: Address; handles: Hex[] } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad_json', 'The body is not JSON.');
  }
  if (typeof body !== 'object' || body === null) throw new HttpError(400, 'bad_request', 'Send a JSON object.');
  const { delegator, contract, handles } = body as Record<string, unknown>;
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
