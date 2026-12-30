import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import {
  createPublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  http,
  numberToHex,
  type Hex,
} from 'viem';

import { checkoutAbi } from '../src/abi.ts';
import { readPayments } from '../src/payments.ts';

const LOGS_NODE = 'https://logs.invalid/';
const BLOCKS_NODE = 'https://blocks.invalid/';
const CHECKOUT = getAddress('0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae');
const MERCHANT = getAddress('0x8eb07abf793505f38adba6302e021aacd4815dbd');
const PAYER = getAddress('0x6e9879336610da8a0328f79244e6fe90040afe91');
const TOKEN = getAddress('0xbd875fbc6048461f703691793049da082cef9e78');
const PAGE = { from: 1n, to: 1_000n, checkout: CHECKOUT, merchant: MERCHANT, width: 400n, atOnce: 4 };

interface Call {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}
type Answer = { readonly result: unknown } | { readonly error: { readonly code: number; readonly message: string } };

/** The hash of the one transaction in a block. */
const txIn = (block: number) => numberToHex(block, { size: 32 });

/** The logs of a block with a payment for each of these indices. */
const logsOf = (block: number, indices: readonly number[]) =>
  indices.map((index) => ({
    address: CHECKOUT,
    topics: encodeEventTopics({
      abi: checkoutAbi,
      eventName: 'InvoicePaid',
      args: { invoiceRef: numberToHex(index, { size: 32 }), merchant: MERCHANT, payer: PAYER },
    }),
    data: encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [TOKEN, txIn(block)]),
    blockNumber: numberToHex(block),
    logIndex: numberToHex(index),
    transactionHash: txIn(block),
    removed: false,
  }));

void describe('readPayments', () => {
  /** The payments on the chain: the indices of their logs, by block. */
  const chain = new Map([
    [100, [0, 4]],
    [250, [1]],
    [700, [2]],
    [999, [0]],
  ]);
  /** Blocks whose logs the first node has dropped. In one of them only the header looks like a payment. */
  const dropped = [100, 500, 999];
  /** Blocks that the other node does not give. */
  let withheld: number[] = [];
  /** What the first node says to everything, if it says the same to everything. */
  let refusal: Answer | undefined;
  let asked: { url: string; method: string }[] = [];
  let ticking: ReturnType<typeof setInterval>;

  function logsNode({ method, params }: Call): Answer {
    if (refusal !== undefined) return refusal;
    assert.equal(method, 'eth_getLogs');
    const { fromBlock, toBlock } = params[0] as { fromBlock: Hex; toBlock: Hex };
    const isIn = (block: number) => block >= Number(fromBlock) && block <= Number(toBlock);
    if (dropped.some(isIn)) return { error: { code: 4444, message: 'pruned history unavailable' } };
    return {
      result: [...chain].filter(([block]) => isIn(block)).flatMap(([block, indices]) => logsOf(block, indices)),
    };
  }

  function blocksNode({ method, params }: Call): Answer {
    const block = Number(params[0]);
    if (withheld.includes(block)) return { result: null };
    const indices = chain.get(block);
    if (method === 'eth_getTransactionReceipt') return { result: { logs: logsOf(block, indices ?? []) } };
    assert.equal(method, 'eth_getBlockByNumber');
    const transactions = [{ hash: txIn(block), to: indices === undefined ? TOKEN : CHECKOUT, input: '0x' }];
    return { result: { number: params[0], transactions } };
  }

  beforeEach(() => {
    asked = [];
    withheld = [];
    refusal = undefined;
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const call = (await request.json()) as Call;
      asked.push({ url: request.url, method: call.method });
      const answer = request.url === LOGS_NODE ? logsNode(call) : blocksNode(call);
      return Response.json({ jsonrpc: '2.0', id: call.id, ...answer });
    });
    // The pauses pass a hundred times as fast.
    mock.timers.enable({ apis: ['setTimeout'] });
    ticking = setInterval(() => {
      mock.timers.tick(100);
    }, 1);
  });
  afterEach(() => {
    clearInterval(ticking);
    mock.timers.reset();
    mock.restoreAll();
  });

  const read = (onProgress: (text: string) => void = () => undefined) =>
    readPayments({
      ...PAGE,
      logsNode: createPublicClient({ transport: http(LOGS_NODE, { retryCount: 0 }) }),
      blocksNode: createPublicClient({ transport: http(BLOCKS_NODE, { retryCount: 0 }) }),
      onProgress,
    });
  const inBlocks = (payments: readonly { block: bigint; ref: Hex }[]) =>
    payments.map(({ block, ref }) => `${block}:${Number(ref)}`);

  void it('lists the payments that either node has, newest first', async () => {
    const said: string[] = [];
    const { payments, unread } = await read((text) => said.push(text));
    assert.deepEqual(inBlocks(payments), ['999:0', '700:2', '250:1', '100:4', '100:0']);
    assert.equal(unread, 0);
    assert.deepEqual(payments[0], {
      block: 999n,
      tx: txIn(999),
      ref: numberToHex(0, { size: 32 }),
      payer: PAYER,
      token: TOKEN,
      amount: txIn(999),
    });
    assert.ok(said.includes('Reading the chain… 100%'));
    assert.equal(said.at(-1), 'Reading older blocks from another node… 3 of 3');
  });

  void it('tells how many blocks neither node gives, and lists the other payments', async () => {
    withheld = [500, 999];
    const { payments, unread } = await read();
    assert.deepEqual(inBlocks(payments), ['700:2', '250:1', '100:4', '100:0']);
    assert.equal(unread, 2);
    const blocks = asked.filter(({ url, method }) => url === BLOCKS_NODE && method === 'eth_getBlockByNumber');
    assert.equal(blocks.length, 1 + 4 + 4);
  });

  void it('fails when the first node refuses for another reason, after it has asked again', async () => {
    refusal = { error: { code: -32005, message: 'limit exceeded' } };
    await assert.rejects(read(), /limit exceeded/);
    assert.ok(asked.length >= 5);
    assert.ok(asked.every(({ url }) => url === LOGS_NODE));
  });
});
