import { ConfigError, readConfig, type HelperConfig } from './config.ts';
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

const decryptor = createZamaDecryptor(config);
const server = createHelperServer(decryptor, config.token);

server.listen(config.port, config.host, () => {
  console.log(`Listening on ${config.host}:${config.port}.`);
  console.log(`Merchants delegate decryption to ${decryptor.delegate} (chain ${decryptor.chainId}).`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    decryptor.close();
  });
}
