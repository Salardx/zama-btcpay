import type { Hex } from 'viem';

import { EXPLORER } from './config.ts';
import type { DemoRole } from './demo-wallets.ts';
import { describeError } from './describe-error.ts';
import { linkParameters } from './invoice.ts';
import { connect, discoverWallets, pageTransport, type Wallet, type WalletInfo } from './wallet.ts';

// Filled in at build time: whether the pages are the demo site's, or those that the plugin brings along.
declare const __DEMO_SITE__: boolean;

/** The element with this id; the pages are static, so a missing one is a bug. */
export function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`#${id} is missing from the page.`);
  return element;
}

/** The element with this id, checked to be of `kind`: byIdAs('pay-button', HTMLButtonElement). */
export function byIdAs<T extends HTMLElement>(id: string, kind: new () => T): T {
  const element = byId(id);
  if (!(element instanceof kind)) throw new Error(`#${id} is not a ${kind.name}.`);
  return element;
}

export function setText(id: string, text: string): void {
  byId(id).textContent = text;
}

/** Writes `text` to the status element `statusId`, which may have shown an error before. */
export function setStatus(statusId: string, text: string): void {
  setText(statusId, text);
  byId(statusId).classList.remove('error');
}

export function show(id: string, visible = true): void {
  byId(id).hidden = !visible;
}

/**
 * What the link to this page carries. A browser loads nothing when only the part behind the "#" changes, so the page
 * then loads itself: otherwise it would go on showing the invoice of the link before.
 */
export function pageParameters(): URLSearchParams {
  addEventListener('hashchange', () => {
    location.reload();
  });
  return linkParameters(location);
}

export function short(hex: string, keep = 6): string {
  return hex.length <= keep * 2 + 2 ? hex : `${hex.slice(0, keep + 2)}…${hex.slice(-keep)}`;
}

/** A link that opens in a new tab and tells the target nothing about this page. */
function link(href: string, text: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = href;
  a.textContent = text;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

export function txLink(hash: Hex): HTMLAnchorElement {
  return link(`${EXPLORER}/tx/${hash}`, short(hash));
}

export function addressLink(address: string, text = short(address)): HTMLAnchorElement {
  return link(`${EXPLORER}/address/${address}`, text);
}

/** Fills the list `id` of terms with what they stand for. */
export function showFacts(id: string, rows: readonly (readonly [term: string, value: Node | string])[]): void {
  byId(id).replaceChildren(
    ...rows.flatMap(([term, value]) => {
      const [dt, dd] = [document.createElement('dt'), document.createElement('dd')];
      dt.textContent = term;
      dd.append(value);
      return [dt, dd];
    }),
  );
}

/** Writes `error` to the status element `statusId`, marked as an error. */
export function showError(statusId: string, error: unknown): void {
  setText(statusId, describeError(error));
  byId(statusId).classList.add('error');
}

/**
 * Runs `task` while `button` shows `busyText`; a failure is written to the status element `statusId`. The button's
 * label comes back as text, so a label must not hold elements the page looks up later.
 */
export async function runStep(
  button: HTMLButtonElement,
  busyText: string,
  statusId: string,
  task: () => Promise<void>,
) {
  const idle = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  setStatus(statusId, '');
  try {
    await task();
  } catch (error) {
    showError(statusId, error);
  } finally {
    button.textContent = idle;
    button.disabled = false;
  }
}

/** Runs `task`. Whoever leaves the page meanwhile, or loads it again, is first asked by the browser, in its own words. */
export async function withoutLeaving<T>(task: () => Promise<T>): Promise<T> {
  const ask = (event: BeforeUnloadEvent) => {
    event.preventDefault();
  };
  addEventListener('beforeunload', ask);
  try {
    return await task();
  } finally {
    removeEventListener('beforeunload', ask);
  }
}

/** Resolves with the wallet that the person connects, out of those that `listId` offers. */
export function chooseWallet(listId: string, statusId: string, roles: readonly DemoRole[]): Promise<Wallet> {
  return withWallet(listId, statusId, roles, (wallet) => Promise.resolve(wallet));
}

/**
 * Fills the element `listId` with one button per wallet the browser has, and resolves with what `use` makes of the one
 * that the person connects. The list stays up until that succeeds. On the demo site the wallets of `roles` come first.
 */
export async function withWallet<T>(
  listId: string,
  statusId: string,
  roles: readonly DemoRole[],
  use: (wallet: Wallet) => Promise<T>,
): Promise<T> {
  const demo = await demoWallets(roles);
  return new Promise((resolve) => {
    const list = byId(listId);
    const offer = (info: WalletInfo) => {
      const button = document.createElement('button');
      button.type = 'button';
      if (info.isDemo) button.className = 'primary';
      if (info.icon !== undefined) {
        const img = document.createElement('img');
        img.src = info.icon;
        img.alt = '';
        button.append(img);
      }
      button.append(info.isDemo ? `Use ${info.name}` : `Connect ${info.name}`);
      button.addEventListener('click', () => {
        void runStep(button, 'Connecting…', statusId, async () => {
          resolve(await use(await connect(info)));
        });
      });
      return button;
    };
    discoverWallets((wallets) => {
      list.replaceChildren(...[...demo, ...wallets].map(offer));
      if (demo.length > 0) {
        list.append(
          note(
            'No wallet needed: the demo brings its own, part of this page. They hold test money, and sign at once what ' +
              'yours would ask you about.',
          ),
        );
      } else if (wallets.length === 0) {
        list.append(note('No wallet found in this browser. Install one (MetaMask, Rabby, OKX, Trust…) and reload.'));
      }
    });
  });
}

function note(text: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  return p;
}

/** The demo site's own wallets, for whoever has none at hand. */
async function demoWallets(roles: readonly DemoRole[]): Promise<WalletInfo[]> {
  if (!__DEMO_SITE__) return [];
  const { demoWallet } = await import('./demo-wallets.ts').catch(() => {
    throw new Error('A part of this page did not load: there may be a newer version of it. Reload the page.');
  });
  return roles.map((role) => ({
    name: role === 'stranger' ? "a stranger's wallet" : `the demo ${role}'s wallet`,
    icon: undefined,
    provider: demoWallet(role, pageTransport),
    isDemo: true,
  }));
}
