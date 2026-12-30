// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

/// @title ConfidentialCheckout
/// @notice Pays a merchant's invoice in an ERC-7984 confidential token, such as Zama's confidential USDC. The payer's
/// browser encrypts the amount, and this contract never opens it: the event ties the encrypted amount that actually
/// moved to the invoice, so the merchant's BTCPay Server can decrypt it and settle.
///
/// The contract also keeps the merchant's books: it adds each payment to the merchant's total of the month, on the
/// encrypted numbers, and learns neither. The merchant can read its totals, and tell others as much as it wants to: the
/// sum of some months to one reader (`share`), or only whether that sum reaches a number, to everyone (`prove`).
///
/// The books know what came in through this contract. They do not know from whom, and a merchant can pay itself; nor
/// what went back, since a refund is a transfer like any other.
/// @dev The contract holds no funds and no keys, and has no owner. The payer first makes it an operator on the token
/// (`setOperator(checkout, until)`); `pay` then moves the payer's own tokens straight to the merchant in one call.
/// The payer and the merchant can decrypt the moved amount through the token contract, which grants them access as
/// the two parties to the transfer. The merchant can delegate to a read-only key on its server what it can decrypt
/// there itself.
///
/// The tokens are fixed at deployment, because a token tells this contract what moved. One that anybody may bring could
/// name another merchant's total instead: the contract may calculate with that, would add it to the sender's own total,
/// and the sender could read it there. Whoever can change the code of an accepted token could do the same.
contract ConfidentialCheckout is ZamaMultiChainConfig {
    /// @notice The most months that one sum covers.
    uint32 public constant MAX_MONTHS = 12;

    /// @notice The tokens it takes.
    mapping(IERC7984 token => bool) public accepts;

    /// @dev Months are counted from the year 0: `year * 12 + month - 1`, in UTC.
    mapping(address merchant => mapping(IERC7984 token => mapping(uint32 month => euint64))) private _totals;

    /// @notice A payment toward an invoice.
    /// @param invoiceRef The merchant's reference for the invoice, chosen by its BTCPay Server.
    /// @param merchant The address that received the tokens.
    /// @param payer The address the tokens came from.
    /// @param token The confidential token the payment was made in. The merchant counts only the tokens it accepts.
    /// @param amount The encrypted amount the token actually moved. It is an encrypted zero when the payer's balance
    /// was short, since a confidential transfer cannot say so by failing.
    event InvoicePaid(
        bytes32 indexed invoiceRef,
        address indexed merchant,
        address indexed payer,
        IERC7984 token,
        euint64 amount
    );

    /// @notice `reader` can decrypt `sum`: what `merchant` was paid here in the months `first` to `last`, until now.
    event TotalShared(
        address indexed merchant,
        address indexed reader,
        IERC7984 token,
        uint32 first,
        uint32 last,
        euint64 sum
    );

    /// @notice Everyone can decrypt `answer`: whether `merchant` was paid `atLeast` or more here in the months `first`
    /// to `last`, until now. It does not say by whom, and a merchant can pay itself.
    event TotalProved(
        address indexed merchant,
        IERC7984 token,
        uint32 first,
        uint32 last,
        uint64 atLeast,
        ebool answer
    );

    /// @notice The contract does not take this token.
    error UnknownToken();
    /// @notice The merchant is the zero address, or this contract, which could never give the tokens back.
    error BadMerchant();
    /// @notice The reader is the zero address.
    error ZeroReader();
    /// @notice The last month comes before the first, or there are more than MAX_MONTHS of them.
    error BadMonths();

    /// @param tokens The confidential tokens it takes, for good.
    constructor(IERC7984[] memory tokens) {
        for (uint256 i = 0; i < tokens.length; i++) accepts[tokens[i]] = true;
    }

    /// @notice Pays `merchant` toward the invoice `invoiceRef` with an encrypted amount.
    /// @param token The confidential token to pay in. The caller must have made this contract an operator on it.
    /// @param invoiceRef The invoice reference from the merchant's checkout.
    /// @param merchant The address to pay.
    /// @param encryptedAmount The amount, encrypted by the caller for this contract and for the caller's address.
    /// @param inputProof The proof that comes with `encryptedAmount`. Without one, `encryptedAmount` is a number on
    /// chain that the caller may use and has let this contract use, its own balance for instance.
    /// @return moved The encrypted amount that moved, which is what the event reports.
    function pay(
        IERC7984 token,
        bytes32 invoiceRef,
        address merchant,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 moved) {
        if (!accepts[token]) revert UnknownToken();
        if (merchant == address(0) || merchant == address(this)) revert BadMerchant();

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        // The token needs access to the imported amount in this transaction.
        FHE.allowTransient(amount, address(token));
        // Pull only from the caller: never from an address the caller names.
        moved = token.confidentialTransferFrom(msg.sender, merchant, amount);

        // Into the merchant's books. Beyond 64 bits, 18 trillion cUSDC, a total starts over, and so does a sum of
        // months: they can say too little, never too much.
        uint32 month = monthOf(block.timestamp);
        euint64 total = FHE.add(_totals[merchant][token][month], moved);
        _totals[merchant][token][month] = total;
        FHE.allowThis(total);
        FHE.allow(total, merchant);

        emit InvoicePaid(invoiceRef, merchant, msg.sender, token, moved);
    }

    /// @notice What `merchant` was paid here in each of the months `first` to `last`, encrypted: the merchant can
    /// decrypt it. A month without a payment is the zero handle.
    function totals(
        address merchant,
        IERC7984 token,
        uint32 first,
        uint32 last
    ) external view returns (euint64[] memory) {
        euint64[] memory found = new euint64[](_count(first, last));
        for (uint32 i = 0; i < found.length; i++) found[i] = _totals[merchant][token][first + i];
        return found;
    }

    /// @notice Lets `reader` decrypt one number: what the caller was paid here in the months `first` to `last`, until
    /// now. This cannot be taken back, and the reader can pass the number on.
    /// @dev The reader gets no access to what the sum is made of. But the sum of one payment is that payment, and so is
    /// the difference of two sums with one payment between them.
    /// @return sum The encrypted number, which the event reports as well.
    function share(IERC7984 token, uint32 first, uint32 last, address reader) external returns (euint64 sum) {
        if (reader == address(0)) revert ZeroReader();
        sum = _sum(token, first, last);
        FHE.allowThis(sum);
        FHE.allow(sum, msg.sender);
        FHE.allow(sum, reader);
        emit TotalShared(msg.sender, reader, token, first, last, sum);
    }

    /// @notice Lets everyone decrypt one answer: whether the caller was paid `atLeast` or more here in the months
    /// `first` to `last`, until now. The contract compares the encrypted sum with the number, and opens nothing but the
    /// answer.
    /// @dev Only the merchant can ask, and only about itself: nobody else can find its total by asking again and again.
    /// Its answers stay public, though, and several of them close together give the total away.
    /// @return answer The encrypted yes or no, which the event reports as well.
    function prove(IERC7984 token, uint32 first, uint32 last, uint64 atLeast) external returns (ebool answer) {
        answer = FHE.ge(_sum(token, first, last), atLeast);
        FHE.makePubliclyDecryptable(answer);
        emit TotalProved(msg.sender, token, first, last, atLeast, answer);
    }

    /// @notice The month of a time in seconds since 1970, as this contract counts: `year * 12 + month - 1`, in UTC.
    /// @dev From the days since 1 March of the year 0, by Howard Hinnant's `civil_from_days`: years that begin in March
    /// have their leap day at the end, and their months in a pattern of 153 days for five.
    function monthOf(uint256 timestamp) public pure returns (uint32) {
        uint256 day = timestamp / 1 days + 719_468;
        uint256 era = day / 146_097;
        uint256 dayOfEra = day % 146_097;
        uint256 yearOfEra = (dayOfEra - dayOfEra / 1_460 + dayOfEra / 36_524 - dayOfEra / 146_096) / 365;
        uint256 dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100);
        uint256 monthsSinceMarch = (5 * dayOfYear + 2) / 153;
        // March of the year 0 is month 2 of the count.
        return uint32((era * 400 + yearOfEra) * 12 + monthsSinceMarch + 2);
    }

    /// @dev The encrypted sum of the caller's totals of these months.
    function _sum(IERC7984 token, uint32 first, uint32 last) private returns (euint64 sum) {
        uint32 count = _count(first, last);
        sum = FHE.asEuint64(0);
        for (uint32 i = 0; i < count; i++) sum = FHE.add(sum, _totals[msg.sender][token][first + i]);
    }

    function _count(uint32 first, uint32 last) private pure returns (uint32) {
        if (last < first || last - first >= MAX_MONTHS) revert BadMonths();
        return last - first + 1;
    }
}
