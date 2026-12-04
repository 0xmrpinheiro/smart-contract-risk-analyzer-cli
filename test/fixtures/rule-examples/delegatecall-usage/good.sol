// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

interface ITask {
    function run(bytes calldata data) external;
}

contract Runner {
    ITask public immutable task;

    constructor(ITask task_) {
        task = task_;
    }

    function run(bytes calldata data) external {
        task.run(data);
    }
}
