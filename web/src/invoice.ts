import { formatUnits, getAddress, isAddress, isHex, parseUnits, type Address, type Hex } from 'viem';

/** The token's decimals: Zama's confidential USDC has 6, like USDC. */
const DECIMALS = 6;
/** The largest amount an euint64 holds. */
const MAX_UNITS = 2n ** 64n - 1n;
/** The smallest round sum the pay page mints or shields: 100 tokens. */
const SMALLEST_ROUND_SUM = 100n * 10n ** BigInt(DECIMALS);

/** What the checkout page needs to take one payment. It comes in the page's link, from BTCPay Server or the demo store. */
export interface Invoice {
  /** The address that receives the payment. */
  readonly merchant: Address;
  /** The amount due, in the token's smallest units. */
  readonly amount: bigint;
  /** The merchant's 32-byte reference for the invoice, which the payment carries on chain. */
  readonly ref: Hex;
  /**
   * The ConfidentialCheckout contract to pay through. The pages know it from their build, and no link can name another:
   * for an hour it may move all of the customer's cUSDC.
   */
  readonly checkout: Address;
  /** What is being paid for, shown to the payer as text. */
  readonly label: string | undefined;
  /** Where the "back to the store" link goes: only to the host that the page is on. */
  readonly returnUrl: string | undefined;
}

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** Reads an amount typed or passed as text ("12.5") into token units; `undefined` when it is not a valid amount. */
export function parseAmount(text: string): bigint | undefined {
  const trimmed = text.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const decimals = trimmed.split('.')[1]?.length ?? 0;
  if (decimals > DECIMALS) return undefined;
  const units = parseUnits(trimmed, DECIMALS);
  return units > 0n && units <= MAX_UNITS ? units : undefined;
}

/** Token units as text with at least two decimals: 12500000n is "12.50". */
export function formatAmount(units: bigint): string {
  const [whole, fraction = ''] = formatUnits(units, DECIMALS).split('.');
  return `${whole ?? '0'}.${fraction.padEnd(2, '0')}`;
}

/**
 * The smallest of 100, 1,000, 10,000… tokens that covers `units`. Shielding is public, since the chain shows the USDC
 * going in, so the pay page mints and shields round sums: shielding the exact amount of an invoice just before paying
 * it would give away the amount that the payment hides.
 */
export function roundSum(units: bigint): bigint {
  let sum = SMALLEST_ROUND_SUM;
  while (sum < units) sum *= 10n;
  return sum;
}

/** What the pay page offers before paying: nothing, or a round sum of test USDC to mint or of USDC to shield. */
export type FundingStep = { readonly kind: 'none' } | { readonly kind: 'mint' | 'shield'; readonly units: bigint };

/**
 * The step that covers `amount`, given the cUSDC the page knows the payer holds (`covered`: none while the balance is
 * hidden) and the payer's public USDC. It always moves a round sum: shielding a public balance that happens to equal
 * the shortfall would show the amount as plainly as shielding the shortfall itself.
 */
export function fundingStep(amount: bigint, covered: bigint, publicUsdc: bigint): FundingStep {
  const missing = amount - covered;
  if (missing <= 0n) return { kind: 'none' };
  const units = roundSum(missing);
  return { kind: publicUsdc < units ? 'mint' : 'shield', units };
}

/** A fresh random invoice reference. */
export function newRef(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * What a link to a page carries: in its query, from BTCPay Server, or behind a "#", from the demo store. A browser keeps
 * that part to itself, so whoever hosts the demo is not told what is being bought.
 */
export function linkParameters({ search, hash }: Pick<Location, 'search' | 'hash'>): URLSearchParams {
  const query = new URLSearchParams(search);
  // Social networks add a query of their own to the links that people post.
  return query.has('merchant') ? query : new URLSearchParams(hash.slice(1));
}

/** Reads an invoice from what its link carries, for a page on `host` that was built for the contract `checkout`. */
export function parseInvoice(params: URLSearchParams, checkout: Address | undefined, host: string): Parsed<Invoice> {
  if (checkout === undefined) return { ok: false, error: 'No checkout contract is set for this network yet.' };

  const merchant = params.get('merchant') ?? '';
  if (!isAddress(merchant, { strict: false })) return { ok: false, error: 'The link names no valid merchant address.' };

  const amount = parseAmount(params.get('amount') ?? '');
  if (amount === undefined) return { ok: false, error: 'The link names no valid amount.' };

  const ref = params.get('ref') ?? '';
  if (!isHex(ref, { strict: true }) || ref.length !== 66) {
    return { ok: false, error: 'The link names no valid invoice reference (32 bytes in hex).' };
  }

  const labelText = params.get('label')?.trim().slice(0, 120);
  const label = labelText === undefined || labelText === '' ? undefined : labelText;
  const returnText = params.get('return') ?? undefined;
  const returnUrl = returnText !== undefined && isOn(host, returnText) ? returnText : undefined;

  return {
    ok: true,
    value: {
      merchant: getAddress(merchant),
      amount,
      ref: ref.toLowerCase() as Hex,
      checkout,
      label,
      returnUrl,
    },
  };
}

/** The demo store's link to the checkout page for an invoice, relative to `page` (for example "pay.html"). */
export function invoiceUrl(page: string, invoice: Omit<Invoice, 'checkout'>): string {
  const params = new URLSearchParams({
    merchant: invoice.merchant,
    amount: formatUnits(invoice.amount, DECIMALS),
    ref: invoice.ref,
  });
  if (invoice.label !== undefined) params.set('label', invoice.label);
  if (invoice.returnUrl !== undefined) params.set('return', invoice.returnUrl);
  return `${page}#${params.toString()}`;
}

/** Whether `text` is an http(s) address on `host`. */
function isOn(host: string, text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.host === host;
}
