// The recording's test wallet. The pages find it like any browser wallet (EIP-6963, "Test wallet"); every request goes
// to this Node process, which signs with a BNB Smart Chain testnet key and sends through a public node. The keys never
// enter the page. One wallet holds two accounts, the customer's and the store's; `use` picks the one the pages see.
//
// viem comes from ../web, whose packages the recording installs anyway to build the pages.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../web/package.json', import.meta.url));
const { createPublicClient, createWalletClient, http, keccak256, stringToHex } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { bscTestnet } = require('viem/chains');

export { generatePrivateKey };

/** The key of one of the demo site's own wallets, which everybody has (../web/src/demo-wallets.ts). */
export const demoKey = (name) =>
  keccak256(stringToHex(`Anybody may use this test wallet of the zama-btcpay demo: ${name}`));

const CHAIN_ID = 97;
const ICON =
  'data:image/svg+xml;base64,' +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#f0b90b"/>' +
      '<path d="M9 13h14v11H9z" fill="#1e2026"/><path d="M12 13v-3a4 4 0 0 1 8 0v3" stroke="#1e2026" stroke-width="2.5" fill="none"/></svg>',
  ).toString('base64');

/** Runs in every page before its own scripts: announces the wallet and forwards its requests to `__testWallet`. */
export const PAGE_SCRIPT = `(() => {
  if (window.__testWalletAnnounced) return;
  window.__testWalletAnnounced = true;
  const provider = {
    isTestWallet: true,
    async request({ method, params }) {
      const answer = await window.__testWallet(method, params ?? []);
      if (answer.error) {
        const error = new Error(answer.error.message);
        error.code = answer.error.code;
        throw error;
      }
      return answer.value;
    },
    on() { return provider; },
    removeListener() { return provider; },
  };
  const info = Object.freeze({
    uuid: '6f1d3b52-7c5e-4d55-9a3e-2c6a1f0e8b47',
    name: 'Test wallet',
    icon: ${JSON.stringify(ICON)},
    rdns: 'dev.zama-btcpay.test-wallet',
  });
  const detail = Object.freeze({ info, provider });
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
})();`;

/** A JSON-RPC error a page can act on (EIP-1193 codes). */
class WalletError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * @param {{ rpcUrl: string, keys: Record<string, `0x${string}`>, log: (line: string) => void }} options
 *   keys: account name -> private key, e.g. { customer: ..., store: ... }
 */
