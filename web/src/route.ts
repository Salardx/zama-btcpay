import type { WebRelayerOptions } from '@zama-fhe/sdk/web';

/** How this page reaches the chain's node and Zama's relayer. */
export interface PageRoute {
  readonly name: 'direct' | 'nym';
  /** How long viem waits for the chain's node, and how often it asks again. */
  readonly patience: { readonly timeout?: number; readonly retryCount?: number };
  /** What Zama's SDK is given to encrypt on this route. */
  readonly encryption: () => Promise<WebRelayerOptions>;
}

let route: PageRoute = { name: 'direct', patience: {}, encryption: () => Promise.resolve({}) };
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
