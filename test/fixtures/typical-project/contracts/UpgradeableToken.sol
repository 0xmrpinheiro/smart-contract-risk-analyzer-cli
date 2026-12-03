// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Ownable} from "./Access.sol";

abstract contract Upgradeable {
    bytes32 private constant SLOT = keccak256("implementation");
    address private implementation;
    bool private initialized;

    modifier initializer() {
        require(!initialized, "initialized");
        initialized = true;
        _;
    }

    function upgradeToAndCall(address newImplementation, bytes memory data) public payable {
        _authorizeUpgrade(newImplementation);
        implementation = newImplementation;
        if (data.length > 0) {
            (bool ok, ) = address(this).call(data);
            require(ok, "call failed");
        }
    }

    function _authorizeUpgrade(address newImplementation) internal virtual;
}

contract UpgradeableToken is Upgradeable, Ownable {
    string private _name;

    constructor() Ownable(msg.sender) {}

    function initialize(string memory name_, address owner_) external initializer {
        _name = name_;
        _transferOwnership(owner_);
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyOwner {}
}
