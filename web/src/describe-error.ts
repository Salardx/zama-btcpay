/** A message a person can act on, from whatever a wallet, the SDK or a node threw. */
export function describeError(error: unknown): string {
  const { code, shortMessage, details } = (error ?? {}) as Record<string, unknown>;
  if (code === 4001 || code === 'SIGNING_REJECTED' || code === 'ACTION_REJECTED') return 'Cancelled in the wallet.';
  if (!(error instanceof Error)) return String(error);
  const text = typeof shortMessage === 'string' ? shortMessage : error.message;
  // viem starts a new line for the reason: 'The contract function "pay" reverted with the following reason:'.
  const [first = text, reason = ''] = text.split('\n');
  const message = first.endsWith(':') ? `${first} ${reason}` : first;
  // What the node itself said, where viem says no more than "RPC Request failed."
  if (typeof details !== 'string' || details.length > 120 || details.includes('\n') || message.includes(details)) {
    return message;
  }
  return `${message} (${details})`;
}
