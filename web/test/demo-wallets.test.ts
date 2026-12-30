import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createWalletClient,
  custom,
  getAddress,
  keccak256,
  numberToHex,
  parseTransaction,
  recoverTransactionAddress,
  recoverTypedDataAddress,
  type EIP1193Provider,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getTransaction } from 'viem/actions';
import { bscTestnet } from 'viem/chains';

import { demoAddress, demoWallet, walletOf } from '../src/demo-wallets.ts';
import { describeError } from '../src/describe-error.ts';

const [poor, rich] = [1, 2].map(() => privateKeyToAccount(generatePrivateKey())) as [Account, Account];
type Account = ReturnType<typeof privateKeyToAccount>;

/** A node on which `rich` alone has money. `answers` come before its own; those that are errors are thrown. */
function nodeWith(answers: Record<string, unknown[]> = {}) {
  const asked: { method: string; params: unknown }[] = [];
  const request = ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    asked.push({ method, params });
    const next = answers[method]?.shift();
    if (next instanceof Error) return Promise.reject(next);
    if (next !== undefined) return Promise.resolve(next);
    if (method === 'eth_getBalance') {
      const [address] = params as [string];
      return Promise.resolve(numberToHex(getAddress(address) === rich.address ? 10n ** 16n : 0n));
    }
    if (method === 'eth_getTransactionByHash') return Promise.resolve(null);
    const plain: Record<string, Hex> = {
      eth_chainId: '0x61',
      eth_estimateGas: '0x186a0',
      eth_gasPrice: '0x5f5e100',
      eth_getTransactionCount: '0x7',
      eth_sendRawTransaction: `0x${'ab'.repeat(32)}`,
    };
    const answer = plain[method];
    return answer === undefined ? Promise.reject(new Error(`unexpected: ${method}`)) : Promise.resolve(answer);
  };
  const raw = () =>
    asked.filter(({ method }) => method === 'eth_sendRawTransaction').map(({ params }) => (params as [Hex])[0]);
  return { transport: custom({ request }, { retryCount: 0 }), asked, raw };
}

const refused = (message: string) => Object.assign(new Error(message), { code: -32_000 });

const clientOf = (provider: EIP1193Provider, address: Account['address']) =>
  createWalletClient({ account: address, chain: bscTestnet, transport: custom(provider) });
const pay = (provider: EIP1193Provider, address: Account['address']) =>
  clientOf(provider, address).sendTransaction({ to: poor.address, data: '0x1234' });
/** What the page says when `attempt` fails. */
const complaint = (attempt: Promise<unknown>) => attempt.then(() => 'It did not fail.', describeError);

