import './style.css';

import { erc20Abi, parseEventLogs, TransactionReceiptNotFoundError, type Hex } from 'viem';
import { getTransaction, getTransactionReceipt } from 'viem/actions';
import { bscTestnet } from 'viem/chains';

import { checkoutAbi, mintAbi } from './abi.ts';
import { CHECKOUT, LOG_CHUNK, TOKEN, UNDERLYING } from './config.ts';
import { clearValue } from './decrypted.ts';
import { encryptsFor, type EncryptedPayment } from './encrypted.ts';
import { formatAmount, fundingStep, parseInvoice, type Invoice } from './invoice.ts';
import { patiently, readUntil, waitAtMost } from './retry.ts';
import { showDirectRoute } from './route-card.ts';
import { pageRoute } from './route.ts';
import { createSdk, createWalletlessSdk } from './sdk.ts';
import { settled } from './settled.ts';
import {
  addressLink,
  byId,
  byIdAs,
  chooseWallet,
  pageParameters,
  runStep,
  setText,
  short,
  show,
  showError,
  showFacts,
  txLink,
  withoutLeaving,
} from './ui.ts';
import { pageTransport, publicClient } from './wallet.ts';

if (pageRoute().name === 'direct') showDirectRoute();
const parsed = parseInvoice(pageParameters(), CHECKOUT, location.host);
if (parsed.ok) {
  start(parsed.value).catch((error: unknown) => {
    showError('connect-status', error);
  });
} else {
  show('bad-link');
  setText('bad-link-reason', parsed.error);
}

