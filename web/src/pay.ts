import './style.css';

import { erc20Abi, parseEventLogs, type Hex } from 'viem';
import { getTransaction } from 'viem/actions';
import { bscTestnet } from 'viem/chains';

import { checkoutAbi, mintAbi } from './abi.ts';
import { CHECKOUT, LOG_CHUNK, TOKEN, UNDERLYING } from './config.ts';
import { clearValue } from './decrypted.ts';
import { formatAmount, fundingStep, parseInvoice, type Invoice } from './invoice.ts';
import { patiently, readUntil } from './retry.ts';
import { showDirectRoute } from './route-card.ts';
import { pageRoute } from './route.ts';
import { createSdk } from './sdk.ts';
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
  txLink,
  withoutLeaving,
} from './ui.ts';
import { publicClient } from './wallet.ts';

if (pageRoute().name === 'direct') showDirectRoute();
const parsed = parseInvoice(pageParameters(), CHECKOUT);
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

  // Asked for at once: on the route through Nym it is 4.6 MB from the store's server.
  const encryption = pageRoute().encryption();
  const wallet = await chooseWallet('wallets', 'connect-status');
  byId('wallets').replaceChildren();
  setText('connect-status', `Connected: ${wallet.address}`);
  const sdk = createSdk(wallet, await encryption);
  const token = sdk.createWrappedToken(TOKEN);
  setText('account', wallet.address);

  const mintButton = byIdAs('mint', HTMLButtonElement);
  const shieldButton = byIdAs('shield', HTMLButtonElement);
  const revealButton = byIdAs('reveal', HTMLButtonElement);
  const payButton = byIdAs('pay-button', HTMLButtonElement);
  payButton.textContent = `Pay ${formatAmount(invoice.amount)} cUSDC`;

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
    publicUsdc === undefined ? undefined : fundingStep(invoice.amount, (confidential ?? 0n) + shielded, publicUsdc);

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

  /** Has the wallet let the checkout move the customer's cUSDC, unless it may already. */
  async function approve(): Promise<void> {
    isOperator = await token.isOperator(wallet.address, invoice.checkout);
    render();
    if (isOperator) return;
    setText('pay-status', 'Confirm in the wallet: let the checkout move your cUSDC for an hour.');
    await token.setOperator(invoice.checkout);
    isOperator = true;
    render();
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
      await approve();
      setText('pay-status', 'Encrypting the amount in this browser…');
      // The SDK first checks Zama's key on Ethereum's test network and gives that some 40 seconds, less than the mixnet
      // can take to replace a tunnel. A second try starts it afresh.
      const encrypt = () =>
        sdk.encrypt({
          values: [{ type: 'euint64', value: invoice.amount }],
          contractAddress: invoice.checkout,
          userAddress: wallet.address,
        });
      const [encrypted, after] = await Promise.all([
        patiently(encrypt, { pausesMs: [2_000] }),
        patiently(() => publicClient.getBlockNumber({ cacheTime: 0 }), { pausesMs: [2_000] }),
      ]);
      const [handle] = encrypted.encryptedValues;
      if (handle === undefined) throw new Error('The encryption returned nothing.');
      // The hour of an earlier payment's approval may have ended meanwhile: through the mixnet this took most of a minute.
      await approve();
      setText('pay-status', 'Confirm the payment in the wallet.');
      const receipt = await withoutLeaving(async () => {
        const hash = await wallet.walletClient.writeContract({
          address: invoice.checkout,
          abi: checkoutAbi,
          functionName: 'pay',
          args: [TOKEN, invoice.ref, invoice.merchant, handle, encrypted.inputProof],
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
      const paid = await sdk.decryption
        .decryptValues([{ encryptedValue: event.args.amount, contractAddress: TOKEN }])
        .then((moved) => clearValue(moved, event.args.amount))
        .catch(() => undefined);
      outcome(paid);
      if (paid === 0n) {
        show('funds');
        show('pay');
        await read();
      }
    });
  });

  show('funds');
  show('pay');
  render();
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
  const view = byId('chain-view');
  view.replaceChildren();
  const rows: [string, Node | string][] = [
    ['Transaction', txLink(hash)],
    ['Invoice', short(args.invoiceRef, 8)],
    ['Merchant', addressLink(args.merchant)],
    ['Payer', addressLink(args.payer)],
    ['Token', addressLink(args.token)],
    ['Amount', `${short(args.amount, 8)} (encrypted)`],
  ];
  for (const [term, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.append(value);
    view.append(dt, dd);
  }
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
    setText('done-text', 'The merchant can read the amount; nobody else can.');
  } else {
    setText('done-title', 'Nothing moved');
    setText(
      'done-text',
      'Your confidential balance was short, so the token moved an encrypted zero (a confidential token cannot ' +
        'refuse in public without telling everyone your balance was short). Shield more cUSDC and pay again.',
    );
  }
}
