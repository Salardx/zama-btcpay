import type { Hex } from 'viem';

import { EXPLORER } from './config.ts';
import { describeError } from './describe-error.ts';
import { linkParameters } from './invoice.ts';
import { connect, discoverWallets, type Wallet, type WalletInfo } from './wallet.ts';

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

export function addressLink(address: string): HTMLAnchorElement {
  return link(`${EXPLORER}/address/${address}`, short(address));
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
  setText(statusId, '');
  byId(statusId).classList.remove('error');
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

/**
 * Fills the element `listId` with one button per wallet the browser has, and resolves with the wallet the person
 * connects. The list stays up until a connection succeeds.
 */
export function chooseWallet(listId: string, statusId: string): Promise<Wallet> {
  return new Promise((resolve) => {
    const list = byId(listId);
    discoverWallets((wallets: readonly WalletInfo[]) => {
      list.replaceChildren();
      if (wallets.length === 0) {
        const note = document.createElement('p');
        note.textContent = 'No wallet found in this browser. Install one (MetaMask, Rabby, OKX, Trust…) and reload.';
        list.append(note);
        return;
      }
      for (const info of wallets) {
        const button = document.createElement('button');
        button.type = 'button';
        if (info.icon !== undefined) {
          const img = document.createElement('img');
          img.src = info.icon;
          img.alt = '';
          button.append(img);
        }
        button.append(`Connect ${info.name}`);
        button.addEventListener('click', () => {
          void runStep(button, 'Connecting…', statusId, async () => {
            resolve(await connect(info.provider));
          });
        });
        list.append(button);
      }
    });
  });
}
