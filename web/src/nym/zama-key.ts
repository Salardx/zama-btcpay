import type { WebRelayerOptions } from '@zama-fhe/sdk/web';

import crsUrl from '../../zama-key/crs.bin?url';
import ids from '../../zama-key/ids.json';
import publicKeyUrl from '../../zama-key/public-key.bin?url';

type ZamaKey = NonNullable<WebRelayerOptions['fheEncryptionKey']>;

/**
 * Zama's public key and proof parameters from this page's own server, in place of the SDK's download: the parameters
 * (4.4 MB) take many minutes through the mixnet. Everyone gets the same two files, so asking for them tells nothing, and
 * the SDK compares them with Zama's contract before it uses them.
 */
export async function shippedZamaKey(relayerUrl: string, chainId: number): Promise<ZamaKey> {
  const [publicKey, crs] = await Promise.all([publicKeyUrl, crsUrl].map(read));
  return {
    publicKeyBytes: { id: ids['public-key.bin'], bytes: publicKey },
    crsBytes: { id: ids['crs.bin'], capacity: 2048, bytes: crs },
    metadata: { relayerUrl, chainId },
  } as ZamaKey;
}

async function read(url: string): Promise<Uint8Array> {
  const response = await fetch(new URL(url, document.baseURI));
  if (!response.ok) throw new Error(`This store does not serve Zama's key: HTTP ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}
