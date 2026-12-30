// Measures one route between the store's pages, a customer's wallet, the store's helper and the outside, with real
// payments on BNB Smart Chain testnet: how long each flow takes, which address the other side sees, what becomes of a
// request that tries to go around the mixnet and, with --capture, every name that leaves the machine.
//
//   node measure.mjs --route=direct|nym [--rounds=3] [--hold=<minutes>] [--capture]
//
//   PAYER_KEY   a testnet key with a little tBNB: it pays 1.50 cUSDC a round, and gives the store its gas
//
// It needs `npm ci` in ../helper, ../web and ../video, `npm run build` in ../web, and Chrome; --capture needs tshark and
// sudo. The keys of the store and of the helper are made for the run and dropped with it. It writes out/<route>.json,
// which report.mjs turns into tables, and a screenshot of the pay page.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { PAGE_SCRIPT, createTestWallet, generatePrivateKey } from '../video/wallet.mjs';
import { ECHO, GATEWAY_PORT, NODE, WALLET_NODE } from './hosts.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const require = createRequire(at('../web/package.json'));
const { toEventSelector } = require('viem');
const { privateKeyToAddress } = require('viem/accounts');

const AMOUNT = '1.50';
const UNITS = '1500000';
/** What the store proves to have been paid this month, at least, in cUSDC. */
const AT_LEAST = '1';
/** Gas for the store's delegation and its proofs, several times what they cost. */
const STORE_GAS = 500_000_000_000_000n;
const INVOICE_PAID = toEventSelector('InvoicePaid(bytes32,address,address,address,bytes32)');
const CHECKOUT = Object.values(
  JSON.parse(readFileSync(at('../contracts/ignition/deployments/chain-97/deployed_addresses.json'), 'utf8')),
)[0];
/** How many blocks the plugin asks for in one request. */
const LISTENER_SPAN = 5_000;
/** The helper's endpoint for each node that the plugin asks: the second for blocks whose logs the first dropped. */
const ENDPOINTS = { [NODE]: '/v1/rpc', [WALLET_NODE]: '/v1/rpc/blocks' };

const launchChrome = () =>
  createRequire(at('../video/package.json'))('playwright').chromium.launch({ channel: 'chrome' });

/**
 * The local try-out with a stand-in for Nym sets the options after `payerKey`: another build of the pages, another way
 * to start the browser, what to do with each new browser context, and variables for the helper and the wallet node.
 */
