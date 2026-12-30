import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  formatAmount,
  fundingStep,
  invoiceUrl,
  linkParameters,
  newRef,
  parseAmount,
  parseInvoice,
  roundSum,
  type Invoice,
} from '../src/invoice.ts';

const MERCHANT = '0x8eb07abf793505f38adba6302e021aacd4815dbd';
const CHECKOUT = '0x1111111111111111111111111111111111111111';
const HOST = 'shop.example';
const REF = `0x${'ab'.repeat(32)}`;

function params(values: Record<string, string>) {
  return new URLSearchParams(values);
}

void describe('amounts', () => {
  void it('reads amounts with up to six decimals', () => {
    assert.equal(parseAmount('12.5'), 12_500_000n);
    assert.equal(parseAmount(' 0.000001 '), 1n);
    assert.equal(parseAmount('18446744073709.551615'), 2n ** 64n - 1n);
  });

  void it('refuses what is not a payable amount', () => {
    for (const text of ['', '0', '0.0000001', '-1', '1e3', '1,5', '18446744073709.551616', 'abc', '.5']) {
      assert.equal(parseAmount(text), undefined, text);
    }
  });

  void it('shows at least two decimals', () => {
    assert.equal(formatAmount(12_500_000n), '12.50');
    assert.equal(formatAmount(1n), '0.000001');
    assert.equal(formatAmount(0n), '0.00');
    assert.equal(formatAmount(100_000_000n), '100.00');
  });

  void it('rounds what to shield up to 100, 1,000, 10,000 and so on', () => {
    assert.equal(roundSum(1n), 100_000_000n);
    assert.equal(roundSum(12_500_000n), 100_000_000n);
    assert.equal(roundSum(100_000_000n), 100_000_000n);
    assert.equal(roundSum(100_000_001n), 1_000_000_000n);
    assert.equal(roundSum(250_000_000_000n), 1_000_000_000_000n);
  });
});

void describe('funding before paying', () => {
  const amount = 12_500_000n; // 12.50
  const hundred = 100_000_000n;

  void it('shields a round sum when the public balance holds it', () => {
    assert.deepEqual(fundingStep(amount, 0n, hundred), { kind: 'shield', units: hundred });
    assert.deepEqual(fundingStep(amount, 0n, 5n * hundred), { kind: 'shield', units: hundred });
  });

  void it('mints test USDC rather than shield a public balance that would show the amount', () => {
    assert.deepEqual(fundingStep(amount, 0n, amount), { kind: 'mint', units: hundred });
    assert.deepEqual(fundingStep(amount, 0n, amount + 1n), { kind: 'mint', units: hundred });
    assert.deepEqual(fundingStep(amount, 0n, 0n), { kind: 'mint', units: hundred });
  });

  void it('covers only what the known cUSDC balance lacks, still in round sums', () => {
    assert.deepEqual(fundingStep(amount, 10_000_000n, hundred), { kind: 'shield', units: hundred });
    assert.deepEqual(fundingStep(150_000_000n, 0n, 5n * hundred), { kind: 'mint', units: 10n * hundred });
  });

  void it('asks for nothing once the known balance covers the amount', () => {
    assert.deepEqual(fundingStep(amount, amount, 0n), { kind: 'none' });
    assert.deepEqual(fundingStep(amount, hundred, 0n), { kind: 'none' });
  });
});

void describe('invoice links', () => {
  void it('reads a full link', () => {
    const parsed = parseInvoice(
      params({
        merchant: MERCHANT,
        amount: '12.50',
        ref: REF.toUpperCase().replace('0X', '0x'),
        label: '  Coffee beans  ',
        return: 'https://shop.example/invoice/1',
      }),
      CHECKOUT,
      HOST,
    );
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, {
      merchant: '0x8EB07ABf793505F38Adba6302E021AACd4815dBd',
      amount: 12_500_000n,
      ref: REF,
      checkout: CHECKOUT,
      label: 'Coffee beans',
      returnUrl: 'https://shop.example/invoice/1',
    });
  });

  void it('pays through the contract of the build, whatever a link names', () => {
    // The customer lets that contract move all of its cUSDC for an hour.
    const checkout = `0x${'66'.repeat(20)}`;
    const parsed = parseInvoice(params({ merchant: MERCHANT, amount: '1', ref: REF, checkout }), CHECKOUT, HOST);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.checkout, CHECKOUT);
    assert.equal(parsed.value.label, undefined);
  });

  void it('leads back to the site that the page is on, and nowhere else', () => {
    const backTo = (link: string) => {
      const parsed = parseInvoice(params({ merchant: MERCHANT, amount: '1', ref: REF, return: link }), CHECKOUT, HOST);
      assert.ok(parsed.ok);
      return parsed.value.returnUrl;
    };
    assert.equal(backTo('http://shop.example/i/1'), 'http://shop.example/i/1');
    for (const link of [
      'https://shop.example.evil.test/i/1',
      'https://shop.example@evil.test/i/1',
      'https://shop.example:8443/i/1',
      'javascript:alert(1)',
      // Android starts apps with these.
      'intent://shop.example/i/1',
      '//shop.example/i/1',
      'i/1',
      '',
    ]) {
      assert.equal(backTo(link), undefined, link);
    }
  });

  void it('says what is wrong with a broken link', () => {
    const good = { merchant: MERCHANT, amount: '1', ref: REF };
    const cases: [Record<string, string>, RegExp][] = [
      [{ ...good, merchant: 'shop' }, /merchant/],
      [{ ...good, amount: '0' }, /amount/],
      [{ ...good, ref: '0x1234' }, /reference/],
    ];
    for (const [values, message] of cases) {
      const parsed = parseInvoice(params(values), CHECKOUT, HOST);
      assert.ok(!parsed.ok);
      assert.match(parsed.error, message);
    }
    const notDeployed = parseInvoice(params(good), undefined, HOST);
    assert.ok(!notDeployed.ok);
    assert.match(notDeployed.error, /checkout contract/);
  });

  void it('round-trips through the link it builds', () => {
    const invoice: Invoice = {
      merchant: '0x8EB07ABf793505F38Adba6302E021AACd4815dBd',
      amount: 1_230_000n,
      ref: newRef(),
      checkout: CHECKOUT,
      label: 'T-shirt & cap',
      returnUrl: 'https://shop.example/?a=1&b=2',
    };
    const url = invoiceUrl('pay.html', invoice);
    const { pathname, search, hash } = new URL(url, 'https://demo.example/');
    assert.equal(pathname, '/pay.html');
    // What a browser asks the demo's host for names nothing of the invoice.
    assert.equal(search, '');
    // Nor does it matter what a social network adds to the link.
    for (const added of [search, '?fbclid=IwAR0&ref=share']) {
      const parsed = parseInvoice(linkParameters({ search: added, hash }), CHECKOUT, HOST);
      assert.ok(parsed.ok);
      assert.deepEqual(parsed.value, invoice);
    }
  });

  void it("reads BTCPay Server's links, which carry the invoice in the query", () => {
    const { search, hash } = new URL(`https://shop.example/pay.html?merchant=${MERCHANT}&amount=1.5#top`);
    assert.deepEqual(
      [...linkParameters({ search, hash })],
      [
        ['merchant', MERCHANT],
        ['amount', '1.5'],
      ],
    );
    assert.deepEqual([...linkParameters({ search: '', hash: '' })], []);
  });

  void it('makes a different 32-byte reference each time', () => {
    const a = newRef();
    const b = newRef();
    assert.match(a, /^0x[0-9a-f]{64}$/);
    assert.notEqual(a, b);
  });
});
