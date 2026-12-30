import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig, normalizePath, type Plugin } from 'vite';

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

/**
 * The browser's own guard of the pages that go through Nym's mixnet: they may connect to the server they came from and
 * to nobody else. Workers start from blob: URLs, which this policy binds as well. nym-tunnel.html, their hidden frame,
 * may connect to Nym and to nobody else.
 */
const NYM_PAGE_POLICY =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src blob:; connect-src 'self' data: blob:; " +
  "img-src 'self' data:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";

/** Makes pay-nym.html and its like from the direct pages: the same page, that policy, and src/nym/ as script. */
function nymPages(): Plugin {
  const root = fileURLToPath(new URL('./', import.meta.url));
  const names = ['pay', 'merchant', 'proof'];
  const sourceOf = (id: string) => names.find((name) => basename(id) === `${name}-nym.html`);
  const replaceOnce = (text: string, from: string, to: string) => {
    if (text.split(from).length !== 2) throw new Error(`Not exactly once in the page: ${from}`);
    return text.replace(from, to);
  };
  return {
    name: 'nym-pages',
    enforce: 'pre',
    resolveId: (id) => (sourceOf(id) === undefined ? undefined : normalizePath(`${root}${basename(id)}`)),
    load(id) {
      const name = sourceOf(id);
      if (name === undefined) return undefined;
      const page = readFileSync(`${root}${name}.html`, 'utf8').replaceAll('\r\n', '\n');
      const first = '<meta charset="utf-8" />\n';
      // Chrome looks up the hosts that a page links to before anyone follows a link.
      const policy =
        `${first}    <meta http-equiv="Content-Security-Policy" content="${NYM_PAGE_POLICY}" />\n` +
        '    <meta http-equiv="x-dns-prefetch-control" content="off" />\n';
      return replaceOnce(replaceOnce(page, first, policy), `./src/${name}.ts`, `./src/nym/${name}.ts`);
    },
  };
}

export default defineConfig(({ mode }) => ({
  // Relative links, so the pages work from any folder (GitHub Pages serves them under the repository's name).
  base: './',
  plugins: [nymPages()],
  define: {
    __CHECKOUT_ADDRESS__: JSON.stringify(address),
    __CHECKOUT_BLOCK__: JSON.stringify(block),
    // The demo site's wallets, whose keys are public, are in no other build.
    __DEMO_SITE__: JSON.stringify(mode === 'demo'),
  },
  build: {
    target: 'es2022',
    // The licences of what the pages bundle, Zama's SDK and Nym's client among them, go wherever the pages go.
    license: { fileName: 'licenses.md' },
    // Zama's FHE runtime ships as WebAssembly inlined in JavaScript: a few MB, loaded by the pay and merchant pages. So
    // does Nym's client: 18 MB, 6.5 MB of it on the wire, loaded by nym-tunnel.html alone.
    chunkSizeWarningLimit: 19_000,
    rolldownOptions: {
      input: [
        'index.html',
        ...['pay', 'merchant', 'proof'].flatMap((page) => [`${page}.html`, `${page}-nym.html`]),
        'nym-tunnel.html',
      ],
    },
  },
  worker: { format: 'es' },
}));
