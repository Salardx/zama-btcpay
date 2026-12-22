import { isHex, type Hex } from 'viem';

export interface HelperConfig {
  /** The private key merchants delegate decryption to. It signs Zama's decryption requests and holds no funds. */
  readonly delegateKey: Hex;
  /** The shared secret BTCPay Server sends as `Authorization: Bearer <token>`. */
  readonly token: string;
  readonly host: string;
  readonly port: number;
  /** BNB Smart Chain testnet JSON-RPC; unset means the Zama SDK's default public node. */
  readonly rpcUrl: string | undefined;
}

export class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

const MIN_TOKEN_LENGTH = 32;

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

  const rpcUrl = setting('HELPER_RPC_URL');
  if (rpcUrl !== undefined && !/^https?:\/\//.test(rpcUrl)) {
    problems.push('HELPER_RPC_URL must be an http(s) URL.');
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return { delegateKey: delegateKey as Hex, token, host, port, rpcUrl };
}