export function createTestWallet({ rpcUrl, keys, log }) {
  // The wallet node (../helper) answers within two minutes: it may have to replace its tunnel first.
  const isWalletNode = new URL(rpcUrl).hostname === '127.0.0.1';
  const transport = http(rpcUrl, { retryCount: 3, timeout: isWalletNode ? 130_000 : 30_000 });
  // Two blocks a second: a wallet that asked every few seconds would make a payment look slower than it is.
  const publicClient = createPublicClient({ chain: bscTestnet, transport, pollingInterval: 500 });
  const walletClient = createWalletClient({ chain: bscTestnet, transport });
  const accounts = new Map(Object.entries(keys).map(([name, key]) => [name, privateKeyToAccount(key)]));
  const nextNonce = new Map();
  let active = accounts.keys().next().value;
  /** One transaction at a time: each waits for its block before the next takes a nonce. */
  let queue = Promise.resolve();

  const account = (name = active) => {
    const found = accounts.get(name);
    if (found === undefined) throw new Error(`The test wallet has no account named ${name}.`);
    return found;
  };

  /** Runs `work`, and again two seconds after a failure that `passes` matches, four times in all. */
  async function patiently(what, passes, work) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (attempt === 4 || !passes.test(String(error))) throw error;
        log(`${what} failed (attempt ${attempt}): ${error?.shortMessage ?? error}`);
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  }

  /** Signs and sends a transaction, waits for its block, and returns its hash (also for a reverted one). */
  function send(from, tx) {
    const run = async () => {
      const value = tx.value === undefined ? 0n : BigInt(tx.value);
      const data = tx.data ?? tx.input;
      const pending = BigInt(await publicClient.getTransactionCount({ address: from.address, blockTag: 'pending' }));
      const local = nextNonce.get(from.address) ?? 0n;
      const nonce = pending > local ? pending : local;
      // A public node is a pool of nodes: the one that answers may not have the block of the transaction before (an
      // approval, say) yet, so any failed estimate is tried again.
      const estimate = () => publicClient.estimateGas({ account: from.address, to: tx.to, data, value });
      const gas = tx.gas === undefined ? await patiently('the gas estimate', /./, estimate) : BigInt(tx.gas);
      const request = {
        account: from,
        to: tx.to,
        data,
        value,
        type: 'legacy',
        gasPrice: await publicClient.getGasPrice(),
        gas: (gas * 12n) / 10n,
        nonce: Number(nonce),
      };
      // A busy node has no room for one more transaction for a moment, and says so.
      const hash = await patiently('sending', /txpool is full/i, () => walletClient.sendTransaction(request));
      nextNonce.set(from.address, nonce + 1n);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: isWalletNode ? 400_000 : 180_000 });
      log(`tx ${hash} from ${from.address} to ${tx.to}: ${receipt.status}, block ${receipt.blockNumber}`);
      return hash;
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  }

  /** EIP-712 data as wallets receive it (JSON, numbers as strings) turned into what viem signs. */
  function typedData(json) {
    const parsed = typeof json === 'string' ? JSON.parse(json) : json;
    const { EIP712Domain: _domainType, ...types } = parsed.types;
    const fix = (type, value) => {
      if (type.endsWith(']')) return value.map((item) => fix(type.slice(0, type.lastIndexOf('[')), item));
      if (types[type] !== undefined) {
        return Object.fromEntries(types[type].map((field) => [field.name, fix(field.type, value[field.name])]));
      }
      return /^u?int\d*$/.test(type) ? BigInt(value) : value;
    };
    const domain = { ...parsed.domain };
    if (domain.chainId !== undefined) domain.chainId = Number(domain.chainId);
    return { domain, types, primaryType: parsed.primaryType, message: fix(parsed.primaryType, parsed.message) };
  }

  async function handle(method, params) {
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [account().address];
      case 'eth_chainId':
        return `0x${CHAIN_ID.toString(16)}`;
      case 'net_version':
        return String(CHAIN_ID);
      case 'wallet_switchEthereumChain':
        if (Number(params[0]?.chainId) !== CHAIN_ID)
          throw new WalletError(4902, 'The test wallet knows only BSC testnet.');
        return null;
      case 'wallet_addEthereumChain':
      case 'wallet_requestPermissions':
        return null;
      case 'wallet_getPermissions':
        return [];
      case 'eth_sendTransaction': {
        const tx = params[0];
        const from = account();
        if (tx.from !== undefined && tx.from.toLowerCase() !== from.address.toLowerCase()) {
          throw new WalletError(4100, `The test wallet signs for ${from.address}, not ${tx.from}.`);
        }
        return send(from, tx);
      }
      case 'eth_signTypedData_v4': {
        const [address, json] = params;
        const from = account();
        if (address.toLowerCase() !== from.address.toLowerCase()) {
          throw new WalletError(4100, `The test wallet signs for ${from.address}, not ${address}.`);
        }
        const typed = typedData(json);
        const signature = await from.signTypedData(typed);
        log(`signed ${typed.primaryType} as ${from.address}`);
        return signature;
      }
      case 'personal_sign': {
        const [message] = params;
        const signature = await account().signMessage({ message: { raw: message } });
        log(`signed a message as ${account().address}`);
        return signature;
      }
      default:
        // Batched calls, capabilities, watchAsset…: refused the way wallets refuse what they lack, so that a page
        // falls back to plain requests.
        if (method.startsWith('wallet_') || method === 'eth_sign' || method === 'eth_signTransaction') {
          throw new WalletError(4200, `The test wallet does not support ${method}.`);
        }
        // Reads go to the node.
        return publicClient.request({ method, params });
    }
  }

  return {
    publicClient,
    /** The pages see this account from their next connection on. */
    use(name) {
      account(name);
      active = name;
    },
    address: (name) => account(name).address,
    /** A transfer of BNB from one of the wallet's accounts, outside the pages (the store's gas for its delegation). */
    fund: (fromName, to, wei) => send(account(fromName), { to, value: wei }),
    /** For page.exposeFunction: never throws, so the page gets the EIP-1193 code. */
    async request(method, params) {
      try {
        return { value: (await handle(method, params)) ?? null };
      } catch (error) {
        const code = typeof error?.code === 'number' ? error.code : -32603;
        const message = error?.shortMessage ?? error?.message ?? String(error);
        log(`${method} failed: ${message}`);
        return { error: { code, message } };
      }
    },
  };
}
