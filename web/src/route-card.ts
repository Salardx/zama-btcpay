// No import of ui.ts here: with it comes the client for the chain, which must not start before the route is set.
import type { NymStatus } from '../../helper/src/nym/route.ts';

const WALLET_NODE = 'https://github.com/Salardx/zama-btcpay/blob/main/ROUTING.md#the-wallet-node';
const PUBLIC_NODE = 'a public node of BNB Smart Chain (publicnode.com)';
const BNB_CHAINS_NODE = "BNB Chain's own node (bnbchain.org)";
/** What each page asks through the mixnet. */
const FLOWS = {
  pay: [
    `balances, approvals, receipts and this invoice's payments, from ${PUBLIC_NODE}`,
    "the encrypted amount with its proof, and decryption, with Zama's relayer",
    "the check of Zama's key, on Ethereum's test network",
  ],
  merchant: [
    `payments, the store's books and its delegation, from ${PUBLIC_NODE}`,
    `blocks with payments that it has dropped, from ${BNB_CHAINS_NODE}`,
    "decryption, with Zama's relayer",
  ],
  proof: [
    `the store's transaction and its block, from ${BNB_CHAINS_NODE}`,
    `who may decrypt, from ${PUBLIC_NODE}`,
    "decryption, with Zama's relayer",
  ],
};
/** And every tunnel. */
const SETUP = "the lookups of these names, and an echo service, which tells the exit's address";
const DIRECT = [
  'a wallet of your own, which asks the node in its own settings and sends what it has signed there',
  'what such a wallet tells its maker: MetaMask has each payment checked there before you confirm it, unless you switch that off',
  'this page and its files, from the server it came from',
  "Nym's directory and entry gateway, where the mixnet begins",
  'links to the block explorer, if you follow one',
];

export type RoutedPage = keyof typeof FLOWS;
/** Whoever reads what a store proves or shows sends nothing to the chain. */
const hasPayments = (page: RoutedPage) => page !== 'proof';

/** The route card of a page that asks the chain's node and the relayer directly. */
export function showDirectRoute(): void {
  card('direct').replaceChildren(
    "Direct route: BNB Smart Chain's node and Zama's relayer see this device's network address. ",
    otherPage("Hide it with Nym's mixnet"),
  );
}

/** The route card of a page that goes through Nym's mixnet, as the route is now. */
export function showNymRoute(page: RoutedPage, { state, exit, tunnels, lastProblem, refused }: NymStatus): void {
  const lines: (Node | string)[] = [];
  if (state === 'ready') {
    const seen = exit === null ? 'the exit of the mixnet' : `the exit ${exit}`;
    lines.push(
      `This page goes through Nym's mixnet: BNB Smart Chain's node and Zama's relayer see ${seen}, not this device.`,
    );
    if (hasPayments(page)) lines.push(' A wallet of your own has a connection of its own for what it sends.');
  } else {
    lines.push(
      tunnels > 1 && lastProblem !== null
        ? `That tunnel gave out (${lastProblem}). Setting up another through Nym's mixnet…`
        : "Setting up a tunnel through Nym's mixnet… That takes twenty to thirty seconds, or a minute or two when " +
            `an exit gives no answer.${hasPayments(page) ? ' Connect your wallet meanwhile.' : ''}`,
    );
  }
  if (refused.length > 0) {
    lines.push(paragraph(`Refused by this browser, since it would have gone around the mixnet: ${refused.join(', ')}`));
  }
  const shown = card(state === 'ready' ? 'ready' : 'starting');
  // Only what changes is announced, and the list stays open once opened.
  let status = shown.querySelector('.status');
  if (status === null) {
    status = document.createElement('div');
    status.className = 'status';
    status.setAttribute('role', 'status');
    shown.replaceChildren(status, flows(page), otherPage('Leave the mixnet: open this page on the direct route'));
  }
  status.replaceChildren(...lines);
}

function card(state: string): HTMLElement {
  const element = document.getElementById('route');
  if (element === null) throw new Error('#route is missing from the page.');
  element.dataset.state = state;
  return element;
}

function paragraph(text: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.className = 'error';
  p.textContent = text;
  return p;
}

/** What goes which way, for whoever wants to know. */
function flows(page: RoutedPage): HTMLDetailsElement {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'What goes through the mixnet, and what does not';
  details.append(summary);
  for (const [title, items] of [
    ['Through the mixnet', [...FLOWS[page], SETUP]],
    ['Direct', DIRECT],
  ] as const) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('ul');
    for (const item of items) {
      const li = document.createElement('li');
      li.textContent = item;
      list.append(li);
    }
    details.append(heading, list);
  }
  const node = document.createElement('a');
  node.href = WALLET_NODE;
  node.textContent = 'the wallet node';
  node.target = '_blank';
  node.rel = 'noopener noreferrer';
  const note = document.createElement('p');
  note.append(
    'A wallet can go through the mixnet as well, by way of a small program on the same machine: ',
    node,
    '. The same page says which settings of MetaMask keep your account and the payment from its maker.',
  );
  details.append(note);
  return details;
}

/** This page on the other route, for the same invoice or merchant. */
function otherPage(text: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = routedHref(location.href);
  a.textContent = text;
  return a;
}

/** pay.html for pay-nym.html, and the other way round, with every page that has both; the rest stays as it is. */
export function routedHref(href: string): string {
  const url = new URL(href);
  url.pathname = url.pathname.replace(/(-nym)?\.html$/, (_, nym: string | undefined) => (nym ? '.html' : '-nym.html'));
  return url.href;
}
