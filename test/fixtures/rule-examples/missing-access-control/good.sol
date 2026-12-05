// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Market {
    address public owner;
    uint256 public fee;

    constructor() {
        owner = msg.sender;
    }

    function setFee(uint256 newFee) external {
        require(msg.sender == owner, "not owner");
        fee = newFee;
    }
}
