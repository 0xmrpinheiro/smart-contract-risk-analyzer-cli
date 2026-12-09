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
        fee = newFee;
    }

    // Paying the fee does not buy the whole balance.
    function buyOut() external payable {
        require(msg.value >= fee, "fee");
        payable(msg.sender).transfer(address(this).balance);
    }

    function buy() external payable {
        require(msg.value == fee, "fee");
        collected += msg.value;
    }

    // Anyone can pay the collected fees to the owner again and again.
    function withdrawFees() external {
        payable(owner).transfer(collected);
    }
}
