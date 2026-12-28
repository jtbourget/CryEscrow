const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const usd = (n) => ethers.parseUnits(String(n), 6);
const cry = (n) => ethers.parseEther(String(n));
const DAY = 24 * 60 * 60;
const S = { None: 0, Open: 1, Active: 2, Delivered: 3, Disputed: 4, Released: 5, Refunded: 6, Split: 7, Cancelled: 8 };
const R = { None: 0, Seller: 1, Buyer: 2, Split: 3 };
const TERMS_JSON = '{"post":"thread"}';
const TERMS = ethers.keccak256(ethers.toUtf8Bytes(TERMS_JSON));
const coder = ethers.AbiCoder.defaultAbiCoder();

async function deployWith(usdcName, reviewerCount = 10) {
  const [owner, treasury, buyer, seller, stranger, ...rest] = await ethers.getSigners();
  const reviewers = rest.slice(0, reviewerCount);
  const USDC = await ethers.deployContract(usdcName);
  const CRY = await ethers.deployContract("CryToken", [owner.address, cry(10_000_000)]);
  const vrf = await ethers.deployContract("VRFMock");
  const escrow = await ethers.deployContract("CryEscrow", [USDC.target, CRY.target, treasury.address, vrf.target, ethers.ZeroHash, 1]);

  for (const u of [buyer, seller, stranger, ...rest]) {
    await USDC.mint(u.address, usd(10_000));
    await CRY.transfer(u.address, cry(20_000));
    await USDC.connect(u).approve(escrow.target, ethers.MaxUint256);
    await CRY.connect(u).approve(escrow.target, ethers.MaxUint256);
  }
  for (const r of reviewers) {
    await escrow.connect(r).stake(cry(5_000));
    await escrow.connect(r).joinReviewers();
  }
  return { owner, treasury, buyer, seller, stranger, reviewers, spare: rest.slice(reviewerCount), USDC, CRY, vrf, escrow };
}
const deploy = () => deployWith("MockUSDC");
const deployBlacklist = () => deployWith("BlacklistUSDC");
const deploySmallPool = () => deployWith("MockUSDC", 4);

async function newDeal(ctx, { amount = usd(500), bond = cry(100), days = 7, review = 3 * DAY, seller } = {}) {
  const deadline = (await time.latest()) + days * DAY;
  await ctx.escrow.connect(ctx.buyer).createDeal(seller ?? ctx.seller.address, amount, bond, deadline, review, TERMS_JSON);
  return await ctx.escrow.dealCount();
}

async function delivered(ctx, opts) {
  const id = await newDeal(ctx, opts);
  await ctx.escrow.connect(ctx.seller).accept(id, TERMS);
  await ctx.escrow.connect(ctx.seller).deliver(id, "https://x.com/creator/status/1");
  return id;
}

let wordCounter = 1n;
async function fulfillLast(ctx, word) {
  const id = await ctx.vrf.lastRequestId();
  await ctx.vrf.fulfill(id, word ?? ethers.toBigInt(ethers.keccak256(coder.encode(["uint256"], [wordCounter++]))));
  return id;
}

async function jurorsOf(ctx, id, round) {
  const [addrs] = await ctx.escrow.getRound(id, round);
  const all = [...ctx.reviewers, ...ctx.spare];
  return addrs.map((a) => all.find((r) => r.address === a));
}

const salt = (j) => ethers.keccak256(ethers.toUtf8Bytes("salt-" + j.address));
async function commit(ctx, id, round, juror, ruling) {
  const h = ethers.keccak256(coder.encode(["uint256", "uint8", "address", "uint8", "bytes32"], [id, round, juror.address, ruling, salt(juror)]));
  await ctx.escrow.connect(juror).commitVote(id, h);
}
const reveal = (ctx, id, juror, ruling) => ctx.escrow.connect(juror).revealVote(id, ruling, salt(juror));

