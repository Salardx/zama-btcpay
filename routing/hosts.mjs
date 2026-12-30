// Every name that this project's pages and helper call, and which way it goes on the route through Nym's mixnet.

/** BNB Smart Chain testnet's node, as the pages and the plugin ask it. */
export const NODE = 'https://bsc-testnet-rpc.publicnode.com';
/** The same network's node as the wallet asks it: BNB Chain's own, which answers all but log searches. */
export const WALLET_NODE = 'https://bsc-testnet.bnbchain.org';
/** Answers with the address it was asked from. */
export const ECHO = 'https://api.ipify.org/?format=json';

/** Through the mixnet or not at all, when a machine is on that route. */
export const ROUTED = {
  'bsc-testnet-rpc.publicnode.com': "BNB Smart Chain testnet's node",
  'bsc-testnet.bnbchain.org':
    "BNB Chain's own node, for the wallet, the proof page and blocks that the first one has dropped (on the direct route the helper asks it as well)",
  'relayer.testnet.zama.org': "Zama's relayer",
  'ethereum-sepolia-rpc.publicnode.com': "Ethereum's test network, where Zama registers its key",
  's3.eu-west-1.amazonaws.com': "Zama's key files, which the direct route downloads",
  'api.ipify.org': 'the echo service',
};

/** The domains of those names: any other name of theirs on the wire would be a leak just as well. */
const ROUTED_DOMAINS = [
  'publicnode.com',
  'bnbchain.org',
  'binance.org',
  'zama.org',
  'zama.ai',
  'eu-west-1.amazonaws.com',
  'ipify.org',
];
/** Name lookups over HTTPS, and Cloudflare's stand-in for an encrypted name: behind these, others are out of sight. */
const HIDING_DOMAINS = ['cloudflare-ech.com', 'cloudflare-dns.com', 'one.one.one.one', 'dns.google', 'dns.quad9.net'];
/** Nym's directory, by its own names and by those it keeps for networks that block them: its module carries them. */
const NYM_DOMAINS = [
  'nymtech.net',
  'nymtech.cc',
  'nymvpn.com',
  'nymte.ch',
  'nym.com',
  'media-platform.net',
  'streaming-gateway.com',
  'global.ssl.fastly.net',
  'vercel.app',
  'vercel.com',
];
/**
 * Nym's entry gateways carry their operators' names. All that take secure WebSockets do so on this port: 2,870 of 2,870
 * in Nym's directory on 29 December 2026.
 */
export const GATEWAY_PORT = 9001;

/** What a name on the wire is: `routed`, `hiding`, `nym`, or `other` (the machine's own, the browser's own). */
export function kindOf(name, port) {
  const host = name.toLowerCase();
  // A resolver may append the machine's own domain to a name that it asks for.
  const under = (domain) => `.${host}.`.includes(`.${domain}.`);
  if (ROUTED_DOMAINS.some(under)) return 'routed';
  if (HIDING_DOMAINS.some(under)) return 'hiding';
  return port === GATEWAY_PORT || NYM_DOMAINS.some(under) ? 'nym' : 'other';
}

/** What a browser puts before a name to ask for its HTTPS record, and what a GitHub runner's resolver puts behind it. */
const AROUND_A_NAME = /^_\d+\._https\.|(\.[^.]+){2}\.internal\.cloudapp\.net$/g;

/** The names heard on the wire, each with its kind. That is judged by the whole name, whatever is cut off it here. */
export function withKinds(heard) {
  const names = heard.map((one) => {
    const whole = one.name.toLowerCase();
    return { ...one, whole, name: whole.replace(AROUND_A_NAME, '') };
  });
  // A DNS query does not say for which port the address is wanted. The connection that follows it does.
  const gateways = new Set(names.filter(({ port }) => port === GATEWAY_PORT).map(({ name }) => name));
  return names.map(({ whole, ...one }) => {
    const port = one.port ?? (gateways.has(one.name) ? GATEWAY_PORT : undefined);
    return { ...one, port, kind: kindOf(whole, port) };
  });
}
