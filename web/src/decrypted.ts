/** The number decrypted for `handle` in what Zama's SDK returned, whatever the letter case of the handles. */
export function clearValue(values: Readonly<Record<string, unknown>>, handle: string): bigint | undefined {
  const wanted = handle.toLowerCase();
  for (const [key, value] of Object.entries(values)) {
    if (key.toLowerCase() === wanted && typeof value === 'bigint') return value;
  }
  return undefined;
}
