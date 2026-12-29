// Fetches the two files that Zama's SDK needs to encrypt on BSC testnet into zama-key/, from which the pages that go
// through Nym's mixnet are built. They are public and the same for everyone, and the SDK compares them with Zama's
// contract before it uses them. Run `npm run zama-key` again when Zama changes its testnet key.
import { writeFile } from 'node:fs/promises';

import { bscTestnet } from '@zama-fhe/sdk/chains';

interface KeyFile {
  readonly dataId: string;
  readonly urls: readonly string[];
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered with HTTP ${response.status}`);
  return response;
}

const answer = (await (await get(`${bscTestnet.relayerUrl}/v2/keyurl`)).json()) as {
  response: { fheKeyInfo: { fhePublicKey: KeyFile }[]; crs: Record<string, KeyFile> };
};
const files = { 'public-key.bin': answer.response.fheKeyInfo[0]?.fhePublicKey, 'crs.bin': answer.response.crs['2048'] };
const folder = new URL('../zama-key/', import.meta.url);
const ids: Record<string, string> = {};
for (const [name, file] of Object.entries(files)) {
  const url = file?.urls[0];
  if (file === undefined || url === undefined) throw new Error(`The relayer names no ${name}.`);
  const bytes = new Uint8Array(await (await get(url)).arrayBuffer());
  await writeFile(new URL(name, folder), bytes);
  ids[name] = file.dataId;
  console.log(`${name}: ${bytes.length} bytes, id ${file.dataId}`);
}
await writeFile(new URL('ids.json', folder), `${JSON.stringify(ids, null, 2)}\n`);
