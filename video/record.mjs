// Records the demo video in a real browser: BTCPay Server with the cUSDC plugin (DemoHost), the store's delegation, a
// customer's confidential payment on BNB Smart Chain testnet, the invoice settling, and what anyone sees of the store's
// payments against what the store sees. Title cards (cards.html) and captions are part of the recording; assemble.mjs
// then cuts the page loads, plays the waits for the chain and Zama's services faster, and encodes the MP4.
//
// recorder.mjs says what it needs and what it writes.
import { setTimeout as sleep } from 'node:timers/promises';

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
  status,
  storeAddress,
  tap,
  waiting,
  wallet,
} from './recorder.mjs';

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

await record('demo', async (storeId) => {
  chapter('Why the amounts must stay private');
  await card('title', 5_000);
  await card('problem', 7_000);
  await card('idea', 8_000);

  chapter('The store lets its server read, not spend');
  const storePage = `${base}/stores/${storeId}/zama`;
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

  await offCamera(() => openDelegated(storePage));
  await say(
    "Back in BTCPay Server, the store page reads the delegation from Zama's access list on chain. cUSDC is on.",
  );
  await point(page.locator('#DelegationStatus'));
  await settle(800);
  await shot('store-delegated');

  chapter(`A customer pays ${AMOUNT} cUSDC`);
  const invoice = await offCamera(() => createInvoice(storeId));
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
  await connectCustomer(90_000);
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

  await amountEncrypted(240_000);
  await say(
    `The browser has encrypted ${AMOUNT} with Zama's FHE meanwhile. ` +
      ((await approvesFirst())
        ? "Pay: the wallet lets the checkout move the customer's cUSDC for an hour, and then sends the payment."
        : 'Pay: the wallet sends the payment.'),
  );
  await point(page.locator('#encryption-status'));
  await settle();
  await shot('encrypted');
  await tap(page.locator('#pay-button'));
  const paid = await waiting('Paying, decrypting', () => payOutcome(420_000));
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
});
