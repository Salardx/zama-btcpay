import { zeroHash, type Hex } from 'viem';

import type { EncryptedAmount } from './decrypted.ts';

/** What a store was paid in a month. */
export interface MonthTotal extends EncryptedAmount {
  readonly month: number;
}

/**
 * The totals of the months from `first` on, as the chain gives them, without the months in which nothing was paid. One
 * that is among those from `before` stays the same object, with what was decrypted of it: a payment gives its month a
 * new encrypted number.
 */
export function monthTotals(first: number, amounts: readonly Hex[], before: readonly MonthTotal[]): MonthTotal[] {
  return amounts.flatMap((amount, i) =>
    amount === zeroHash ? [] : [before.find((total) => total.amount === amount) ?? { month: first + i, amount }],
  );
}

/** The sum of these months, once each of them is decrypted. */
export function sumOf(totals: readonly MonthTotal[], first: number, last: number): bigint | undefined {
  let sum = 0n;
  for (const { month, clear } of totals) {
    if (month < first || month > last) continue;
    if (clear === undefined) return undefined;
    sum += clear;
  }
  return sum;
}
