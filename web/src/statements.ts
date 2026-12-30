import { isAddressEqual, parseEventLogs, type Address, type Hex, type Log, type PublicClient } from 'viem';

import { checkoutAbi } from './abi.ts';

interface AboutSales {
  readonly merchant: Address;
  readonly token: Address;
  /** The months it is about, as months.ts counts them. */
  readonly first: number;
  readonly last: number;
  /** What was paid later does not count. */
  readonly until: Date;
}

/** Whether the store's sum reaches `atLeast`: everyone may decrypt the answer. */
export interface Proof extends AboutSales {
  readonly kind: 'proof';
  readonly atLeast: bigint;
  readonly answer: Hex;
}

/** The store's sum, which one reader may decrypt. */
export interface SharedSum extends AboutSales {
  readonly kind: 'sum';
  readonly reader: Address;
  readonly sum: Hex;
}

/** What a store asks the checkout contract to say for it. */
export type Asked = Omit<Proof, 'until' | 'answer'> | Omit<SharedSum, 'until' | 'sum'>;

/** What stores said in a transaction with these logs. Only what `checkout` reports counts: any contract can lie. */
function statementsIn(logs: readonly Log[], checkout: Address) {
  return parseEventLogs({
    abi: checkoutAbi,
    eventName: ['TotalProved', 'TotalShared'],
    logs: logs.filter(({ address }) => isAddressEqual(address, checkout)),
  }).map((event) =>
    event.eventName === 'TotalProved'
      ? ({ kind: 'proof', ...event.args } as const)
      : ({ kind: 'sum', ...event.args } as const),
  );
}

/** Whether the store said what it `asked` for in the transaction with these logs. */
export function isSaid(asked: Asked, logs: readonly Log[], checkout: Address): boolean {
  return statementsIn(logs, checkout).some((said) =>
    Object.entries(asked).every(([name, value]) => Reflect.get(said, name) === value),
  );
}

/** What a store said about its books in a transaction, the first thing if it was several; undefined when it was none. */
export async function readStatement(
  node: Pick<PublicClient, 'getBlock' | 'getTransactionReceipt'>,
  checkout: Address,
  hash: Hex,
): Promise<Proof | SharedSum | undefined> {
  const { blockNumber, logs } = await node.getTransactionReceipt({ hash });
  const [said] = statementsIn(logs, checkout);
  if (said === undefined) return undefined;
  const { timestamp } = await node.getBlock({ blockNumber });
  return { ...said, until: new Date(Number(timestamp) * 1000) };
}
