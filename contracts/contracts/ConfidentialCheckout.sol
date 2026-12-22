// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

/// @title ConfidentialCheckout
/// @notice Pays a merchant's invoice in an ERC-7984 confidential token, such as Zama's confidential USDC. The payer's
/// browser encrypts the amount, and it stays encrypted on chain: the event ties the encrypted amount that actually
/// moved to the invoice, so the merchant's BTCPay Server can settle it without the amount ever becoming public.
/// @dev The contract holds no funds, no keys and no state. The payer first makes it an operator on the token
/// (`setOperator(checkout, until)`); `pay` then moves the payer's own tokens straight to the merchant in one call.
/// The payer and the merchant can decrypt the moved amount through the token contract, which grants them access as
/// the two parties to the transfer; the merchant can delegate that right to a read-only key on its server.
/// With no state to corrupt and no balance to drain, a token that calls back into `pay` can only pay from itself.
contract ConfidentialCheckout is ZamaMultiChainConfig {
    /// @notice A payment toward an invoice.
    /// @param invoiceRef The merchant's reference for the invoice, chosen by its BTCPay Server.
    /// @param merchant The address that received the tokens.
    /// @param payer The address the tokens came from.
    /// @param token The confidential token the payment was made in. The merchant counts only the tokens it accepts.
    /// @param amount The encrypted amount the token actually moved. It is an encrypted zero when the payer's balance
    /// was short, since an ERC-7984 transfer does not revert on that.
    event InvoicePaid(
        bytes32 indexed invoiceRef,
        address indexed merchant,
        address indexed payer,
        IERC7984 token,
        euint64 amount
    );

    /// @notice The merchant address is the zero address.
    error ZeroMerchant();

    /// @notice Pays `merchant` toward the invoice `invoiceRef` with an amount the caller encrypted for this contract.
    /// @param token The confidential token to pay in. The caller must have made this contract an operator on it.
    /// @param invoiceRef The invoice reference from the merchant's checkout.
    /// @param merchant The address to pay.
    /// @param encryptedAmount The amount, encrypted by the caller for this contract and for the caller's address.
    /// @param inputProof The proof that comes with `encryptedAmount`.
    /// @return moved The encrypted amount that moved, which is what the event reports.
    function pay(
        IERC7984 token,
        bytes32 invoiceRef,
        address merchant,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 moved) {
        if (merchant == address(0)) revert ZeroMerchant();

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        // The token needs access to the imported amount for the duration of this call.
        FHE.allowTransient(amount, address(token));
        // Pull only from the caller: never from an address the caller names.
        moved = token.confidentialTransferFrom(msg.sender, merchant, amount);
        // A calling contract can use the result in the same transaction.
        FHE.allowTransient(moved, msg.sender);

        emit InvoicePaid(invoiceRef, merchant, msg.sender, token, moved);
    }
}
