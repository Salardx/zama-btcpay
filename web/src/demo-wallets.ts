// The wallets of the demo site: with them anybody can try it, with nothing to install. Their keys are made of the
// sentence below, so everybody has them, and they hold test money only. This file is in the demo site's pages alone
// (`npm run build:demo`): the pages that the plugin brings along know no wallets but the visitor's own.
import {
  BaseError,
  createPublicClient,
  keccak256,
  numberToHex,
  stringToHex,
  type Address,
  type EIP1193Provider,
  type Hash,
  type Hex,
  type Transport,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

import { ahead } from './ahead.ts';
import { patiently, readUntil } from './retry.ts';

const of = (name: string): PrivateKeyAccount =>
  privateKeyToAccount(keccak256(stringToHex(`Anybody may use this test wallet of the zama-btcpay demo: ${name}`)));

/** Several customers, so that two visitors seldom pay from the same address at the same moment. */
const ACCOUNTS = {
  customer: () => ['customer 1', 'customer 2', 'customer 3'].map(of),
  store: () => [of('store')],
  accountant: () => [of('accountant')],
  // Nobody can have let this one in beforehand.
  stranger: () => [privateKeyToAccount(generatePrivateKey())],
};
export type DemoRole = keyof typeof ACCOUNTS;

/** What an address needs to pay for a payment and its approval, twice over. */
const GAS_MONEY = 300_000_000_000_000n;
/** What a node says to a transaction whose number another one has taken. */
const TAKEN = /nonce too low|replacement transaction underpriced/i;
/** And when it has no room for one more at the moment. */
const FULL = /txpool is full/i;

export function demoAddress(role: Exclude<DemoRole, 'stranger'>): Address {
  const [account] = ACCOUNTS[role]() as [PrivateKeyAccount];
  return account.address;
}

const onThisPage = new Map<DemoRole, EIP1193Provider>();

/** The wallet of somebody in the demo, for a page to connect to as to one of the browser's: the same one each time. */
export function demoWallet(role: DemoRole, transport: Transport): EIP1193Provider {
  const wallet = onThisPage.get(role) ?? walletOf(ACCOUNTS[role](), transport);
  onThisPage.set(role, wallet);
  return wallet;
}

/** A wallet that signs at once whatever it is asked to, with one of `accounts`. */
export function walletOf(accounts: readonly PrivateKeyAccount[], transport: Transport): EIP1193Provider {
  const node = createPublicClient({ chain: bscTestnet, transport });
  /** Where there are several, any that has money for gas. */
  const chosen = ahead(async () => {
    const [only, ...others] = accounts;
    if (only !== undefined && others.length === 0) return only;
    const balances = await Promise.all(accounts.map(({ address }) => node.getBalance({ address })));
    const able = accounts.filter((_, i) => (balances[i] ?? 0n) >= GAS_MONEY);
    const account = able[Math.floor(Math.random() * able.length)];
    if (account === undefined) throw new BaseError(EMPTY);
    return account;
  });

  /** Whether the chain has a transaction. The node is a pool of nodes, and some may be a block behind the others. */
  async function has(hash: Hash): Promise<boolean> {
    const look = () => node.request({ method: 'eth_getTransactionByHash', params: [hash] });
    try {
      const pausesMs = [1_000, 2_000];
      const found = await readUntil(
        () => patiently(look, { pausesMs }),
        (transaction) => transaction !== null,
        { tries: 3, delayMs: 1_000 },
      );
      return found !== null;
    } catch {
      // viem passes its own kind of error on to the page as it is, and of any other tells no more than that there was one.
      throw new BaseError(
        "The chain's node gives no answer, so this may have arrived or not. Press the button again: a payment does not " +
          'go out twice.',
      );
    }
  }

  /** The last one signed for each contract, until the chain is known to have it: asked for again, the same goes out. */
  const unsettled = new Map<Address, { readonly data: Hex; readonly signed: Hex }>();
  /** Which number each transaction got. A node forgets one whose number another visitor's took, and the page still asks. */
  const numbers = new Map<Hash, { readonly hash: Hash; readonly from: Address; readonly nonce: Hex }>();

  async function send(account: PrivateKeyAccount, { to, data, value = '0x0' }: SentTransaction): Promise<Hash> {
    const transaction = { to, data, value: BigInt(value) };
    async function sign(): Promise<Hex> {
      // A public node is a pool of nodes: the one that answers may not know yet of the approval just made.
      const gas = await patiently(() => node.estimateGas({ ...transaction, account: account.address }), {
        pausesMs: [1_000, 2_000],
      });
      const [gasPrice, nonce] = await Promise.all([
        node.getGasPrice(),
        node.getTransactionCount({ address: account.address, blockTag: 'pending' }),
      ]);
      const { id: chainId } = bscTestnet;
      const signed = await account.signTransaction({ ...transaction, chainId, gas: (gas * 6n) / 5n, gasPrice, nonce });
      const hash = keccak256(signed);
      numbers.set(hash, { hash, from: account.address, nonce: numberToHex(nonce) });
      return signed;
    }

    return patiently(
      async () => {
        const last = unsettled.get(to);
        const signed = last?.data === data ? last.signed : await sign();
        unsettled.set(to, { data, signed });
        const hash = keccak256(signed);
        try {
          await node.sendRawTransaction({ serializedTransaction: signed });
        } catch (error) {
          // An answer can be lost on its way back, and the transaction then be sent again: the node refuses what it has.
          // Signed anew it would be a second payment, so what counts is whether the chain has this one.
          if (!/already known/i.test(String(error)) && !(await has(hash))) {
            // Another visitor was quicker with this number.
            if (TAKEN.test(String(error))) unsettled.delete(to);
            throw error;
          }
        }
        unsettled.delete(to);
        return hash;
      },
      { isFinal: (error) => !TAKEN.test(String(error)) && !FULL.test(String(error)), pausesMs: [1_000, 2_000, 4_000] },
    );
  }

  async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    const account = await chosen();
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [account.address];
      case 'eth_chainId':
        return numberToHex(bscTestnet.id);
      case 'eth_signTypedData_v4': {
        const [, typed] = params as [Address, string];
        return account.signTypedData(JSON.parse(typed) as Parameters<typeof account.signTypedData>[0]);
      }
      case 'eth_sendTransaction': {
        const [transaction] = params as [SentTransaction];
        return send(account, transaction).catch((error: unknown) => {
          throw /insufficient funds|exceeds the balance/i.test(String(error)) ? new BaseError(EMPTY) : error;
        });
      }
      case 'eth_getTransactionByHash': {
        const [hash] = params as [Hash];
        // The node last, for it can be away just then.
        return numbers.get(hash) ?? node.request({ method, params: [hash] });
      }
      default:
        // What else a wallet can do, this one cannot, and the node is not the one to ask.
        if (method.startsWith('wallet_'))
          throw Object.assign(new Error(`No such method: ${method}`), { code: -32_601 });
        return node.request({ method, params } as Parameters<typeof node.request>[0]);
    }
  }

  const nothing = () => undefined;
  return { request, on: nothing, removeListener: nothing } as unknown as EIP1193Provider;
}

interface SentTransaction {
  readonly to: Address;
  readonly data: Hex;
  readonly value?: Hex;
}

const EMPTY = 'The demo wallets are out of test BNB. Use a wallet of your own, or come back later.';
