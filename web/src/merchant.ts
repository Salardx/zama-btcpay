import './style.css';

import type { ZamaSDK } from '@zama-fhe/sdk';
import { getAddress, isAddress, type Address, type Hex } from 'viem';

import { checkoutAbi } from './abi.ts';
import { BLOCKS_PER_DAY, CHECKOUT, CHECKOUT_BLOCK, LOG_CHUNK, TOKEN } from './config.ts';
import { clearValue } from './decrypted.ts';
import { formatAmount } from './invoice.ts';
import { createSdk } from './sdk.ts';
import { addressLink, byId, byIdAs, chooseWallet, runStep, setText, short, show, txLink } from './ui.ts';
import { publicClient, type Wallet } from './wallet.ts';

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
/** The smallest log request before a failure counts as real: some public nodes refuse wide block ranges. */
const MIN_CHUNK = 500n;

interface Payment {
  readonly block: bigint;
  readonly tx: Hex;
  readonly ref: Hex;
  readonly payer: Address;
  readonly token: Address;
  readonly amount: Hex;
  /** The amount in token units, once decrypted. */
  clear?: bigint;
}

/** The merchant whose payments are listed. */
let merchant: Address | undefined;
let payments: Payment[] = [];
let wallet: Wallet | undefined;
let sdk: ZamaSDK | undefined;

const merchantInput = byIdAs('merchant-input', HTMLInputElement);
const listButton = byIdAs('list-button', HTMLButtonElement);
const decryptButton = byIdAs('decrypt', HTMLButtonElement);
const checkButton = byIdAs('check', HTMLButtonElement);
const delegateButton = byIdAs('delegate', HTMLButtonElement);

// BTCPay Server's store page links here with the store's address and the key of its decryption helper.
const query = new URLSearchParams(location.search);
const merchantFromQuery = query.get('merchant');
if (merchantFromQuery !== null && isAddress(merchantFromQuery, { strict: false })) {
  merchantInput.value = getAddress(merchantFromQuery);
}
const delegateFromQuery = query.get('delegate');
if (delegateFromQuery !== null && isAddress(delegateFromQuery, { strict: false })) {
  byIdAs('delegate-input', HTMLInputElement).value = getAddress(delegateFromQuery);
}
if (CHECKOUT === undefined) setText('list-status', 'The checkout contract is not deployed on this network yet.');

byIdAs('lookup', HTMLFormElement).addEventListener('submit', (event) => {
  event.preventDefault();
  void runStep(listButton, 'Reading the chain…', 'list-status', async () => {
    if (CHECKOUT === undefined) throw new Error('The checkout contract is not deployed on this network yet.');
    merchant = typedMerchant();
    payments = await readPayments(CHECKOUT, merchant, BigInt(byIdAs('days', HTMLSelectElement).value));
    render();
    updateButtons();
  });
});

void chooseWallet('wallets', 'decrypt-status').then((connected) => {
  wallet = connected;
  sdk = createSdk(connected);
  byId('wallets').replaceChildren();
  setText('decrypt-status', `Connected: ${connected.address}`);
  if (merchantInput.value.trim() === '') merchantInput.value = connected.address;
  updateButtons();
});

decryptButton.addEventListener('click', () => {
  void runStep(decryptButton, 'Decrypting…', 'decrypt-status', async () => {
    if (sdk === undefined || wallet === undefined || merchant === undefined) return;
    if (wallet.address !== merchant) throw new Error("Only the merchant can decrypt: connect the merchant's wallet.");
    const readable = payments.filter((p) => p.token === TOKEN);
    if (readable.length === 0) return;
    const values = await sdk.decryption.decryptValues(
      readable.map((p) => ({ encryptedValue: p.amount, contractAddress: TOKEN })),
    );
    for (const p of readable) p.clear = clearValue(values, p.amount);
    render();
  });
});

checkButton.addEventListener('click', () => {
  void runStep(checkButton, 'Checking…', 'delegate-status', async () => {
    const delegator = typedMerchant();
    const delegate = typedDelegate();
    const expiry = await publicClient.readContract({
      address: ACL,
      abi: aclAbi,
      functionName: 'getUserDecryptionDelegationExpirationDate',
      args: [delegator, delegate, TOKEN],
    });
    const now = BigInt(Math.floor(Date.now() / 1000));
    setText(
      'delegate-status',
      expiry > now
        ? `Active until ${new Date(Number(expiry) * 1000).toISOString().slice(0, 10)}.`
        : 'No active delegation from this merchant to that key for cUSDC.',
    );
  });
});

delegateButton.addEventListener('click', () => {
  void runStep(delegateButton, 'Delegating…', 'delegate-status', async () => {
    if (sdk === undefined || wallet === undefined) throw new Error("Connect the merchant's wallet first.");
    const delegate = typedDelegate();
    if (wallet.address !== typedMerchant()) {
      throw new Error("Only the merchant can delegate: connect the merchant's wallet.");
    }
    const days = Number(byIdAs('delegate-days', HTMLSelectElement).value);
    const { txHash } = await sdk.delegations.delegateDecryption({
      contractAddress: TOKEN,
      delegateAddress: delegate,
      expirationDate: new Date(Date.now() + days * 86_400_000),
    });
    byId('delegate-status').replaceChildren(
      'Delegated in ',
      txLink(txHash),
      '. Your server can read the cUSDC amounts paid to you now.',
    );
  });
});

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

function updateButtons(): void {
  decryptButton.disabled = sdk === undefined || payments.length === 0;
  delegateButton.disabled = sdk === undefined;
}

/** The merchant's payments in the last `days` days, newest first, read in ranges a public node accepts. */
async function readPayments(checkout: Address, to: Address, days: bigint): Promise<Payment[]> {
  const head = await publicClient.getBlockNumber();
  const lookback = head > days * BLOCKS_PER_DAY ? head - days * BLOCKS_PER_DAY : 0n;
  const from = CHECKOUT_BLOCK !== undefined && CHECKOUT_BLOCK > lookback ? CHECKOUT_BLOCK : lookback;
  const found: Payment[] = [];
  let start = from;
  let size = LOG_CHUNK;
  while (start <= head) {
    const end = start + size - 1n < head ? start + size - 1n : head;
    const logs = await readRange(checkout, to, start, end).catch((error: unknown) => {
      if (size <= MIN_CHUNK) throw error;
      return undefined;
    });
    if (logs === undefined) {
      size /= 2n;
      continue;
    }
    for (const log of logs) {
      found.push({
        block: log.blockNumber,
        tx: log.transactionHash,
        ref: log.args.invoiceRef,
        payer: log.args.payer,
        token: getAddress(log.args.token),
        amount: log.args.amount,
      });
    }
    start = end + 1n;
    setText('list-status', `Reading the chain… ${Number(((start - from) * 100n) / (head - from + 1n))}%`);
  }
  setText('list-status', `${found.length} payment${found.length === 1 ? '' : 's'} since block ${from}.`);
  return found.reverse();
}

function readRange(checkout: Address, to: Address, fromBlock: bigint, toBlock: bigint) {
  return publicClient.getContractEvents({
    address: checkout,
    abi: checkoutAbi,
    eventName: 'InvoicePaid',
    args: { merchant: to },
    fromBlock,
    toBlock,
    strict: true,
  });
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
