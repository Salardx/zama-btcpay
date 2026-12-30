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

/** What `task` brings, or undefined when it takes longer than `ms`: then nobody waits for it any more. */
export function waitAtMost<T>(ms: number, task: Promise<T>): Promise<T | undefined> {
  return Promise.race([task, new Promise<undefined>((resolve) => setTimeout(resolve, ms))]);
}

interface PatienceOptions {
  /** Whether a failure is for good: then nothing is asked again. */
  readonly isFinal?: (error: unknown) => boolean;
  /** The pauses before the second try, the third, and so on; the try after the last one decides. */
  readonly pausesMs?: Iterable<number>;
}

/**
 * Asks, and asks again after a failure: a public node may count the requests of an address, or be out of reach for a
 * moment.
 */
export async function patiently<T>(
  ask: () => Promise<T>,
  { isFinal = () => false, pausesMs = [1_000, 2_000, 4_000, 8_000] }: PatienceOptions = {},
): Promise<T> {
  for (const pause of pausesMs) {
    try {
      return await ask();
    } catch (error) {
      if (isFinal(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  return ask();
}
