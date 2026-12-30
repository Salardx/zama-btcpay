import './style.css';

import { isHash, type Address, type Hex } from 'viem';

import { CHECKOUT, TOKEN } from './config.ts';
import { clearValue } from './decrypted.ts';
import { formatAmount } from './invoice.ts';
import { inPeriod, periodName } from './months.ts';
import { patiently } from './retry.ts';
import { routedHref, showDirectRoute } from './route-card.ts';
import { pageRoute } from './route.ts';
import { createSdk, createWalletlessSdk } from './sdk.ts';
import { readStatement, type Proof, type SharedSum } from './statements.ts';
import {
  addressLink,
  byId,
  byIdAs,
  pageParameters,
  setText,
  show,
  showError,
  showFacts,
  txLink,
  withWallet,
} from './ui.ts';
import { blocksClient } from './wallet.ts';

if (pageRoute().name === 'direct') showDirectRoute();
const transaction = pageParameters().get('tx');
if (CHECKOUT !== undefined && transaction !== null && isHash(transaction)) {
  start(CHECKOUT, transaction).catch((error: unknown) => {
    showError('status', error);
  });
} else {
  show('bad-link');
}

async function start(checkout: Address, hash: Hex): Promise<void> {
  show('statement');
  setText('status', 'Reading the chain…');
  // BNB Chain's own node: it keeps every receipt, and may be some blocks behind the others.
  const statement = await patiently(() => readStatement(blocksClient, checkout, hash));
  if (statement === undefined) throw new Error('In this transaction no store says anything about its books.');
  if (statement.token !== TOKEN) throw new Error('This is about a token that this page does not know.');
  showFacts('facts', [
    // All of it: an address that begins and ends like another one is easily made.
    ['Store', addressLink(statement.merchant, statement.merchant)],
    ['Months', periodName(statement.first, statement.last)],
    ['Counted until', timeOf(statement)],
    ['Transaction', txLink(hash)],
  ]);
  if (statement.kind === 'proof') await readAnswer(statement);
  else await readSum(statement, checkout);
}

/** "2026-12-30 09:12 UTC" */
function timeOf({ until }: Proof | SharedSum): string {
  return `${until.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** What everyone may read: yes or no. */
async function readAnswer(proof: Proof): Promise<void> {
  const { answer, atLeast, first, last } = proof;
  const [when, number] = [inPeriod(first, last), `${formatAmount(atLeast)} cUSDC`];
  setText('label', 'What a store proved');
  setText('sentence', `Was this store paid at least ${number} ${when}?`);
  setText('status', "Zama's key service decrypts the answer…");
  const { decryption } = createWalletlessSdk();
  const values = await patiently(() => decryption.decryptPublicValues([answer], { proof: false }));
  const [isReached] = Object.values(values);
  if (typeof isReached !== 'boolean') throw new Error('The answer is neither yes nor no.');
  setText('answer', isReached ? 'Yes' : 'No');
  setText(
    'sentence',
    isReached
      ? `This store was paid at least ${number} through the checkout contract ${when}.`
      : // More can have come in since.
        `By ${timeOf(proof)} this store had been paid less than ${number} through the checkout contract ${when}.`,
  );
  setText('status', '');
  const copy = byIdAs('other-copy', HTMLAnchorElement);
  // Whoever hides from the chain's node hides there as well.
  if (pageRoute().name === 'nym') copy.href = routedHref(copy.href);
  copy.hash = location.hash;
  show('how-proof');
}

/** What the store shows one reader: a number, once that reader has connected a wallet. */
async function readSum(shared: SharedSum, checkout: Address): Promise<void> {
  const { first, last, reader, sum } = shared;
  const when = `through the checkout contract ${inPeriod(first, last)}, until ${timeOf(shared)}`;
  setText('label', 'What a store shows one reader');
  setText('answer', 'Encrypted');
  byId('sentence').replaceChildren(
    `What this store was paid ${when}. One reader can decrypt it: `,
    addressLink(reader),
    '.',
  );
  setText('status', '');
  show('connect');
  show('how-sum');
  const amount = await withWallet('wallets', 'connect-status', ['accountant', 'stranger'], async (wallet) => {
    setText('connect-status', `Asking Zama as ${wallet.address}…`);
    const values = await createSdk(wallet).decryption.decryptValues([
      { encryptedValue: sum, contractAddress: checkout },
    ]);
    const clear = clearValue(values, sum);
    if (clear === undefined) throw new Error('The sum came back without a number.');
    return clear;
  });
  setText('answer', `${formatAmount(amount)} cUSDC`);
  setText('sentence', `That is what this store was paid ${when}. Only the reader and the store can decrypt it.`);
  show('connect', false);
}
