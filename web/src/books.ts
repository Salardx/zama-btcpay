// The merchant page's card about the store's books: what it was paid in each month, as the checkout contract added it
// up on the encrypted amounts, and what the store lets others know of it.
import type { ZamaSDK } from '@zama-fhe/sdk';
import { getAddress, isAddress, type Address, type Hash } from 'viem';
import { bscTestnet } from 'viem/chains';

import { checkoutAbi } from './abi.ts';
import { CHECKOUT, TOKEN } from './config.ts';
import { decryptAmounts } from './decrypted.ts';
import { formatAmount, parseAmount } from './invoice.ts';
import { monthName, monthOf, periodName } from './months.ts';
import { patiently } from './retry.ts';
import { pageRoute } from './route.ts';
import { isSaid, type Asked } from './statements.ts';
import { monthTotals, sumOf, type MonthTotal } from './totals.ts';
import { byId, byIdAs, runStep, setStatus, setText, short, show, txLink, withoutLeaving } from './ui.ts';
import { publicClient, type Wallet } from './wallet.ts';

/** As many as the contract adds up at once. */
const MONTHS = 12;

const decryptButton = byIdAs('decrypt-totals', HTMLButtonElement);
const proveButton = byIdAs('prove', HTMLButtonElement);
const shareButton = byIdAs('share', HTMLButtonElement);
const buttons = [decryptButton, proveButton, shareButton];
const selects = [byIdAs('first-month', HTMLSelectElement), byIdAs('last-month', HTMLSelectElement)] as const;

let merchant: Address | undefined;
let months: MonthTotal[] = [];
/** Counts the readings of the books. Only the last one asked for is shown, whichever of them comes back last. */
let readings = 0;
let owner: { readonly wallet: Wallet; readonly sdk: ZamaSDK } | undefined;
let isBusy = false;

if (__DEMO_SITE__) {
  void import('./demo-wallets.ts').then(({ demoAddress }) => {
    byIdAs('reader', HTMLInputElement).value = demoAddress('accountant');
  });
}
updateButtons();

/** Reads the totals of the store's last months from the chain, and shows them. */
export async function showBooks(of: Address): Promise<void> {
  if (CHECKOUT === undefined) return;
  const mine = ++readings;
  if (merchant !== of) {
    merchant = of;
    months = [];
    for (const select of selects) select.replaceChildren();
    render();
  }
  const first = monthOf(new Date()) - MONTHS + 1;
  const amounts = await publicClient
    .readContract({
      address: CHECKOUT,
      abi: checkoutAbi,
      functionName: 'totals',
      args: [of, TOKEN, first, first + MONTHS - 1],
    })
    .catch((error: unknown) => {
      if (mine === readings) throw error;
    });
  // Another store, or this one anew, may have been asked for meanwhile.
  if (amounts === undefined || mine !== readings) return;
  months = monthTotals(first, amounts, months);
  setStatus(
    'books-status',
    months.length === 0
      ? `Nothing was paid to this address through the checkout contract in the last ${MONTHS} months.`
      : '',
  );
  for (const select of selects) {
    const chosen = select.value;
    select.replaceChildren(...months.map(({ month }) => new Option(monthName(month), String(month))));
    select.value = chosen;
    // Nobody has chosen one yet, or it is not there any more.
    if (select.selectedIndex === -1) select.selectedIndex = months.length - 1;
  }
  render();
}

/** Lets the store, or whoever has connected a wallet, work with the books. */
export function openBooks(wallet: Wallet, sdk: ZamaSDK): void {
  owner = { wallet, sdk };
  updateButtons();
}

onClick(decryptButton, 'Decrypting…', 'books-status', async ({ wallet, sdk }, checkout) => {
  // There may have been payments since the books were read.
  await showBooks(wallet.address);
  if (merchant !== wallet.address) return;
  const unread = months.filter(({ clear }) => clear === undefined);
  await decryptAmounts(sdk, checkout, unread);
  render();
});

onClick(proveButton, 'Proving…', 'statement-status', async ({ wallet }, checkout) => {
  const atLeast = parseAmount(byIdAs('at-least', HTMLInputElement).value);
  if (atLeast === undefined) throw new Error('Enter a number of cUSDC, 1000 for instance.');
  const [first, last] = period();
  const sum = sumOf(months, first, last);
  if (sum !== undefined && sum < atLeast && !confirm(tooLittle(sum, first, last))) return;
  const { walletClient, address: account } = wallet;
  setText('statement-status', 'Confirm in the wallet: everyone will be able to read the answer.');
  await say(
    checkout,
    { kind: 'proof', merchant: account, token: TOKEN, first, last, atLeast },
    'The proof is on chain. Send it to whoever should see it',
    () =>
      walletClient.writeContract({
        address: checkout,
        abi: checkoutAbi,
        functionName: 'prove',
        args: [TOKEN, first, last, atLeast],
        account,
        chain: bscTestnet,
      }),
  );
});