export async function measure({
  route,
  rounds,
  holdMinutes,
  capture,
  payerKey,
  dist = at('../web/dist/'),
  launch = launchChrome,
  onContext = async () => undefined,
  env = {},
}) {
  mkdirSync(at('./out/'), { recursive: true });
  const throughNym = route === 'nym';
  const started = performance.now();
  const log = (line) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(7)} s  ${line}`);

  /** Milliseconds by flow, one for each time it was measured. */
  const flows = {};
  const took = (flow, ms) => {
    (flows[flow] ??= []).push(Math.round(ms));
    log(`${flow}: ${Math.round(ms)} ms`);
  };
  const result = {
    route,
    startedAt: new Date().toISOString(),
    onActions: process.env.GITHUB_ACTIONS === 'true',
    wanted: rounds,
    rounds: 0,
    flows,
    payments: [],
    proofs: [],
    failures: [],
    /** For each list that the merchant page made: how many blocks came from the second node. */
    dropped: [],
    /** The address that the outside sees, by who asked: the pay page once in each round. */
    addresses: { pages: [] },
    /** What came of requests that tried to go around the route, by place and way. */
    around: [],
    /**
     * Each page opened: how many tunnels it had, whether it could work with one, and where its WebSockets went, those
     * of its frames and workers included, as the browser tells.
     */
    pages: [],
  };
  const save = () => {
    result.minutes = Math.round((performance.now() - started) / 6_000) / 10;
    writeFileSync(join(at('./out/'), `${route}.json`), `${JSON.stringify(result, null, 1)}\n`);
  };

  const names = capture ? await listen() : undefined;
  const site = await serve(dist);
  const helper = startHelper(throughNym, env);
  const walletNode = throughNym ? startWalletNode(env) : undefined;
  const wallet = createTestWallet({
    rpcUrl: walletNode?.url ?? WALLET_NODE,
    keys: { payer: payerKey, store: generatePrivateKey() },
    log: (line) => log(`wallet: ${line}`),
  });
  const store = wallet.address('store');
  let browser;

  /** Takes a step that all the rounds need, up to three times: a node or an exit can be out for a moment. */
  async function insist(what, step) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await step();
      } catch (error) {
        if (attempt === 3) throw error;
        log(`${what}, attempt ${attempt}: ${error.message.split('\n')[0]}`);
        await sleep(5_000);
      }
    }
  }

  /** What the server asks: asked again when it fails, as the plugin does. */
  const patient = (probe) => async () => {
    try {
      return await probe();
    } catch (error) {
      log(`asked again: ${error.message}`);
      await sleep(3_000);
      return undefined;
    }
  };

  async function newContext() {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, colorScheme: 'light' });
    await context.exposeFunction('__testWallet', (method, params) => wallet.request(method, params));
    await context.addInitScript(PAGE_SCRIPT);
    await context.addInitScript(noteWhatShows);
    await onContext(context, site.url);
    return context;
  }

  /** The link to a page of the route, with `query` as BTCPay Server gives it. */
  const linkTo = (name, query) => `${site.url}/${name}${throughNym ? '-nym' : ''}.html?${new URLSearchParams(query)}`;
  const merchantLink = linkTo('merchant', { merchant: store, delegate: helper.address });

  /** Opens a page by its link, for a wallet as `account`, and waits for its tunnel. */
  async function open(context, name, link, account) {
    if (account) wallet.use(account);
    const page = await context.newPage();
    const opened = { page: name, tunnels: 0, isReady: false, sockets: [] };
    result.pages.push(opened);
    page.on('frameattached', () => (opened.tunnels += 1));
    page.on('websocket', (socket) => {
      const { hostname, port } = new URL(socket.url());
      opened.sockets.push(`${hostname}:${port || 443}`);
    });
    page.on('pageerror', (error) => log(`${name} page: ${error.message}`));
    await page.goto(link);
    if (throughNym) {
      const ready = await until(`the ${name} page's tunnel`, 400_000, async () =>
        (await notesOf(page)).find(({ id, text }) => id === 'route' && text === 'ready'),
      );
      opened.isReady = true;
      took('tunnel, a page', ready.at);
    }
    return page;
  }

  /** Tries to go around the route in `page`, once a run: after its work, when its workers are there. */
  async function tryAround(name, page) {
    if (result.around.some(({ where }) => where === `the ${name} page`)) return;
    for (const tried of await goAroundIn(name, page)) {
      const { where, way, answer, refusedBy, error } = tried;
      log(`around the route, ${where}, ${way}: ${answer ?? (refusedBy ? `refused by ${refusedBy}` : error)}`);
      result.around.push(tried);
    }
  }

  /** The store lets the helper's key read its amounts: once a run, on the merchant page. */
  async function delegate() {
    const context = await newContext();
    try {
      const page = await open(context, 'merchant', merchantLink, 'store');
      await page.locator('#wallets button').first().click();
      await shows(page, 'decrypt-status', /^Connected/);
      await page.locator('#delegate').click();
      await shows(page, 'delegate-status', /^Delegated/);
    } finally {
      await context.close();
    }
  }

  /** The customer's part. Returns the payment's transaction. */
  async function pay(ref) {
    const context = await newContext();
    try {
      const link = linkTo('pay', { merchant: store, amount: AMOUNT, ref, label: 'Coffee' });
      const page = await open(context, 'pay', link, 'payer');
      const echo = await page.evaluate(askEcho, ECHO);
      took('echo', echo.ms);
      result.addresses.pages.push(echo.ip);

      await page.locator('#wallets button').first().click();
      await shows(page, 'usdc-balance', /USDC/);
      // The page encrypts meanwhile. Waiting for it here gives every step a time of its own.
      const encrypted = await shows(page, 'encryption-status', /is (not )?encrypted/);
      if (/not/.test(encrypted)) throw new Error(encrypted);
      await page.locator('#reveal').click();
      await shows(page, 'cusdc-balance', /cUSDC/);
      for (const step of ['mint', 'shield']) {
        const button = page.locator(`#${step}`);
        if (!(await button.isVisible())) continue;
        log(await button.innerText());
        await button.click();
        await until(`the ${step}`, 300_000, async () => {
          await noError(page);
          return button.isHidden();
        });
      }
      await page.locator('#pay-button').click();
      const outcome = await until('the payment', 600_000, async () => {
        await noError(page);
        const title = await textOf(page, 'done-title');
        if (/could not decrypt/.test(await textOf(page, 'done-text'))) throw new Error('paid, but not decrypted');
        return /^(Paid|Nothing)/.test(title) && title;
      });
      const tx = (await page.locator('#chain-view a').first().getAttribute('href')).split('/').at(-1);
      log(`${outcome}: ${tx}`);
      if (outcome !== `Paid ${AMOUNT} cUSDC`) throw new Error(outcome);

      const notes = await notesOf(page);
      took('balances', span(notes, ['click', /^wallets$/], ['usdc-balance', /USDC/]));
      took('reveal', span(notes, ['click', /^reveal$/], ['cusdc-balance', /cUSDC/]));
      took('encryption', span(notes, ['encryption-status', /^Encrypting/], ['encryption-status', /is encrypted/]));
      took('wallet', span(notes, ['pay-status', /^Confirm the payment/], ['pay-status', /^Sent as/]));
      took('receipt', span(notes, ['pay-status', /^Sent as/], ['done-title', /^Payment sent/]));
      took('amount', span(notes, ['done-title', /^Payment sent/], ['done-title', /^Paid/]));
      // An approval holds for an hour, so it is no part of every payment.
      const approval = ['pay-status', /^Confirm in the wallet/];
      const isApproving = notes.some(({ id, text }) => id === approval[0] && approval[1].test(text));
      const approving = isApproving ? span(notes, approval, ['pay-status', /^Confirm the payment/]) : 0;
      took('payment', span(notes, ['click', /^pay-button$/], ['done-title', /^Paid/]) - approving);

      if (result.rounds === 0) await page.screenshot({ path: join(at('./out/'), `${route}.png`), fullPage: true });
      await tryAround('pay', page);
      if (throughNym) log(`databases in the browser: ${await databasesOf(page)}`);
      await page.close();
      if (throughNym) log(`databases once the page is closed: ${await databasesLeft(context)}`);
      return tx;
    } finally {
      await context.close();
    }
  }

  /** The databases that the pages' origin still has, seen from the store page, which opens none. */
  async function databasesLeft(context) {
    const page = await context.newPage();
    await page.goto(`${site.url}/index.html`);
    await sleep(1_000);
    return databasesOf(page);
  }

  /** What the plugin asks of the chain's nodes: by way of the helper, or of the node itself on the direct route. */
  async function chain(flow, method, params, node = NODE) {
    const body = { jsonrpc: '2.0', id: 1, method, params };
    const since = performance.now();
    const answer = throughNym
      ? await helper.ask(ENDPOINTS[node], body)
      : await fetch(node, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then((response) => response.json());
    if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
    if (flow) took(flow, performance.now() - since);
    return answer.result;
  }

  /** The server's part: finds the payment as the plugin's listener does, and has its amount decrypted. */
  async function settle(ref) {
    const findPayment = async () => {
      const newest = Number(await chain('newest block, the server', 'eth_blockNumber', []));
      const [fromBlock, toBlock] = [newest - LISTENER_SPAN + 1, newest].map((block) => `0x${block.toString(16)}`);
      const filter = { address: CHECKOUT, topics: [INVOICE_PAID], fromBlock, toBlock };
      const logs = await chain('payment logs, the server', 'eth_getLogs', [filter]);
      return logs.find(({ topics }) => topics[1] === ref);
    };
    const event = await until('the payment in the logs', 120_000, patient(findPayment));
    const [token, handle] = [`0x${event.data.slice(26, 66)}`, `0x${event.data.slice(66, 130)}`];
    // Zama's services take a while to see a new delegation. What counts is the try that gives the amount.
    const decrypt = async () => {
      const since = performance.now();
      const answer = await helper.ask('/v1/decrypt', { delegator: store, contract: token, handles: [handle] });
      return { ...answer, ms: performance.now() - since };
    };
    const { values, ms } = await until('the amount from the helper', 300_000, patient(decrypt));
    if (values[handle] !== UNITS) throw new Error(`the helper decrypted ${values[handle]}, not ${UNITS}`);
    took('amount, the server', ms);
    await readBlock(event.blockNumber, ref);
  }

  /**
   * Finds the payment as the listener does when the node has dropped its logs: by its block's header, whose filter tells
   * the listener that the block may hold a payment, and then by the block's receipts. The second node may be some blocks
   * behind the first, so what counts is the try that finds it.
   */
  async function readBlock(number, ref) {
    const findPayment = async () => {
      const since = performance.now();
      const header = await chain(undefined, 'eth_getBlockByNumber', [number, false], WALLET_NODE);
      const receipts = header && (await chain(undefined, 'eth_getBlockReceipts', [number], WALLET_NODE));
      const isThere = receipts?.some(({ logs }) => logs.some(({ topics }) => topics[1] === ref));
      return isThere ? performance.now() - since : undefined;
    };
    took('block, the server', await until('the payment in its block', 120_000, patient(findPayment)));
  }

  /**
   * The store's part: it lists its payments, decrypts them and the month's total, and proves to everyone that this was
   * at least a number. Returns the proof's link.
   */
  async function lookAtPayments() {
    const context = await newContext();
    try {
      const page = await open(context, 'merchant', merchantLink, 'store');
      await page.locator('#check').click();
      await shows(page, 'delegate-status', /^(Active|No active)/);
      await page.locator('#days').selectOption('1');
      await page.locator('#list-button').click();
      const listed = await shows(page, 'list-status', /since block/);
      if (listed.includes('Not read')) throw new Error(`the list is not whole: ${listed}`);
      await page.locator('#wallets button').first().click();
      await shows(page, 'decrypt-status', /^Connected/);
      await page.locator('#decrypt').click();
      log(await shows(page, 'total', /^Total/));
      await page.locator('#decrypt-totals').click();
      log(await shows(page, 'month-rows', /cUSDC/));
      await page.locator('#at-least').fill(AT_LEAST);
      await page.locator('#prove').click();
      await shows(page, 'statement-status', /the page that shows it/);
      const proof = await page.locator('#statement-link').evaluate((link) => link.href);
      const notes = await notesOf(page);
      took('delegation', span(notes, ['click', /^check$/], ['delegate-status', /active/i]));
      took('listing', span(notes, ['click', /^list-button$/], ['list-status', /since block/]));
      took('list amounts', span(notes, ['click', /^decrypt$/], ['total', /^Total/]));
      took('total', span(notes, ['click', /^decrypt-totals$/], ['month-rows', /cUSDC/]));
      took('proof', span(notes, ['click', /^prove$/], ['statement-status', /the page that shows it/]));
      const older = notes.findLast(({ id, text }) => id === 'list-status' && /older blocks/.test(text));
      result.dropped.push(Number(/ of (\d+)$/.exec(older?.text)?.[1] ?? 0));
      await tryAround('merchant', page);
      return proof;
    } finally {
      await context.close();
    }
  }

  /** The part of whoever gets the proof's link: no wallet is asked for anything. */
  async function readProof(link) {
    const context = await newContext();
    try {
      const page = await open(context, 'proof', link);
      const answer = await shows(page, 'answer', /^(Yes|No)$/);
      log(`at least ${AT_LEAST} cUSDC: ${answer}`);
      if (answer !== 'Yes') throw new Error('the proof says no');
      // Through Nym the page waits for its tunnel before anything else, which has a line of its own.
      const from = throughNym ? ['route', /^ready$/] : ['status', /^Reading the chain/];
      took('answer', span(await notesOf(page), from, ['answer', /^Yes$/]));
      await tryAround('proof', page);
    } finally {
      await context.close();
    }
  }

  /** Asks for the newest block every 20 s, as a server on a quiet day does, while nobody uses the wallet: who holds? */
  async function hold(minutes) {
    const held = { minutes, asked: 0, failed: 0 };
    for (const end = performance.now() + minutes * 60_000; performance.now() < end; await sleep(20_000)) {
      held.asked += 1;
      await chain(undefined, 'eth_blockNumber', []).catch((error) => {
        held.failed += 1;
        log(`held: ${error.message}`);
      });
    }
    return held;
  }

  try {
    browser = await launch();
    for (const ready of await Promise.all([helper.ready(), walletNode?.ready()]))
      if (throughNym) took('tunnel, a program', ready);
    await insist("the store's gas", () => wallet.fund('payer', store, STORE_GAS));
    await insist('the delegation', delegate);
    for (let attempt = 1; result.rounds < rounds && attempt <= rounds + 2; attempt++) {
      log(`round ${result.rounds + 1}, attempt ${attempt}`);
      const ref = `0x${randomBytes(32).toString('hex')}`;
      try {
        const tx = await pay(ref);
        await settle(ref);
        const proof = await lookAtPayments();
        await readProof(proof);
        result.payments.push(tx);
        result.proofs.push(proof.split('=').at(-1));
        result.rounds += 1;
      } catch (error) {
        const reason = error.message.split('\n')[0];
        log(`failed: ${reason}`);
        result.failures.push(reason);
      }
      save();
    }
    if (holdMinutes > 0) result.held = await hold(holdMinutes);
    result.programs = [];
    for (const { name, status, probe } of [helper, walletNode].filter(Boolean)) {
      // A tunnel can be new, and learns last where it ends.
      const ended = () => status().then((route) => (route.exit || !throughNym) && route);
      const route = await until(`the exit of the ${name}'s tunnel`, 200_000, ended).catch(status);
      result.programs.push({ name, ...(await probe(NODE)), route });
    }
    if (throughNym) {
      const [server, wallets] = result.programs.map(({ route }) => route.exit);
      Object.assign(result.addresses, { server, wallet: wallets });
    } else {
      // This route has no wallet node, and its helper asks no echo service: this program asks in their place.
      const { ip } = await insist('the echo service', () => askEcho(ECHO));
      result.addresses.machine = ip;
    }
  } finally {
    await browser?.close();
    site.close();
    helper.stop();
    walletNode?.stop();
    if (names)
      result.names = await names().catch((error) => {
        log(error.message);
        return undefined;
      });
    save();
  }
  return result;
}

