// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Club {
    address[] public members;
    mapping(address => uint256) public points;

    function join() external {
        members.push(msg.sender);
    }

    function rewardSome(uint256 start) external {
        for (uint256 i = start; i < members.length && i < start + 50; i++) {
            points[members[i]] += 1;
        }
    }
}
