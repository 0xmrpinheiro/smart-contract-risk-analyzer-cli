// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Ownable} from "./Access.sol";

contract Token is Ownable {
    mapping(address => uint256) private _balances;
    mapping(address => mapping(address => uint256)) private _allowances;
    uint256 private _totalSupply;
    bool private _paused;

    constructor() Ownable(msg.sender) {}

    modifier whenNotPaused() {
        require(!_paused, "paused");
        _;
    }

    function transfer(address to, uint256 value) public whenNotPaused returns (bool) {
        address from = _msgSender();
        _transfer(from, to, value);
        return true;
    }

    function approve(address spender, uint256 value) public returns (bool) {
        _approve(_msgSender(), spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) public returns (bool) {
        address spender = _msgSender();
        _spendAllowance(from, spender, value);
        _transfer(from, to, value);
        return true;
    }

    function mint(address to, uint256 value) external onlyOwner {
        _update(address(0), to, value);
    }

    function burn(uint256 value) external {
        _update(_msgSender(), address(0), value);
    }

    function burnFrom(address account, uint256 value) external {
        _spendAllowance(account, _msgSender(), value);
        _update(account, address(0), value);
    }

    function pause() external onlyOwner {
        _paused = true;
    }

    function permit(address owner_, address spender, uint256 value, uint8 v, bytes32 r, bytes32 s) external {
        require(ecrecover(keccak256(abi.encode(owner_, spender, value)), v, r, s) == owner_, "signature");
        _approve(owner_, spender, value);
    }

    function _transfer(address from, address to, uint256 value) internal {
        require(from != address(0) && to != address(0), "zero");
        _update(from, to, value);
    }

    function _update(address from, address to, uint256 value) internal {
        if (from == address(0)) {
            _totalSupply += value;
        } else {
            uint256 fromBalance = _balances[from];
            require(fromBalance >= value, "balance");
            unchecked {
                _balances[from] = fromBalance - value;
            }
        }
        if (to == address(0)) {
            _totalSupply -= value;
        } else {
            _balances[to] += value;
        }
    }

    function _approve(address owner_, address spender, uint256 value) internal {
        _allowances[owner_][spender] = value;
    }

    function _spendAllowance(address owner_, address spender, uint256 value) internal {
        uint256 current = _allowances[owner_][spender];
        if (current < type(uint256).max) {
            require(current >= value, "allowance");
            _approve(owner_, spender, current - value);
        }
    }
}
