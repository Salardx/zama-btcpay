// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @dev Test-only confidential token with an open mint. Never deployed outside the tests.
contract TestConfidentialToken is ZamaMultiChainConfig, ERC7984 {
    constructor() ERC7984("Test USD", "tUSD", "") {}

    /// @dev The minted amount is public here, which is fine for a test token.
    function mint(address to, uint64 amount) external {
        _mint(to, FHE.asEuint64(amount));
    }
}
