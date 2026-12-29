import { guardConnections } from './nym/guard.ts';
import { tunnelProcess } from './nym/process.ts';
import { createNymRoute, type NymStatus } from './nym/route.ts';

/** The way out of the helper: how it reaches the chain's node and Zama's relayer. */
export interface Route {
  /** Takes the place of `fetch` for every request the helper makes. */
  readonly fetch: typeof globalThis.fetch;
  /** What `/v1/info` says about the way out. */
  status(): RouteStatus;
  close(): void;
}

export type RouteStatus = { readonly name: 'direct' } | NymStatus;

/** Plain HTTPS from this server. */
export function directRoute(): Route {
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    status: () => ({ name: 'direct' }),
    close() {
      // Nothing to release.
    },
  };
}

/**
 * Every request through Nym's mixnet, or not at all: viem, Zama's SDK and whatever they bring look `fetch` up at each
 * call, so they get the route's, and from here on this process opens no connection of its own.
 */
export function nymRoute(nodeUrl: string, relayerUrl: string | undefined, log: (line: string) => void): Route {
  const open = tunnelProcess(new URL('./nym/tunnel-process.ts', import.meta.url));
  const route = createNymRoute({ open, nodeUrl, relayerUrl, log });
  globalThis.fetch = route.fetch;
  guardConnections((host) => {
    route.noteRefused(host);
    return false;
  });
  return route;
}
