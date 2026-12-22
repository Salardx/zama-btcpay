import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { artifacts } from 'hardhat';

import { checkoutAbi } from '../../web/src/abi.ts';

// The web pages carry their own copy of the parts of the ABI they use; it must match what the contract compiles to.
void describe('the ABI the web pages use', () => {
  void it('matches the compiled ConfidentialCheckout', async () => {
    const { abi } = await artifacts.readArtifact('ConfidentialCheckout');
    for (const entry of checkoutAbi) {
      const compiled = abi.find((item) => item.type === entry.type && 'name' in item && item.name === entry.name);
      assert.deepEqual(compiled, entry, `${entry.type} ${entry.name}`);
    }
  });
});
