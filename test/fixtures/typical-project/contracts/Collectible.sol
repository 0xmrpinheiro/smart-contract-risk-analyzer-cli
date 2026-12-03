// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {AccessControl} from "./Access.sol";

contract Collectible is AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    mapping(uint256 => address) private _owners;
    mapping(address => uint256) private _balances;
    mapping(uint256 => address) private _tokenApprovals;
    mapping(address => mapping(address => bool)) private _operatorApprovals;

    constructor() {
        _grantRole(bytes32(0), msg.sender);
    }

    function approve(address to, uint256 tokenId) public {
        address owner = _owners[tokenId];
        require(msg.sender == owner || _operatorApprovals[owner][msg.sender], "not allowed");
        _tokenApprovals[tokenId] = to;
    }

    function setApprovalForAll(address operator, bool approved) public {
        _operatorApprovals[msg.sender][operator] = approved;
    }

    function transferFrom(address from, address to, uint256 tokenId) public {
        address previousOwner = _update(to, tokenId, msg.sender);
        require(previousOwner == from, "wrong owner");
    }

    function safeMint(address to, uint256 tokenId) external onlyRole(MINTER_ROLE) {
        _update(to, tokenId, address(0));
    }

    function _isAuthorized(address owner, address spender, uint256 tokenId) internal view returns (bool) {
        return owner == spender || _operatorApprovals[owner][spender] || _tokenApprovals[tokenId] == spender;
    }

    function _checkAuthorized(address owner, address spender, uint256 tokenId) internal view {
        if (!_isAuthorized(owner, spender, tokenId)) {
            revert("not authorized");
        }
    }

    function _update(address to, uint256 tokenId, address auth) internal returns (address) {
        address from = _owners[tokenId];
        if (auth != address(0)) {
            _checkAuthorized(from, auth, tokenId);
        }
        if (from != address(0)) {
            delete _tokenApprovals[tokenId];
            _balances[from] -= 1;
        }
        if (to != address(0)) {
            _balances[to] += 1;
        }
        _owners[tokenId] = to;
        return from;
    }
}
