import { ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet } from '@zama-fhe/sdk/chains';
import { createConfig } from '@zama-fhe/sdk/viem';
import { web } from '@zama-fhe/sdk/web';

import { RPC_URL } from './config.ts';
import { publicClient, type Wallet } from './wallet.ts';

/** Zama's SDK for a connected wallet: encryption runs in the browser, decryption needs the wallet's signature. */
export function createSdk(wallet: Wallet): ZamaSDK {
  const chain = { ...bscTestnet, network: RPC_URL };
  return new ZamaSDK(
    createConfig({
      chains: [chain],
      publicClient,
      walletClient: wallet.walletClient,
      ethereum: wallet.provider,
      relayers: { [chain.id]: web() },
      telemetry: 'off',
    }),
  );
}