/** Asks `probe` every 0.2 s until it gives something. An error of its ends the wait. */
async function until(what, limitMs, probe) {
  for (const end = performance.now() + limitMs; ; await sleep(200)) {
    const found = await probe();
    if (found) return found;
    if (performance.now() > end) throw new Error(`${what}: nothing after ${limitMs / 1000} s`);
  }
}

/** Runs in each page before its own scripts: notes each click and each text that shows, by element, with the time. */
function noteWhatShows() {
  const notes = (window.__notes = []);
  const note = (id, text) => notes.push({ id, text, at: performance.now() });
  addEventListener('click', ({ target }) => note('click', target.closest('[id]')?.id), true);
  new MutationObserver((changes) => {
    for (const target of new Set(changes.map((change) => change.target))) {
      const element = (target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement)?.closest('[id]');
      if (element) note(element.id, element.id === 'route' ? element.dataset.state : element.textContent);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributeFilter: ['data-state'] });
}

const notesOf = (page) => page.evaluate(() => window.__notes);

/** Milliseconds from the first note of an element that matches to the next one of the other element that does. */
function span(notes, [fromId, from], [toId, to]) {
  const start = notes.findIndex(({ id, text }) => id === fromId && from.test(text));
  const end = notes.findIndex(({ id, text }, index) => index > start && id === toId && to.test(text));
  if (start < 0 || end < 0) throw new Error(`the page never showed ${start < 0 ? fromId : toId} as expected`);
  return notes[end].at - notes[start].at;
}

const textOf = (page, id) => page.evaluate((id) => document.getElementById(id).textContent, id);

const databasesOf = (page) =>
  page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name).join(', ') || 'none');

