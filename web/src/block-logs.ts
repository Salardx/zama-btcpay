import { isAddressEqual, type Address, type PublicClient, type TransactionReceipt } from 'viem';

/**
 * The logs of a contract in one block, by way of the transactions that name it: a block's receipts can take hundreds of
 * kilobytes, mostly others' logs. A contract that calls this one by an address of its own, which the transaction does
 * not show, is missed.
 */
export async function logsInBlock(
  client: Pick<PublicClient, 'getBlock' | 'getTransactionReceipt'>,
  contract: Address,
  blockNumber: bigint,
): Promise<TransactionReceipt['logs']> {
  const { transactions } = await client.getBlock({ blockNumber, includeTransactions: true });
  const name = contract.slice(2).toLowerCase();
  const naming = transactions.filter(({ to, input }) => `${to ?? ''}${input}`.toLowerCase().includes(name));
  const receipts = await Promise.all(naming.map(({ hash }) => client.getTransactionReceipt({ hash })));
  return receipts.flatMap(({ logs }) => logs.filter(({ address }) => isAddressEqual(address, contract)));
}
