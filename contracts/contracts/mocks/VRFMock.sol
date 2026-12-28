// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VRFV2PlusClient} from "@chainlink/contracts/src/v0.8/vrf/libraries/VRFV2PlusClient.sol";

interface IRawFulfill {
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external;
}

/// @dev Minimal stand-in for the VRF v2.5 coordinator (tests / local only).
///      Records requests; `fulfill` delivers a word to the consumer the same way the real
///      coordinator does (via rawFulfillRandomWords), honouring the callback gas limit.
contract VRFMock {
    struct Req {
        address consumer;
        uint32 gas;
    }

    uint256 public lastRequestId;
    mapping(uint256 => Req) public requests;

    event Requested(uint256 indexed requestId, address consumer);

    function requestRandomWords(VRFV2PlusClient.RandomWordsRequest calldata req) external returns (uint256 id) {
        id = ++lastRequestId;
        requests[id] = Req(msg.sender, req.callbackGasLimit);
        emit Requested(id, msg.sender);
    }

    /// @return success false if the consumer's callback reverted / ran out of gas (as on the real coordinator)
    function fulfill(uint256 id, uint256 word) external returns (bool success) {
        Req memory r = requests[id];
        require(r.consumer != address(0), "no request");
        delete requests[id];
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        (success, ) = r.consumer.call{gas: r.gas}(abi.encodeCall(IRawFulfill.rawFulfillRandomWords, (id, words)));
    }
}
