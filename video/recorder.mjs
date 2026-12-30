// What both videos are recorded with: a store on BTCPay Server with the cUSDC plugin (DemoHost), a browser that is
// signed in to it, a test wallet, captions, title cards (cards.html), and the marks by which assemble.mjs cuts the page
// loads and plays the waits faster. The stories are in record.mjs and record-nym.mjs.
//
//   DEMO_HOST_FILE                  DemoHost's demo-host.json (default: ./demo-host.json), or
//   BTCPAY_URL, BTCPAY_EMAIL, BTCPAY_PASSWORD
//   PAYER_KEY                       the customer's BNB Smart Chain testnet key: it pays the invoice and the store's gas
//   RPC_URL                         the test wallet's node (default: https://bsc-testnet-rpc.publicnode.com)
//   CARD_REPO_URL, CARD_DEMO_URL    optional https links for the closing card
//
// BTCPay Server must reach the decryption helper (ZAMA_HELPER_URL and ZAMA_HELPER_TOKEN, as the workflow sets them).
// The store's key is made for the run and never leaves this process, so the store has this run's payment alone. A story
// can bring another key instead: the demo site's store has books to show.
//
// Writes out/: raw.webm, timeline.json, thumbnail.png, shots/*.png, record.log, wallet.log, browser.log, and
// failure.html when a step fails. Exits 1 when a step fails; the video up to there is kept.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from 'playwright';

import { overlayInPage } from './overlay.mjs';
import { PAGE_SCRIPT, createTestWallet, generatePrivateKey } from './wallet.mjs';

export const AMOUNT = '12.50';
const ITEM = 'Coffee beans, 1 kg';
const STORE_NAME = 'Corner Coffee';
const PAYMENT_METHOD = 'CUSDC-BSC';
/**
 * tBNB for the store's delegation, one call to Zama's ACL: 400,000 gas at twice the current gas price, and 0.0005 tBNB
 * at least, which at BSC testnet's usual 0.1 gwei is over ten times what it costs.
 */
const storeGas = (gasPrice) => {
  const sized = gasPrice * 400_000n * 2n;
  return sized > 500_000_000_000_000n ? sized : 500_000_000_000_000n;
};

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'out');
const shots = join(out, 'shots');
mkdirSync(out, { recursive: true });
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots);
for (const name of [
  'raw.webm',
  'timeline.json',
  'thumbnail.png',
  'record.log',
  'wallet.log',
  'browser.log',
  'failure.html',
]) {
  rmSync(join(out, name), { force: true });
}

const stamp = () => new Date().toISOString().slice(11, 23);
const writer = (file, echo) => (line) => {
  appendFileSync(join(out, file), `${stamp()} ${line}\n`);
  if (echo) console.log(`${stamp()} ${line}`);
};
export const log = writer('record.log', true);
const browserLog = writer('browser.log', false);
const tbnb = (wei) => (Number(wei) / 1e18).toFixed(4);

const hostFile = process.env.DEMO_HOST_FILE ?? join(process.cwd(), 'demo-host.json');
const hostInfo = existsSync(hostFile) ? JSON.parse(readFileSync(hostFile, 'utf8')) : {};
export const base = (process.env.BTCPAY_URL ?? hostInfo.url ?? '').replace(/\/$/, '');
const email = process.env.BTCPAY_EMAIL ?? hostInfo.email;
const password = process.env.BTCPAY_PASSWORD ?? hostInfo.password;
const payerKey = process.env.PAYER_KEY ?? '';
if (!base || !email || !password || !/^0x[0-9a-fA-F]{64}$/.test(payerKey)) {
  console.error('The recorder needs BTCPAY_URL, BTCPAY_EMAIL and BTCPAY_PASSWORD (or demo-host.json), and PAYER_KEY.');
  process.exit(2);
}

/** @type {ReturnType<typeof createTestWallet>} The story's wallet: the customer's account and the store's. */
export let wallet;
export let storeAddress;

const authorization = `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;
/** BTCPay Server's Greenfield API, as the server's admin. */
async function api(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 400)}`);
  return text === '' ? null : JSON.parse(text);
}

// What the final video needs from this run: when each chapter starts, and which stretches to cut or speed up.
const marks = [];
const mark = (kind, name) => marks.push({ kind, name, at: Date.now() });
export const chapter = (title) => mark('chapter', title);

