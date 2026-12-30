import {
  createPublicClient,
  createWalletClient,
  custom,
  getAddress,
  http,
  type Address,
  type EIP1193Provider,
  type WalletClient,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import { BLOCKS_RPC_URL, CHAIN_ID, EXPLORER, RPC_URL } from './config.ts';
import { pageRoute } from './route.ts';

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export interface WalletInfo {
  readonly name: string;
  /** A data: image URL from the wallet, or undefined. */
  readonly icon: string | undefined;
  readonly provider: EIP1193Provider;
  /** One that the demo site brings along: it holds test money, signs at once, and sends on the page's own route. */
  readonly isDemo?: boolean;
}

export interface Wallet {
  readonly address: Address;
  readonly provider: EIP1193Provider;
  readonly walletClient: WalletClient;
  readonly isDemo: boolean;
}

const { transport } = pageRoute();
/** This page's way to the chain. */
export const pageTransport = http(RPC_URL, transport);
/** Reads and logs go through a public node, not the wallet. */
export const publicClient = createPublicClient({ chain: bscTestnet, transport: pageTransport });
/** The same node, for many calls: it counts them, and whoever asks decides when to ask again. */
export const logsClient = createPublicClient({
  chain: bscTestnet,
  transport: http(RPC_URL, { ...transport, retryCount: 0 }),
});
/** Likewise, for the blocks whose receipts that node has dropped. They are large, so fewer of them share a request. */
export const blocksClient = createPublicClient({
  chain: bscTestnet,
  transport: http(BLOCKS_RPC_URL, {
    ...transport,
    retryCount: 0,
    batch: transport.batch && { ...transport.batch, batchSize: 10 },
  }),
});

interface AnnounceDetail {
  readonly info: { readonly uuid: string; readonly name: string; readonly icon?: string };
  readonly provider: EIP1193Provider;
}

/** Calls `onChange` with the wallets the browser announces (EIP-6963), or window.ethereum when none does. */
export function discoverWallets(onChange: (wallets: readonly WalletInfo[]) => void): void {
  const found = new Map<string, WalletInfo>();
  window.addEventListener('eip6963:announceProvider', (event) => {
    const { info, provider } = (event as CustomEvent<AnnounceDetail>).detail;
    const icon = info.icon?.startsWith('data:image/') ? info.icon : undefined;
    found.set(info.uuid, { name: info.name, icon, provider });
    onChange([...found.values()]);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  // Wallets older than EIP-6963 only set window.ethereum.
  setTimeout(() => {
    if (found.size === 0) {
      const injected = window.ethereum;
      onChange(injected ? [{ name: 'Browser wallet', icon: undefined, provider: injected }] : []);
    }
  }, 400);
}

/** Asks the wallet for an account and moves it to BNB Smart Chain testnet. */
export async function connect({ provider, isDemo = false }: WalletInfo): Promise<Wallet> {
  const [first] = await provider.request({ method: 'eth_requestAccounts' });
  if (first === undefined) throw new Error('The wallet shared no account.');
  await useTestnet(provider);
  const address = getAddress(first);
  const walletClient = createWalletClient({
    account: address,
    chain: bscTestnet,
    transport: custom({ request: asAuthorized(provider) }),
  });
  return { address, provider, walletClient, isDemo };
}

/**
 * What the wallet is asked. When it answers that the person has not let the page use the account (4100), the page asks
 * the person for it, and then the wallet again. MetaMask answers so on a network that a page has added to it, though
 * the person has only just connected (MetaMask/metamask-extension#47773, since 13.55).
 */
function asAuthorized(provider: EIP1193Provider): EIP1193Provider['request'] {
  const request = async (asked: Parameters<EIP1193Provider['request']>[0]): Promise<unknown> => {
    try {
      return await provider.request(asked);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 4100) throw error;
    }
    await provider.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
    return provider.request(asked);
  };
  return request as EIP1193Provider['request'];
}

async function useTestnet(provider: EIP1193Provider): Promise<void> {
  const chainId = `0x${CHAIN_ID.toString(16)}` as const;
  if (Number(await provider.request({ method: 'eth_chainId' })) === CHAIN_ID) return;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (error) {
    // 4902: the wallet does not know the chain yet. MetaMask's phone app wraps the error that says so in another one.
    const { code, data } = (error ?? {}) as { code?: unknown; data?: { originalError?: { code?: unknown } } };
    if (code !== 4902 && data?.originalError?.code !== 4902) throw error;
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId,
          chainName: 'BNB Smart Chain Testnet',
          nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
          rpcUrls: [RPC_URL],
          blockExplorerUrls: [EXPLORER],
        },
      ],
    });
  }
}