async function start(invoice: Invoice): Promise<void> {
  show('invoice');
  setText('invoice-label', invoice.label ?? 'Payment');
  setText('invoice-amount', formatAmount(invoice.amount));
  byId('invoice-merchant').replaceChildren(addressLink(invoice.merchant));
  setText('invoice-ref', short(invoice.ref, 8));
  show('connect');

  const encryptedFor = encryptsFor(invoice, async () => createWalletlessSdk(await pageRoute().encryption()));
  if (__DEMO_SITE__) {
    // The demo customer's address is known before anybody has connected a wallet, so this is done while the visitor
    // reads. Whoever then pays from that wallet hears of a failure.
    void import('./demo-wallets.ts')
      .then(({ demoWallet }) => demoWallet('customer', pageTransport).request({ method: 'eth_accounts' }))
      .then(([customer]) => customer && encryptedFor(customer))
      .catch(() => undefined);
  }
  const wallet = await chooseWallet('wallets', 'connect-status', ['customer']);
  byId('wallets').replaceChildren();
  setText(
    'connect-status',
    `Connected: ${wallet.address}.` +
      (wallet.isDemo && pageRoute().name === 'nym' ? ' It sends through the mixnet, like this page.' : ''),
  );
  const sdk = createSdk(wallet);
  const token = sdk.createWrappedToken(TOKEN);
  setText('account', wallet.address);

  const mintButton = byIdAs('mint', HTMLButtonElement);
  const shieldButton = byIdAs('shield', HTMLButtonElement);
  const revealButton = byIdAs('reveal', HTMLButtonElement);
  const payButton = byIdAs('pay-button', HTMLButtonElement);
  payButton.textContent = `Pay ${formatAmount(invoice.amount)} cUSDC`;

  /**
   * A demo customer has plenty of cUSDC. Nobody needs to look, unless somebody took it: then a payment moves nothing.
   */
  let isRich = wallet.isDemo;
  /** The confidential balance, once revealed; undefined when hidden or out of date. */
  let confidential: bigint | undefined;
  /** cUSDC this page shielded since the balance was last revealed: known without asking the wallet to decrypt. */
  let shielded = 0n;
  /** The public USDC balance and the checkout's operator approval, once read from the chain. */
  let publicUsdc: bigint | undefined;
  let isOperator: boolean | undefined;
  /** True while a step runs: every button waits, so that no two steps change the balances at once. */
  let busy = false;

  const nextStep = () =>
    publicUsdc === undefined || (isRich && confidential === undefined)
      ? undefined
      : fundingStep(invoice.amount, (confidential ?? 0n) + shielded, publicUsdc);

  /** Draws the balances, the funding step and the buttons from what the page knows, without calling the chain. */
  function render(): void {
    setText('usdc-balance', publicUsdc === undefined ? '…' : `${formatAmount(publicUsdc)} USDC`);
    setText(
      'cusdc-balance',
      confidential !== undefined
        ? `${formatAmount(confidential + shielded)} cUSDC`
        : shielded > 0n
          ? `at least ${formatAmount(shielded)} cUSDC`
          : 'hidden',
    );
    const step = nextStep();
    mintButton.hidden = step?.kind !== 'mint';
    shieldButton.hidden = step?.kind !== 'shield';
    // While a step runs, its button shows the busy text and runStep puts the old label back: relabel between steps.
    if (!busy && step !== undefined && step.kind !== 'none') {
      mintButton.textContent = `Get ${formatAmount(step.units)} test USDC`;
      shieldButton.textContent = `Shield ${formatAmount(step.units)} USDC into cUSDC`;
    }
    for (const button of [revealButton, mintButton, shieldButton, payButton]) button.disabled = busy;
    setText(
      'operator-note',
      isOperator === undefined
        ? ''
        : isOperator
          ? 'One wallet confirmation pays.'
          : 'Two wallet confirmations: the first lets the checkout move your cUSDC for an hour, and only in payments ' +
            'you send yourself; the second pays.',
    );
  }

  /** Reads the public balance and the operator approval from the chain, redraws, and returns the balance. */
  async function read(): Promise<bigint> {
    const [usdc, operator] = await Promise.all([
      publicClient.readContract({
        address: UNDERLYING,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [wallet.address],
      }),
      token.isOperator(wallet.address, invoice.checkout),
    ]);
    publicUsdc = usdc;
    isOperator = operator;
    render();
    return usdc;
  }

  /** Reads whether the checkout may move the customer's cUSDC. */
  async function readOperator(): Promise<boolean> {
    isOperator = await token.isOperator(wallet.address, invoice.checkout);
    render();
    return isOperator;
  }

  /** Has the wallet let the checkout move the customer's cUSDC for an hour. */
  async function approve(): Promise<void> {
    setText('pay-status', 'Confirm in the wallet: let the checkout move your cUSDC for an hour.');
    const { txHash: hash } = await token.setOperator(invoice.checkout);
    isOperator = true;
    render();
    setText('pay-status', 'Your wallet is next…');
    // The wallet tries the payment at its own node before it shows it, and warns of one that would fail. That node may be
    // a block behind the page's. It is asked for the receipt: MetaMask answers what is asked of the newest block from the
    // last one it has looked at. A wallet that does not pass the question on, or takes long, is not waited for.
    const isKnown = () =>
      getTransactionReceipt(wallet.walletClient, { hash }).then(
        () => true,
        (error: unknown) => !(error instanceof TransactionReceiptNotFoundError),
      );
    await waitAtMost(
      10_000,
      readUntil(isKnown, (known) => known),
    );
  }

  /** The encrypted amount with its proof. The page shows how far it is. */
  async function encrypt(): Promise<EncryptedPayment> {
    setText('encryption-status', 'Encrypting the amount in this browser…');
    try {
      const encrypted = await encryptedFor(wallet.address);
      setText('encryption-status', 'The amount is encrypted.');
      return encrypted;
    } catch (error) {
      setText('encryption-status', 'The amount is not encrypted yet. Pay tries again.');
      throw error;
    }
  }

  /** Runs one step at a time, and redraws from what the page knows afterwards, whatever happened. */
  function runOne(button: HTMLButtonElement, busyText: string, statusId: string, task: () => Promise<void>): void {
    if (busy) return;
    busy = true;
    render();
    void runStep(button, busyText, statusId, task).finally(() => {
      busy = false;
      render();
    });
  }

  revealButton.addEventListener('click', () => {
    runOne(revealButton, 'Decrypting…', 'funds-status', async () => {
      confidential = await token.balanceOf(wallet.address);
      shielded = 0n;
      await read();
    });
  });

  mintButton.addEventListener('click', () => {
    runOne(mintButton, 'Minting…', 'funds-status', async () => {
      const step = nextStep();
      if (step?.kind !== 'mint') return;
      const hash = await wallet.walletClient.writeContract({
        address: UNDERLYING,
        abi: mintAbi,
        functionName: 'mint',
        args: [wallet.address, step.units],
        account: wallet.address,
        chain: bscTestnet,
      });
      const receipt = await patiently(() => publicClient.waitForTransactionReceipt({ hash }), { pausesMs: [2_000] });
      if (receipt.status !== 'success') throw new Error(`The mint transaction failed: ${hash}`);
      const minted = (publicUsdc ?? 0n) + step.units;
      publicUsdc = minted;
      await readUntil(read, (usdc) => usdc >= minted);
    });
  });

  shieldButton.addEventListener('click', () => {
    runOne(shieldButton, 'Shielding…', 'funds-status', async () => {
      const step = nextStep();
      if (step?.kind !== 'shield') return;
      await token.shield(step.units);
      shielded += step.units;
      const left = (publicUsdc ?? step.units) - step.units;
      publicUsdc = left;
      await readUntil(read, (usdc) => usdc <= left);
    });
  });

  payButton.addEventListener('click', () => {
    runOne(payButton, 'Paying…', 'pay-status', async () => {
      setText('pay-status', 'Your wallet is next, once the amount is encrypted…');
      const { handle, inputProof } = await encrypt();
      setText('pay-status', 'Your wallet is next…');
      // The approval last: it holds for an hour, and the encryption can take more than a minute through the mixnet.
      const [after, isApproved] = await patiently(
        () => Promise.all([publicClient.getBlockNumber({ cacheTime: 0 }), readOperator()]),
        { pausesMs: [2_000] },
      );
      if (!isApproved) await approve();
      setText('pay-status', 'Confirm the payment in the wallet.');
      const receipt = await withoutLeaving(async () => {
        const hash = await wallet.walletClient.writeContract({
          address: invoice.checkout,
          abi: checkoutAbi,
          functionName: 'pay',
          args: [TOKEN, invoice.ref, invoice.merchant, handle, inputProof],
          account: wallet.address,
          chain: bscTestnet,
        });
        byId('pay-status').replaceChildren(
          'Sent as ',
          txLink(hash),
          '. Waiting for the block… Keep this page open until then: a new one would offer the payment again.',
        );
        // It is on its way, whatever happens to the questions about it: the page asks until it knows how it ended.
        const slot = patiently(() => getTransaction(wallet.walletClient, { hash }));
        const sent = { hash, checkout: invoice.checkout, ref: invoice.ref, merchant: invoice.merchant };
        return settled(publicClient, { ...sent, payer: wallet.address, after, slot }, LOG_CHUNK);
      });
      if (receipt === undefined) {
        throw new Error('Nothing was paid: the wallet sent another transaction in its place. You can pay again.');
      }
      if (receipt.status !== 'success') throw new Error(`The payment transaction failed: ${receipt.transactionHash}`);
      const [event] = parseEventLogs({ abi: checkoutAbi, logs: receipt.logs, eventName: 'InvoicePaid' });
      if (event === undefined) throw new Error('The transaction carries no payment event.');
      // The payment is on chain from here. The page says so at once, and offers no second payment unless the
      // decrypted amount shows that nothing moved; a failed decryption only leaves the amount unknown.
      confidential = undefined;
      shielded = 0n;
      setText('pay-status', '');
      show('funds', false);
      show('pay', false);
      finish(invoice, receipt.transactionHash, event.args);
      outcome('decrypting');
      const decrypting = sdk.decryption
        .decryptValues([{ encryptedValue: event.args.amount, contractAddress: TOKEN }])
        .then((moved) => clearValue(moved, event.args.amount))
        .catch(() => undefined);
      if (__DEMO_SITE__) {
        // An extra: without it the page still says what was paid.
        void import('./demo-readers.ts')
          .then(({ showReaders }) => {
            showReaders(event.args.amount, decrypting, invoice.merchant);
          })
          .catch(() => undefined);
      }
      const paid = await decrypting;
      outcome(paid);
      if (paid === 0n) {
        isRich = false;
        show('funds');
        show('pay');
        await read();
      }
    });
  });

  show('funds');
  show('pay');
  render();
  // While the customer looks at the balances, so that nobody waits for it after pressing Pay.
  void encrypt().catch(() => undefined);
  try {
    await read();
  } catch (error) {
    showError('funds-status', error);
  }
}

