interface Work<T, R> {
  readonly work: (item: T) => Promise<R>;
  /** The most items under way. */
  readonly atOnce: number;
  /** Hears after each item how many are done. */
  readonly onDone?: ((count: number) => void) | undefined;
}

/** Works on `items`, and returns the results in their order. After a failure it begins no other, and is silent. */
export async function workThrough<T, R>(items: readonly T[], { work, atOnce, onDone }: Work<T, R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let done = 0;
  let hasFailed = false;

  function report(): void {
    // Nobody waits for the others any more once one of them has failed.
    if (!hasFailed) onDone?.(++done);
  }

  async function worker(): Promise<void> {
    for (let index = next++; index < items.length && !hasFailed; index = next++) {
      results[index] = await work(items[index] as T);
      report();
    }
  }

  try {
    await Promise.all(Array.from({ length: atOnce }, worker));
  } catch (error) {
    hasFailed = true;
    throw error;
  }
  return results;
}

/** Into how many ranges a refused one is split: that takes as many requests as halving it, in half the rounds. */
const PARTS = 4n;

/** Blocks, `start` and `end` included. */
interface Range {
  readonly start: bigint;
  readonly end: bigint;
}

/** What a node gave of a range of blocks, in the chain's order. */
interface Reading<T> {
  readonly found: readonly T[];
  /** The blocks that may hold more, which the node has dropped. */
  readonly dropped: readonly bigint[];
}

interface RangeOptions<T> {
  /** Reads the blocks `start` to `end`, both included. */
  readonly read: (start: bigint, end: bigint) => Promise<readonly T[]>;
  /** Whether the node refused because it has dropped a part of the range. Without it, every refusal is a failure. */
  readonly isDropped?: (error: unknown) => boolean;
  /** Blocks per request. */
  readonly width: bigint;
  /** The most requests under way. */
  readonly atOnce?: number;
  /** Hears how much has been read, from 0 to 1. */
  readonly onProgress?: (share: number) => void;
}

/**
 * Reads the blocks `from` to `to`, `width` at a time. Public nodes drop the receipts of older blocks, and then refuse
 * every range with a block that may hold what was asked for; the others they still answer, from the block headers. So a
 * refused range is split until each such block stands alone.
 */
export async function readRanges<T>(
  from: bigint,
  to: bigint,
  { read, isDropped = () => false, width, atOnce = 4, onProgress }: RangeOptions<T>,
): Promise<Reading<T>> {
  const answers: { readonly start: bigint; readonly found: readonly T[] }[] = [];
  const dropped: bigint[] = [];
  let left = to - from + 1n;

  /** Reads one range, and returns what is to be read in its place when it was refused. */
  async function readRange({ start, end }: Range): Promise<readonly Range[]> {
    try {
      answers.push({ start, found: await read(start, end) });
    } catch (error) {
      if (!isDropped(error)) throw error;
      if (start < end) return split({ start, end }, (end - start) / PARTS + 1n);
      dropped.push(start);
    }
    left -= end - start + 1n;
    return [];
  }

  const onDone = () => onProgress?.(1 - Number(left) / Number(to - from + 1n));
  let ranges = split({ start: from, end: to }, width);
  while (ranges.length > 0) ranges = (await workThrough(ranges, { work: readRange, atOnce, onDone })).flat();
  return {
    found: answers.toSorted((a, b) => Number(a.start - b.start)).flatMap(({ found }) => found),
    dropped: dropped.toSorted((a, b) => Number(a - b)),
  };
}

function split({ start, end }: Range, width: bigint): Range[] {
  const ranges: Range[] = [];
  for (let at = start; at <= end; at += width) {
    ranges.push({ start: at, end: at + width - 1n < end ? at + width - 1n : end });
  }
  return ranges;
}
