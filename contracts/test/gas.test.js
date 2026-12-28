const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

// VRF callbacks run under a fixed gas limit. Make sure a worst-case-ish appeal draw
// with a large pool fits comfortably under the 1,000,000 default.
describe("VRF callback gas", () => {
  it("appeal draw over a 60-reviewer pool fits under the callback limit with margin", async () => {
    const signers = await ethers.getSigners();
    const [owner, treasury, buyer, seller] = signers;
    const USDC = await ethers.deployContract("MockUSDC");
    const CRY = await ethers.deployContract("CryToken", [owner.address, ethers.parseEther("10000000")]);
    const vrf = await ethers.deployContract("VRFMock");
    const escrow = await ethers.deployContract("CryEscrow", [USDC.target, CRY.target, treasury.address, vrf.target, ethers.ZeroHash, 1]);
    const stake = ethers.parseEther("5000");
    const reviewers = [];
    for (let i = 0; i < 60; i++) {
      const w = ethers.Wallet.createRandom().connect(ethers.provider);
      await owner.sendTransaction({ to: w.address, value: ethers.parseEther("1") });
      await CRY.transfer(w.address, stake);
      await CRY.connect(w).approve(escrow.target, stake);
      await escrow.connect(w).stake(stake);
      await escrow.connect(w).joinReviewers();
      reviewers.push(w);
    }
    await USDC.mint(buyer.address, 10_000e6);
    await USDC.mint(seller.address, 10_000e6);
    await USDC.connect(buyer).approve(escrow.target, ethers.MaxUint256);
    await USDC.connect(seller).approve(escrow.target, ethers.MaxUint256);
    const termsJson = "{}";
    const terms = ethers.keccak256(ethers.toUtf8Bytes(termsJson));
    await escrow.connect(buyer).createDeal(seller.address, 500e6, 0, (await time.latest()) + 86400 * 7, 86400 * 3, termsJson);
    await escrow.connect(seller).accept(1, terms);
    await escrow.connect(seller).deliver(1, "x");
    await escrow.connect(buyer).openDispute(1, "");
    let tx = await vrf.fulfill(await vrf.lastRequestId(), 1);
    const first = (await tx.wait()).gasUsed;
    await time.increase(4 * 86400);
    await escrow.tally(1); // nobody voted -> split, appealable
    await escrow.connect(seller).appeal(1, "");
    tx = await vrf.fulfill(await vrf.lastRequestId(), 2);
    const appeal = (await tx.wait()).gasUsed;
    console.log(`      first draw: ${first} gas, appeal draw: ${appeal} gas`);
    const [jurors] = await escrow.getRound(1, 2);
    expect(jurors.length).to.equal(5);
    expect(appeal).to.be.lessThan(700_000n); // default vrfCallbackGas is 1,000,000
  });
});
