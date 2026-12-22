import { existsSync, readFileSync } from 'node:fs';

import { defineConfig } from 'vite';

/** Where `npm run deploy:bsc-testnet` in ../contracts records the checkout contract. */
const deployment = new URL('../contracts/ignition/deployments/chain-97/', import.meta.url);
const FUTURE_ID = 'ConfidentialCheckoutModule#ConfidentialCheckout';

interface Deployment {
  readonly address: string | null;
  readonly block: string | null;
}

/** The checkout's address and deployment block on BSC testnet; nulls until it is deployed. */
function readDeployment(): Deployment {
  const addresses = new URL('deployed_addresses.json', deployment);
  if (!existsSync(addresses)) return { address: null, block: null };
  const recorded = JSON.parse(readFileSync(addresses, 'utf8')) as Record<string, unknown>;
  const address = recorded[FUTURE_ID];
  if (typeof address !== 'string') return { address: null, block: null };

  const journal = new URL('journal.jsonl', deployment);
  let block: string | null = null;
  if (existsSync(journal)) {
    for (const line of readFileSync(journal, 'utf8').split('\n')) {
      if (!line.includes('TRANSACTION_CONFIRM') || !line.includes(FUTURE_ID)) continue;
      const message = JSON.parse(line) as { receipt?: { blockNumber?: unknown } };
      const number = message.receipt?.blockNumber;
      if (typeof number === 'number') block = String(number);
    }
  }
  return { address, block };
}

const { address, block } = readDeployment();

export default defineConfig({
  // Relative links, so the pages work from any folder (GitHub Pages serves them under the repository's name).
  base: './',
  define: {
    __CHECKOUT_ADDRESS__: JSON.stringify(address),
    __CHECKOUT_BLOCK__: JSON.stringify(block),
  },
  build: {
    target: 'es2022',
    // Zama's FHE runtime ships as WebAssembly inlined in JavaScript: a few MB, loaded by the pay and merchant pages.
    chunkSizeWarningLimit: 5_000,
    rolldownOptions: {
      input: { index: 'index.html', pay: 'pay.html', merchant: 'merchant.html' },
    },
  },
  worker: { format: 'es' },
});
