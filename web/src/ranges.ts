/** Reads the blocks `start` to `end`, both included. */
export type ReadRange<T> = (start: bigint, end: bigint) => Promise<readonly T[]>;

/**
 * Reads from one node, and from another the blocks that the first no longer has. Public nodes drop the receipts of older
 * blocks, and then refuse every range with a block that may hold what was asked for; the others they still answer, from
 * the block headers. So a refused range is halved until `oldWidth` blocks are left, the most the other node is asked for.
 */
export function fromTwoNodes<T>({ read, isDropped, readOld, oldWidth }: TwoNodes<T>): ReadRange<T> {
  return async function readBoth(start, end): Promise<readonly T[]> {
    try {
      return await read(start, end);
    } catch (error) {
      if (!isDropped(error)) throw error;
    }
    if (end - start < oldWidth) return readOld(start, end);
    const middle = (start + end) / 2n;
    const halves = await Promise.all([readBoth(start, middle), readBoth(middle + 1n, end)]);
    return halves.flat();
  };
}

interface TwoNodes<T> {
  readonly read: ReadRange<T>;
  /** Whether `read` refused a range because the node has dropped a part of it. */
  readonly isDropped: (error: unknown) => boolean;
  readonly readOld: ReadRange<T>;
  readonly oldWidth: bigint;
}

interface RangeOptions {
  /** Blocks per request. */
  readonly width: bigint;
  /** Requests under way side by side. */
  readonly atOnce?: number;
  /** Hears how much has been read, from 0 to 1. */
  readonly onProgress?: (share: number) => void;
}

/** Reads the blocks `from` to `to`, `width` at a time, and returns what was found in the chain's order. */
export async function readRanges<T>(
  from: bigint,
  to: bigint,
  read: ReadRange<T>,
  { width, atOnce = 4, onProgress }: RangeOptions,
): Promise<T[]> {
  const starts: bigint[] = [];
  for (let start = from; start <= to; start += width) starts.push(start);
  const found: (readonly T[])[] = [];
  let next = 0;
  let done = 0;
  let hasFailed = false;

  function report(): void {
    // Nobody waits for the others any more once one of them has failed.
    if (!hasFailed) onProgress?.(++done / starts.length);
  }

  async function work(): Promise<void> {
    for (let index = next++; !hasFailed; index = next++) {
      const start = starts[index];
      if (start === undefined) return;
      const end = start + width - 1n < to ? start + width - 1n : to;
      found[index] = await read(start, end);
      report();
    }
  }

  try {
    await Promise.all(Array.from({ length: atOnce }, work));
  } catch (error) {
    hasFailed = true;
    throw error;
  }
  return found.flat();
}
