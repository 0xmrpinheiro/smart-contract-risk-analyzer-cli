// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Lottery {
    address[] public players;

    function enter() external payable {
        players.push(msg.sender);
    }

    function winner() external view returns (address) {
        uint256 index = uint256(keccak256(abi.encodePacked(block.timestamp))) % players.length;
        return players[index];
    }
}
