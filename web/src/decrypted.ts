import type { ZamaSDK } from '@zama-fhe/sdk';
import type { Address, Hex } from 'viem';

import { pageRoute } from './route.ts';

export interface EncryptedAmount {
  readonly amount: Hex;
  /** In token units, once decrypted. */
  clear?: bigint;
}

/**
 * Decrypts `amounts`, which `contract` gave out, for the wallet of `sdk`: as many in one request as the page's route
 * takes. `onProgress` hears before each request how many are done.
 */
export async function decryptAmounts(
  sdk: ZamaSDK,
  contract: Address,
  amounts: readonly EncryptedAmount[],
  onProgress?: (done: number) => void,
): Promise<void> {
  const { amountsAtOnce } = pageRoute();
  for (let done = 0; done < amounts.length; done += amountsAtOnce) {
    onProgress?.(done);
    const some = amounts.slice(done, done + amountsAtOnce);
    const values = await sdk.decryption.decryptValues(
      some.map(({ amount }) => ({ encryptedValue: amount, contractAddress: contract })),
    );
    for (const item of some) item.clear = clearValue(values, item.amount);
  }
}

/** The number decrypted for `handle` in what Zama's SDK returned, whatever the letter case of the handles. */
export function clearValue(values: Readonly<Record<string, unknown>>, handle: string): bigint | undefined {
  const wanted = handle.toLowerCase();
  for (const [key, value] of Object.entries(values)) {
    if (key.toLowerCase() === wanted && typeof value === 'bigint') return value;
  }
  return undefined;
}
