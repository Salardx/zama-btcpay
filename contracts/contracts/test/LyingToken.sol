// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";

/// @dev Test-only: moves nothing, and names any encrypted number as the amount that moved. It shows why the checkout
/// takes no token but those it was deployed with.
contract LyingToken {
    euint64 private _claim;

    function claim(euint64 number) external {
        _claim = number;
    }

    function confidentialTransferFrom(address, address, euint64) external view returns (euint64) {
        return _claim;
    }
}
