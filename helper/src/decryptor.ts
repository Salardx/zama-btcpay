import type { Address, Hex } from 'viem';

/** One request: amounts a merchant (the delegator) received in one confidential token contract. */
export interface DecryptRequest {
  readonly delegator: Address;
  readonly contract: Address;
  readonly handles: readonly Hex[];
}

/** The clear amount of each requested handle. */
export type Decrypted = Readonly<Record<Hex, bigint>>;

/** Turns encrypted amounts into numbers on a merchant's behalf. The real one is in `zama.ts`; tests use a fake. */
export interface Decryptor {
  /** The address merchants delegate to: the helper's key, which holds nothing. */
  readonly delegate: Address;
  readonly chainId: number;
  decrypt(request: DecryptRequest): Promise<Decrypted>;
  close(): void;
}

/**
 * Why a decryption failed, in the terms a BTCPay Server acts on:
 * - `not_delegated`: the merchant has not delegated to this helper's key for this token, or the delegation expired;
 * - `not_entitled`: the merchant itself may not read this amount (it was not a party to the transfer);
 * - `retry_later`: a transient condition (a delegation still propagating, a rate limit); ask again later;
 * - `upstream_failed`: Zama's relayer or the chain failed.
 */
export type FailureKind = 'not_delegated' | 'not_entitled' | 'retry_later' | 'upstream_failed';

export class DecryptFailure extends Error {
  readonly kind: FailureKind;

  constructor(kind: FailureKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DecryptFailure';
    this.kind = kind;
  }
}
