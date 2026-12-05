// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Wallet {
    address public immutable owner;

    constructor() {
        owner = msg.sender;
    }

    function withdraw() external {
        require(msg.sender == owner, "not owner");
        payable(owner).transfer(address(this).balance);
    }
}
