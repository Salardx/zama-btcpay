import { bscTestnet } from '@zama-fhe/sdk/chains';
import { isHex, type Hex } from 'viem';

export interface HelperConfig {
  /** The private key merchants delegate decryption to. It signs Zama's decryption requests and holds no funds. */
  readonly delegateKey: Hex;
  /** The shared secret BTCPay Server sends as `Authorization: Bearer <token>`. */
  readonly token: string;
  readonly host: string;
  readonly port: number;
  /** BNB Smart Chain testnet JSON-RPC; by default the public node that Zama's SDK names, or LOGS_NODE through Nym. */
  readonly rpcUrl: string;
  /** Asked for blocks whose logs LOGS_NODE has dropped: the SDK's node, which has every block, or the one that was named. */
  readonly blocksUrl: string;
  /** How the helper reaches the chain's node and Zama's relayer: straight from this server, or through Nym's mixnet. */
  readonly route: 'direct' | 'nym';
}

export class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

const MIN_TOKEN_LENGTH = 32;
/** Through Nym the plugin reads its payment logs by way of the helper, and BNB Chain's own nodes refuse eth_getLogs. */
const LOGS_NODE = 'https://bsc-testnet-rpc.publicnode.com';

/** Reads the configuration from environment variables, reporting every problem at once. */
export function readConfig(env: Readonly<Record<string, string | undefined>>): HelperConfig {
  const problems: string[] = [];
  // An empty variable counts as unset, so a blank line in an env file falls back to the default.
  const setting = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };

  const delegateKey = setting('HELPER_DELEGATE_KEY') ?? '';
  if (!isHex(delegateKey, { strict: true }) || delegateKey.length !== 66) {
    problems.push('HELPER_DELEGATE_KEY must be a private key: 0x and 64 hex digits (make one with `npm run keygen`).');
  }

  const token = setting('HELPER_TOKEN') ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    problems.push(`HELPER_TOKEN must be a shared secret of at least ${MIN_TOKEN_LENGTH} characters.`);
  }

  const host = setting('HELPER_HOST') ?? '127.0.0.1';
  const portText = setting('HELPER_PORT') ?? '8790';
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push(`HELPER_PORT must be a port number, not "${portText}".`);
  }

  const route = setting('HELPER_ROUTE') ?? 'direct';
  if (route !== 'direct' && route !== 'nym') {
    problems.push(`HELPER_ROUTE must be "direct" or "nym", not "${route}".`);
  }

  const blocksUrl = setting('HELPER_RPC_URL') ?? bscTestnet.network;
  const rpcUrl = setting('HELPER_RPC_URL') ?? (route === 'nym' ? LOGS_NODE : bscTestnet.network);
  if (!URL.canParse(rpcUrl) || !/^https?:\/\//.test(rpcUrl)) {
    problems.push('HELPER_RPC_URL must be an http(s) URL.');
  } else if (route === 'nym' && !rpcUrl.startsWith('https://')) {
    problems.push('HELPER_RPC_URL must be https with HELPER_ROUTE=nym: the exit of the mixnet reads plain HTTP.');
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    delegateKey: delegateKey as Hex,
    token,
    host,
    port,
    rpcUrl,
    blocksUrl,
    route: route as HelperConfig['route'],
  };
}
