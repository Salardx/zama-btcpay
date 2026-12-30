// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

import {ConfidentialCheckout} from "../ConfidentialCheckout.sol";

/// @dev Test-only: a payer that is a contract, and looks at what it may use right after its payment. Access that lasts
/// for one transaction shows nowhere else.
contract SnoopingPayer is ZamaMultiChainConfig {
    event Seen(bool canUseMoved, bool canUseTotal);

    function pay(ConfidentialCheckout checkout, IERC7984 token, address merchant, uint64 value) external {
        token.setOperator(address(checkout), type(uint48).max);
        euint64 amount = FHE.asEuint64(value);
        FHE.allowTransient(amount, address(checkout));
        euint64 moved = checkout.pay(token, bytes32(0), merchant, FHE.toExternal(amount), "");

        uint32 month = checkout.monthOf(block.timestamp);
        euint64 total = checkout.totals(merchant, token, month, month)[0];
        emit Seen(FHE.isAllowed(moved, address(this)), FHE.isAllowed(total, address(this)));
    }
}
