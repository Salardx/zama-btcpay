// Records the second video: the payment of record.mjs, for which the store's server, the customer's browser and the
// customer's wallet reach BNB Smart Chain and Zama through Nym's mixnet; what becomes of a request that tries to go
// around; and the addresses that the outside sees.
//
// recorder.mjs says what it needs and what it writes. Here BTCPay Server and the helper have to be on the route through
// Nym (ZAMA_ROUTE=nym, HELPER_ROUTE=nym), and RPC_URL is the address of the wallet node (../helper: npm run wallet-node).
import {
  AMOUNT,
  amountEncrypted,
  approvesFirst,
  base,
  card,
  chapter,
  connectCustomer,
  createInvoice,
  expectStatus,
  log,
  offCamera,
  openDelegated,
  page,
  payOutcome,
  point,
  poll,
  press,
  read,
  record,
  say,
  settle,
  shot,
  tap,
  waiting,
  wallet,
} from './recorder.mjs';

/** Tells the address that asks. */
const ECHO = 'https://api.ipify.org/?format=json';
/** The node that the pay page asks, and that a stray request would ask as well. */
const NODE = 'https://bsc-testnet-rpc.publicnode.com';
/** Room for tunnels that do not come up: some exits of the mixnet give no answer, and then another one is tried. */
const TUNNEL_MS = 400_000;

/** The address in what a page says of its tunnel, once that stands. */
const exitIn = (text) => /exit,? ([\d.:a-f]*[\da-f])/.exec(text)?.[1];

/** The store's wallet lets the server read its amounts, as the first video shows. */
async function delegate(storePage) {
  await page.goto(storePage);
  const url = await page.locator('#DelegateLink').evaluate((link) => link.href);
  wallet.use('store');
  await page.goto(url);
  await page.locator('#wallets button').first().click();
  await expectStatus('decrypt-status', 'Connected', TUNNEL_MS);
  await page.locator('#delegate').click();
  await expectStatus('delegate-status', 'Delegated in', TUNNEL_MS);
}

/** Runs in the page: asks the chain's node by a means of the browser that the route does not replace. */
function askAround(url) {
  const request = new XMLHttpRequest();
  request.open('POST', url);
  request.setRequestHeader('content-type', 'application/json');
  request.send('{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}');
}

/** The addresses that the outside sees, by who asks. */
const seen = {};
seen.device = await poll('the echo service', 60_000, () =>
  fetch(ECHO).then(
    async (response) => (await response.json()).ip,
    () => undefined,
  ),
);
seen.wallet = await poll("the wallet node's tunnel", TUNNEL_MS, async () => {
  const { exit } = await (await fetch(process.env.RPC_URL)).json();
  return exit ?? undefined;
});

