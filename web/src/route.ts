import type { WebRelayerOptions } from '@zama-fhe/sdk/web';

/** How this page reaches the chain's node and Zama's relayer. */
export interface PageRoute {
  readonly name: 'direct' | 'nym';
  /**
   * How viem asks the chain's node: how long it waits, how often it asks again, and how many calls of one moment share a
   * request, where they do.
   */
  readonly transport: {
    readonly timeout?: number;
    readonly retryCount?: number;
    readonly batch?: { readonly batchSize: number; readonly wait?: number };
  };
  /** The most amounts that one request has decrypted: its answer grows by some 30 KB with each. */
  readonly amountsAtOnce: number;
  /** What Zama's SDK is given to encrypt on this route. */
  readonly encryption: () => Promise<WebRelayerOptions>;
}

let route: PageRoute = {
  name: 'direct',
  transport: {},
  amountsAtOnce: 32, // What Zama's SDK puts into one request.
  encryption: () => Promise.resolve({}),
};
let isInUse = false;

/** The page's route, which is settled from here on. */
export function pageRoute(): PageRoute {
  isInUse = true;
  return route;
}

/** Sets the route, before anything of the page asks for it: nothing may start on one route and go on on another. */
export function takeRoute(taken: PageRoute): void {
  if (isInUse) throw new Error('A part of this page already uses the direct route.');
  route = taken;
}
