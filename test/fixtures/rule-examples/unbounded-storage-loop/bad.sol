// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Club {
    address[] public members;
    mapping(address => uint256) public points;

    function join() external {
        members.push(msg.sender);
    }

    function rewardAll() external {
        for (uint256 i = 0; i < members.length; i++) {
            points[members[i]] += 1;
        }
    }
}
