import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, keccak256, parseAbi, parseEventLogs, toHex, zeroAddress, type Address, type Hex } from 'viem';

// 100 tUSD; the test token has 6 decimals, like USDC.
const MINTED = 100_000_000n;

// The one call of Zama's ACL contract a merchant makes: letting its server's key decrypt for it.
const aclAbi = parseAbi([
  'function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate)',
]);

void describe('ConfidentialCheckout', async function () {
  const { fhevm, viem } = await network.create();
  const publicClient = await viem.getPublicClient();
  // `server` is the key a merchant's BTCPay Server holds: it decrypts for the merchant and holds nothing.
  const [payer, merchant, stranger, server] = await viem.getWalletClients();

  /** A fresh token and checkout; the payer holds MINTED and, unless told otherwise, has made the checkout its operator. */
  async function deploy({ operator = true } = {}) {
    const token = await viem.deployContract('TestConfidentialToken');
    const checkout = await viem.deployContract('ConfidentialCheckout');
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

  /** The payer pays `value` for invoice `id`; returns the InvoicePaid event. */
  async function pay({ token, checkout }: Deployed, id: string, to: Address, value: bigint) {
    const input = await fhevm.helpers.encryptUint64({
      value,
      contractAddress: checkout.address,
      userAddress: payer.account.address,
    });
    const hash = await checkout.write.pay([token.address, invoiceRef(id), to, input.externalEuint64, input.inputProof]);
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

  void it('refuses the zero address as merchant', async function () {
    const deployed = await deploy();

    await viem.assertions.revertWithCustomError(
      pay(deployed, 'inv-5', zeroAddress, 1_000_000n),
      deployed.checkout,
      'ZeroMerchant',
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
});
