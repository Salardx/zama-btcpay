// The demo site's card after a payment: the customer, the store and a stranger ask for the amount. The last two do so
// with wallets of their own, so what they get is what the access list on chain gives them.
import { isAddressEqual, type Address, type Hex } from 'viem';

import { DEMO_MERCHANT, TOKEN } from './config.ts';
import { clearValue } from './decrypted.ts';
import { demoWallet, type DemoRole } from './demo-wallets.ts';
import { describeError } from './describe-error.ts';
import { formatAmount } from './invoice.ts';
import { patiently } from './retry.ts';
import { pageRoute } from './route.ts';
import { createSdk } from './sdk.ts';
import { byId, show, showFacts } from './ui.ts';
import { connect, pageTransport } from './wallet.ts';

/** `paid` is what the customer reads of the encrypted `amount`, once it does. */
export function showReaders(amount: Hex, paid: Promise<bigint | undefined>, merchant: Address): void {
  const isDemoStore = isAddressEqual(merchant, DEMO_MERCHANT);
  // There is one already when a first payment has moved nothing.
  document.getElementById('asked')?.remove();
  const card = document.createElement('section');
  card.id = 'asked';
  card.className = 'card';
  card.innerHTML = `
    <h2>Who can read this amount?</h2>
    <p>
      Each of these asks for the number behind the payment's encrypted amount. Zama's access list on chain decides: in
      the payment, the token put the customer and the store on it. The stranger is not on it, so there the question
      ends. For the others Zama's key service decrypts the number, some ten seconds after the payment.
    </p>
    <dl id="readers" class="facts"></dl>
    <p id="as-store" hidden>
      Next, <a>open the store's page</a> with the demo store's wallet: its payments, its total of the month, and a proof
      of its sales that gives away no amount.
    </p>`;
  byId('done').after(card);
  card.querySelector('a')?.setAttribute('href', `./merchant${routeSuffix()}.html#merchant=${merchant}`);
  show('as-store', isDemoStore);

  const readers: [who: string, answer: Promise<string>][] = [['You, the customer', paid.then(inWords)]];
  if (isDemoStore) readers.push(['The store', askAs('store', amount)]);
  readers.push(['A stranger', askAs('stranger', amount)]);
  const rows = readers.map(([who]): [string, string] => [who, 'asking…']);
  showFacts('readers', rows);
  for (const [i, [who, answer]] of readers.entries()) {
    void answer.then((text) => {
      rows[i] = [who, text];
      // Another payment may have put its own card here by now.
      if (card.isConnected) showFacts('readers', rows);
    });
  }
}

async function askAs(role: DemoRole, amount: Hex): Promise<string> {
  try {
    const provider = demoWallet(role, pageTransport);
    const sdk = createSdk(await connect({ name: role, icon: undefined, provider, isDemo: true }));
    const ask = () => sdk.decryption.decryptValues([{ encryptedValue: amount, contractAddress: TOKEN }]);
    // A public node may be a block behind, and not know yet that the store may read this. A stranger is refused for good.
    const values = await patiently(ask, { pausesMs: role === 'stranger' ? [] : [2_000, 4_000] });
    return inWords(clearValue(values, amount));
  } catch (error) {
    return describeError(error);
  }
}

function inWords(amount: bigint | undefined): string {
  return amount === undefined ? 'no number came back' : `${formatAmount(amount)} cUSDC`;
}

function routeSuffix(): string {
  return pageRoute().name === 'nym' ? '-nym' : '';
}
