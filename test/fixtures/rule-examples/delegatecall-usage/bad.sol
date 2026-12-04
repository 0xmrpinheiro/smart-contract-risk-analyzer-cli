// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

contract Runner {
    function run(address target, bytes calldata data) external {
        (bool ok, ) = target.delegatecall(data);
        require(ok, "call failed");
    }
}
