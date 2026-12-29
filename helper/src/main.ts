import { bscTestnet } from '@zama-fhe/sdk/chains';

import { ConfigError, readConfig, type HelperConfig } from './config.ts';
import { directRoute, nymRoute } from './route.ts';
import { createHelperServer } from './server.ts';
import { createZamaDecryptor } from './zama.ts';

let config: HelperConfig;
try {
  config = readConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const log = (line: string) => {
  console.log(line);
};
const { rpcUrl, token } = config;
const route = config.route === 'nym' ? nymRoute(rpcUrl, bscTestnet.relayerUrl, log) : directRoute();
const decryptor = createZamaDecryptor(config, route);
const server = createHelperServer({ decryptor, route, nodeUrl: rpcUrl, token, log });

server.listen(config.port, config.host, () => {
  log(`Listening on ${config.host}:${config.port}.`);
  log(`Merchants delegate decryption to ${decryptor.delegate} (chain ${decryptor.chainId}).`);
  if (config.route === 'nym') log("Everything goes through Nym's mixnet; this process opens no connection of its own.");
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    decryptor.close();
    route.close();
  });
}
