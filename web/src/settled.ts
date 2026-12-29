import {
  TransactionReceiptNotFoundError,
  isAddressEqual,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';

import { checkoutAbi } from './abi.ts';
import { readRanges } from './ranges.ts';

/** The account that sent a transaction, and the transaction's number there. Only one with the same two gets into a block. */
interface Slot {
  /** Not always the payer: some wallets have others send their transactions. */
  readonly from: Address;
  readonly nonce: number;
}

/** A payment that the wallet has sent. */
interface SentPayment {
  readonly hash: Hex;
  readonly checkout: Address;
  readonly ref: Hex;
  readonly merchant: Address;
  readonly payer: Address;
  /** The newest block when it was sent, or one from before. */
  readonly after: bigint;
  /** From the wallet's own node. The page's may never hear of it: a node turns down what pays too little for it. */
  readonly slot: Promise<Slot>;
}

/** Between two rounds of questions. */
const PAUSE_MS = 1_000;
/** For so many rounds of questions the page's node may just not have heard of the payment yet. */
const NEW = 3;
/**
 * How often a payment has to be missing before it counts as gone. A public node spreads the questions over several others,
 * and one of them may be some blocks behind.
 */
const SURE = 10;

/**
 * Waits for a payment to end, however long that takes, and returns the receipt of the transaction that made it. This can
 * be another than the wallet named: speeding a transaction up or cancelling it sends a second one into the same slot, and
 * one of the two gets into a block. Returns undefined when it was the other one, and it paid nothing. The node is asked
 * for the logs of `logBlocks` blocks at a time, the most that it looks through.
 */
export async function settled(
  client: PublicClient,
  { hash, checkout, ref, merchant, payer, after, slot }: SentPayment,
  logBlocks: bigint,
): Promise<TransactionReceipt | undefined> {
  /** Kept once it is known, for a node forgets a transaction that was replaced. */
  let known: Slot | undefined;
  let isOver = false;
  slot.then((found) => {
    known ??= found;
  }, unanswered);

  // A question that fails has no answer, null, which is not the answer "none", undefined: the next round asks it again.
  const receiptOf = (transaction: Hex) => client.getTransactionReceipt({ hash: transaction }).catch(noneOrUnanswered);
  const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS));

  /** Ends once a block has the transaction that the wallet named. */
  async function itself(): Promise<TransactionReceipt | undefined> {
    while (!isOver) {
      const receipt = await receiptOf(hash);
      if (receipt) return receipt;
      await pause();
    }
    return undefined;
  }

  /** Ends once a block has another one in its slot, with the receipt if that one paid. */
  async function another(): Promise<TransactionReceipt | undefined> {
    for (let round = 1, missing = 0; !isOver; round++) {
      const isUsed = await isSlotUsed().catch(unanswered);
      if (isUsed ?? round > NEW) {
        const [receipt, found] = await Promise.all([receiptOf(hash), payment().catch(unanswered)]);
        if (receipt) return receipt;
        if (found) return found;
        if (isUsed && receipt === undefined && found === undefined && ++missing === SURE) return undefined;
      }
      await pause();
    }
    return undefined;
  }

  async function isSlotUsed(): Promise<boolean> {
    known ??= await client.getTransaction({ hash });
    return (await client.getTransactionCount({ address: known.from })) > known.nonce;
  }

  /** The receipt of the payment that came out of the slot. */
  async function payment(): Promise<TransactionReceipt | undefined> {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const events = await readRanges(
      after + 1n,
      head,
      (fromBlock, toBlock) =>
        client.getContractEvents({
          address: checkout,
          abi: checkoutAbi,
          eventName: 'InvoicePaid',
          args: { invoiceRef: ref, merchant, payer },
          fromBlock,
          toBlock,
          strict: true,
        }),
      { width: logBlocks },
    );
    for (const { transactionHash } of events) {
      // The same customer may have paid another part of this invoice meanwhile, in another window. Nobody can tell the
      // two apart when no node knew the first one.
      if (known === undefined || isSame(known, await client.getTransaction({ hash: transactionHash }))) {
        return client.getTransactionReceipt({ hash: transactionHash });
      }
    }
    return undefined;
  }

  try {
    // Side by side, so that a lost question of one does not hold back what the other has found.
    return await Promise.race([itself(), another()]);
  } finally {
    isOver = true;
  }
}

function isSame(one: Slot, other: Slot): boolean {
  return isAddressEqual(one.from, other.from) && one.nonce === other.nonce;
}

function unanswered(): null {
  return null;
}

function noneOrUnanswered(error: unknown): undefined | null {
  return error instanceof TransactionReceiptNotFoundError ? undefined : null;
}
