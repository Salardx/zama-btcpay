// The amount of an invoice, encrypted in this browser for the address that pays it.
import type { ZamaSDK } from '@zama-fhe/sdk';
import type { Address, Hex } from 'viem';

import { ahead } from './ahead.ts';
import type { Invoice } from './invoice.ts';
import { patiently } from './retry.ts';

export interface EncryptedPayment {
  readonly handle: Hex;
  readonly inputProof: Hex;
}

/**
 * Encrypts the amount of `invoice` for a customer's address, once for each: it is as good as new after a payment that
 * did not go through. `makeSdk` gives Zama's SDK, which need not know a wallet.
 */
export function encryptsFor(
  { amount, checkout }: Pick<Invoice, 'amount' | 'checkout'>,
  makeSdk: () => Promise<Pick<ZamaSDK, 'encrypt'>>,
): (customer: Address) => Promise<EncryptedPayment> {
  const ready = ahead(makeSdk);
  // What that needs is asked for at once: on the route through Nym it is 4.6 MB from the store's server.
  void ready().catch(() => undefined);
  const encryptions = new Map<Address, () => Promise<EncryptedPayment>>();

  async function encryptFor(customer: Address): Promise<EncryptedPayment> {
    const sdk = await ready();
    // The SDK first checks Zama's key on Ethereum's test network and gives that some 40 seconds, less than the mixnet
    // can take to replace a tunnel. A second try starts it afresh.
    const { encryptedValues, inputProof } = await patiently(
      () =>
        sdk.encrypt({
          values: [{ type: 'euint64', value: amount }],
          contractAddress: checkout,
          userAddress: customer,
        }),
      { pausesMs: [2_000] },
    );
    const [handle] = encryptedValues;
    if (handle === undefined) throw new Error('The encryption returned nothing.');
    return { handle, inputProof };
  }

  return (customer) => {
    const encryption = encryptions.get(customer) ?? ahead(() => encryptFor(customer));
    encryptions.set(customer, encryption);
    return encryption();
  };
}
