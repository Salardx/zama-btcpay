import { createConfig as createWalletlessConfig, ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet } from '@zama-fhe/sdk/chains';
import { createConfig, ViemProvider } from '@zama-fhe/sdk/viem';
import { web, type WebRelayerOptions } from '@zama-fhe/sdk/web';
import type { EIP1193Provider } from 'viem';

import { RPC_URL } from './config.ts';
import { pageRoute } from './route.ts';
import { publicClient, type Wallet } from './wallet.ts';

/** Zama's SDK for a connected wallet, whose signature a decryption needs. */
export function createSdk(wallet: Wallet): ZamaSDK {
  const { walletClient, provider: ethereum } = wallet;
  return new ZamaSDK(createConfig({ ...common({}), publicClient, walletClient, ethereum }));
}

/**
 * Zama's SDK without a wallet: it encrypts for any address, with what the page's route has for that, and decrypts what
 * everyone may read.
 */
export function createWalletlessSdk(encryption: WebRelayerOptions = {}): ZamaSDK {
  const provider = new ViemProvider({ publicClient });
  return new ZamaSDK(createWalletlessConfig({ ...common(encryption), signer: undefined, provider }));
}

function common(encryption: WebRelayerOptions) {
  // From an address the SDK makes a client of its own that gives up after 10 seconds, too soon for the mixnet.
  const network = pageRoute().name === 'nym' ? (publicClient as unknown as EIP1193Provider) : RPC_URL;
  const chain = { ...bscTestnet, network };
  return {
    chains: [chain],
    relayers: {
      [chain.id]: web({
        ...encryption,
        // Through the mixnet, where an answer takes a second, the SDK asks the chain together what it can. On the direct
        // route it asks one question after the other: the node counts the calls of a moment.
        batchRpcCalls: pageRoute().name === 'nym',
        // The SDK's own limit for the relayer is an hour, and the page would wait as long.
        timeout: 300_000,
      }),
    },
    telemetry: 'off',
  } as const;
}
