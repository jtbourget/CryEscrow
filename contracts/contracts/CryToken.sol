// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title CRY — utility token for Cry Escrow (seller bonds, reviewer stakes, fee discounts).
/// @notice Payments never move in CRY; deals settle in USDC.
contract CryToken is ERC20 {
    constructor(address treasury, uint256 supply) ERC20("Cry Escrow", "CRY") {
        _mint(treasury, supply);
    }
}
