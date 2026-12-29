import { memoryStorage, ZamaError, ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { createPublicClient, createWalletClient, http, type EIP1193Provider, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as bscTestnetViem } from 'viem/chains';

import type { HelperConfig } from './config.ts';
import { DecryptFailure, type Decrypted, type DecryptRequest, type Decryptor, type FailureKind } from './decryptor.ts';
import type { Route } from './route.ts';

/** The Zama SDK on BNB Smart Chain testnet, signing as the helper's key. */
export function createZamaDecryptor(config: HelperConfig, route: Route): Decryptor {
  const account = privateKeyToAccount(config.delegateKey);
  const throughNym = config.route === 'nym';
  // The mixnet takes longer than the 10 seconds after which viem gives up, and its route asks a second time by itself.
  const transport = http(config.rpcUrl, {
    fetchFn: route.fetch,
    ...(throughNym && { timeout: 180_000, retryCount: 0 }),
  });
  const publicClient = createPublicClient({ chain: bscTestnetViem, transport });
  // From an address the SDK makes a client of its own, with viem's limits. Given a provider, it keeps to these.
  const network = throughNym ? (publicClient as unknown as EIP1193Provider) : config.rpcUrl;
  const chain = { ...bscTestnet, network };
  const sdk = new ZamaSDK(
    createConfig({
      chains: [chain],
      publicClient,
      walletClient: createWalletClient({ account, chain: bscTestnetViem, transport }),
      // One signer for every request, so the permit and transport key pair can be shared.
      storage: memoryStorage,
      relayers: { [chain.id]: node() },
      telemetry: 'off',
    }),
  );

  return {
    delegate: account.address,
    chainId: chain.id,
    async decrypt({ delegator, contract, handles }: DecryptRequest): Promise<Decrypted> {
      let clear;
      try {
        clear = await sdk.decryption.delegatedDecryptValues(
          handles.map((encryptedValue) => ({ encryptedValue, contractAddress: contract })),
          delegator,
        );
      } catch (error) {
        throw toFailure(error);
      }
      const out: Record<Hex, bigint> = {};
      for (const handle of handles) {
        const value = clear[handle];
        if (typeof value !== 'bigint') {
          throw new DecryptFailure('upstream_failed', `The relayer returned no number for ${handle}.`);
        }
        out[handle] = value;
      }
      return out;
    },
    close() {
      sdk.terminate();
    },
  };
}

const KIND_BY_CODE: Readonly<Partial<Record<string, FailureKind>>> = {
  DELEGATION_NOT_FOUND: 'not_delegated',
  DELEGATION_EXPIRED: 'not_delegated',
  NOT_ENTITLED: 'not_entitled',
};

/** Maps an SDK error to what the caller should do about it. */
export function toFailure(error: unknown): DecryptFailure {
  if (error instanceof ZamaError) {
    const kind = KIND_BY_CODE[error.code] ?? (error.retryable ? 'retry_later' : 'upstream_failed');
    return new DecryptFailure(kind, `${error.code}: ${error.message}`, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new DecryptFailure('upstream_failed', message, { cause: error });
}
