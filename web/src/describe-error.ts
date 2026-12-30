/** A message a person can act on, from whatever a wallet, the SDK or a node threw. */
export function describeError(error: unknown): string {
  if (isRefusal(error)) return 'Cancelled in the wallet.';
  if (!(error instanceof Error)) return String(error);
  const { shortMessage, details } = error as { shortMessage?: unknown; details?: unknown };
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

/** Whether the person said no in the wallet. viem and Zama's SDK wrap what the wallet threw. */
function isRefusal(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
  if (code === 4001 || code === 'SIGNING_REJECTED' || code === 'ACTION_REJECTED') return true;
  return cause !== undefined && isRefusal(cause);
}
