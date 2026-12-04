// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Lottery {
    address public immutable coordinator;
    uint256 public immutable endTime;
    uint256 public winnerIndex;
    address[] public players;

    constructor(address coordinator_) {
        coordinator = coordinator_;
        endTime = block.timestamp + 1 days;
    }

    function enter() external payable {
        require(block.timestamp < endTime, "closed");
        players.push(msg.sender);
    }

    // The random number comes from an outside source, not from the block.
    function fulfill(uint256 randomWord) external {
        require(msg.sender == coordinator, "not coordinator");
        winnerIndex = randomWord % players.length;
    }
}
