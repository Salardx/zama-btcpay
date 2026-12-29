import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import {
  createPublicClient,
  custom,
  encodeEventTopics,
  numberToHex,
  pad,
  type Address,
  type Hex,
  type LogTopic,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import { checkoutAbi } from '../src/abi.ts';
import { settled } from '../src/settled.ts';

const SENT: Hex = `0x${'ab'.repeat(32)}`;
const SECOND: Hex = `0x${'cd'.repeat(32)}`;
const OTHERS: Hex = `0x${'ef'.repeat(32)}`;
const REF: Hex = `0x${'12'.repeat(32)}`;
const CHECKOUT: Address = `0x${'11'.repeat(20)}`;
const MERCHANT: Address = `0x${'22'.repeat(20)}`;
const PAYER: Address = `0x${'33'.repeat(20)}`;
const RELAYER: Address = `0x${'44'.repeat(20)}`;
const STRANGER: Address = `0x${'55'.repeat(20)}`;
const WORD = pad('0x0', { size: 32 });
/** The number of the payer's next transaction, which is the payment. */
const NUMBER = 40;

interface Payment {
  readonly contract: Address;
  readonly invoiceRef: Hex;
  readonly merchant: Address;
  readonly payer: Address;
}
const THIS: Payment = { contract: CHECKOUT, invoiceRef: REF, merchant: MERCHANT, payer: PAYER };

/** A transaction as the page's node has it. */
interface Transaction {
  readonly hash: Hex;
  readonly from?: Address;
  readonly nonce?: number;
  /** The block it is in; none while it waits. */
  readonly block?: number;
  readonly hasFailed?: boolean;
  /** The payment that it made. */
  readonly paid?: Payment;
}

/** What the page's node says in a second. */
interface Second {
  readonly knows?: readonly Transaction[];
  /** The numbers of accounts that sent something the node has no transaction of. */
  readonly counts?: Readonly<Record<Address, number>>;
  /** Questions that fail, and those that never get an answer. */
  readonly refused?: readonly string[];
  readonly lost?: readonly string[];
}

const waiting: Transaction = { hash: SENT };
const mined: Transaction = { hash: SENT, block: 1_001, paid: THIS };
const spedUp: Transaction = { hash: SECOND, block: 1_001, paid: THIS };
const cancellation: Transaction = { hash: SECOND, block: 1_001 };

/** The answers of the page's node. Its newest block is 1,001 in the first second, 1,002 in the next, and so on. */
function answer({ knows = [], counts = {} }: Second, second: number, method: string, params: readonly unknown[]) {
  const [hash] = params;
  const found = knows.find((transaction) => transaction.hash === hash);
  switch (method) {
    case 'eth_blockNumber':
      return numberToHex(1_000 + second);
    case 'eth_getTransactionByHash':
      return found === undefined ? null : transactionOf(found);
    case 'eth_getTransactionReceipt':
      return found?.block === undefined ? null : receiptOf(found, found.block);
    case 'eth_getTransactionCount': {
      const sender = params[0] as Address;
      const used = knows.filter(({ from = PAYER, block }) => from === sender && block !== undefined);
      return numberToHex(Math.max(counts[sender] ?? NUMBER, ...used.map(({ nonce = NUMBER }) => nonce + 1)));
    }
    case 'eth_getLogs': {
      const filter = params[0] as { address?: Address; topics: LogTopic[]; fromBlock: Hex; toBlock: Hex };
      return knows.flatMap(({ hash, block, paid }) => {
        if (block === undefined || paid === undefined) return [];
        const topics = topicsOf(paid);
        const isWanted =
          (filter.address === undefined || filter.address === paid.contract) &&
          block >= Number(filter.fromBlock) &&
          block <= Number(filter.toBlock) &&
          filter.topics.every((topic, index) => topic === null || topic === topics[index]);
        return isWanted ? [logOf(hash, block, paid.contract, topics)] : [];
      });
    }
    default:
      throw new Error(`Not expected: ${method}`);
  }
}

const topicsOf = ({ invoiceRef, merchant, payer }: Payment) =>
  encodeEventTopics({ abi: checkoutAbi, eventName: 'InvoicePaid', args: { invoiceRef, merchant, payer } });

const transactionOf = ({ hash, from = PAYER, nonce = NUMBER, block }: Transaction) => ({
  ...{ hash, from, to: CHECKOUT, nonce: numberToHex(nonce), value: '0x0', gas: '0x1', gasPrice: '0x1', input: '0x' },
  ...{ blockHash: block === undefined ? null : WORD, blockNumber: block === undefined ? null : numberToHex(block) },
  ...{ transactionIndex: block === undefined ? null : '0x0', type: '0x0', v: '0x0', r: WORD, s: WORD },
});

const receiptOf = ({ hash, from = PAYER, hasFailed = false }: Transaction, block: number) => ({
  ...{ transactionHash: hash, transactionIndex: '0x0', blockHash: WORD, blockNumber: numberToHex(block) },
  ...{ status: hasFailed ? '0x0' : '0x1', from, to: CHECKOUT, contractAddress: null, logs: [], logsBloom: '0x' },
  ...{ type: '0x0', cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1' },
});

const logOf = (hash: Hex, block: number, address: Address, topics: readonly LogTopic[]) => ({
  ...{ address, topics, data: `${WORD}${WORD.slice(2)}`, transactionHash: hash, transactionIndex: '0x0' },
  ...{ logIndex: '0x0', removed: false, blockHash: WORD, blockNumber: numberToHex(block) },
});

/** What the wallet's own node says of the payment. */
type Wallet = () => Promise<{ readonly from: Address; readonly nonce: number }>;
const knowing: Wallet = () => Promise.resolve({ from: PAYER, nonce: NUMBER });
const unknowing: Wallet = () => Promise.reject(new Error('Nothing by that hash.'));
const silent: Wallet = () => new Promise(() => undefined);

/**
 * Waits for the payment while the page's node goes through these seconds; the last one stays. Returns what came of it
 * and in which second, or no outcome when it still waits half a minute after the last one.
 */
async function wait(seconds: readonly Second[], { wallet = knowing, after = 1_000n } = {}) {
  let second = 1;
  let isOver = false;
  const asked: { readonly method: string; readonly params: readonly unknown[]; readonly second: number }[] = [];
  const client = createPublicClient({
    chain: bscTestnet,
    transport: custom(
      {
        request({ method, params = [] }: { method: string; params?: readonly unknown[] }) {
          asked.push({ method, params, second });
          const now = seconds[Math.min(second, seconds.length) - 1] ?? {};
          if (isOver || now.lost?.includes(method) === true) return new Promise(() => undefined);
          return now.refused?.includes(method) === true
            ? Promise.reject(new Error('Rate limit exceeded'))
            : Promise.resolve(answer(now, second, method, params));
        },
      },
      { retryCount: 0 },
    ),
  });
  const payment = { hash: SENT, checkout: CHECKOUT, ref: REF, merchant: MERCHANT, payer: PAYER, after, slot: wallet() };
  let outcome: string | undefined;
  settled(client, payment, 10n).then(
    (receipt) => {
      outcome = receipt === undefined ? 'nothing was paid' : `${receipt.status}: ${receipt.transactionHash}`;
    },
    (error: unknown) => {
      outcome = String(error);
    },
  );
  // Everything that can be answered in a second is, before the next one.
  const rest = () => new Promise((resolve) => setImmediate(resolve));
  for (; second <= seconds.length + 30; second++) {
    await rest();
    if (outcome !== undefined) break;
    mock.timers.tick(1_000);
  }
  // Once it has ended it asks nothing more. A wait that has not is left without answers, so that the test can end.
  isOver = true;
  const count = asked.length;
  mock.timers.tick(1_000);
  await rest();
  if (outcome !== undefined) assert.equal(asked.length, count, 'It goes on asking.');
  return { outcome, second, asked: (method: string) => asked.filter((question) => question.method === method) };
}

const paidBy = (hash: Hex) => `success: ${hash}`;
const times = (count: number, second: Second) => Array.from({ length: count }, () => second);

void describe('waiting for a payment to end', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  void it('returns its receipt once a block has it, and looks for no other before', async () => {
    const { outcome, second, asked } = await wait([{}, { knows: [waiting] }, { knows: [mined] }]);
    assert.deepEqual([outcome, second], [paidBy(SENT), 3]);
    assert.deepEqual(
      asked('eth_getLogs').filter((question) => question.second < 3),
      [],
    );
  });

  void it('returns the receipt of a payment that failed', async () => {
    const failed = { ...mined, hasFailed: true, paid: undefined };
    const { outcome } = await wait([{ knows: [waiting] }, { knows: [failed] }]);
    assert.equal(outcome, `reverted: ${SENT}`);
  });

  void it('asks again whatever got no answer', async () => {
    const refused = ['eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getTransactionCount'];
    const { outcome, second } = await wait([...times(30, { refused }), { knows: [mined] }]);
    assert.deepEqual([outcome, second], [paidBy(SENT), 31]);
  });

  void it('does not hold the receipt back when another question is lost', async () => {
    const lost = ['eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getLogs'];
    for (const wallet of [knowing, silent]) {
      const { outcome, second } = await wait([{ lost }, { lost, knows: [mined] }], { wallet });
      assert.deepEqual([outcome, second], [paidBy(SENT), 2]);
    }
  });

  void it('finds the payment that took its place', async () => {
    const late = { ...spedUp, block: 1_003 };
    // Where the first one stood comes from the wallet's node, or from the page's, which forgets it once it is replaced.
    for (const wallet of [knowing, unknowing, silent]) {
      const seconds = [{ knows: [waiting] }, {}, { knows: [late] }];
      const { outcome, second, asked } = await wait(seconds, { wallet, after: 974n });
      assert.deepEqual([outcome, second], [paidBy(SECOND), 3]);
      // Every block since the sending, as many at a time as the node looks through.
      const ranges = asked('eth_getLogs').map(({ params }) => params[0] as { fromBlock: Hex; toBlock: Hex });
      assert.deepEqual(
        ranges.map(({ fromBlock, toBlock }) => [Number(fromBlock), Number(toBlock)]),
        [
          [975, 984],
          [985, 994],
          [995, 1_003],
        ],
      );
    }
  });

  void it('finds it too when no node knew the first one, once that is no longer new', async () => {
    for (const wallet of [unknowing, silent]) {
      const { outcome, second } = await wait([{ knows: [spedUp] }], { wallet });
      assert.deepEqual([outcome, second], [paidBy(SECOND), 4]);
      const late = { ...spedUp, block: 1_006 };
      const later = await wait([...times(5, {}), { knows: [late] }], { wallet });
      assert.deepEqual([later.outcome, later.second], [paidBy(SECOND), 6]);
    }
  });

  void it('says that nothing was paid when the one in its place did not pay, once it is sure', async () => {
    const known = await wait([{ knows: [waiting] }, { knows: [cancellation] }], { wallet: unknowing });
    assert.deepEqual([known.outcome, known.second], ['nothing was paid', 11]);
    // The first one was too cheap for the page's node: the wallet's alone had it.
    const cheap = await wait([{}, { knows: [cancellation] }]);
    assert.deepEqual([cheap.outcome, cheap.second], ['nothing was paid', 11]);
  });

  void it('is not sure while the node is behind, or gives no answer', async () => {
    const used = { counts: { [PAYER]: NUMBER + 1 } };
    for (const refused of ['eth_getLogs', 'eth_getTransactionReceipt', 'eth_getTransactionCount']) {
      const unanswered = times(30, { ...used, refused: [refused] });
      const { outcome } = await wait([...unanswered, ...times(9, used), { knows: [spedUp] }]);
      assert.equal(outcome, paidBy(SECOND), refused);
    }
  });

  void it('goes on while nobody knows what became of it', async () => {
    const { outcome, second } = await wait([...times(50, {}), { knows: [mined] }], { wallet: unknowing });
    assert.deepEqual([outcome, second], [paidBy(SENT), 51]);
  });

  void it('goes by the account that sent it, which need not be that of the payer', async () => {
    // Far behind the number of the payer's next transaction, and far ahead of it.
    for (const nonce of [3, 50_000]) {
      const relayed = { from: RELAYER, nonce };
      const wallet: Wallet = () => Promise.resolve(relayed);
      const pending = times(30, { counts: { [RELAYER]: nonce }, knows: [{ ...waiting, ...relayed }] });
      const itself = await wait([...pending, { knows: [{ ...mined, ...relayed }] }], { wallet });
      assert.deepEqual([itself.outcome, itself.second], [paidBy(SENT), 31]);
      // The payer has paid another part of the invoice, with a transaction that happens to have the same number.
      const part = { ...spedUp, hash: OTHERS, nonce };
      const again = await wait([...pending, { knows: [part, { ...spedUp, ...relayed }] }], { wallet });
      assert.deepEqual([again.outcome, again.second], [paidBy(SECOND), 31]);
    }
  });

  void it('takes no other payment for this one', async () => {
    // Another part of the same invoice, paid in another window: only its number tells it apart.
    const part = { ...spedUp, hash: OTHERS, nonce: NUMBER - 1 };
    const cancelled = await wait([{ knows: [waiting, part] }, { knows: [cancellation, part] }]);
    assert.deepEqual([cancelled.outcome, cancelled.second], ['nothing was paid', 11]);
    const replaced = await wait([{ knows: [waiting, part] }, { knows: [part, spedUp] }]);
    assert.equal(replaced.outcome, paidBy(SECOND));

    // With no number to go by, it is the event that has to match.
    for (const other of [
      { contract: STRANGER },
      { invoiceRef: WORD },
      { merchant: STRANGER },
      { payer: STRANGER },
    ] satisfies Partial<Payment>[]) {
      const foreign = { ...spedUp, hash: OTHERS, from: STRANGER, paid: { ...THIS, ...other } };
      const seconds = [...times(20, { knows: [foreign] }), { knows: [foreign, spedUp] }];
      const { outcome } = await wait(seconds, { wallet: unknowing });
      assert.equal(outcome, paidBy(SECOND), JSON.stringify(other));
    }
  });
});
