// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract Vault {
    IERC20 public immutable asset;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(IERC20 asset_) {
        asset = asset_;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = assets;
        require(asset.transferFrom(msg.sender, address(this), assets), "transfer");
        _mint(receiver, shares);
    }

    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets) {
        if (msg.sender != owner) {
            uint256 allowed = allowance[owner][msg.sender];
            if (allowed != type(uint256).max) {
                allowance[owner][msg.sender] = allowed - shares;
            }
        }
        assets = shares;
        _burn(owner, shares);
        require(asset.transfer(receiver, assets), "transfer");
    }

    function _mint(address to, uint256 shares) internal {
        totalSupply += shares;
        balanceOf[to] += shares;
    }

    function _burn(address from, uint256 shares) internal {
        balanceOf[from] -= shares;
        totalSupply -= shares;
    }
}

contract Staking {
    IERC20 public immutable token;
    uint256 public totalStaked;
    uint256 public rewardPerToken;
    uint256 public lastUpdate;
    mapping(address => uint256) public staked;
    mapping(address => uint256) public rewards;

    constructor(IERC20 token_) {
        token = token_;
    }

    modifier updateReward(address account) {
        rewardPerToken += block.timestamp - lastUpdate;
        lastUpdate = block.timestamp;
        if (account != address(0)) {
            rewards[account] += staked[account] * rewardPerToken;
        }
        _;
    }

    function stake(uint256 amount) external updateReward(msg.sender) {
        totalStaked += amount;
        staked[msg.sender] += amount;
        require(token.transferFrom(msg.sender, address(this), amount), "transfer");
    }

    function unstake(uint256 amount) external updateReward(msg.sender) {
        totalStaked -= amount;
        staked[msg.sender] -= amount;
        require(token.transfer(msg.sender, amount), "transfer");
    }

    function getReward() external updateReward(msg.sender) {
        uint256 reward = rewards[msg.sender];
        if (reward > 0) {
            rewards[msg.sender] = 0;
            require(token.transfer(msg.sender, reward), "transfer");
        }
    }

    function exit() external updateReward(msg.sender) {
        uint256 amount = staked[msg.sender];
        staked[msg.sender] = 0;
        totalStaked -= amount;
        (bool ok, ) = msg.sender.call{value: 0}("");
        require(ok, "call failed");
    }
}