onClick(shareButton, 'Showing…', 'statement-status', async ({ wallet }, checkout) => {
  const typed = byIdAs('reader', HTMLInputElement).value.trim();
  if (!isAddress(typed, { strict: false })) throw new Error("Enter the reader's address (0x…).");
  const reader = getAddress(typed);
  const [first, last] = period();
  const { walletClient, address: account } = wallet;
  setText('statement-status', 'Confirm in the wallet: this address will be able to read the sum.');
  await say(
    checkout,
    { kind: 'sum', merchant: account, token: TOKEN, first, last, reader },
    'The reader can decrypt the sum now. Send them the link',
    () =>
      walletClient.writeContract({
        address: checkout,
        abi: checkoutAbi,
        functionName: 'share',
        args: [TOKEN, first, last, reader],
        account,
        chain: bscTestnet,
      }),
  );
});

/** Has the store say what is `asked`, waits for the block, and gives the link to the page that shows it. */
async function say(checkout: Address, asked: Asked, done: string, send: () => Promise<Hash>): Promise<void> {
  const receipt = await withoutLeaving(async () => {
    const hash = await send();
    byId('statement-status').replaceChildren('Sent as ', txLink(hash), '. Waiting for the block…');
    return patiently(() => publicClient.waitForTransactionReceipt({ hash }), { pausesMs: [2_000] });
  });
  if (receipt.status !== 'success') throw new Error(`The transaction failed: ${receipt.transactionHash}`);
  // Whoever cancels a transaction, or speeds it up, has the wallet send another one in its place.
  if (!isSaid(asked, receipt.logs, checkout)) {
    throw new Error('Nothing was said: the wallet sent another transaction in its place. You can try again.');
  }
  const link = document.createElement('a');
  link.id = 'statement-link';
  // On the route through the mixnet the link stays on it.
  link.href = `./proof${pageRoute().name === 'nym' ? '-nym' : ''}.html#tx=${receipt.transactionHash}`;
  link.textContent = 'the page that shows it';
  byId('statement-status').replaceChildren(`${done}: `, link, '.');
}

function onClick(
  button: HTMLButtonElement,
  busyText: string,
  statusId: string,
  task: (owner: { readonly wallet: Wallet; readonly sdk: ZamaSDK }, checkout: Address) => Promise<void>,
): void {
  button.addEventListener('click', () => {
    if (isBusy) return;
    isBusy = true;
    updateButtons();
    void runStep(button, busyText, statusId, async () => {
      if (owner === undefined || CHECKOUT === undefined) return;
      if (owner.wallet.address !== merchant) {
        throw new Error("These are the merchant's books: connect the merchant's wallet.");
      }
      await task(owner, CHECKOUT);
    }).finally(() => {
      isBusy = false;
      updateButtons();
    });
  });
}

function updateButtons(): void {
  for (const button of buttons) button.disabled = isBusy || owner === undefined || months.length === 0;
}

/** The months chosen for a proof or a sum. */
function period(): [first: number, last: number] {
  const [first, last] = [Number(selects[0].value), Number(selects[1].value)];
  if (first > last) throw new Error('The first month comes after the last.');
  return [first, last];
}

function tooLittle(sum: bigint, first: number, last: number): string {
  return (
    `${periodName(first, last)} came to ${formatAmount(sum)} cUSDC when you decrypted it. Unless enough has come in ` +
    'since, the answer will be no: for everyone to read, and for good. Ask all the same?'
  );
}

function render(): void {
  byId('month-rows').replaceChildren(
    ...months.map(({ month, amount, clear }) => {
      const row = document.createElement('tr');
      const [name, total] = [document.createElement('td'), document.createElement('td')];
      name.textContent = monthName(month);
      total.textContent = clear === undefined ? `encrypted ${short(amount, 4)}` : `${formatAmount(clear)} cUSDC`;
      total.className = clear === undefined ? 'mono muted' : 'mono';
      row.append(name, total);
      return row;
    }),
  );
  show('months', months.length > 0);
  show('statements', months.length > 0);
  updateButtons();
}