/** Throws what the page marks as an error, if it marks anything. */
async function noError(page) {
  const failed = await page.evaluate(() => document.querySelector('p.status.error')?.textContent);
  if (failed) throw new Error(`the page says: ${failed}`);
}

/** Waits until an element's text matches. What the page marks as an error ends the wait. */
function shows(page, id, pattern) {
  return until(`#${id}`, 400_000, async () => {
    await noError(page);
    const text = await textOf(page, id);
    return pattern.test(text) && text;
  });
}

/** Runs in a page, and here on the direct route: the address that the outside sees, by the plain `fetch`. */
async function askEcho(url) {
  const since = performance.now();
  const { ip } = await (await fetch(url)).json();
  if (!ip) throw new Error('the echo service named no address');
  return { ip, ms: performance.now() - since };
}

/** Runs in a page, a frame or a worker: asks the chain's node by means of the browser that no route has replaced. */
async function goAround([node, way]) {
  const url = way === 'WebSocket' ? node.replace('https:', 'wss:') : node;
  let refusedBy;
  const refused = new Promise((done) =>
    self.addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI }) => {
      if (!blockedURI.startsWith(url)) return;
      refusedBy = `the page's policy (${effectiveDirective})`;
      done();
    }),
  );
  const answer = await new Promise((done) => {
    setTimeout(done, 30_000);
    if (way === 'WebSocket') {
      const socket = new WebSocket(url);
      socket.onopen = () => {
        socket.close();
        done('connected');
      };
      socket.onerror = () => done();
    } else {
      const request = new XMLHttpRequest();
      request.onload = () => done(`HTTP ${request.status}`);
      request.onerror = () => done();
      request.open('POST', url);
      request.setRequestHeader('content-type', 'application/json');
      request.send('{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}');
    }
  });
  if (answer) return { answer };
  await Promise.race([refused, new Promise((done) => setTimeout(done, 1_000))]);
  return refusedBy ? { refusedBy } : { error: 'failed, and no policy refused it' };
}

