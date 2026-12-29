import './style.css';

import { getAddress, isAddress, type Address } from 'viem';

import { CHECKOUT, DEMO_MERCHANT, TOKEN } from './config.ts';
import { formatAmount, invoiceUrl, newRef } from './invoice.ts';
import { addressLink, byId, byIdAs, runStep, setText } from './ui.ts';

interface Item {
  readonly name: string;
  readonly detail: string;
  /** In cUSDC units (6 decimals). */
  readonly price: bigint;
}

const ITEMS: readonly Item[] = [
  { name: 'Coffee beans', detail: 'Single origin, 250 g', price: 12_500_000n },
  { name: 'Notebook', detail: 'A5, dotted, 120 pages', price: 4_200_000n },
  { name: 'Earbuds', detail: 'Wireless, with case', price: 59_000_000n },
];

const merchantInput = byIdAs('store-merchant', HTMLInputElement);
const merchantLink = byIdAs('merchant-link', HTMLAnchorElement);
const throughNym = byIdAs('through-nym', HTMLInputElement);
merchantInput.value = DEMO_MERCHANT;
merchantInput.addEventListener('input', updateMerchantLink);
throughNym.addEventListener('change', updateMerchantLink);
updateMerchantLink();

if (CHECKOUT !== undefined) byId('contract').replaceChildren(addressLink(CHECKOUT));
byId('token').replaceChildren(addressLink(TOKEN), ' (cUSDC)');

const list = byId('items');
for (const item of ITEMS) {
  const card = document.createElement('article');
  card.className = 'card item';
  const name = document.createElement('h3');
  name.textContent = item.name;
  const detail = document.createElement('p');
  detail.className = 'hint';
  detail.textContent = item.detail;
  const price = document.createElement('p');
  price.className = 'price';
  price.textContent = `${formatAmount(item.price)} cUSDC`;
  const buy = document.createElement('button');
  buy.type = 'button';
  buy.className = 'primary';
  buy.textContent = 'Buy';
  buy.disabled = CHECKOUT === undefined;
  buy.addEventListener('click', () => {
    void runStep(buy, 'Opening…', 'store-status', () => {
      checkout(item);
      return Promise.resolve();
    });
  });
  card.append(name, detail, price, buy);
  list.append(card);
}
if (CHECKOUT === undefined) setText('store-status', 'The checkout contract is not deployed on this network yet.');

function typedMerchant(): Address | undefined {
  const text = merchantInput.value.trim();
  return isAddress(text, { strict: false }) ? getAddress(text) : undefined;
}

/** The page of that name on the route the visitor chose. */
function pageFor(name: 'pay' | 'merchant'): string {
  return `./${name}${throughNym.checked ? '-nym' : ''}.html`;
}

function updateMerchantLink(): void {
  const merchant = typedMerchant();
  merchantLink.href = pageFor('merchant') + (merchant === undefined ? '' : `#merchant=${merchant}`);
}

/** Makes an invoice for `item`, as a BTCPay Server would, and opens the checkout page for it. */
function checkout(item: Item): void {
  if (CHECKOUT === undefined) throw new Error('The checkout contract is not deployed on this network yet.');
  const merchant = typedMerchant();
  if (merchant === undefined) throw new Error('Enter the address the store is paid to (0x…).');
  const back = new URL(location.href);
  back.search = '';
  back.hash = '';
  location.assign(
    invoiceUrl(pageFor('pay'), {
      merchant,
      amount: item.price,
      ref: newRef(),
      checkout: CHECKOUT,
      label: `${item.name}, ${item.detail}`,
      returnUrl: back.href,
    }),
  );
}
