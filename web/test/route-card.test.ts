import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { routedHref } from '../src/route-card.ts';

void describe('routedHref', () => {
  void it('names the same page on the other route, with the same invoice', () => {
    const invoice = '?merchant=0x8EB0&amount=12.5&return=https%3A%2F%2Fshop.test%2Fi%2Fpay.html';
    const direct = `https://shop.test/plugins/zama/pay/pay.html${invoice}`;
    const nym = `https://shop.test/plugins/zama/pay/pay-nym.html${invoice}`;
    assert.equal(routedHref(direct), nym);
    assert.equal(routedHref(nym), direct);
    assert.equal(
      routedHref('https://demo.test/merchant.html#merchant=0x8EB0'),
      'https://demo.test/merchant-nym.html#merchant=0x8EB0',
    );
  });
});
