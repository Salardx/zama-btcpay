import type { Hex } from 'viem';

import { EXPLORER } from './config.ts';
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

/** A message a person can act on, from whatever a wallet, the SDK or a node threw. */
function describeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 4001 || code === 'SIGNING_REJECTED' || code === 'ACTION_REJECTED') return 'Cancelled in the wallet.';
  if (error instanceof Error) {
    const shortMessage = (error as { shortMessage?: unknown }).shortMessage;
    const text = typeof shortMessage === 'string' ? shortMessage : error.message;
    return text.split('\n')[0] ?? text;
  }
  return String(error);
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