/** Full vote: everyone commits, then everyone reveals. `rulings[i]` null = juror stays silent. */
async function vote(ctx, id, round, rulings) {
  const jurors = await jurorsOf(ctx, id, round);
  for (let i = 0; i < jurors.length; i++) if (rulings[i]) await commit(ctx, id, round, jurors[i], rulings[i]);
  if (rulings.some((r) => !r)) await time.increase(2 * DAY); // wait out the commit phase
  for (let i = 0; i < jurors.length; i++) if (rulings[i]) await reveal(ctx, id, jurors[i], rulings[i]);
  return jurors;
}

async function dispute(ctx, id, by = "buyer") {
  await ctx.escrow.connect(ctx[by]).openDispute(id, "ipfs://reason");
  await fulfillLast(ctx);
}

describe("CryEscrow", () => {
  describe("deal lifecycle", () => {
    it("locks USDC on create and pays seller minus 2% on approve", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      expect(await ctx.USDC.balanceOf(ctx.escrow.target)).to.equal(usd(500));
      await expect(ctx.escrow.connect(ctx.buyer).approve(id)).to.changeTokenBalances(ctx.USDC, [ctx.seller, ctx.escrow], [usd(490), -usd(490)]);
      expect((await ctx.escrow.deals(id)).status).to.equal(S.Released);
      expect(await ctx.escrow.protocolUsdc()).to.equal(usd(10));
      expect(await ctx.CRY.balanceOf(ctx.seller.address)).to.equal(cry(20_000));
    });

    it("snapshots the fee at accept so later changes don't touch live deals", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await ctx.escrow.setFees(500, 100, usd(25), usd(50));
      await expect(ctx.escrow.connect(ctx.buyer).approve(id)).to.changeTokenBalance(ctx.USDC, ctx.seller, usd(490));
    });

    it("charges stakers 1%", async () => {
      const ctx = await loadFixture(deploy);
      await ctx.escrow.connect(ctx.seller).stake(cry(1_000));
      const id = await delivered(ctx);
      await expect(ctx.escrow.connect(ctx.buyer).approve(id)).to.changeTokenBalance(ctx.USDC, ctx.seller, usd(495));
    });

    it("rejects accept with terms the seller didn't see", async () => {
      const ctx = await loadFixture(deploy);
      const id = await newDeal(ctx);
      await expect(ctx.escrow.connect(ctx.seller).accept(id, ethers.ZeroHash)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
    });

    it("enforces deal size limits and sane params", async () => {
      const ctx = await loadFixture(deploy);
      const now = await time.latest();
      const c = ctx.escrow.connect(ctx.buyer);
      await expect(c.createDeal(ctx.seller.address, usd(5), 0, now + DAY, DAY, TERMS_JSON)).to.be.revertedWithCustomError(ctx.escrow, "AmountOutOfRange");
      await expect(c.createDeal(ctx.seller.address, usd(5001), 0, now + DAY, DAY, TERMS_JSON)).to.be.revertedWithCustomError(ctx.escrow, "AmountOutOfRange");
      await expect(c.createDeal(ctx.buyer.address, usd(50), 0, now + DAY, DAY, TERMS_JSON)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
      await expect(c.createDeal(ctx.seller.address, usd(50), 0, now - 1, DAY, TERMS_JSON)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
      await expect(c.createDeal(ctx.seller.address, usd(50), 0, now + DAY, 60, TERMS_JSON)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
    });

    it("stores terms on-chain and indexes deals and jury cases per user", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      expect((await ctx.escrow.deals(id)).terms).to.equal(TERMS_JSON);
      expect(await ctx.escrow.dealsOf(ctx.buyer.address)).to.deep.equal([id]);
      expect(await ctx.escrow.dealsOf(ctx.seller.address)).to.deep.equal([id]);
      await dispute(ctx, id);
      const [a] = await jurorsOf(ctx, id, 1);
      expect(await ctx.escrow.casesOf(a.address)).to.deep.equal([id]);
      const open = await newDeal(ctx, { seller: ethers.ZeroAddress });
      await ctx.escrow.connect(ctx.stranger).accept(open, TERMS);
      expect(await ctx.escrow.dealsOf(ctx.stranger.address)).to.deep.equal([open]);
    });

    it("open links can be accepted by anyone but the buyer", async () => {
      const ctx = await loadFixture(deploy);
      const id = await newDeal(ctx, { seller: ethers.ZeroAddress });
      await expect(ctx.escrow.connect(ctx.buyer).accept(id, TERMS)).to.be.revertedWithCustomError(ctx.escrow, "NotAllowed");
      await ctx.escrow.connect(ctx.stranger).accept(id, TERMS);
      expect((await ctx.escrow.deals(id)).seller).to.equal(ctx.stranger.address);
    });

    it("buyer can cancel before acceptance, not after", async () => {
      const ctx = await loadFixture(deploy);
      const id = await newDeal(ctx);
      await expect(ctx.escrow.connect(ctx.buyer).cancel(id)).to.changeTokenBalance(ctx.USDC, ctx.buyer, usd(500));
      const id2 = await newDeal(ctx);
      await ctx.escrow.connect(ctx.seller).accept(id2, TERMS);
      await expect(ctx.escrow.connect(ctx.buyer).cancel(id2)).to.be.revertedWithCustomError(ctx.escrow, "BadState");
    });

    it("auto-releases to seller when the buyer disappears", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await expect(ctx.escrow.connect(ctx.stranger).claimAfterReview(id)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(3 * DAY);
      await expect(ctx.escrow.connect(ctx.stranger).claimAfterReview(id)).to.changeTokenBalance(ctx.USDC, ctx.seller, usd(490));
    });

    it("refunds buyer and slashes half the bond when the seller ghosts", async () => {
      const ctx = await loadFixture(deploy);
      const id = await newDeal(ctx);
      await ctx.escrow.connect(ctx.seller).accept(id, TERMS);
      await expect(ctx.escrow.connect(ctx.buyer).refundGhosted(id)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(8 * DAY);
      await expect(ctx.escrow.connect(ctx.buyer).refundGhosted(id)).to.changeTokenBalances(ctx.CRY, [ctx.buyer, ctx.seller], [cry(50), cry(50)]);
      expect(await ctx.USDC.balanceOf(ctx.buyer.address)).to.equal(usd(10_000));
    });

    it("seller cannot deliver after the deadline", async () => {
      const ctx = await loadFixture(deploy);
      const id = await newDeal(ctx);
      await ctx.escrow.connect(ctx.seller).accept(id, TERMS);
      await time.increase(8 * DAY);
      await expect(ctx.escrow.connect(ctx.seller).deliver(id, "late")).to.be.revertedWithCustomError(ctx.escrow, "TooLate");
    });
  });

  describe("pause", () => {
    it("blocks new deals and acceptances but never exits", async () => {
      const ctx = await loadFixture(deploy);
      const live = await delivered(ctx);
      const open = await newDeal(ctx);
      await expect(ctx.escrow.connect(ctx.stranger).pause()).to.be.reverted;
      await ctx.escrow.pause();
      await expect(newDeal(ctx)).to.be.revertedWithCustomError(ctx.escrow, "EnforcedPause");
      await expect(ctx.escrow.connect(ctx.seller).accept(open, TERMS)).to.be.revertedWithCustomError(ctx.escrow, "EnforcedPause");
      await ctx.escrow.connect(ctx.buyer).cancel(open);
      await ctx.escrow.connect(ctx.buyer).openDispute(live, "");
    });

    it("guardian can pause but not unpause", async () => {
      const ctx = await loadFixture(deploy);
      await expect(ctx.escrow.connect(ctx.stranger).setGuardian(ctx.stranger.address)).to.be.reverted;
      await ctx.escrow.setGuardian(ctx.stranger.address);
      await ctx.escrow.connect(ctx.stranger).pause();
      await expect(ctx.escrow.connect(ctx.stranger).unpause()).to.be.reverted;
      await ctx.escrow.unpause();
    });
  });

  describe("disputes", () => {
    it("draws 3 jurors via VRF, never the parties", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await ctx.escrow.connect(ctx.buyer).openDispute(id, "ipfs://no-disclosure");
      expect((await jurorsOf(ctx, id, 1)).length).to.equal(0); // nothing until VRF answers
      await fulfillLast(ctx);
      const jurors = await jurorsOf(ctx, id, 1);
      expect(jurors).to.have.length(3);
      expect(new Set(jurors.map((j) => j.address)).size).to.equal(3);
      for (const j of jurors) expect(await ctx.escrow.activeCases(j.address)).to.equal(1);
    });

    it("only the coordinator can deliver randomness", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await ctx.escrow.connect(ctx.buyer).openDispute(id, "");
      await expect(ctx.escrow.connect(ctx.stranger).rawFulfillRandomWords(1, [42])).to.be.revertedWithCustomError(ctx.escrow, "OnlyCoordinatorCanFulfill");
    });

    it("keeps votes sealed: reveal needs the right salt and waits for the commit phase", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await dispute(ctx, id);
      const [a, b] = await jurorsOf(ctx, id, 1);
      await commit(ctx, id, 1, a, R.Buyer);
      await expect(reveal(ctx, id, a, R.Buyer)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(2 * DAY);
      await expect(commit(ctx, id, 1, b, R.Buyer)).to.be.revertedWithCustomError(ctx.escrow, "TooLate");
      await expect(reveal(ctx, id, a, R.Seller)).to.be.revertedWithCustomError(ctx.escrow, "NotAllowed");
      await expect(ctx.escrow.connect(a).revealVote(id, R.Buyer, ethers.ZeroHash)).to.be.revertedWithCustomError(ctx.escrow, "NotAllowed");
      await reveal(ctx, id, a, R.Buyer);
      await expect(ctx.escrow.connect(ctx.stranger).commitVote(id, ethers.id("x"))).to.be.revertedWithCustomError(ctx.escrow, "TooLate");
    });

    it("majority for buyer refunds, pays coherent jurors, slashes the dissenter", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await dispute(ctx, id);
      const [a, , c] = await vote(ctx, id, 1, [R.Buyer, R.Buyer, R.Seller]);
      await ctx.escrow.tally(id);
      expect(await ctx.escrow.staked(c.address)).to.equal(cry(4_500));
      expect(await ctx.escrow.staked(a.address)).to.equal(cry(5_250));
      expect(await ctx.escrow.usdcOwed(a.address)).to.equal(usd(12.5));
      expect(await ctx.escrow.reviewerCount()).to.equal(9); // c fell below min stake

      await expect(ctx.escrow.finalize(id)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(2 * DAY);
      await expect(ctx.escrow.finalize(id)).to.changeTokenBalance(ctx.USDC, ctx.buyer, usd(500));
      expect((await ctx.escrow.deals(id)).status).to.equal(S.Refunded);
      await expect(ctx.escrow.connect(a).withdraw()).to.changeTokenBalance(ctx.USDC, a, usd(12.5));
    });

    it("silent jurors are slashed and a 1-1 tie splits the payment", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await dispute(ctx, id, "seller");
      const [, , c] = await vote(ctx, id, 1, [R.Seller, R.Buyer, null]);
      await expect(ctx.escrow.tally(id)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(1 * DAY);
      await ctx.escrow.tally(id);
      expect(await ctx.escrow.staked(c.address)).to.equal(cry(4_500));
      await time.increase(2 * DAY);
      await expect(ctx.escrow.finalize(id)).to.changeTokenBalances(ctx.USDC, [ctx.buyer, ctx.seller], [usd(250), usd(245)]);
    });

    it("loser can appeal once to 5 fresh jurors whose ruling is final", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await dispute(ctx, id);
      const first = await vote(ctx, id, 1, [R.Buyer, R.Buyer, R.Buyer]);
      await ctx.escrow.tally(id);

      await expect(ctx.escrow.connect(ctx.buyer).appeal(id, "")).to.be.revertedWithCustomError(ctx.escrow, "NotAllowed");
      await ctx.escrow.connect(ctx.seller).appeal(id, "ipfs://appeal");
      await fulfillLast(ctx);
      const second = await jurorsOf(ctx, id, 2);
      expect(second).to.have.length(5);
      for (const j of second) expect(first.map((f) => f.address)).to.not.include(j.address);

      await vote(ctx, id, 2, [R.Seller, R.Seller, R.Seller, R.Seller, R.Seller]);
      await expect(ctx.escrow.tally(id)).to.changeTokenBalance(ctx.USDC, ctx.seller, usd(490));
      expect((await ctx.escrow.deals(id)).status).to.equal(S.Released);
      expect(await ctx.escrow.usdcOwed(second[0].address)).to.equal(usd(10));
      await expect(ctx.escrow.connect(ctx.seller).appeal(id, "")).to.be.revertedWithCustomError(ctx.escrow, "BadState");
    });

    it("cannot dispute after the review window", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await time.increase(3 * DAY);
      await expect(ctx.escrow.connect(ctx.buyer).openDispute(id, "")).to.be.revertedWithCustomError(ctx.escrow, "TooLate");
    });
  });

  describe("liveness fallbacks", () => {
    it("a too-small pool fails the draw, a redraw succeeds once reviewers join", async () => {
      const ctx = await loadFixture(deploySmallPool); // 4 reviewers, need 3 non-party
      // shrink the pool to 2
      await ctx.escrow.connect(ctx.reviewers[0]).leaveReviewers();
      await ctx.escrow.connect(ctx.reviewers[1]).leaveReviewers();
      const id = await delivered(ctx);
      await ctx.escrow.connect(ctx.buyer).openDispute(id, "");
      await expect(ctx.vrf.fulfill(await ctx.vrf.lastRequestId(), 5)).to.emit(ctx.escrow, "DrawFailed");
      await expect(ctx.escrow.requestRedraw(id)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");

      const fresh = ctx.spare[0];
      await ctx.escrow.connect(fresh).stake(cry(5_000));
      await ctx.escrow.connect(fresh).joinReviewers();
      await time.increase(3600);
      await ctx.escrow.requestRedraw(id);
      await fulfillLast(ctx);
      expect(await jurorsOf(ctx, id, 1)).to.have.length(3);
    });

    it("ignores stale VRF callbacks after a redraw", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await ctx.escrow.connect(ctx.buyer).openDispute(id, "");
      const oldReq = await ctx.vrf.lastRequestId();
      await time.increase(3600);
      await ctx.escrow.requestRedraw(id);
      await ctx.vrf.fulfill(oldReq, 123);
      expect(await jurorsOf(ctx, id, 1)).to.have.length(0);
      await fulfillLast(ctx);
      expect(await jurorsOf(ctx, id, 1)).to.have.length(3);
    });

    it("if VRF never answers, the dispute resolves 50/50 and the fee is refunded", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await ctx.escrow.connect(ctx.buyer).openDispute(id, "");
      await expect(ctx.escrow.resolveStalled(id)).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(7 * DAY);
      await expect(ctx.escrow.resolveStalled(id)).to.changeTokenBalances(ctx.USDC, [ctx.buyer, ctx.seller], [usd(275), usd(245)]);
      expect((await ctx.escrow.deals(id)).status).to.equal(S.Split);
    });

    it("a stalled appeal leaves the first ruling standing", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await dispute(ctx, id);
      await vote(ctx, id, 1, [R.Buyer, R.Buyer, R.Buyer]);
      await ctx.escrow.tally(id);
      await ctx.escrow.connect(ctx.seller).appeal(id, "");
      await time.increase(7 * DAY);
      await expect(ctx.escrow.resolveStalled(id)).to.changeTokenBalances(ctx.USDC, [ctx.buyer, ctx.seller], [usd(500), usd(50)]);
    });
  });

  describe("blacklisted recipients (USDC-style)", () => {
    it("a blacklisted seller can't block the buyer's refund; their share is credited", async () => {
      const ctx = await loadFixture(deployBlacklist);
      const id = await delivered(ctx);
      await dispute(ctx, id);
      await vote(ctx, id, 1, [R.Seller, R.Seller, R.Seller]);
      await ctx.escrow.tally(id);
      await ctx.USDC.setBlacklisted(ctx.seller.address, true);
      await time.increase(2 * DAY);
      await ctx.escrow.finalize(id);
      expect(await ctx.escrow.usdcOwed(ctx.seller.address)).to.equal(usd(490));
      await expect(ctx.escrow.connect(ctx.seller).withdraw()).to.be.reverted; // still blacklisted
      await ctx.USDC.setBlacklisted(ctx.seller.address, false);
      await expect(ctx.escrow.connect(ctx.seller).withdraw()).to.changeTokenBalance(ctx.USDC, ctx.seller, usd(490));
    });
  });

  describe("staking", () => {
    it("fresh stake is locked, so it can't be flash-staked", async () => {
      const ctx = await loadFixture(deploy);
      await ctx.escrow.connect(ctx.stranger).stake(cry(1_000));
      await expect(ctx.escrow.connect(ctx.stranger).unstake(cry(1_000))).to.be.revertedWithCustomError(ctx.escrow, "TooEarly");
      await time.increase(7 * DAY);
      await expect(ctx.escrow.connect(ctx.stranger).unstake(cry(1_000))).to.changeTokenBalance(ctx.CRY, ctx.stranger, cry(1_000));
    });

    it("jurors cannot unstake mid-case", async () => {
      const ctx = await loadFixture(deploy);
      const id = await delivered(ctx);
      await dispute(ctx, id);
      const [a] = await jurorsOf(ctx, id, 1);
      await ctx.escrow.connect(a).leaveReviewers();
      await time.increase(8 * DAY);
      await expect(ctx.escrow.connect(a).unstake(cry(1))).to.be.revertedWithCustomError(ctx.escrow, "NotAllowed");
    });
  });

  describe("admin can't touch user funds", () => {
    it("rescue only returns excess tokens", async () => {
      const ctx = await loadFixture(deploy);
      await delivered(ctx);
      await expect(ctx.escrow.rescue(ctx.USDC.target, ctx.owner.address)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
      await ctx.USDC.mint(ctx.escrow.target, usd(7)); // someone fat-fingers a transfer
      await expect(ctx.escrow.rescue(ctx.USDC.target, ctx.owner.address)).to.changeTokenBalance(ctx.USDC, ctx.owner, usd(7));
      expect(await ctx.USDC.balanceOf(ctx.escrow.target)).to.equal(usd(500));
    });

    it("bounds parameters and requires the owner", async () => {
      const ctx = await loadFixture(deploy);
      await expect(ctx.escrow.setFees(501, 100, 0, 0)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
      await expect(ctx.escrow.connect(ctx.stranger).setFees(100, 50, 0, 0)).to.be.revertedWith("Only callable by owner");
      await expect(ctx.escrow.setPeriods(60, DAY, DAY, DAY, DAY)).to.be.revertedWithCustomError(ctx.escrow, "BadParams");
    });

    it("ownership transfer is two-step", async () => {
      const ctx = await loadFixture(deploy);
      await ctx.escrow.transferOwnership(ctx.stranger.address);
      expect(await ctx.escrow.owner()).to.equal(ctx.owner.address);
      await ctx.escrow.connect(ctx.stranger).acceptOwnership();
      expect(await ctx.escrow.owner()).to.equal(ctx.stranger.address);
    });
  });

  describe("solvency invariant (randomized)", () => {
    it("token balances always cover every liability across random flows", async function () {
      this.timeout(300_000);
      const ctx = await loadFixture(deploy);
      const { escrow, USDC, CRY } = ctx;
      let seed = 1337;
      const rnd = (n) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const pickRuling = () => [R.Seller, R.Buyer, null][rnd(3)];

      async function check(step) {
        const uBal = await USDC.balanceOf(escrow.target);
        const uLia = (await escrow.usdcEscrowed()) + (await escrow.usdcOwedTotal()) + (await escrow.protocolUsdc());
        const cBal = await CRY.balanceOf(escrow.target);
        const cLia = (await escrow.cryBonded()) + (await escrow.cryStakedTotal()) + (await escrow.cryOwedTotal());
        expect(uBal, `usdc @${step}`).to.equal(uLia);
        expect(cBal, `cry @${step}`).to.equal(cLia);
      }

      for (let i = 0; i < 30; i++) {
        await USDC.mint(ctx.buyer.address, usd(5_100));
        await USDC.mint(ctx.seller.address, usd(100));
        const amount = usd(10 + rnd(4990));
        const bond = cry(rnd(3) * 50);
        const id = await newDeal(ctx, { amount, bond });
        const path = rnd(7);
        if (path === 0) await escrow.connect(ctx.buyer).cancel(id);
        else {
          await escrow.connect(ctx.seller).accept(id, TERMS);
          if (path === 1) {
            await time.increase(8 * DAY);
            await escrow.refundGhosted(id);
          } else {
            await escrow.connect(ctx.seller).deliver(id, "https://x");
            if (path === 2) await escrow.connect(ctx.buyer).approve(id);
            else if (path === 3) {
              await time.increase(3 * DAY);
              await escrow.claimAfterReview(id);
            } else if (path === 4) {
              await escrow.connect(ctx.buyer).openDispute(id, "");
              await time.increase(7 * DAY);
              await escrow.resolveStalled(id);
            } else {
              await dispute(ctx, id, rnd(2) ? "buyer" : "seller");
              await vote(ctx, id, 1, [pickRuling(), pickRuling(), pickRuling()]);
              await time.increase(3 * DAY);
              await escrow.tally(id);
              const [, , , , , , , , , ruling] = await escrow.getRound(id, 1);
              if (path === 6 && (await escrow.reviewerCount()) >= 10) {
                const appellant = ruling === BigInt(R.Seller) ? ctx.buyer : ctx.seller;
                await escrow.connect(appellant).appeal(id, "");
                await fulfillLast(ctx);
                await vote(ctx, id, 2, [pickRuling(), pickRuling(), pickRuling(), pickRuling(), pickRuling()]);
                await time.increase(3 * DAY);
                await escrow.tally(id);
              } else {
                await time.increase(2 * DAY);
                await escrow.finalize(id);
              }
            }
          }
        }
        await check(i);
        expect(Number((await escrow.deals(id)).status)).to.be.greaterThan(S.Disputed);
        // keep the pool topped up so appeals stay possible
        for (const r of ctx.reviewers) {
          if (!(await escrow.isReviewer(r.address)) && (await escrow.activeCases(r.address)) === 0n) {
            await escrow.connect(r).stake(cry(1_000));
            if ((await escrow.staked(r.address)) >= cry(5_000)) await escrow.connect(r).joinReviewers();
          }
        }
        await check(`${i}-topup`);
      }
      // drain every pull balance and protocol fees: contract must end holding exactly stakes
      for (const u of [ctx.buyer, ctx.seller, ctx.treasury, ...ctx.reviewers]) {
        if ((await escrow.usdcOwed(u.address)) > 0n || (await escrow.cryOwed(u.address)) > 0n) await escrow.connect(u).withdraw();
      }
      await escrow.sweepProtocolFees();
      expect(await USDC.balanceOf(escrow.target)).to.equal(0n);
      expect(await CRY.balanceOf(escrow.target)).to.equal(await escrow.cryStakedTotal());
    });
  });
});