/** What the overlay draws in every page; pages ask for it after each navigation. */
const overlay = { caption: '', badge: '', pointer: null };
/** @type {import('playwright').Page | undefined} */
export let page;
const paint = async () => {
  if (page !== undefined) await page.evaluate((state) => window.__overlay?.show(state), overlay).catch(() => undefined);
};
/** Reads from the page; undefined while it navigates. */
export const read = (fn, arg) => page.evaluate(fn, arg).catch(() => undefined);

let shotCount = 0;
export async function shot(name) {
  const path = join(shots, `${String(++shotCount).padStart(2, '0')}-${name}.png`);
  await page?.screenshot({ path }).catch(() => undefined);
}

// Captions stay up long enough to read. Time cut from the video or played faster does not count as reading time.
let reading = { since: 0, hidden: 0, needed: 0 };
export async function say(text) {
  overlay.caption = text;
  const words = text.split(/\s+/).length;
  reading = { since: Date.now(), hidden: 0, needed: Math.min(8_000, Math.max(2_500, 1_000 + (words / 3.4) * 1_000)) };
  await paint();
}
/** Holds until the caption has been readable for long enough, and for at least `atLeast` ms more. */
export async function settle(atLeast = 0) {
  const seen = Date.now() - reading.since - reading.hidden;
  await sleep(Math.max(atLeast, reading.needed - seen));
}

/**
 * Runs `task` and cuts it from the video: page loads, reloads, set-up behind the scenes. The next page starts without
 * the last scene's caption and pointer.
 */
export async function offCamera(task) {
  const began = Date.now();
  mark('cut-start');
  overlay.caption = '';
  overlay.badge = '';
  overlay.pointer = null;
  try {
    return await task();
  } finally {
    mark('cut-end');
    reading.hidden += Date.now() - began;
  }
}

/**
 * Runs `task`, a wait for the chain or for Zama's services. Once it has lasted a second it is marked, and the video
 * plays it faster under a badge that says so.
 */
export async function waiting(label, task) {
  let began;
  const timer = setTimeout(() => {
    began = Date.now();
    mark('wait-start', label);
    overlay.badge = label;
    void paint();
  }, 1_000);
  try {
    return await task();
  } finally {
    clearTimeout(timer);
    if (began !== undefined) {
      overlay.badge = '';
      await paint();
      mark('wait-end', label);
      reading.hidden += Date.now() - began;
    }
  }
}

/** Checks `probe` every 0.4 s until it returns something; `probe` throws to fail at once. */
export async function poll(what, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await probe();
    if (result !== undefined) return result;
    if (Date.now() > deadline) throw new Error(`${what}: still waiting after ${timeoutMs / 1000} s`);
    await sleep(400);
  }
}

/** A status line of the plugin's pages, and whether the page marked it as an error. */
export const status = (id) =>
  read((id) => {
    const element = document.getElementById(id);
    return element === null
      ? undefined
      : { text: element.textContent ?? '', error: element.classList.contains('error') };
  }, id);

/** Waits until the status line `id` says `text`; a line the page marks as an error fails the recording. */
export function expectStatus(id, text, timeoutMs) {
  return poll(`#${id} saying "${text}"`, timeoutMs, async () => {
    const line = await status(id);
    if (line?.error && line.text !== '') throw new Error(`#${id}: ${line.text}`);
    return line?.text.includes(text) ? line.text : undefined;
  });
}

/** Scrolls `locator` into the part of the page the caption leaves free. */
async function reveal(locator) {
  await locator.waitFor();
  const moved = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.top >= 70 && rect.bottom <= window.innerHeight - 150) return false;
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return true;
  });
  if (moved) await sleep(900);
}

/** Runs in the page: onto what can be clicked, and behind the last word of what is there to be read. */
function spotOf(element) {
  const box = element.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return undefined;
  let end;
  if (!element.matches('a, button, input, select, summary')) {
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const words = document.createRange();
      words.selectNodeContents(texts.currentNode);
      end = [...words.getClientRects()].at(-1) ?? end;
    }
  }
  const [x, y] = end
    ? [end.right + 8, end.top + end.height / 2]
    : [box.left + Math.min(box.width / 2, 140), box.top + box.height / 2];
  return { x: Math.round(x), y: Math.round(y) };
}

/** Moves the pointer to `locator`. */
export async function point(locator) {
  await reveal(locator);
  const target = await locator.evaluate(spotOf);
  if (target === undefined) return undefined;
  overlay.pointer = target;
  await page.evaluate(({ x, y }) => window.__overlay?.move(x, y), target).catch(() => undefined);
  await sleep(550);
  return target;
}