void describe('the wallets of the demo site', { concurrency: true }, () => {
  void it('are the same for everybody', async () => {
    // web/src/config.ts names the store's address by itself. It needs what a build fills in.
    Object.assign(globalThis, { __CHECKOUT_ADDRESS__: null, __CHECKOUT_BLOCK__: null });
    const { DEMO_MERCHANT } = await import('../src/config.ts');
    assert.equal(demoAddress('store'), DEMO_MERCHANT);
    assert.equal(demoAddress('accountant'), '0x567367cca4F5177E1af2fCfF92CDEbfEf7b31190');
  });

  void it('are the same ones each time that a page asks, a stranger too', async () => {
    const { transport } = nodeWith();
    const asked = await Promise.all(
      [1, 2].map(() => demoWallet('stranger', transport).request({ method: 'eth_requestAccounts' })),
    );
    assert.deepEqual(asked[0], asked[1]);
    assert.notEqual(demoWallet('store', transport), demoWallet('stranger', transport));
  });

  void it('pay with an account that has money for gas, and stay with it', async () => {
    const { transport, raw } = nodeWith();
    const provider = walletOf([poor, rich, poor], transport);

    assert.deepEqual(await provider.request({ method: 'eth_requestAccounts' }), [rich.address]);
    assert.equal(await provider.request({ method: 'eth_chainId' }), '0x61');
    const hash = await pay(provider, rich.address);

    const [sent] = raw() as [Hex];
    assert.equal(hash, keccak256(sent));
    assert.equal(await recoverTransactionAddress({ serializedTransaction: sent as `0x02${string}` }), rich.address);
    const { chainId, data, gas, gasPrice, nonce, to } = parseTransaction(sent);
    assert.deepEqual(
      { chainId, data, gas, gasPrice, nonce, to: getAddress(to ?? '0x') },
      { chainId: 97, data: '0x1234', gas: 120_000n, gasPrice: 100_000_000n, nonce: 7, to: poor.address },
    );
  });

  void it('say so when none has any left', async () => {
    const said = /^The demo wallets are out of test BNB\. .* come back later\.$/;
    const { transport } = nodeWith();
    assert.match(await complaint(clientOf(walletOf([poor, poor], transport), poor.address).requestAddresses()), said);

    const spent = nodeWith({ eth_sendRawTransaction: [refused('insufficient funds for gas * price + value')] });
    assert.match(await complaint(pay(walletOf([rich], spent.transport), rich.address)), said);
  });

  void it('pay once when the answer is lost and the node refuses what it already has', async () => {
    for (const refusal of ['already known', 'nonce too low: next nonce 8, tx nonce 7', 'HTTP request failed.']) {
      const node = nodeWith({
        eth_sendRawTransaction: [refused(refusal)],
        // The first of the pool's nodes to be asked has not heard of it.
        eth_getTransactionByHash: refusal === 'already known' ? [] : [null, { nonce: '0x7' }],
      });
      const hash = await pay(walletOf([rich], node.transport), rich.address);
      const sent = node.raw();
      assert.equal(sent.length, 1, refusal);
      assert.equal(hash, keccak256(sent[0] ?? '0x'), refusal);
    }
  });

  void it('pay once when nobody can say whether the payment arrived, and the visitor presses again', async () => {
    const lost = () => new Error('HTTP request failed.');
    const node = nodeWith({
      eth_sendRawTransaction: [lost(), refused('nonce too low: next nonce 8, tx nonce 7')],
      eth_getTransactionByHash: [lost(), lost(), lost(), { nonce: '0x7' }],
      eth_getTransactionCount: ['0x7', '0x8'],
    });
    const provider = walletOf([rich], node.transport);
    const said = await complaint(pay(provider, rich.address));
    assert.match(said, /^The chain's node gives no answer, .* a payment does not go out twice\.$/);
    assert.equal(node.raw().length, 1);

    const hash = await pay(provider, rich.address);
    const [first, second, ...more] = node.raw();
    assert.ok(first !== undefined && first === second && more.length === 0);
    assert.equal(hash, keccak256(first));
  });

  void it('send the same again when the first one was not found, for it may still be on its way', async () => {
    const node = nodeWith({
      eth_sendRawTransaction: [new Error('HTTP request failed.')],
      eth_getTransactionCount: ['0x7', '0x8'],
    });
    const provider = walletOf([rich], node.transport);
    assert.match(await complaint(pay(provider, rich.address)), /HTTP request failed/);
    await pay(provider, rich.address);
    const [first, second, ...more] = node.raw();
    assert.ok(first !== undefined && first === second && more.length === 0);
  });

  void it('sign what is something else, while the first one has no answer yet', async () => {
    const lost = () => new Error('HTTP request failed.');
    const node = nodeWith({
      eth_sendRawTransaction: [lost(), lost()],
      eth_getTransactionByHash: Array.from({ length: 6 }, lost),
      eth_getTransactionCount: ['0x7', '0x8', '0x9'],
    });
    const provider = walletOf([rich], node.transport);
    const somethingElse = () => clientOf(provider, rich.address).sendTransaction({ to: poor.address, data: '0x5678' });
    await complaint(pay(provider, rich.address));
    await complaint(somethingElse());
    await somethingElse();
    // The first one's content again: a store ends its server's right to read, grants it, and ends it once more.
    await pay(provider, rich.address);
    assert.deepEqual(
      node.raw().map((sent) => [parseTransaction(sent).data, parseTransaction(sent).nonce]),
      [
        ['0x1234', 7],
        ['0x5678', 8],
        ['0x5678', 8],
        ['0x1234', 9],
      ],
    );
  });

  void it('sign anew what is asked for once more after it went through', async () => {
    const node = nodeWith({ eth_getTransactionCount: ['0x7', '0x8'] });
    const provider = walletOf([rich], node.transport);
    await pay(provider, rich.address);
    await pay(provider, rich.address);
    assert.deepEqual(
      node.raw().map((sent) => parseTransaction(sent).nonce),
      [7, 8],
    );
  });

  void it('know the numbers of their own transactions without the node, which may be away or have forgotten one', async () => {
    const node = nodeWith();
    const provider = walletOf([rich], node.transport);
    const hash = await pay(provider, rich.address);
    const { from, nonce } = await getTransaction(clientOf(provider, rich.address), { hash });
    assert.deepEqual({ from, nonce }, { from: rich.address, nonce: 7 });
    const somebodyElses = `0x${'cd'.repeat(32)}` as const;
    assert.equal(await provider.request({ method: 'eth_getTransactionByHash', params: [somebodyElses] }), null);
    const asked = node.asked.filter(({ method }) => method === 'eth_getTransactionByHash');
    assert.deepEqual(
      asked.map(({ params }) => params),
      [[somebodyElses]],
    );
  });

  void it('wait for a node that has not heard of the approval yet', async () => {
    const node = nodeWith({ eth_estimateGas: [refused('execution reverted')] });
    await pay(walletOf([rich], node.transport), rich.address);
    assert.equal(node.raw().length, 1);
  });

  void it('send the same again to a node that has no room', async () => {
    // Meanwhile somebody else's payment has the next number. This one keeps its own: it may have got in after all.
    const node = nodeWith({
      eth_sendRawTransaction: [refused('txpool is full')],
      eth_getTransactionCount: ['0x7', '0x8'],
    });
    await pay(walletOf([rich], node.transport), rich.address);
    const [first, second] = node.raw();
    assert.ok(first !== undefined && first === second);
  });

  void it('take the next number when another visitor was quicker', async () => {
    // The other one is in a block already, or still waits for it.
    for (const refusal of ['nonce too low: next nonce 8, tx nonce 7', 'replacement transaction underpriced']) {
      const node = nodeWith({
        eth_getTransactionCount: ['0x7', '0x8'],
        eth_sendRawTransaction: [refused(refusal)],
      });
      await pay(walletOf([rich], node.transport), rich.address);
      assert.deepEqual(
        node.raw().map((sent) => parseTransaction(sent).nonce),
        [7, 8],
        refusal,
      );
      // The number after those that wait for a block too.
      const counted = node.asked.filter(({ method }) => method === 'eth_getTransactionCount');
      assert.deepEqual(
        counted.map(({ params }) => (params as unknown[])[1]),
        ['pending', 'pending'],
      );
    }
  });

  void it('send nothing twice for another reason', async () => {
    const node = nodeWith({ eth_sendRawTransaction: [refused('something else')] });
    await assert.rejects(pay(walletOf([rich], node.transport), rich.address), /something else/);
    assert.equal(node.raw().length, 1);
  });

  void it('sign typed data as it reaches a wallet, and pass everything else to the node', async () => {
    const node = nodeWith({ eth_blockNumber: ['0x10'] });
    const provider = walletOf([rich], node.transport);
    const typed = {
      domain: { name: 'Decryption', chainId: 97 },
      types: { Permit: [{ name: 'days', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { days: 7n },
    } as const;
    const signature = await clientOf(provider, rich.address).signTypedData(typed);
    assert.equal(await recoverTypedDataAddress({ ...typed, signature }), rich.address);

    assert.equal(await provider.request({ method: 'eth_blockNumber' }), '0x10');
    const calls = provider.request({ method: 'wallet_sendCalls', params: [] } as never);
    await assert.rejects(calls, { code: -32_601 });
    assert.ok(node.asked.every(({ method }) => !method.startsWith('wallet_')));
  });
});
