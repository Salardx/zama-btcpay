// Records the demo video in a real browser: BTCPay Server with the cUSDC plugin (DemoHost), the store's delegation, a
// customer's confidential payment on BNB Smart Chain testnet, the invoice settling, and what anyone sees of the store's
// payments against what the store sees. Title cards (cards.html) and captions are part of the recording; assemble.mjs
// then cuts the page loads, plays the waits for the chain and Zama's services faster, and encodes the MP4.
//
//   DEMO_HOST_FILE                  DemoHost's demo-host.json (default: ./demo-host.json), or
//   BTCPAY_URL, BTCPAY_EMAIL, BTCPAY_PASSWORD
//   PAYER_KEY                       the customer's BNB Smart Chain testnet key: it pays the invoice and the store's gas
//   RPC_URL                         optional (default: https://bsc-testnet-rpc.publicnode.com)
//   CARD_REPO_URL, CARD_DEMO_URL    optional https links for the closing card
//
// BTCPay Server must reach the decryption helper (ZAMA_HELPER_URL and ZAMA_HELPER_TOKEN, as the workflow sets them).
// The store's key is made for this run and never leaves this process: its address receives the payment, so the
// merchant view lists this run's payment alone.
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

const AMOUNT = '12.50';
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
const log = writer('record.log', true);
const browserLog = writer('browser.log', false);
const tbnb = (wei) => (Number(wei) / 1e18).toFixed(4);

const hostFile = process.env.DEMO_HOST_FILE ?? join(process.cwd(), 'demo-host.json');
const hostInfo = existsSync(hostFile) ? JSON.parse(readFileSync(hostFile, 'utf8')) : {};
const base = (process.env.BTCPAY_URL ?? hostInfo.url ?? '').replace(/\/$/, '');
const email = process.env.BTCPAY_EMAIL ?? hostInfo.email;
const password = process.env.BTCPAY_PASSWORD ?? hostInfo.password;
const payerKey = process.env.PAYER_KEY ?? '';
if (!base || !email || !password || !/^0x[0-9a-fA-F]{64}$/.test(payerKey)) {
  console.error('record.mjs needs BTCPAY_URL, BTCPAY_EMAIL and BTCPAY_PASSWORD (or demo-host.json), and PAYER_KEY.');
  process.exit(2);
}

const wallet = createTestWallet({
  rpcUrl: process.env.RPC_URL || 'https://bsc-testnet-rpc.publicnode.com',
  keys: { customer: payerKey, store: generatePrivateKey() },
  log: writer('wallet.log', true),
});
const customer = wallet.address('customer');
const storeAddress = wallet.address('store');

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
const chapter = (title) => mark('chapter', title);

/** What the overlay draws in every page; pages ask for it after each navigation. */
const overlay = { caption: '', badge: '', pointer: null };
/** @type {import('playwright').Page | undefined} */
let page;
const paint = async () => {
  if (page !== undefined) await page.evaluate((state) => window.__overlay?.show(state), overlay).catch(() => undefined);
};
/** Reads from the page; undefined while it navigates. */
const read = (fn, arg) => page.evaluate(fn, arg).catch(() => undefined);

let shotCount = 0;
async function shot(name) {
  const path = join(shots, `${String(++shotCount).padStart(2, '0')}-${name}.png`);
  await page?.screenshot({ path }).catch(() => undefined);
}

// Captions stay up long enough to read. Time cut from the video or played faster does not count as reading time.
let reading = { since: 0, hidden: 0, needed: 0 };
async function say(text) {
  overlay.caption = text;
  const words = text.split(/\s+/).length;
  reading = { since: Date.now(), hidden: 0, needed: Math.min(8_000, Math.max(2_500, 1_000 + (words / 3.4) * 1_000)) };
  await paint();
}
/** Holds until the caption has been readable for long enough, and for at least `atLeast` ms more. */
async function settle(atLeast = 0) {
  const seen = Date.now() - reading.since - reading.hidden;
  await sleep(Math.max(atLeast, reading.needed - seen));
}

/**
 * Runs `task` and cuts it from the video: page loads, reloads, set-up behind the scenes. The next page starts without
 * the last scene's caption and pointer.
 */
