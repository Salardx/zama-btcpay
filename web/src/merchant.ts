import './style.css';

import type { ZamaSDK } from '@zama-fhe/sdk';
import { getAddress, isAddress, type Address } from 'viem';

import { openBooks, showBooks } from './books.ts';
import { BLOCKS_PER_DAY, CHECKOUT, CHECKOUT_BLOCK, LOG_CHUNK, TOKEN } from './config.ts';
import { decryptAmounts } from './decrypted.ts';
import { formatAmount } from './invoice.ts';
import { readPayments, type Payment } from './payments.ts';
import { showDirectRoute } from './route-card.ts';
import { pageRoute } from './route.ts';
import { createSdk } from './sdk.ts';
import {
  addressLink,
  byId,
  byIdAs,
  chooseWallet,
  pageParameters,
  runStep,
  setText,
  short,
  show,
  showError,
  txLink,
} from './ui.ts';
import { blocksClient, logsClient, publicClient, type Wallet } from './wallet.ts';

/** Zama's ACL on BSC testnet: who may decrypt what, including delegations. */
const ACL: Address = '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36';
const aclAbi = [
  {
    type: 'function',
    name: 'getUserDecryptionDelegationExpirationDate',
    stateMutability: 'view',
    inputs: [
      { name: 'delegator', type: 'address' },
      { name: 'delegate', type: 'address' },
      { name: 'contractAddress', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint64' }],
  },
] as const;

/** In seconds. A page knows no later date, so a delegation that goes on for longer has no end. */
const LAST_DATE = 8_640_000_000_000n;

/** The merchant whose payments are listed. */
let merchant: Address | undefined;
let payments: Payment[] = [];
let wallet: Wallet | undefined;
let sdk: ZamaSDK | undefined;
/** True while the list is read or decrypted: both draw it, so one waits for the other. */
let isListBusy = false;
/** True while the delegation is read or changed: its buttons share a line for what they say. */
let isDelegationBusy = false;

const merchantInput = byIdAs('merchant-input', HTMLInputElement);
const listButton = byIdAs('list-button', HTMLButtonElement);
const decryptButton = byIdAs('decrypt', HTMLButtonElement);
const checkButton = byIdAs('check', HTMLButtonElement);
const delegateButton = byIdAs('delegate', HTMLButtonElement);
const revokeButton = byIdAs('revoke', HTMLButtonElement);

if (pageRoute().name === 'direct') showDirectRoute();

// BTCPay Server's store page links here with the store's address and the key of its decryption helper.
const parameters = pageParameters();
const linkedMerchant = parameters.get('merchant');
if (linkedMerchant !== null && isAddress(linkedMerchant, { strict: false })) {
  merchantInput.value = getAddress(linkedMerchant);
}
const linkedDelegate = parameters.get('delegate');
if (linkedDelegate !== null && isAddress(linkedDelegate, { strict: false })) {
  byIdAs('delegate-input', HTMLInputElement).value = getAddress(linkedDelegate);
}
if (CHECKOUT === undefined) setText('list-status', 'The checkout contract is not deployed on this network yet.');
updateBooks();
// Firefox brings a button back as it was before a reload, switched off too.
updateListButtons();
updateDelegationButtons();

byIdAs('lookup', HTMLFormElement).addEventListener('submit', (event) => {
  event.preventDefault();
  onList(listButton, 'Reading the chain…', 'list-status', async () => {
    if (CHECKOUT === undefined) throw new Error('The checkout contract is not deployed on this network yet.');
    const typed = typedMerchant();
    updateBooks();
    payments = await recentPayments(CHECKOUT, typed, BigInt(byIdAs('days', HTMLSelectElement).value));
    merchant = typed;
    render();
  });
});

chooseWallet('wallets', 'decrypt-status', ['store'])
  .then((connected) => {
    wallet = connected;
    sdk = createSdk(connected);
    byId('wallets').replaceChildren();
    setText('decrypt-status', `Connected: ${connected.address}`);
    if (merchantInput.value.trim() === '') {
      merchantInput.value = connected.address;
      updateBooks();
    }
    openBooks(connected, sdk);
    updateListButtons();
    updateDelegationButtons();
  })
  .catch((error: unknown) => {
    showError('decrypt-status', error);
  });

decryptButton.addEventListener('click', () => {
  onList(decryptButton, 'Decrypting…', 'decrypt-status', async () => {
    if (sdk === undefined || wallet === undefined || merchant === undefined) return;
    if (wallet.address !== merchant) {
      throw new Error("These are the merchant's payments: connect the merchant's wallet.");
    }
    const readable = payments.filter((p) => p.token === TOKEN);
    await decryptAmounts(sdk, TOKEN, readable, (done) => {
      if (done === 0) return;
      setText('decrypt-status', `Decrypted ${done} of ${readable.length} amounts…`);
      render();
    });
    render();
    setText('decrypt-status', '');
  });
});

onDelegation(checkButton, 'Checking…', async () => {
  const delegator = typedMerchant();
  const delegate = typedDelegate();
  const expiry = await publicClient.readContract({
    address: ACL,
    abi: aclAbi,
    functionName: 'getUserDecryptionDelegationExpirationDate',
    args: [delegator, delegate, TOKEN],
  });
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (expiry <= now) setText('delegate-status', 'No active delegation from this merchant to that key for cUSDC.');
  else if (expiry > LAST_DATE) setText('delegate-status', 'Active, with no end date.');
  else setText('delegate-status', `Active until ${new Date(Number(expiry) * 1000).toISOString().slice(0, 10)}.`);
});

onDelegation(delegateButton, 'Delegating…', async () => {
  const delegations = merchantsDelegations();
  const days = Number(byIdAs('delegate-days', HTMLSelectElement).value);
  const { txHash } = await delegations.delegateDecryption({
    contractAddress: TOKEN,
    delegateAddress: typedDelegate(),
    expirationDate: new Date(Date.now() + days * 86_400_000),
  });
  byId('delegate-status').replaceChildren(
    'Delegated in ',
    txLink(txHash),
    '. Your server can read the cUSDC amounts of your address now.',
  );
});

onDelegation(revokeButton, 'Ending…', async () => {
  const { txHash } = await merchantsDelegations().revokeDelegation({
    contractAddress: TOKEN,
    delegateAddress: typedDelegate(),
  });
  byId('delegate-status').replaceChildren(
    'Ended in ',
    txLink(txHash),
    '. In a few seconds your server can decrypt nothing more; what it has read, it knows.',
  );
});

/** What the merchant can do about its delegations, with its own wallet. */
function merchantsDelegations(): ZamaSDK['delegations'] {
  if (sdk === undefined || wallet === undefined) throw new Error("Connect the merchant's wallet first.");
  if (wallet.address !== typedMerchant()) {
    throw new Error("Only the merchant can delegate, or end it: connect the merchant's wallet.");
  }
  return sdk.delegations;
}

function typedMerchant(): Address {
  const text = merchantInput.value.trim();
  if (!isAddress(text, { strict: false })) throw new Error('Enter the merchant address (0x…).');
  return getAddress(text);
}

function typedDelegate(): Address {
  const text = byIdAs('delegate-input', HTMLInputElement).value.trim();
  if (!isAddress(text, { strict: false })) throw new Error('Enter the server key address (0x…).');
  return getAddress(text);
}

/** Shows the books of the merchant whose address is entered, if it is one. */
function updateBooks(): void {
  const text = merchantInput.value.trim();
  if (!isAddress(text, { strict: false })) return;
  showBooks(getAddress(text)).catch((error: unknown) => {
    showError('books-status', error);
  });
}

function updateListButtons(): void {
  listButton.disabled = isListBusy;
  decryptButton.disabled = isListBusy || sdk === undefined || payments.length === 0;
}

/** Runs a step that draws the list, one at a time. */
function onList(button: HTMLButtonElement, busyText: string, statusId: string, task: () => Promise<void>): void {
  if (isListBusy) return;
  isListBusy = true;
  updateListButtons();
  void runStep(button, busyText, statusId, task).finally(() => {
    isListBusy = false;
    updateListButtons();
  });
}

function updateDelegationButtons(): void {
  checkButton.disabled = isDelegationBusy;
  for (const button of [delegateButton, revokeButton]) button.disabled = isDelegationBusy || sdk === undefined;
}

/** Has a button read or change the delegation, one of them at a time. */
function onDelegation(button: HTMLButtonElement, busyText: string, task: () => Promise<void>): void {
  button.addEventListener('click', () => {
    if (isDelegationBusy) return;
    isDelegationBusy = true;
    updateDelegationButtons();
    void runStep(button, busyText, 'delegate-status', task).finally(() => {
      isDelegationBusy = false;
      updateDelegationButtons();
    });
  });
}

/** The merchant's payments in the last `days` days, newest first. */
async function recentPayments(checkout: Address, to: Address, days: bigint): Promise<Payment[]> {
  const head = await publicClient.getBlockNumber();
  const lookback = head > days * BLOCKS_PER_DAY ? head - days * BLOCKS_PER_DAY : 0n;
  const from = CHECKOUT_BLOCK !== undefined && CHECKOUT_BLOCK > lookback ? CHECKOUT_BLOCK : lookback;
  const { payments: read, unread } = await readPayments({
    checkout,
    merchant: to,
    from,
    to: head,
    width: LOG_CHUNK,
    // Where calls share a request, one is filled at a time.
    atOnce: pageRoute().transport.batch?.batchSize ?? 4,
    logsNode: logsClient,
    blocksNode: blocksClient,
    onProgress(text) {
      setText('list-status', text);
    },
  });
  setText(
    'list-status',
    `${read.length} payment${read.length === 1 ? '' : 's'} since block ${from}.` +
      (unread > 0 ? ` Not read: ${unread} block${unread === 1 ? '' : 's'} that may hold more. Try again later.` : ''),
  );
  return read;
}

function render(): void {
  const body = byId('rows');
  body.replaceChildren();
  let total = 0n;
  let allClear = payments.length > 0;
  for (const p of payments) {
    const row = document.createElement('tr');
    for (const content of [String(p.block), short(p.ref, 6), addressLink(p.payer)]) {
      const cell = document.createElement('td');
      cell.append(content);
      row.append(cell);
    }
    const amount = document.createElement('td');
    if (p.token !== TOKEN) amount.textContent = 'another token';
    else if (p.clear !== undefined) amount.textContent = `${formatAmount(p.clear)} cUSDC`;
    else amount.textContent = `encrypted ${short(p.amount, 4)}`;
    amount.className = p.clear === undefined ? 'mono muted' : 'mono';
    row.append(amount);
    const tx = document.createElement('td');
    tx.append(txLink(p.tx));
    row.append(tx);
    body.append(row);
    if (p.clear === undefined) allClear = false;
    else total += p.clear;
  }
  show('payments', payments.length > 0);
  setText('total', allClear ? `Total received: ${formatAmount(total)} cUSDC` : '');
}
