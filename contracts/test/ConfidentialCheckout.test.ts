import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { network } from 'hardhat';
import {
  getAddress,
  keccak256,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';

import { monthOf } from '../../web/src/months.ts';
import checkoutModule from '../ignition/modules/ConfidentialCheckout.ts';

// 100 tUSD; the test token has 6 decimals, like USDC.
const MINTED = 100_000_000n;
/** An operator for as long as the tests may turn the clock. */
const FOR_GOOD = 2 ** 47;

// Zama's ACL contract: who may use and decrypt what. A merchant makes one call to it, `delegateForUserDecryption`,
// which lets its server's key decrypt for it.
const aclAbi = parseAbi([
  'function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate)',
  'function allow(bytes32 handle, address account)',
  'event Allowed(address indexed caller, address indexed account, bytes32 handle)',
  'event AllowedForDecryption(address indexed caller, bytes32[] handlesList)',
]);

void describe('ConfidentialCheckout', async function () {
  const { fhevm, ignition, networkHelpers, viem } = await network.create();
  const publicClient = await viem.getPublicClient();
  // `server` is the key a merchant's BTCPay Server holds: it decrypts for the merchant and holds nothing.
  const [payer, merchant, stranger, server, accountant] = await viem.getWalletClients();

  /** A fresh token and checkout. The payer holds MINTED, and has made the checkout its operator unless told otherwise. */
  async function deploy({ operator = true } = {}) {
    const token = await viem.deployContract('TestConfidentialToken');
    const checkout = await viem.deployContract('ConfidentialCheckout', [[token.address]]);
    await token.write.mint([payer.account.address, MINTED]);
    if (operator) {
      const { timestamp } = await publicClient.getBlock();
      await token.write.setOperator([checkout.address, Number(timestamp + 3600n)]);
    }
    return { token, checkout };
  }

  function invoiceRef(id: string): Hex {
    return keccak256(toHex(id));
  }

  async function decrypt(handle: Hex, contractAddress: Address, userAddress: Address) {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress });
  }

  type Deployed = Awaited<ReturnType<typeof deploy>>;

  /** The payer, or another one, pays `value` for invoice `id`; returns the InvoicePaid event. */
  async function pay({ token, checkout }: Deployed, id: string, to: Address, value: bigint, { account } = payer) {
    const input = await fhevm.helpers.encryptUint64({
      value,
      contractAddress: checkout.address,
      userAddress: account.address,
    });
    const hash = await checkout.write.pay(
      [token.address, invoiceRef(id), to, input.externalEuint64, input.inputProof],
      { account },
    );
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const events = parseEventLogs({ abi: checkout.abi, logs: receipt.logs, eventName: 'InvoicePaid' });
    assert.equal(events.length, 1);
    return events[0].args;
  }

  void it('moves the encrypted amount to the merchant and reports it for the invoice', async function () {
    const deployed = await deploy();
    const { token } = deployed;

    const paid = await pay(deployed, 'inv-1', merchant.account.address, 25_000_000n);

    assert.equal(paid.invoiceRef, invoiceRef('inv-1'));
    assert.equal(paid.merchant, getAddress(merchant.account.address));
    assert.equal(paid.payer, getAddress(payer.account.address));
    assert.equal(paid.token, getAddress(token.address));
    // Both parties can read the amount that moved, through the token contract.
    assert.equal(await decrypt(paid.amount, token.address, merchant.account.address), 25_000_000n);
    assert.equal(await decrypt(paid.amount, token.address, payer.account.address), 25_000_000n);

    const merchantBalance = await token.read.confidentialBalanceOf([merchant.account.address]);
    const payerBalance = await token.read.confidentialBalanceOf([payer.account.address]);
    assert.equal(await decrypt(merchantBalance, token.address, merchant.account.address), 25_000_000n);
    assert.equal(await decrypt(payerBalance, token.address, payer.account.address), MINTED - 25_000_000n);
  });

  void it('keeps the amount from anyone who is not a party to the payment', async function () {
    const deployed = await deploy();

    const paid = await pay(deployed, 'inv-2', merchant.account.address, 1_000_000n);

    await assert.rejects(decrypt(paid.amount, deployed.token.address, stranger.account.address));
  });

  void it('reports an encrypted zero and moves nothing when the balance is short', async function () {
    const deployed = await deploy();
    const { token } = deployed;

    const paid = await pay(deployed, 'inv-3', merchant.account.address, MINTED + 1n);

    assert.equal(await decrypt(paid.amount, token.address, merchant.account.address), 0n);
    const payerBalance = await token.read.confidentialBalanceOf([payer.account.address]);
    assert.equal(await decrypt(payerBalance, token.address, payer.account.address), MINTED);
  });

  void it('cannot pull from a payer who has not made it an operator', async function () {
    const deployed = await deploy({ operator: false });

    await viem.assertions.revertWithCustomError(
      pay(deployed, 'inv-4', merchant.account.address, 1_000_000n),
      deployed.token,
      'ERC7984UnauthorizedSpender',
    );
  });

  void it('refuses to pay nobody, or itself', async function () {
    const deployed = await deploy();
    const { checkout } = deployed;

    for (const nobody of [zeroAddress, checkout.address]) {
      await viem.assertions.revertWithCustomError(pay(deployed, 'inv-5', nobody, 1_000_000n), checkout, 'BadMerchant');
    }
  });

  void it('refuses the tokens it was not deployed with', async function () {
    const { token, checkout } = await deploy();
    const other = await viem.deployContract('TestConfidentialToken');

    assert.equal(await checkout.read.accepts([token.address]), true);
    assert.equal(await checkout.read.accepts([other.address]), false);
    await viem.assertions.revertWithCustomError(
      pay({ token: other, checkout }, 'inv-6', merchant.account.address, 1_000_000n),
      checkout,
      'UnknownToken',
    );
  });

  void it('refuses an amount encrypted for another contract or by another sender', async function () {
    const { token, checkout } = await deploy();
    const forToken = await fhevm.helpers.encryptUint64({
      value: 1_000_000n,
      contractAddress: token.address,
      userAddress: payer.account.address,
    });
    const byStranger = await fhevm.helpers.encryptUint64({
      value: 1_000_000n,
      contractAddress: checkout.address,
      userAddress: stranger.account.address,
    });

    for (const input of [forToken, byStranger]) {
      await assert.rejects(
        checkout.write.pay([
          token.address,
          invoiceRef('inv-6'),
          merchant.account.address,
          input.externalEuint64,
          input.inputProof,
        ]),
      );
    }
  });

  void it('takes a number that is on chain already, once the payer lets it', async function () {
    const { token, checkout } = await deploy();
    // All that the payer has, which nobody else can read on the way.
    const balance = await token.read.confidentialBalanceOf([payer.account.address]);
    const payAll = () =>
      checkout.write.pay([token.address, invoiceRef('inv-6'), merchant.account.address, balance, '0x']);
    await assert.rejects(payAll());

    const { ACLAddress } = await fhevm.getCoprocessorConfig(token.address);
    await payer.writeContract({
      address: ACLAddress,
      abi: aclAbi,
      functionName: 'allow',
      args: [balance, checkout.address],
    });
    await payAll();

    const received = await token.read.confidentialBalanceOf([merchant.account.address]);
    assert.equal(await decrypt(received, token.address, merchant.account.address), MINTED);
  });

  void it("lets a merchant's server find its own payments by the indexed merchant", async function () {
    const deployed = await deploy();
    const { token, checkout } = deployed;
    const fromBlock = await publicClient.getBlockNumber();

    await pay(deployed, 'inv-7', merchant.account.address, 2_000_000n);
    await pay(deployed, 'inv-8', stranger.account.address, 3_000_000n);

    const events = await publicClient.getContractEvents({
      address: checkout.address,
      abi: checkout.abi,
      eventName: 'InvoicePaid',
      args: { merchant: merchant.account.address },
      fromBlock,
      strict: true,
    });
    assert.equal(events.length, 1);
    const { args } = events[0];
    assert.equal(args.invoiceRef, invoiceRef('inv-7'));
    assert.equal(await decrypt(args.amount, token.address, merchant.account.address), 2_000_000n);
  });

  void it("lets the merchant's server decrypt with a delegated key that cannot spend", async function () {
    const deployed = await deploy();
    const { token } = deployed;
    const paid = await pay(deployed, 'inv-9', merchant.account.address, 4_000_000n);
    const asServer = { euint64: paid.amount, contractAddress: token.address, userAddress: server.account.address };
    const forMerchant = { delegatorAddress: merchant.account.address };

    // Before the merchant delegates, the server's key reads nothing.
    await assert.rejects(fhevm.helpers.decryptUint64({ ...asServer, options: forMerchant }));

    const { ACLAddress } = await fhevm.getCoprocessorConfig(token.address);
    const { timestamp } = await publicClient.getBlock();
    const hash = await merchant.writeContract({
      address: ACLAddress,
      abi: aclAbi,
      functionName: 'delegateForUserDecryption',
      args: [server.account.address, token.address, timestamp + 86_400n],
    });
    await publicClient.waitForTransactionReceipt({ hash });

    assert.equal(await fhevm.helpers.decryptUint64({ ...asServer, options: forMerchant }), 4_000_000n);
    // Only on the merchant's behalf: the key has no access of its own.
    await assert.rejects(fhevm.helpers.decryptUint64(asServer));
    // And it cannot move the merchant's tokens.
    const merchantBalance = await token.read.confidentialBalanceOf([merchant.account.address]);
    await assert.rejects(
      token.write.confidentialTransferFrom([merchant.account.address, server.account.address, merchantBalance], {
        account: server.account,
      }),
    );
  });

  void it("is deployed for Zama's confidential USDC alone", async function () {
    const { checkout } = await ignition.deploy(checkoutModule);
    const { token } = await deploy();

    assert.equal(await checkout.read.accepts(['0xbD875FBC6048461f703691793049Da082CeF9e78']), true);
    assert.equal(await checkout.read.accepts([token.address]), false);
  });

  void describe("the merchant's books", function () {
    // Some of these tests turn the clock. The next one begins in the present again.
    let present: Awaited<ReturnType<typeof networkHelpers.takeSnapshot>>;
    beforeEach(async function () {
      present = await networkHelpers.takeSnapshot();
    });
    afterEach(async function () {
      await present.restore();
    });

    /** The first second of a month. */
    const startOf = (month: number) => Date.UTC(1970, month - 1970 * 12) / 1000;

    async function thisMonth(): Promise<number> {
      const { timestamp } = await publicClient.getBlock();
      return monthOf(new Date(Number(timestamp) * 1000));
    }

    /** The merchant's totals of the months `first` to `last`, as handles. */
    async function totals({ token, checkout }: Deployed, first: number, last = first) {
      return checkout.read.totals([merchant.account.address, token.address, first, last]);
    }

    void it('add up the payments of a month for the merchant alone', async function () {
      const deployed = await deploy();
      const { checkout } = deployed;
      const month = await thisMonth();
      assert.deepEqual(await totals(deployed, month), [zeroHash]);

      await pay(deployed, 'inv-10', merchant.account.address, 12_500_000n);
      await pay(deployed, 'inv-11', merchant.account.address, 7_500_000n);
      // More than the payer holds: an encrypted zero moves, and that is what counts.
      await pay(deployed, 'inv-12', merchant.account.address, MINTED);
      await pay(deployed, 'inv-13', stranger.account.address, 3_000_000n);

      const [total] = await totals(deployed, month);
      assert.equal(await decrypt(total, checkout.address, merchant.account.address), 20_000_000n);
      for (const { account } of [payer, stranger]) {
        await assert.rejects(decrypt(total, checkout.address, account.address));
      }
    });

    void it('keep the tokens apart', async function () {
      const [one, other] = [await deploy(), await deploy()];
      const checkout = await viem.deployContract('ConfidentialCheckout', [[one.token.address, other.token.address]]);
      const month = await thisMonth();
      for (const { token } of [one, other]) await token.write.setOperator([checkout.address, FOR_GOOD]);

      await pay({ token: one.token, checkout }, 'inv-10', merchant.account.address, 1_000_000n);
      await pay({ token: other.token, checkout }, 'inv-11', merchant.account.address, 2_000_000n);

      for (const [{ token }, expected] of [[one, 1_000_000n] as const, [other, 2_000_000n] as const]) {
        const [total] = await totals({ token, checkout }, month);
        assert.equal(await decrypt(total, checkout.address, merchant.account.address), expected);
      }
    });

    void it('give a payer nothing but its own amount, not even within the transaction', async function () {
      const deployed = await deploy();
      const { token, checkout } = deployed;
      await pay(deployed, 'inv-12', merchant.account.address, 1_000_000n);
      const snoop = await viem.deployContract('SnoopingPayer');
      await token.write.mint([snoop.address, 2_000_000n]);

      const hash = await snoop.write.pay([checkout.address, token.address, merchant.account.address, 2_000_000n]);
      const { logs } = await publicClient.waitForTransactionReceipt({ hash });
      const [{ args }] = parseEventLogs({ abi: snoop.abi, logs, eventName: 'Seen' });
      assert.deepEqual(args, { canUseMoved: true, canUseTotal: false });

      const [total] = await totals(deployed, await thisMonth());
      assert.equal(await decrypt(total, checkout.address, merchant.account.address), 3_000_000n);
    });

    // The proof page says so as well: whoever wants to know more looks at the payers.
    void it('count what a merchant pays itself', async function () {
      const deployed = await deploy();
      const { token, checkout } = deployed;
      const asMerchant = { account: merchant.account };
      await token.write.mint([merchant.account.address, 10_000_000n]);
      await token.write.setOperator([checkout.address, FOR_GOOD], asMerchant);

      for (const id of ['self-1', 'self-2', 'self-3']) {
        await pay(deployed, id, merchant.account.address, 10_000_000n, merchant);
      }

      const [total] = await totals(deployed, await thisMonth());
      assert.equal(await decrypt(total, checkout.address, merchant.account.address), 30_000_000n);
      const balance = await token.read.confidentialBalanceOf([merchant.account.address]);
      assert.equal(await decrypt(balance, token.address, merchant.account.address), 10_000_000n);
    });

    void it('begin anew each month', async function () {
      const deployed = await deploy({ operator: false });
      const { token, checkout } = deployed;
      await token.write.setOperator([checkout.address, FOR_GOOD]);
      const month = await thisMonth();

      await pay(deployed, 'inv-14', merchant.account.address, 1_000_000n);
      await networkHelpers.time.increaseTo(startOf(month + 2));
      await pay(deployed, 'inv-15', merchant.account.address, 2_000_000n);

      const [first, between, last] = await totals(deployed, month, month + 2);
      assert.equal(await decrypt(first, checkout.address, merchant.account.address), 1_000_000n);
      assert.equal(between, zeroHash);
      assert.equal(await decrypt(last, checkout.address, merchant.account.address), 2_000_000n);
    });

    void it('show one reader the sum of some months, and nothing that it is made of', async function () {
      const deployed = await deploy();
      const { token, checkout } = deployed;
      const month = await thisMonth();
      const paid = await pay(deployed, 'inv-16', merchant.account.address, 5_000_000n);
      await pay(deployed, 'inv-17', merchant.account.address, 6_000_000n);
      const [total] = await totals(deployed, month);

      const reader = accountant.account.address;
      const hash = await checkout.write.share([token.address, month - 2, month, reader], { account: merchant.account });
      const { logs } = await publicClient.waitForTransactionReceipt({ hash });
      const [{ args }] = parseEventLogs({ abi: checkout.abi, logs, eventName: 'TotalShared' });
      assert.deepEqual(
        [args.merchant, args.reader, args.token, args.first, args.last],
        [getAddress(merchant.account.address), getAddress(reader), getAddress(token.address), month - 2, month],
      );
      await pay(deployed, 'inv-18', merchant.account.address, 7_000_000n);

      // As it was when it was shown, whatever comes in later.
      for (const user of [reader, merchant.account.address]) {
        assert.equal(await decrypt(args.sum, checkout.address, user), 11_000_000n);
      }
      await assert.rejects(decrypt(args.sum, checkout.address, stranger.account.address));
      await assert.rejects(decrypt(total, checkout.address, reader));
      await assert.rejects(decrypt(paid.amount, token.address, reader));
      await assert.rejects(fhevm.helpers.decryptPublicUint64({ euint64: args.sum }));

      await viem.assertions.revertWithCustomError(
        checkout.write.share([token.address, month, month, zeroAddress], { account: merchant.account }),
        checkout,
        'ZeroReader',
      );
    });

    void it('prove to everyone that a sum reaches a number, and tell nobody the sum', async function () {
      const deployed = await deploy();
      const { token, checkout } = deployed;
      const month = await thisMonth();
      await pay(deployed, 'inv-19', merchant.account.address, 20_000_000n);

      const prove = async (atLeast: bigint, account = merchant.account) => {
        const hash = await checkout.write.prove([token.address, month - 11, month, atLeast], { account });
        const { logs } = await publicClient.waitForTransactionReceipt({ hash });
        const [{ args }] = parseEventLogs({ abi: checkout.abi, logs, eventName: 'TotalProved' });
        // The access list learns of nothing else: neither the sum nor a step on the way to it.
        assert.deepEqual(
          parseEventLogs({ abi: aclAbi, logs }).map((entry) => [entry.eventName, entry.args]),
          [['AllowedForDecryption', { caller: getAddress(checkout.address), handlesList: [args.answer] }]],
        );
        assert.deepEqual(
          [args.merchant, args.token, args.first, args.last, args.atLeast],
          [getAddress(account.address), getAddress(token.address), month - 11, month, atLeast],
        );
        return fhevm.helpers.decryptPublicBool({ ebool: args.answer });
      };

      assert.equal(await prove(20_000_000n), true);
      assert.equal(await prove(20_000_001n), false);
      // Whoever asks hears about their own books.
      assert.equal(await prove(1n, stranger.account), false);

      const [total] = await totals(deployed, month);
      await assert.rejects(fhevm.helpers.decryptPublicUint64({ euint64: total }));
    });

    void it('add up a year of payments within what Zama lets one transaction calculate', async function () {
      const deployed = await deploy();
      const { token, checkout } = deployed;
      await token.write.setOperator([checkout.address, FOR_GOOD]);
      const first = await thisMonth();
      for (let i = 0; i < 12; i++) {
        if (i > 0) await networkHelpers.time.increaseTo(startOf(first + i));
        await pay(deployed, `month-${i.toString()}`, merchant.account.address, BigInt(i + 1) * 1_000_000n);
      }
      const asMerchant = { account: merchant.account };

      const shared = await checkout.write.share(
        [token.address, first, first + 11, accountant.account.address],
        asMerchant,
      );
      const { logs } = await publicClient.waitForTransactionReceipt({ hash: shared });
      const [{ args }] = parseEventLogs({ abi: checkout.abi, logs, eventName: 'TotalShared' });
      assert.equal(await decrypt(args.sum, checkout.address, accountant.account.address), 78_000_000n);

      for (const [atLeast, expected] of [[78_000_000n, true] as const, [78_000_001n, false] as const]) {
        const hash = await checkout.write.prove([token.address, first, first + 11, atLeast], asMerchant);
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        const [proved] = parseEventLogs({ abi: checkout.abi, logs: receipt.logs, eventName: 'TotalProved' });
        assert.equal(await fhevm.helpers.decryptPublicBool({ ebool: proved.args.answer }), expected);
        // Zama's limits: 20 million units of FHE work in a transaction, 5 million of them one after the other.
        const { globalHCU, maxHCUDepth } = await fhevm.computeTransactionHCU(hash);
        assert.ok(globalHCU < 5_000_000 && maxHCUDepth < 5_000_000, `${globalHCU.toString()} HCU`);
      }
    });

    void it('take one to twelve months at a time', async function () {
      const { token, checkout } = await deploy();
      const month = await thisMonth();
      const asMerchant = { account: merchant.account };

      for (const first of [month + 1, month - 12]) {
        for (const refused of [
          checkout.read.totals([merchant.account.address, token.address, first, month]),
          checkout.write.share([token.address, first, month, accountant.account.address], asMerchant),
          checkout.write.prove([token.address, first, month, 1n], asMerchant),
        ]) {
          await viem.assertions.revertWithCustomError(refused, checkout, 'BadMonths');
        }
      }
    });

    void it('count the months as the web pages do', async function () {
      const { checkout } = await deploy();

      for (let month = 1970 * 12; month < 2110 * 12; month++) {
        for (const seconds of [startOf(month), startOf(month + 1) - 1]) {
          const time = new Date(seconds * 1000);
          assert.equal(monthOf(time), month);
          assert.equal(await checkout.read.monthOf([BigInt(seconds)]), month, time.toISOString());
        }
      }
    });

    // What the fixed list of tokens is for: a checkout that took any token would open every merchant's books.
    void it('would open to anybody who may bring a token of their own', async function () {
      const token = await viem.deployContract('TestConfidentialToken');
      const liar = await viem.deployContract('LyingToken');
      const month = await thisMonth();
      const steal = async (checkout: Deployed['checkout']) => {
        await token.write.mint([payer.account.address, 9_000_000n]);
        await token.write.setOperator([checkout.address, 2 ** 47]);
        await pay({ token, checkout }, 'inv-20', merchant.account.address, 9_000_000n);
        const [secret] = await totals({ token, checkout }, month);
        await liar.write.claim([secret]);
        const input = await fhevm.helpers.encryptUint64({
          value: 1n,
          contractAddress: checkout.address,
          userAddress: stranger.account.address,
        });
        await checkout.write.pay(
          [liar.address, invoiceRef('theft'), stranger.account.address, input.externalEuint64, input.inputProof],
          { account: stranger.account },
        );
        const [stolen] = await checkout.read.totals([stranger.account.address, liar.address, month, month]);
        return decrypt(stolen, checkout.address, stranger.account.address);
      };

      const careless = await viem.deployContract('ConfidentialCheckout', [[token.address, liar.address]]);
      assert.equal(await steal(careless), 9_000_000n);

      const checkout = await viem.deployContract('ConfidentialCheckout', [[token.address]]);
      await viem.assertions.revertWithCustomError(steal(checkout), checkout, 'UnknownToken');
    });
  });
});