/** Tries it in the page, in Zama's encryption worker and in the frame that holds the tunnel, where they are. */
async function goAroundIn(name, page) {
  const places = [[`the ${name} page`, page, ['XMLHttpRequest', 'WebSocket']]];
  for (const worker of page.workers()) {
    const isZama =
      worker.url().includes('encrypt.worker') || (await worker.evaluate(() => self.name)) === 'zama-encryption';
    if (isZama) places.push(["Zama's encryption worker", worker, ['XMLHttpRequest', 'WebSocket']]);
  }
  // The tunnel's frame may open a WebSocket to anyone, since Nym's gateways can be anyone.
  for (const frame of page.frames().filter((frame) => frame.url().endsWith('/nym-tunnel.html')))
    places.push(["the tunnel's frame", frame, ['XMLHttpRequest']]);
  const tried = [];
  for (const [where, place, ways] of places)
    for (const way of ways) tried.push({ where, way, ...(await place.evaluate(goAround, [NODE, way])) });
  return tried;
}

/** A plain file server without security headers, as GitHub Pages is one: what holds is the pages' own policy. */
async function serve(folder) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
  const server = createServer((request, response) => {
    const path = join(folder, new URL(request.url, 'http://local').pathname);
    try {
      const content = readFileSync(path);
      response.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(content);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

/** One of the programs in ../helper as its users run it, with probe.mjs looking on. `status` tells of its route. */
function run(name, script, env, status) {
  const since = performance.now();
  const probe = new URL('./probe.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--import', probe, script], {
    cwd: at('../helper/'),
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    env: { ...process.env, ...env },
  });
  createInterface({ input: child.stdout }).on('line', (line) => console.log(`           ${name}: ${line}`));
  return {
    name,
    status,
    /** Once it can answer: how long that took from its start. */
    async ready() {
      await until(`the ${name}`, 400_000, async () => {
        const route = await status().catch(() => undefined);
        return route && route.state !== 'starting';
      });
      return performance.now() - since;
    },
    /** What probe.mjs saw, and what came of its own tries. */
    async probe(url) {
      child.send(url);
      const [answer] = await once(child, 'message', { signal: AbortSignal.timeout(120_000) });
      return answer;
    },
    stop: () => child.kill(),
  };
}

/** The node that `npm run wallet-node` gives the wallets of a machine. */
function startWalletNode(env) {
  const url = 'http://127.0.0.1:8597';
  return { url, ...run('wallet node', 'src/wallet-node.ts', env, async () => (await fetch(url)).json()) };
}

/** The helper itself, as a store runs it. */
function startHelper(throughNym, env) {
  const [key, token] = [generatePrivateKey(), randomBytes(24).toString('hex')];
  const port = throughNym ? 8792 : 8791;

  async function ask(path, body) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const answer = await response.json();
    if (response.ok) return answer;
    throw Object.assign(new Error(`${path}: ${answer.message}`), { status: response.status });
  }

  const settings = {
    HELPER_ROUTE: throughNym ? 'nym' : 'direct',
    HELPER_DELEGATE_KEY: key,
    HELPER_TOKEN: token,
    HELPER_PORT: String(port),
  };
  const status = async () => (await ask('/v1/info')).route;
  return { address: privateKeyToAddress(key), ask, ...run('helper', 'src/main.ts', { ...env, ...settings }, status) };
}

/**
 * Listens to the whole machine with tshark: the names in DNS queries, those to the machine's own resolver included,
 * and in the greetings of TLS and QUIC connections. Resolves once it hears; the returned function ends it and gives each
 * name with its port and how often it was there, or fails when tshark had ended before.
 */
async function listen() {
  const filter = 'port 53 or (not host 127.0.0.1 and (tcp or udp port 443))';
  const names = 'dns.flags.response == 0 or tls.handshake.extensions_server_name';
  const fields = ['dns.qry.name', 'tls.handshake.extensions_server_name', 'tcp.dstport'].flatMap((name) => [
    '-e',
    name,
  ]);
  const tshark = spawn('sudo', [
    'tshark',
    '-i',
    'any',
    '-n',
    '-l',
    '-f',
    filter,
    '-d',
    `tcp.port==${GATEWAY_PORT},tls`,
    '-Y',
    names,
    '-T',
    'fields',
    ...fields,
  ]);
  const heard = new Map();
  createInterface({ input: tshark.stdout }).on('line', (line) => {
    const [query, greeting, port] = line.split('\t');
    for (const name of new Set(`${query},${greeting}`.split(',').filter(Boolean))) {
      const key = greeting && port ? `${name}:${port}` : name;
      const entry = heard.get(key) ?? { name, ...(greeting && port && { port: Number(port) }), times: 0 };
      heard.set(key, { ...entry, times: entry.times + 1 });
    }
  });
  let said = '';
  let isDone = false;
  const ended = once(tshark, 'close').then(() => {
    if (!isDone) throw new Error(`tshark ended by itself: ${said}`);
  });
  ended.catch(() => undefined);
  await Promise.race([
    ended,
    new Promise((ready) => {
      tshark.stderr.on('data', (data) => {
        said += data;
        if (said.includes('Capturing on')) ready();
      });
    }),
  ]);
  return async () => {
    await sleep(2_000);
    isDone = true;
    spawn('sudo', ['pkill', '-INT', 'tshark'], { stdio: 'inherit' });
    // Each name came as it was heard, so a tshark that does not end costs none of them, nor the rest of the results.
    const stillThere = sleep(60_000, 'tshark was told to end a minute ago, and still runs', { ref: false });
    const trouble = await Promise.race([ended, stillThere]);
    if (trouble) console.log(trouble);
    return [...heard.values()];
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      route: { type: 'string', default: '' },
      rounds: { type: 'string', default: '3' },
      hold: { type: 'string', default: '0' },
      capture: { type: 'boolean', default: false },
    },
  });
  const { PAYER_KEY = '' } = process.env;
  if (!['direct', 'nym'].includes(values.route) || !/^0x[0-9a-fA-F]{64}$/.test(PAYER_KEY)) {
    console.error(
      'usage: PAYER_KEY=0x… node measure.mjs --route=direct|nym [--rounds=3] [--hold=<minutes>] [--capture]',
    );
    process.exit(2);
  }
  // What this program starts, the helper and the browser, inherits its variables, and has no use for this one.
  delete process.env.PAYER_KEY;
  const { rounds, minutes } = await measure({
    route: values.route,
    rounds: Number(values.rounds),
    holdMinutes: Number(values.hold),
    capture: values.capture,
    payerKey: PAYER_KEY,
  });
  console.log(`${rounds} of ${values.rounds} rounds in ${minutes} minutes`);
  process.exit(rounds > 0 ? 0 : 1);
}
