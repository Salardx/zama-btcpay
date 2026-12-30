/** A message a person can act on, from whatever a wallet, the SDK or a node threw. */
export function describeError(error: unknown): string {
  // viem and Zama's SDK wrap what the wallet threw.
  if (comesFrom(error, 4001, 'SIGNING_REJECTED', 'ACTION_REJECTED')) return 'Cancelled in the wallet.';
  if (comesFrom(error, 4100)) {
    return 'The wallet does not let this page use this account. Reload the page and connect the account again.';
  }
  if (!(error instanceof Error)) return String(error);
  const { code, shortMessage, details, cause } = error as {
    code?: unknown;
    shortMessage?: unknown;
    details?: unknown;
    cause?: unknown;
  };
  if (code === 'NOT_ENTITLED') return "Refused: Zama's access list on chain does not let this address read it.";
  const text = typeof shortMessage === 'string' ? shortMessage : error.message;
  // viem starts a new line for the reason: 'The contract function "pay" reverted with the following reason:'.
  const [first = text, reason = ''] = text.split('\n');
  const message = first.endsWith(':') ? `${first} ${reason}` : first;
  // What viem said, where Zama's SDK says no more than "Transaction failed during setOperator".
  if (typeof shortMessage !== 'string' && cause instanceof Error) {
    const why = describeError(cause);
    return message.includes(why) ? message : `${message.replace(/\.$/, '')}: ${why}`;
  }
  // What the node itself said, where viem says no more than "RPC Request failed."
  if (typeof details !== 'string' || details.length > 120 || details.includes('\n') || message.includes(details)) {
    return message;
  }
  return `${message} (${details})`;
}

/** Whether the error, or one that it was made of, has one of these codes. */
function comesFrom(error: unknown, ...codes: unknown[]): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
  return codes.includes(code) || (cause !== undefined && comesFrom(cause, ...codes));
}
