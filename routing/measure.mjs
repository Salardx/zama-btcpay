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
import { spawn, spawnSync } from 'node:child_process';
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
/** Gas for the store's delegation, several times what it costs. */
const STORE_GAS = 500_000_000_000_000n;
const INVOICE_PAID = toEventSelector('InvoicePaid(bytes32,address,address,address,bytes32)');
const CHECKOUT = Object.values(
  JSON.parse(readFileSync(at('../contracts/ignition/deployments/chain-97/deployed_addresses.json'), 'utf8')),
)[0];
/** How many blocks the plugin asks for in one request. */
const LISTENER_SPAN = 5_000;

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
    failures: [],
    /** The address that the outside sees, by who asked. */
    addresses: {},
    /** What came of requests that tried to go around the route, by place and way. */
    around: [],
    /** How many tunnels each page opened. */
    tunnels: [],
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
  const browser = await launch();

  async function newContext() {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, colorScheme: 'light' });
    await context.exposeFunction('__testWallet', (method, params) => wallet.request(method, params));
    await context.addInitScript(PAGE_SCRIPT);
    await context.addInitScript(noteWhatShows);
    await onContext(context, site.url);
    return context;
  }

  /** Opens the pay or the merchant page of the route, as `account`, and waits for its tunnel. */
  async function open(context, name, query, account) {
    wallet.use(account);
    const page = await context.newPage();
    const opened = { page: name, tunnels: 0 };
    page.on('frameattached', () => (opened.tunnels += 1));
    page.on('pageerror', (error) => log(`${name} page: ${error.message}`));
    await page.goto(`${site.url}/${name}${throughNym ? '-nym' : ''}.html?${new URLSearchParams(query)}`);
    if (throughNym) {
      result.tunnels.push(opened);
      const ready = await until(`the ${name} page's tunnel`, 400_000, async () =>
        (await notesOf(page)).find(({ id, text }) => id === 'route' && text === 'ready'),
      );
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
    const page = await open(context, 'merchant', { merchant: store, delegate: helper.address }, 'store');
    await page.locator('#wallets button').first().click();
    await shows(page, 'decrypt-status', /^Connected/);
    await page.locator('#delegate').click();
    await shows(page, 'delegate-status', /^Delegated/);
    await context.close();
  }

  async function pay(ref) {
    const context = await newContext();
    try {
      const page = await open(context, 'pay', { merchant: store, amount: AMOUNT, ref, label: 'Coffee' }, 'payer');
      const echo = await page.evaluate(askEcho, ECHO);
      took('echo', echo.ms);
      result.addresses.page = echo.ip;

      await page.locator('#wallets button').first().click();
      await shows(page, 'usdc-balance', /USDC/);
      await page.locator('#reveal').click();
      await shows(page, 'cusdc-balance', /cUSDC/);
      for (const step of ['mint', 'shield']) {
        const button = page.locator(`#${step}`);
        if (!(await button.isVisible())) continue;
        log(await button.innerText());
        await button.click();
        await button.waitFor({ state: 'hidden', timeout: 300_000 });
      }
      await page.locator('#pay-button').click();
      const outcome = await until('the payment', 600_000, async () => {
        const title = await textOf(page, 'done-title');
        if (/could not decrypt/.test(await textOf(page, 'done-text'))) throw new Error('paid, but not decrypted');
        return /^(Paid|Nothing)/.test(title) && title;
      });
      const tx = (await page.locator('#chain-view a').first().getAttribute('href')).split('/').at(-1);
      log(`${outcome}: ${tx}`);
      if (outcome !== `Paid ${AMOUNT} cUSDC`) throw new Error(outcome);
      result.payments.push(tx);

      const notes = await notesOf(page);
      took('balances', span(notes, ['click', /^wallets$/], ['usdc-balance', /USDC/]));
      took('reveal', span(notes, ['click', /^reveal$/], ['cusdc-balance', /cUSDC/]));
      took('encryption', span(notes, ['pay-status', /^Encrypting/], ['pay-status', /^Confirm the payment/]));
      took('wallet', span(notes, ['pay-status', /^Confirm the payment/], ['pay-status', /^Sent as/]));
      took('receipt', span(notes, ['pay-status', /^Sent as/], ['done-title', /^Payment sent/]));
      took('amount', span(notes, ['done-title', /^Payment sent/], ['done-title', /^Paid/]));
      took('payment', span(notes, ['pay-status', /^Encrypting/], ['done-title', /^Paid/]));

      if (result.payments.length === 1)
        await page.screenshot({ path: join(at('./out/'), `${route}.png`), fullPage: true });
      await tryAround('pay', page);
      if (throughNym) log(`databases in the browser: ${await databasesOf(page)}`);
      await page.close();
      if (throughNym) log(`databases once the page is closed: ${await databasesLeft(context)}`);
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

  /** What the plugin asks of the chain's node: by way of the helper, or of the node itself on the direct route. */
  async function chain(flow, method, params) {
    const body = { jsonrpc: '2.0', id: 1, method, params };
    const since = performance.now();
    const answer = throughNym
      ? await helper.ask('/v1/rpc', body)
      : await fetch(NODE, {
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
    const event = await until('the payment in the logs', 120_000, async () => {
      const newest = Number(await chain('newest block, the server', 'eth_blockNumber', []));
      const [fromBlock, toBlock] = [newest - LISTENER_SPAN + 1, newest].map((block) => `0x${block.toString(16)}`);
      const filter = { address: CHECKOUT, topics: [INVOICE_PAID], fromBlock, toBlock };
      const logs = await chain('payment logs, the server', 'eth_getLogs', [filter]);
      return logs.find(({ topics }) => topics[1] === ref);
    });
    const [token, handle] = [`0x${event.data.slice(26, 66)}`, `0x${event.data.slice(66, 130)}`];
    // Zama's services take a while to see a new delegation: the plugin asks again as well.
    const { values, ms } = await until('the amount from the helper', 300_000, async () => {
      const since = performance.now();
      try {
        const answer = await helper.ask('/v1/decrypt', { delegator: store, contract: token, handles: [handle] });
        return { ...answer, ms: performance.now() - since };
      } catch (error) {
        if (error.status !== 403 && error.status !== 503) throw error;
        await sleep(5_000);
        return undefined;
      }
    });
    if (values[handle] !== UNITS) throw new Error(`the helper decrypted ${values[handle]}, not ${UNITS}`);
    took('amount, the server', ms);
  }

  async function lookAtPayments() {
    const context = await newContext();
    try {
      const page = await open(context, 'merchant', { merchant: store, delegate: helper.address }, 'store');
      await page.locator('#check').click();
      await shows(page, 'delegate-status', /^(Active|No active)/);
      await page.locator('#days').selectOption('1');
      await page.locator('#list-button').click();
      await shows(page, 'list-status', /since block/);
      await page.locator('#wallets button').first().click();
      await shows(page, 'decrypt-status', /^Connected/);
      await page.locator('#decrypt').click();
      log(await shows(page, 'total', /^Total/));
      const notes = await notesOf(page);
      took('delegation', span(notes, ['click', /^check$/], ['delegate-status', /active/i]));
      took('listing', span(notes, ['click', /^list-button$/], ['list-status', /since block/]));
      took('list amounts', span(notes, ['click', /^decrypt$/], ['total', /^Total/]));
      await tryAround('merchant', page);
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
    for (const ready of await Promise.all([helper.ready(), walletNode?.ready()]))
      if (throughNym) took('tunnel, a program', ready);
    await wallet.fund('payer', store, STORE_GAS);
    await delegate();
    for (let attempt = 1; result.rounds < rounds && attempt <= rounds + 2; attempt++) {
      log(`round ${result.rounds + 1}, attempt ${attempt}`);
      const ref = `0x${randomBytes(32).toString('hex')}`;
      try {
        await pay(ref);
        await settle(ref);
        await lookAtPayments();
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
    const [server, wallets] = result.programs.map(({ route }) => route.exit);
    const own = throughNym ? undefined : (await (await fetch(ECHO)).json()).ip;
    Object.assign(result.addresses, { server: own ?? server, wallet: own ?? wallets });
  } finally {
    await browser.close();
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

/** Waits until an element's text matches. What the page marks as an error ends the wait. */
function shows(page, id, pattern) {
  return until(`#${id}`, 400_000, async () => {
    const failed = await page.evaluate(() => document.querySelector('p.status.error')?.textContent);
    if (failed) throw new Error(`the page says: ${failed}`);
    const text = await textOf(page, id);
    return pattern.test(text) && text;
  });
}

/** Runs in a page: the address that the outside sees, by the page's own `fetch`. */
async function askEcho(url) {
  const since = performance.now();
  const { ip } = await (await fetch(url)).json();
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
      const [answer] = await once(child, 'message');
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
    spawnSync('sudo', ['pkill', '-INT', 'tshark']);
    await ended;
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
