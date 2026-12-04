// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Shop {
    address public immutable owner;
    bool public closed;

    constructor() {
        owner = msg.sender;
    }

    function close() external {
        require(msg.sender == owner, "not owner");
        closed = true;
    }
}
