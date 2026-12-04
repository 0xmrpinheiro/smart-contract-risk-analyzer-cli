// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

abstract contract Ownable {
    address private _owner;

    error OwnableUnauthorizedAccount(address account);

    constructor(address initialOwner) {
        _transferOwnership(initialOwner);
    }

    modifier onlyOwner() {
        _checkOwner();
        _;
    }

    function _msgSender() internal view virtual returns (address) {
        return msg.sender;
    }

    function owner() public view virtual returns (address) {
        return _owner;
    }

    function _checkOwner() internal view virtual {
        if (owner() != _msgSender()) {
            revert OwnableUnauthorizedAccount(_msgSender());
        }
    }

    function transferOwnership(address newOwner) public virtual onlyOwner {
        _transferOwnership(newOwner);
    }

    function _transferOwnership(address newOwner) internal virtual {
        _owner = newOwner;
    }
}

abstract contract AccessControl {
    mapping(bytes32 => mapping(address => bool)) private _roles;

    modifier onlyRole(bytes32 role) {
        _checkRole(role, msg.sender);
        _;
    }

    function hasRole(bytes32 role, address account) public view returns (bool) {
        return _roles[role][account];
    }

    function _checkRole(bytes32 role, address account) internal view {
        if (!hasRole(role, account)) {
            revert("missing role");
        }
    }

    function grantRole(bytes32 role, address account) public onlyRole(bytes32(0)) {
        _grantRole(role, account);
    }

    function renounceRole(bytes32 role, address callerConfirmation) public {
        require(callerConfirmation == msg.sender, "bad confirmation");
        _roles[role][callerConfirmation] = false;
    }

    function _grantRole(bytes32 role, address account) internal {
        _roles[role][account] = true;
    }
}
