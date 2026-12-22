/**
 * Reads until `done` accepts the answer, at most `tries` times, `delayMs` apart, and returns the last answer.
 *
 * A public RPC endpoint balances its calls over several nodes, and one a block behind still answers with the state
 * from before a transaction whose receipt the page has just seen. After a confirmed step the page reads again
 * before it believes an older value; after `tries` reads the chain's answer stands.
 */
export async function readUntil<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  {
    tries = 5,
    delayMs = 1_500,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: { tries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  let value = await read();
  for (let attempt = 1; attempt < tries && !done(value); attempt++) {
    await sleep(delayMs);
    value = await read();
  }
  return value;
}