/** Points at `locator` and shows a click on it, without clicking: for links that open a new tab. */
export async function press(locator) {
  const target = await point(locator);
  if (target !== undefined)
    await page.evaluate(({ x, y }) => window.__overlay?.pulse(x, y), target).catch(() => undefined);
  await sleep(450);
}

/** Points at `locator` and clicks it. */
export async function tap(locator) {
  await press(locator);
  await locator.click();
  await sleep(300);
}

/** Opens the store page, again until it shows the delegation: a public node may answer from a block or two behind. */
export async function openDelegated(storePage) {
  await page.goto(storePage);
  await poll('the store page showing the delegation', 300_000, async () => {
    const found = await page.locator('#DelegationStatus').getAttribute('class');
    if (found?.includes('alert-success')) return true;
    await sleep(3_000);
    await page.reload();
    return undefined;
  });
}

/** Connects the wallet on the pay page and waits for the balances. */
export async function connectCustomer(timeoutMs) {
  await tap(page.locator('#wallets button').first());
  await waiting('Reading the chain', () =>
    poll('the balances', timeoutMs, async () => {
      const line = await status('funds-status');
      if (line?.error && line.text !== '') throw new Error(`#funds-status: ${line.text}`);
      const usdc = await read(() => document.getElementById('usdc-balance')?.textContent);
      return usdc !== undefined && usdc !== '…' ? usdc : undefined;
    }),
  );
}

/** Waits for the encrypted amount, which the pay page begins to make once the wallet is connected. */
export const amountEncrypted = (timeoutMs) =>
  waiting('Encrypting the amount', () =>
    poll('the encrypted amount', timeoutMs, async () => {
      const text = await read(() => document.getElementById('encryption-status')?.textContent);
      if (text?.includes('not encrypted')) throw new Error(`#encryption-status: ${text}`);
      return text?.includes('is encrypted') ? text : undefined;
    }),
  );

/** Whether the wallet has to approve first: within an hour of an earlier run the checkout is still its operator. */
export const approvesFirst = async () =>
  (await read(() => document.getElementById('operator-note')?.textContent))?.startsWith('Two') ?? false;

/** The pay page's done card, once it says what moved (or that it could not decrypt it). */
export function payOutcome(timeoutMs) {
  return poll('the payment', timeoutMs, async () => {
    const state = await read(() => ({
      error: document.querySelector('#pay-status.error')?.textContent ?? '',
      done: !(document.getElementById('done')?.hidden ?? true),
      title: document.getElementById('done-title')?.textContent ?? '',
      text: document.getElementById('done-text')?.textContent ?? '',
    }));
    if (state?.error) throw new Error(`#pay-status: ${state.error}`);
    if (state === undefined || !state.done || state.title === '' || state.text.startsWith('Decrypting'))
      return undefined;
    return state;
  });
}

/** An invoice for the customer, once BTCPay Server offers cUSDC on it (it does once the delegation is read). */
export async function createInvoice(storeId) {
  for (let attempt = 1; ; attempt++) {
    try {
      const invoice = await api('POST', `/api/v1/stores/${storeId}/invoices`, {
        amount: AMOUNT,
        currency: 'CUSDC',
        metadata: { itemDesc: ITEM },
        checkout: { paymentMethods: [PAYMENT_METHOD], expirationMinutes: 60 },
      });
      const methods = await api('GET', `/api/v1/stores/${storeId}/invoices/${invoice.id}/payment-methods`);
      if (methods.some((method) => method.paymentMethodId === PAYMENT_METHOD)) {
        log(`invoice ${invoice.id}`);
        return invoice;
      }
      throw new Error(`-> 400 the invoice offers no ${PAYMENT_METHOD}`);
    } catch (error) {
      if (!/-> 400 /.test(String(error)) || attempt === 10) throw error;
      log(`invoice not ready (attempt ${attempt}): ${error.message}`);
      await sleep(6_000);
    }
  }
}

