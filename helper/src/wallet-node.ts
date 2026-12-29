// BNB Smart Chain testnet's node for the wallets on this machine, through Nym's mixnet: run `npm run wallet-node`, and give
// the wallet http://127.0.0.1:8597 as that network's RPC URL. A page cannot choose how a wallet reaches the chain; the
// wallet's owner can.
//
//   WALLET_NODE_RPC_URL   the node at the other end, https; by default BNB Chain's own, which answers all a wallet asks
//   WALLET_NODE_PORT      8597 by default; it listens on 127.0.0.1 only
import { bscTestnet } from '@zama-fhe/sdk/chains';

import { nymRoute } from './route.ts';
import { createWalletServer } from './wallet-server.ts';

// An empty variable counts as unset.
const setting = (name: string, usual: string): string => {
  const value = process.env[name]?.trim() ?? '';
  return value === '' ? usual : value;
};
const nodeUrl = setting('WALLET_NODE_RPC_URL', bscTestnet.network);
const port = Number(setting('WALLET_NODE_PORT', '8597'));
if (!URL.canParse(nodeUrl) || !nodeUrl.startsWith('https://')) {
  console.error('WALLET_NODE_RPC_URL must be an https URL: the exit of the mixnet reads plain HTTP.');
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('WALLET_NODE_PORT must be a port number.');
  process.exit(1);
}

const log = (line: string) => {
  console.log(line);
};
const route = nymRoute(nodeUrl, undefined, log);
const server = createWalletServer({ route, nodeUrl, log });
server.listen(port, '127.0.0.1', () => {
  log(`RPC URL for a wallet on this machine: http://127.0.0.1:${port} (BNB Smart Chain testnet, chain 97).`);
  log("Everything goes through Nym's mixnet; this process opens no connection of its own.");
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    route.close();
  });
}
