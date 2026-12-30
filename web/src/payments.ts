import { BaseError, getAddress, parseEventLogs, type Address, type Hex, type PublicClient } from 'viem';

import { checkoutAbi } from './abi.ts';
import { logsInBlock } from './block-logs.ts';
import { readRanges, workThrough } from './ranges.ts';
import { patiently } from './retry.ts';

export interface Payment {
  readonly block: bigint;
  readonly tx: Hex;
  readonly ref: Hex;
  readonly payer: Address;
  readonly token: Address;
  readonly amount: Hex;
  /** The amount in token units, once decrypted. */
  clear?: bigint;
}

interface PaymentsQuery {
  readonly checkout: Address;
  readonly merchant: Address;
  /** The first block and the last. */
  readonly from: bigint;
  readonly to: bigint;
  /** Blocks per request. */
  readonly width: bigint;
  /** The most requests under way. */
  readonly atOnce: number;
  /** Asked for logs; it drops them after a while. */
  readonly logsNode: Pick<PublicClient, 'getContractEvents'>;
  /** Asked for the blocks whose logs that one has dropped. */
  readonly blocksNode: Pick<PublicClient, 'getBlock' | 'getTransactionReceipt'>;
  readonly onProgress: (text: string) => void;
}

interface Payments {
  /** Newest first. */
  readonly payments: Payment[];
  /** How many blocks may hold more, and came from neither node. */
  readonly unread: number;
}

/**
 * A merchant's payments in a span of blocks, read in ranges that a public node accepts. Blocks that it has dropped come
 * from another node, one by one.
 */
export async function readPayments(query: PaymentsQuery): Promise<Payments> {
  const { checkout, merchant, from, to, width, atOnce, logsNode, blocksNode, onProgress } = query;
  const paid = { abi: checkoutAbi, eventName: 'InvoicePaid', args: { merchant }, strict: true } as const;
  const { found, dropped } = await readRanges(from, to, {
    read(fromBlock, toBlock) {
      const ask = () => logsNode.getContractEvents({ ...paid, address: checkout, fromBlock, toBlock });
      // The node takes some 300 calls at once, and then five a second.
      return patiently(ask, { isFinal: isDropped, pausesMs: [2_000, 4_000, 8_000, 16_000] });
    },
    isDropped,
    width,
    atOnce,
    onProgress(share) {
      onProgress(`Reading the chain… ${Math.floor(share * 100)}%`);
    },
  });
  let unread = 0;
  const older = await workThrough(dropped, {
    async work(block) {
      const ask = () => logsInBlock(blocksNode, checkout, block);
      const logs = await patiently(ask, { pausesMs: [500, 1_000, 2_000] }).catch(() => undefined);
      if (logs === undefined) unread += 1;
      return parseEventLogs({ ...paid, logs: logs ?? [] });
    },
    atOnce,
    onDone(count) {
      onProgress(`Reading older blocks from another node… ${count} of ${dropped.length}`);
    },
  });
  const logs = [...found, ...older.flat()].sort(
    (a, b) => Number(b.blockNumber - a.blockNumber) || b.logIndex - a.logIndex,
  );
  const payments = logs.map((log) => ({
    block: log.blockNumber,
    tx: log.transactionHash,
    ref: log.args.invoiceRef,
    payer: log.args.payer,
    token: getAddress(log.args.token),
    amount: log.args.amount,
  }));
  return { payments, unread };
}

/** Whether the node answered "pruned history unavailable": it has dropped the receipts of a block it would look into. */
function isDropped(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => (cause as { code?: unknown }).code === 4444) !== null;
}