const cards = pathToFileURL(join(here, 'cards.html'));
for (const [name, value] of [
  ['repo', process.env.CARD_REPO_URL],
  ['demo', process.env.CARD_DEMO_URL],
]) {
  if (value) cards.searchParams.set(name, value);
}
/** Shows the title card `name` for `ms`, without a caption. `values` go into it. The first card is the thumbnail. */
export async function card(name, ms, values = {}) {
  overlay.caption = '';
  overlay.badge = '';
  overlay.pointer = null;
  await offCamera(async () => {
    const url = new URL(cards);
    for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
    url.hash = name;
    await page.goto(url.href);
    await page.locator(`#${name}.shown`).waitFor();
    await paint();
  });
  await sleep(ms);
  const thumbnail = join(out, 'thumbnail.png');
  if (!existsSync(thumbnail)) await page.screenshot({ path: thumbnail });
}

/**
 * Makes the store, opens a browser that is signed in to BTCPay Server, and records `story`, which gets the store's id.
 * `name` becomes part of the video's file name. Ends the process, with 1 when a step failed.
 */
export async function record(name, story, { storeKey = generatePrivateKey() } = {}) {
  wallet = createTestWallet({
    rpcUrl: process.env.RPC_URL || 'https://bsc-testnet-rpc.publicnode.com',
    keys: { customer: payerKey, store: storeKey },
    log: writer('wallet.log', true),
  });
  storeAddress = wallet.address('store');
  const customer = wallet.address('customer');
  let browser;
  let context;
  let pageCreatedAt;
  let failure;
  try {
    const balance = await wallet.publicClient.getBalance({ address: customer });
    const gas = storeGas(await wallet.publicClient.getGasPrice());
    log(`customer ${customer}: ${tbnb(balance)} tBNB`);
    if (balance < 4n * gas) {
      throw new Error(`The customer holds ${tbnb(balance)} tBNB; the recording needs at least ${tbnb(4n * gas)}.`);
    }
    await wallet.fund('customer', storeAddress, gas);
    log(`store ${storeAddress}: ${tbnb(gas)} tBNB for its delegation`);
    const store = await api('POST', '/api/v1/stores', { name: STORE_NAME });
    await api('PUT', `/api/v1/stores/${store.id}/payment-methods/${PAYMENT_METHOD}`, {
      enabled: true,
      config: { merchantAddress: storeAddress },
    });
    log(`store ${store.id} takes cUSDC at ${storeAddress}`);

    browser = await chromium.launch();
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: join(out, 'video'), size: { width: 1280, height: 720 } },
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
    });
    context.setDefaultTimeout(60_000);
    await context.exposeFunction('__testWallet', (method, params) => wallet.request(method, params));
    await context.exposeFunction('__overlayState', () => overlay);
    await context.addInitScript(PAGE_SCRIPT);
    await context.addInitScript(overlayInPage);
    page = await context.newPage();
    pageCreatedAt = Date.now();
    page.on('console', (message) => browserLog(`console.${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => browserLog(`page error: ${error.message}`));
    page.on('requestfailed', (request) =>
      browserLog(`request failed: ${request.method()} ${request.url().slice(0, 160)}: ${request.failure()?.errorText}`),
    );
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) browserLog(`page: ${frame.url().slice(0, 240)}`);
    });

    // Signing in comes before the first chapter, so the video starts after it.
    await page.goto(`${base}/login`);
    await page.fill('#Email', email);
    await page.fill('#Password', password);
    await page.click('#LoginButton');
    await page.waitForURL((url) => !url.pathname.toLowerCase().startsWith('/login'));

    await story(store.id);
    mark('end');
    log('recorded');
  } catch (error) {
    failure = error;
    log(`failed: ${error?.stack ?? error}`);
    await shot('failure');
    const html = page === undefined ? undefined : await page.content().catch(() => undefined);
    if (html !== undefined) writeFileSync(join(out, 'failure.html'), html);
  } finally {
    const video = page?.video();
    // The recording ends as the context closes: with its length, this clock places its first frame.
    const stoppedAt = context === undefined ? undefined : Date.now();
    await context?.close().catch((error) => log(`closing the browser: ${error}`));
    await browser?.close().catch(() => undefined);
    if (video) {
      try {
        renameSync(await video.path(), join(out, 'raw.webm'));
      } catch (error) {
        log(`no video: ${error}`);
      }
    }
    rmSync(join(out, 'video'), { recursive: true, force: true });
    const timeline = {
      name,
      ok: failure === undefined,
      error: failure === undefined ? undefined : String(failure?.message ?? failure),
      pageCreatedAt,
      stoppedAt,
      marks,
    };
    writeFileSync(join(out, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`);
    process.exit(failure === undefined ? 0 : 1);
  }
}