async function offCamera(task) {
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
async function waiting(label, task) {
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
async function poll(what, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await probe();
    if (result !== undefined) return result;
    if (Date.now() > deadline) throw new Error(`${what}: still waiting after ${timeoutMs / 1000} s`);
    await sleep(400);
  }
}

/** A status line of the plugin's pages, and whether the page marked it as an error. */
const status = (id) =>
  read((id) => {
    const element = document.getElementById(id);
    return element === null
      ? undefined
      : { text: element.textContent ?? '', error: element.classList.contains('error') };
  }, id);

/** Waits until the status line `id` says `text`; a line the page marks as an error fails the recording. */
function expectStatus(id, text, timeoutMs) {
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

/** Moves the pointer to `locator`. */
async function point(locator) {
  await reveal(locator);
  const box = await locator.boundingBox();
  if (box === null) return undefined;
  const target = { x: Math.round(box.x + Math.min(box.width / 2, 140)), y: Math.round(box.y + box.height / 2) };
  overlay.pointer = target;
  await page.evaluate(({ x, y }) => window.__overlay?.move(x, y), target).catch(() => undefined);
  await sleep(550);
  return target;
}

/** Points at `locator` and shows a click on it, without clicking: for links that open a new tab. */
async function press(locator) {
  const target = await point(locator);
  if (target !== undefined)
    await page.evaluate(({ x, y }) => window.__overlay?.pulse(x, y), target).catch(() => undefined);
  await sleep(450);
}

/** Points at `locator` and clicks it. */
async function tap(locator) {
  await press(locator);
  await locator.click();
  await sleep(300);
}

/**
 * The pay page's mint or shield step has ended: the page takes clicks again. Which step comes next is the caller's
 * to read: a node a block behind can still show the step just done, and the page then offers it once more.
 */
function stepDone(button, timeoutMs) {
  return poll(`the pay page's ${button} step`, timeoutMs, async () => {
    const state = await read(() => ({
      busy: document.getElementById('pay-button')?.disabled ?? true,
      error: document.querySelector('#funds-status.error')?.textContent ?? '',
    }));
    if (state?.error) throw new Error(`#funds-status: ${state.error}`);
    return state !== undefined && !state.busy ? true : undefined;
  });
}

/** The pay page's done card, once it says what moved (or that it could not decrypt it). */
function payOutcome(timeoutMs) {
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
async function createInvoice(storeId) {
  for (let attempt = 1; ; attempt++) {
    try {
      const invoice = await api('POST', `/api/v1/stores/${storeId}/invoices`, {
        amount: AMOUNT,
        currency: 'CUSDC',
        metadata: { itemDesc: ITEM },
        checkout: { paymentMethods: [PAYMENT_METHOD], expirationMinutes: 60 },
      });
      const methods = await api('GET', `/api/v1/stores/${storeId}/invoices/${invoice.id}/payment-methods`);
      if (methods.some((method) => method.paymentMethodId === PAYMENT_METHOD)) return invoice;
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
/** Shows the title card `name` for `ms`, without a caption. */
async function card(name, ms) {
  overlay.caption = '';
  overlay.badge = '';
  overlay.pointer = null;
  await offCamera(async () => {
    const url = new URL(cards);
    url.hash = name;
    await page.goto(url.href);
    await page.locator(`#${name}.shown`).waitFor();
    await paint();
  });
  await sleep(ms);
}

let browser;
let context;
let store;
let invoice;
let pageCreatedAt;
let failure;
try {
  // Set-up, before anything is recorded.
  const balance = await wallet.publicClient.getBalance({ address: customer });
  const gas = storeGas(await wallet.publicClient.getGasPrice());
  log(`customer ${customer}: ${tbnb(balance)} tBNB`);
  if (balance < 4n * gas) {
    throw new Error(`The customer holds ${tbnb(balance)} tBNB; the recording needs at least ${tbnb(4n * gas)}.`);
  }
  await wallet.fund('customer', storeAddress, gas);
  log(`store ${storeAddress}: ${tbnb(gas)} tBNB for its delegation`);
  store = await api('POST', '/api/v1/stores', { name: STORE_NAME });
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

  chapter('Why the amounts must stay private');
  await card('title', 5_000);
  await page.screenshot({ path: join(out, 'thumbnail.png') });
  await card('problem', 7_000);
  await card('idea', 8_000);

  chapter('The store lets its server read, not spend');
  const storePage = `${base}/stores/${store.id}/zama`;
  await offCamera(async () => {
    await page.goto(storePage);
    await page.locator('#DelegationStatus').waitFor();
  });
  await say(
    'A store on BTCPay Server with the cUSDC plugin. Its receiving address is set, but cUSDC stays off until the ' +
      'store lets this server read the amounts paid to it.',
  );
  await point(page.locator('#DelegationStatus'));
  await settle(1_000);
  await shot('store-not-delegated');
  const delegateLink = page.locator('#DelegateLink');
  if (!(await delegateLink.isVisible())) {
    const alerts = await page.locator('#HelperProblem, #DelegationStatus').allTextContents();
    throw new Error(`The store page offers no delegation link: ${alerts.join(' | ').replace(/\s+/g, ' ')}`);
  }
  const delegateUrl = await delegateLink.evaluate((link) => link.href);
  await press(delegateLink);

  wallet.use('store');
  await offCamera(async () => {
    await page.goto(delegateUrl);
    await page.locator('#wallets button').first().waitFor();
  });
  await say(
    "On the plugin's merchant page the store's own wallet delegates decryption to the server's key: one " +
      'transaction, with an end date. That key can read; it can move nothing.',
  );
  await tap(page.locator('#wallets button').first());
  await expectStatus('decrypt-status', 'Connected', 30_000);
  await point(page.locator('#delegate-days'));
  await page.locator('#delegate-days').selectOption('30');
  await sleep(500);
  await tap(page.locator('#delegate'));
  await waiting('Waiting for the block', () => expectStatus('delegate-status', 'Delegated in', 240_000));
  await settle(1_500);
  await shot('delegated');

  await offCamera(async () => {
    await page.goto(storePage);
    // The page reads the delegation from the chain; the public node may answer from a block or two behind.
    await poll('the store page showing the delegation', 120_000, async () => {
      const found = await page.locator('#DelegationStatus').getAttribute('class', { timeout: 15_000 });
      if (found?.includes('alert-success')) return true;
      await sleep(3_000);
      await page.reload();
      return undefined;
    });
  });
  await say(
    "Back in BTCPay Server, the store page reads the delegation from Zama's access list on chain. cUSDC is on.",
  );
  await point(page.locator('#DelegationStatus'));
  await settle(800);
  await shot('store-delegated');

  chapter(`A customer pays ${AMOUNT} cUSDC`);
  invoice = await offCamera(() => createInvoice(store.id));
  log(`invoice ${invoice.id}`);
  await offCamera(async () => {
    await page.goto(`${base}/i/${invoice.id}`);
    await page.locator('#PayInWallet').waitFor();
  });
  await say(`A customer checks out: ${AMOUNT} cUSDC. The QR code and the button open the plugin's pay page.`);
  await settle(500);
  await shot('checkout');
  const payLink = page.locator('#PayInWallet');
  const payUrl = await payLink.evaluate((link) => link.href);
  await press(payLink);

  wallet.use('customer');
  await offCamera(async () => {
    await page.goto(payUrl);
    await page.locator('#wallets button').first().waitFor();
  });
  await say('The pay page, as the customer, with a test wallet on BNB Smart Chain testnet.');
  await tap(page.locator('#wallets button').first());
  await waiting('Reading the chain', () =>
    poll('the balances', 90_000, async () => {
      const line = await status('funds-status');
      if (line?.error && line.text !== '') throw new Error(`#funds-status: ${line.text}`);
      const usdc = await read(() => document.getElementById('usdc-balance')?.textContent);
      return usdc !== undefined && usdc !== '…' ? usdc : undefined;
    }),
  );
  await settle(600);
  await shot('pay-connected');

  for (let step = 0; step < 4; step++) {
    const next = await read(() => ['mint', 'shield'].find((id) => document.getElementById(id)?.hidden === false));
    if (next === undefined) break;
    await say(
      next === 'mint'
        ? 'Testnet only: the customer gets 100 test USDC from the mock token.'
        : 'Shielding turns public USDC into confidential cUSDC. Everyone sees it go in, so the page shields a round ' +
            '100, never the amount of the invoice.',
    );
    await settle();
    await tap(page.locator(`#${next}`));
    await waiting(next === 'mint' ? 'Waiting for the block' : 'Waiting for two blocks', () => stepDone(next, 240_000));
    await settle(600);
    await shot(next === 'mint' ? 'minted' : 'shielded');
  }

  // Within an hour of an earlier run the checkout is still the customer's operator, and one confirmation pays.
  const note = await read(() => document.getElementById('operator-note')?.textContent ?? '');
  await say(
    note?.startsWith('Two')
      ? `Pay: the browser encrypts ${AMOUNT} with Zama's FHE. The wallet first lets the checkout move the customer's ` +
          'cUSDC for an hour, then sends the payment.'
      : `Pay: the browser encrypts ${AMOUNT} with Zama's FHE, and the wallet sends the payment.`,
  );
  await settle();
  await tap(page.locator('#pay-button'));
  const paid = await waiting('Encrypting, paying, decrypting', () => payOutcome(420_000));
  log(`pay page: ${paid.title}: ${paid.text}`);
  if (paid.title === 'Nothing moved')
    throw new Error('The payment moved an encrypted zero: the cUSDC balance was short.');
  await say(
    'Paid. On chain everyone else sees the payer, the store and the invoice reference; the amount is an encrypted ' +
      'handle.',
  );
  await point(page.locator('#chain-view'));
  await settle(1_200);
  await shot('paid');

  chapter('BTCPay Server settles the invoice');
  const back = page.locator('#return-link');
  const backUrl = await back.evaluate((link) => link.href);
  await press(back);
  await offCamera(async () => {
    await page.goto(backUrl);
    await page.locator('#Checkout').waitFor();
  });
  if (await page.locator('#settled').isVisible()) {
    await say(
      "Back at the store's checkout: its BTCPay Server found the payment on chain, decrypted the amount with the " +
        'delegated key, and settled the invoice.',
    );
  } else {
    await say(
      "Back at the store's checkout. Its BTCPay Server reads the payment from the chain and decrypts the amount " +
        'with the delegated key.',
    );
    await settle();
    await waiting('Waiting for the server', () => page.locator('#settled').waitFor({ timeout: 420_000 }));
    await settle(600);
    await say("Invoice paid, settled by the store's own server. The chain never showed the amount.");
  }
  await settle(800);
  await shot('checkout-paid');

  await offCamera(async () => {
    await page.goto(`${base}/invoices/${invoice.id}`);
    await page.locator('[data-testid="zama-payment-details"]').waitFor();
  });
  await say(
    "The invoice in BTCPay Server: the payer, the transaction and the decrypted amount, kept on the store's own server.",
  );
  await point(page.locator('[data-testid="zama-payment-details"]'));
  await settle(1_000);
  await shot('invoice');

  chapter('What anyone sees, and what the store sees');
  wallet.use('store');
  const merchantUrl = new URL(delegateUrl);
  merchantUrl.search = new URLSearchParams({ merchant: storeAddress }).toString();
  await offCamera(async () => {
    await page.goto(merchantUrl.href);
    await page.locator('#list-button').waitFor();
  });
  await say(
    "Anyone can list the store's payments from the chain: who paid, in which block, and a reference only the store " +
      'can match to an invoice. The amounts stay encrypted.',
  );
  await point(page.locator('#days'));
  await page.locator('#days').selectOption('1');
  await tap(page.locator('#list-button'));
  await waiting('Reading the chain', () => expectStatus('list-status', ' since block ', 300_000));
  await point(page.locator('#payments'));
  await settle(1_000);
  await shot('merchant-encrypted');

  await say(
    "The store's own wallet decrypts them. Only the payer, the store and the key the store delegated to can read an " +
      'amount.',
  );
  await tap(page.locator('#wallets button').first());
  await expectStatus('decrypt-status', 'Connected', 30_000);
  await tap(page.locator('#decrypt'));
  await waiting('Decrypting', () =>
    poll('the decrypted total', 300_000, async () => {
      const line = await status('decrypt-status');
      if (line?.error && line.text !== '') throw new Error(`#decrypt-status: ${line.text}`);
      const total = await read(() => document.getElementById('total')?.textContent ?? '');
      return total?.startsWith('Total received') ? total : undefined;
    }),
  );
  await point(page.locator('#total'));
  await settle(1_500);
  await shot('merchant-decrypted');

  chapter('How it works');
  await card('how', 9_000);
  await card('closing', 7_000);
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
    ok: failure === undefined,
    error: failure === undefined ? undefined : String(failure?.message ?? failure),
    pageCreatedAt,
    stoppedAt,
    store: store?.id,
    invoice: invoice?.id,
    storeAddress,
    customer,
    marks,
  };
  writeFileSync(join(out, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`);
  process.exit(failure === undefined ? 0 : 1);
}