/** The done card: what everyone else sees on chain, and the way back to the store. */
function finish(
  invoice: Invoice,
  hash: Hex,
  args: { invoiceRef: Hex; merchant: string; payer: string; token: string; amount: Hex },
): void {
  show('done');
  showFacts('chain-view', [
    ['Transaction', txLink(hash)],
    ['Invoice', short(args.invoiceRef, 8)],
    ['Merchant', addressLink(args.merchant)],
    ['Payer', addressLink(args.payer)],
    ['Token', addressLink(args.token)],
    ['Amount', `${short(args.amount, 8)} (encrypted)`],
  ]);
  if (invoice.returnUrl !== undefined) {
    const back = byIdAs('return-link', HTMLAnchorElement);
    back.href = invoice.returnUrl;
    back.hidden = false;
  }
}

/** The done card's title and text: what the payment moved, while it is decrypted and once it is known. */
function outcome(paid: bigint | undefined | 'decrypting'): void {
  if (paid === 'decrypting') {
    setText('done-title', 'Payment sent');
    setText(
      'done-text',
      'Decrypting what moved: your wallet may ask you to sign a decryption permit. Nothing more goes on chain.',
    );
  } else if (paid === undefined) {
    setText('done-title', 'Payment sent');
    setText(
      'done-text',
      'This page could not decrypt what moved; the merchant can. If your cUSDC balance was short, an encrypted zero ' +
        'moved instead, so check the invoice before you pay again.',
    );
  } else if (paid > 0n) {
    setText('done-title', `Paid ${formatAmount(paid)} cUSDC`);
    setText('done-text', 'Besides you, only the merchant and the key that it lets its server use can read the amount.');
  } else {
    setText('done-title', 'Nothing moved');
    setText(
      'done-text',
      'Your confidential balance was short, so the token moved an encrypted zero (a confidential token cannot ' +
        'refuse in public without telling everyone your balance was short). Shield more cUSDC and pay again.',
    );
  }
}