await record('nym', async (storeId) => {
  const storePage = `${base}/stores/${storeId}/zama`;
  await delegate(storePage);

  chapter('What an encrypted amount leaves open');
  await card('nym-title', 6_000);
  await card('nym-problem', 9_000);

  chapter("The store's server goes through the mixnet");
  await offCamera(async () => {
    await openDelegated(storePage);
    seen.server = await poll("the helper's tunnel", TUNNEL_MS, async () => {
      const exit = exitIn(await page.locator('#RouteStatus').textContent());
      if (exit === undefined) await page.reload();
      return exit;
    });
  });
  await say(
    "The same store, with the route through Nym switched on for BTCPay Server and its helper: they ask the chain's " +
      "node and Zama's relayer through the mixnet, or not at all.",
  );
  await point(page.locator('#RouteStatus'));
  await settle();
  await say('The store page says where the tunnel ends: the address that the node and the relayer see.');
  await settle(1_500);
  await shot('store-route');

  chapter("The customer's browser goes through the mixnet");
  const invoice = await offCamera(() => createInvoice(storeId));
  await offCamera(async () => {
    await page.goto(`${base}/i/${invoice.id}`);
    await page.locator('#PayInWallet').waitFor();
  });
  await say(`A customer checks out: ${AMOUNT} cUSDC.`);
  await settle(300);
  await shot('checkout');
  const payLink = page.locator('#PayInWallet');
  const payUrl = await payLink.evaluate((link) => link.href);
  await press(payLink);

  wallet.use('customer');
  await offCamera(async () => {
    await page.goto(payUrl);
    await page.locator('#wallets button').first().waitFor();
  });
  await say(
    'The pay page sets up a tunnel of its own, in the browser. What it asks the chain and Zama waits for it, and goes ' +
      'no other way.',
  );
  const route = page.locator('#route .status');
  await point(route);
  seen.page = await waiting('Setting up the tunnel', () =>
    poll("the page's tunnel", TUNNEL_MS, async () => exitIn(await route.textContent())),
  );
  await settle(300);
  await say("The tunnel stands: BNB Smart Chain's node and Zama's relayer see the mixnet's exit, not this device.");
  await point(route); // Its text is another one now.
  await settle(1_000);
  await shot('page-route');
  await tap(page.locator('#route summary'));
  await say('The page lists what goes through the mixnet, and what does not.');
  await settle(4_500);
  await shot('page-flows');
  await tap(page.locator('#route summary'));

  chapter(`Paying ${AMOUNT} cUSDC`);
  await say(
    'A wallet has a connection of its own. This one goes through the mixnet too, by way of a small program on the ' +
      "customer's machine.",
  );
  await connectCustomer(TUNNEL_MS);
  await settle(600);
  await shot('pay-connected');
  await say(
    `The browser encrypts ${AMOUNT} with Zama's FHE meanwhile, and sends it with its proof to Zama's relayer through ` +
      'the tunnel.',
  );
  await point(page.locator('#encryption-status'));
  await amountEncrypted(TUNNEL_MS);
  await point(page.locator('#encryption-status'));
  await settle();
  await shot('encrypted');
  await say(`Pay: the wallet ${(await approvesFirst()) ? 'approves the checkout, and then ' : ''}sends the payment.`);
  await settle();
  await tap(page.locator('#pay-button'));
  const paid = await waiting('Paying, decrypting', () => payOutcome(600_000));
  log(`pay page: ${paid.title}: ${paid.text}`);
  if (paid.title === 'Nothing moved')
    throw new Error('The payment moved an encrypted zero: the cUSDC balance was short.');
  await say(
    "Paid. The chain shows who paid which store, not how much. The node and the relayer saw only the mixnet's exit.",
  );
  await point(page.locator('#chain-view'));
  await settle(1_000);
  await shot('paid');

  chapter('A request that tries to go around');
  await say("The check: a script in this page now asks the chain's node directly, as a forgotten line of code would.");
  await point(route);
  await settle(300);
  await page.evaluate(askAround, NODE);
  await poll('the refusal on the page', 20_000, () =>
    read((url) => document.querySelector('#route .error')?.textContent.includes(url) || undefined, NODE),
  );
  await say(
    "The browser refuses it: the page's policy lets it connect to the store's server alone. The page says what was " +
      'refused.',
  );
  await point(page.locator('#route .error'));
  await settle(1_500);
  await shot('refused');

  chapter('BTCPay Server settles the invoice');
  const back = page.locator('#return-link');
  const backUrl = await back.evaluate((link) => link.href);
  await press(back);
  await offCamera(async () => {
    await page.goto(backUrl);
    await page.locator('#Checkout').waitFor();
  });
  await say(
    "The store's server reads the payment from the chain and has the amount decrypted, both through its own tunnel.",
  );
  await waiting('Waiting for the server', () => page.locator('#settled').waitFor({ timeout: 600_000 }));
  await settle();
  await say(
    "Settled in full. The store can read the amount. The node saw neither that nor the customer's network address.",
  );
  await settle(1_000);
  await shot('checkout-paid');

  chapter('What the outside sees');
  log(`seen from outside: ${JSON.stringify(seen)}`);
  await card('nym-seen', 10_000, seen);
  await card('nym-closing', 7_000);
});
