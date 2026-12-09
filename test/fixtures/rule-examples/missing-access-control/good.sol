// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Market {
    address public owner;
    uint256 public fee;
    uint256 public collected;

    constructor() {
        owner = msg.sender;
    }

    function setFee(uint256 newFee) external {
        require(msg.sender == owner, "not owner");
        fee = newFee;
    }

    function buy() external payable {
        require(msg.value == fee, "fee");
        collected += msg.value;
    }

    // Anyone can send the fees to the owner, but only the fees that were recorded.
    function withdrawFees() external {
        uint256 amount = collected;
        collected = 0;
        payable(owner).transfer(amount);
    }
}
