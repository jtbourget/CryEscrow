import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  Env, program, BN, USDC, CRY, DAY, HOUR, defaultParams, commitment, RULING,
  CU, recommit, configPda, stakeVaultPda, stakePda, dealPda, vaultPda, bondPda, roundPda,
} from "./helpers.js";

const TERMS = "1 X post about Nova Shoes, live by Friday, #ad disclosure, stays up 30 days.";
const termsHash = (t = TERMS) => [...createHash("sha256").update(t).digest()];
const bn = (x) => new BN(x.toString());
const big = (x) => x.toArrayLike(Buffer, "le", 8).readBigUInt64LE(0);
const SETTLED = ["released", "refunded", "split", "cancelled"];
const statusOf = (d) => Object.keys(d.status)[0];

let env, nonce = 0;

// ---------------------------------------------------------------- instruction wrappers

async function createDeal(buyer, { seller = null, amount = 100, bond = 50, deadlineIn = 3 * DAY, review = 2 * DAY, terms = TERMS } = {}) {
  const n = ++nonce;
  const deal = dealPda(buyer.publicKey, n);
  const ix = await program.methods
    .createDeal(bn(n), seller ? seller.publicKey : PublicKey.default, bn(USDC(amount)), bn(CRY(bond)),
      bn(env.now() + deadlineIn), bn(review), terms)
    .accountsStrict({
      buyer: buyer.publicKey, config: configPda, deal, usdcMint: env.usdcMint, cryMint: env.cryMint,
      vault: vaultPda(deal), bondVault: bondPda(deal), buyerUsdc: buyer.usdc,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    }).instruction();
  env.send(ix, [buyer]);
  return deal;
}

async function accept(seller, deal, { hash = termsHash(), buyerStake = null, sellerStake = null, remaining = [] } = {}) {
  const ix = await program.methods.accept(hash).accountsStrict({
    seller: seller.publicKey, config: configPda, deal, bondVault: bondPda(deal), sellerCry: seller.cry,
    buyerStake, sellerStake, tokenProgram: TOKEN_PROGRAM_ID,
  }).remainingAccounts(remaining.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }))).instruction();
  env.send(ix, [seller]);
}

async function dealAction(name, signer, deal, ...args) {
  const ix = await program.methods[name](...args).accountsStrict({ signer: signer.publicKey, deal }).instruction();
  env.send(ix, [signer]);
}

async function openRound(name, opener, deal, reason = "post was deleted") {
  const d = env.fetch("deal", deal);
  const ix = await program.methods[name](reason).accountsStrict({
    opener: opener.publicKey, config: configPda, deal, round: roundPda(deal, d.round + 1),
    vault: vaultPda(deal), openerUsdc: opener.usdc,
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).instruction();
  env.send(ix, [opener]);
}

async function draw(deal, randomness, payer) {
  const d = env.fetch("deal", deal);
  const ix = await program.methods.drawJurors().accountsStrict({
    config: configPda, deal, round: roundPda(deal, d.round), randomness, pool: env.pool.publicKey,
  }).instruction();
  env.send(ix, [payer]);
}

/** Commit fresh randomness for the current round (keeper by default). Returns its address. */
async function requestDraw(deal, { signer = env.keeper, randomness } = {}) {
  const d = env.fetch("deal", deal);
  const round = env.fetch("round", roundPda(deal, d.round));
  const rand = randomness ?? env.randomness();
  const ix = await program.methods.requestDraw().accountsStrict({
    signer: signer.publicKey, config: configPda, deal, round: roundPda(deal, d.round), randomness: rand,
    previous: round.randomness.equals(PublicKey.default) ? null : round.randomness, pool: env.pool.publicKey,
  }).instruction();
  env.send(ix, [signer]);
  return rand;
}

const jurorMetas = (round) =>
  round.jurors.slice(0, round.jurorCount).map((j) => ({ pubkey: stakePda(j), isSigner: false, isWritable: true }));

async function seat(deal, payer) {
  const d = env.fetch("deal", deal);
  const round = env.fetch("round", roundPda(deal, d.round));
  const ix = await program.methods.seatJurors().accountsStrict({
    config: configPda, deal, round: roundPda(deal, d.round),
  }).remainingAccounts(jurorMetas(round)).instruction();
  env.send(ix, [payer]);
}

async function commit(juror, deal, ruling, salt) {
  const d = env.fetch("deal", deal);
  const c = commitment(deal, d.round, juror.publicKey, ruling, salt);
  const ix = await program.methods.commitVote([...c]).accountsStrict({
    juror: juror.publicKey, deal, round: roundPda(deal, d.round),
  }).instruction();
  env.send(ix, [juror]);
}

async function reveal(juror, deal, ruling, salt) {
  const d = env.fetch("deal", deal);
  const r = ruling === RULING.seller ? { seller: {} } : { buyer: {} };
  const ix = await program.methods.revealVote(r, [...salt]).accountsStrict({
    juror: juror.publicKey, deal, round: roundPda(deal, d.round),
  }).instruction();
  env.send(ix, [juror]);
}

async function tally(deal, payer) {
  const d = env.fetch("deal", deal);
  const round = env.fetch("round", roundPda(deal, d.round));
  const ix = await program.methods.tally().accountsStrict({
    config: configPda, deal, round: roundPda(deal, d.round), pool: env.pool.publicKey,
    cryMint: env.cryMint, stakeVault: stakeVaultPda, tokenProgram: TOKEN_PROGRAM_ID,
  }).remainingAccounts(jurorMetas(round)).instruction();
  env.send(ix, [payer]);
}

async function resolveStalled(deal, payer) {
  const d = env.fetch("deal", deal);
  const ix = await program.methods.resolveStalled().accountsStrict({
    config: configPda, deal, round: roundPda(deal, d.round),
  }).instruction();
  env.send(ix, [payer]);
}

async function claim(party, deal, toUsdc, toCry, payer) {
  const ix = await program.methods.claim({ [party]: {} }).accountsStrict({
    config: configPda, deal, vault: vaultPda(deal), bondVault: bondPda(deal), toUsdc, toCry,
    tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  env.send(ix, [payer]);
}

async function claimJurorFee(deal, n, toUsdc, payer) {
  const ix = await program.methods.claimJurorFee().accountsStrict({
    config: configPda, deal, round: roundPda(deal, n), vault: vaultPda(deal), toUsdc,
    tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  env.send(ix, [payer]);
}

async function closeDeal(deal, payer) {
  const d = env.fetch("deal", deal);
  const ix = await program.methods.closeDeal().accountsStrict({
    buyer: d.buyer, deal, vault: vaultPda(deal), bondVault: bondPda(deal), tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  env.send(ix, [payer]);
}

async function stake(who, amount) {
  const ix = await program.methods.stake(bn(CRY(amount))).accountsStrict({
    owner: who.publicKey, config: configPda, stake: stakePda(who.publicKey), stakeVault: stakeVaultPda,
    ownerCry: who.cry, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).instruction();
  env.send(ix, [who]);
}

async function unstake(who, amount) {
  const ix = await program.methods.unstake(bn(CRY(amount))).accountsStrict({
    owner: who.publicKey, config: configPda, stake: stakePda(who.publicKey), stakeVault: stakeVaultPda,
    ownerCry: who.cry, tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  env.send(ix, [who]);
}

async function poolOp(name, who) {
  const ix = await program.methods[name]().accountsStrict({
    owner: who.publicKey, config: configPda, stake: stakePda(who.publicKey), pool: env.pool.publicKey,
  }).instruction();
  env.send(ix, [who]);
}

async function admin(name, signer, ...args) {
  const ix = await program.methods[name](...args).accountsStrict({ admin: signer.publicKey, config: configPda }).instruction();
  env.send(ix, [signer]);
}

async function pause(signer) {
  const ix = await program.methods.pause().accountsStrict({ signer: signer.publicKey, config: configPda }).instruction();
  env.send(ix, [signer]);
}

const fails = async (p, code) => {
  let err;
  try { await p; } catch (e) { err = e; }
  expect(err, `expected failure ${code}`).toBeDefined();
  if (code) expect(err.logs ?? err.message).toContain(code);
};

// ---------------------------------------------------------------- invariants

/** Vaults hold exactly what the deal still owes anyone. */
function checkSolvency(deal) {
  const d = env.fetch("deal", deal);
  if (!d) return; // closed
  const settled = SETTLED.includes(statusOf(d));
  let openFees = 0n;
  for (let n = 1; n <= d.round; n++) {
    const r = env.fetch("round", roundPda(deal, n));
    if (r && !r.tallied) openFees += big(r.feePool);
  }
  const usdcOwed = (settled ? 0n : big(d.amount))
    + big(d.owedBuyerUsdc) + big(d.owedSellerUsdc)
    + big(d.owedTreasuryUsdc) + big(d.jurorFeesUsdc) + openFees;
  expect(env.balance(vaultPda(deal))).toBe(usdcOwed);
  const cryOwed = (!settled && d.bondLocked ? big(d.bond) : 0n)
    + big(d.owedBuyerCry) + big(d.owedSellerCry);
  expect(env.balance(bondPda(deal))).toBe(cryOwed);
}

function checkStakeVault(stakers) {
  const sum = stakers.reduce((a, s) => {
    const st = env.fetch("stake", stakePda(s.publicKey));
    return a + (st ? big(st.amount) : 0n);
  }, 0n);
  expect(env.balance(stakeVaultPda)).toBe(sum);
}

// ---------------------------------------------------------------- tests

describe("setup and admin", () => {
  beforeEach(() => { env = new Env(); });

  it("only the upgrade authority can initialize", async () => {
    const mallory = env.user();
    await fails(env.initialize(defaultParams(), mallory), "NotAllowed");
    await env.initialize();
    const c = env.fetch("config", configPda);
    expect(c.feeBps).toBe(200);
    expect(c.pool.equals(env.pool.publicKey)).toBe(true);
  });

  it("rejects out-of-bounds params", async () => {
    await env.initialize();
    await fails(admin("setParams", env.admin, { ...defaultParams(), feeBps: 501 }), "BadParams");
    await fails(admin("setParams", env.admin, { ...defaultParams(), commitPeriod: new BN(60) }), "BadParams");
    await fails(admin("setParams", env.admin, { ...defaultParams(), unstakeCooldown: new BN(DAY) }), "BadParams");
    await fails(admin("setParams", env.user(), defaultParams()), "NotAllowed");
    await admin("setParams", env.admin, { ...defaultParams(), feeBps: 300 });
    expect(env.fetch("config", configPda).feeBps).toBe(300);
  });

  it("guardian can pause but not unpause; pause blocks new deals only", async () => {
    await env.initialize();
    const buyer = env.party({ usdc: 1000 });
    const seller = env.party({ cry: 1000 });
    const deal = await createDeal(buyer, { seller });
    await accept(seller, deal);
    await fails(pause(env.user()), "NotAllowed");
    await pause(env.guardian);
    await fails(createDeal(buyer), "Paused");
    await fails(admin("unpause", env.guardian), "NotAllowed");
    // money already in escrow keeps moving
    await dealAction("approve", buyer, deal);
    await admin("unpause", env.admin);
    await createDeal(buyer);
  });

  it("two-step admin handover", async () => {
    await env.initialize();
    const next = env.user();
    await admin("proposeAdmin", env.admin, next.publicKey);
    const stranger = env.user();
    const acc = (k) => program.methods.acceptAdmin().accountsStrict({ newAdmin: k.publicKey, config: configPda }).instruction();
    await fails(acc(stranger).then((ix) => env.send(ix, [stranger])), "NotAllowed");
    env.send(await acc(next), [next]);
    expect(env.fetch("config", configPda).admin.equals(next.publicKey)).toBe(true);
  });
});

describe("deal lifecycle", () => {
  let buyer, seller;
  beforeEach(async () => {
    env = new Env();
    await env.initialize();
    buyer = env.party({ usdc: 10_000 });
    seller = env.party({ cry: 1_000 });
  });

  it("happy path: create, accept, deliver, approve, claim, close", async () => {
    const deal = await createDeal(buyer, { seller, amount: 100, bond: 50 });
    expect(env.balance(vaultPda(deal))).toBe(USDC(100));
    checkSolvency(deal);
    await accept(seller, deal);
    expect(env.balance(bondPda(deal))).toBe(CRY(50));
    await dealAction("deliver", seller, deal, "https://x.com/nova/status/123");
    checkSolvency(deal);
    await fails(dealAction("approve", seller, deal), "NotAllowed");
    await dealAction("approve", buyer, deal);
    checkSolvency(deal);

    const sellerUsdc = env.tokenAccount(env.usdcMint, seller.publicKey);
    await claim("seller", deal, sellerUsdc, seller.cry, env.admin);
    expect(env.balance(sellerUsdc)).toBe(USDC(98));
    expect(env.balance(seller.cry)).toBe(CRY(1000));
    await fails(claim("seller", deal, sellerUsdc, seller.cry, env.admin), "NothingToClaim");
    // treasury fee only to a treasury-owned account
    await fails(claim("treasury", deal, buyer.usdc, null, env.admin), "NotAllowed");
    await fails(closeDeal(deal, env.admin), "BadState");
    const tUsdc = env.tokenAccount(env.usdcMint, env.treasury.publicKey);
    await claim("treasury", deal, tUsdc, null, env.admin);
    expect(env.balance(tUsdc)).toBe(USDC(2));
    checkSolvency(deal);

    await closeDeal(deal, env.admin);
    expect(env.svm.getAccount(deal)).toBeNull();
    expect(env.svm.getAccount(vaultPda(deal))).toBeNull();
  });

  it("silent buyer: anyone releases after the review window", async () => {
    const deal = await createDeal(buyer, { seller, review: 2 * DAY });
    await accept(seller, deal);
    await dealAction("deliver", seller, deal, "https://x.com/nova/status/1");
    const anyone = env.user();
    await fails(dealAction("claimAfterReview", anyone, deal), "TooEarly");
    env.warp(2 * DAY);
    await dealAction("claimAfterReview", anyone, deal);
    expect(statusOf(env.fetch("deal", deal))).toBe("released");
    checkSolvency(deal);
  });

  it("ghosted: buyer refunded plus half the bond after the deadline", async () => {
    const deal = await createDeal(buyer, { seller, amount: 200, bond: 100, deadlineIn: DAY });
    await accept(seller, deal);
    await fails(dealAction("refundGhosted", buyer, deal), "TooEarly");
    env.warp(DAY + 1);
    await fails(dealAction("deliver", seller, deal, "late"), "TooLate");
    await dealAction("refundGhosted", env.user(), deal);
    checkSolvency(deal);
    const before = env.balance(buyer.usdc);
    await claim("buyer", deal, buyer.usdc, buyer.cry, env.admin);
    expect(env.balance(buyer.usdc) - before).toBe(USDC(200));
    expect(env.balance(buyer.cry)).toBe(CRY(50));
    await claim("seller", deal, env.tokenAccount(env.usdcMint, seller.publicKey), seller.cry, env.admin);
    expect(env.balance(seller.cry)).toBe(CRY(950));
  });

  it("open link: first acceptor becomes seller; terms must match", async () => {
    const deal = await createDeal(buyer, { seller: null });
    await fails(accept(seller, deal, { hash: termsHash("different terms") }), "TermsMismatch");
    await fails(accept(buyer, deal), "NotAllowed"); // buyer can't be their own seller
    await accept(seller, deal);
    expect(env.fetch("deal", deal).seller.equals(seller.publicKey)).toBe(true);
    await fails(accept(env.party({ cry: 100 }), deal), "BadState");
  });

  it("cancel before acceptance; nothing after", async () => {
    const deal = await createDeal(buyer, { seller });
    await fails(dealAction("cancel", seller, deal), "NotAllowed");
    await dealAction("cancel", buyer, deal);
    await fails(accept(seller, deal), "BadState");
    await claim("buyer", deal, buyer.usdc, null, env.admin);
    expect(env.balance(buyer.usdc)).toBe(USDC(10_000));
    await closeDeal(deal, env.admin);
  });

  it("deal limits and staker discount", async () => {
    await fails(createDeal(buyer, { amount: 1 }), "AmountOutOfRange");
    await fails(createDeal(buyer, { amount: 60_000 }), "AmountOutOfRange");
    const whale = env.party({ cry: 20_000 });
    await stake(whale, 10_000);
    const deal = await createDeal(buyer, { seller: whale, bond: 0 });
    await accept(whale, deal, { sellerStake: stakePda(whale.publicKey) });
    expect(env.fetch("deal", deal).feeBps).toBe(100);
  });

  it("a payout can't be redirected to someone else's token account", async () => {
    const deal = await createDeal(buyer, { seller });
    await accept(seller, deal);
    await dealAction("approve", buyer, deal);
    const mallory = env.party();
    await fails(claim("seller", deal, mallory.usdc, seller.cry, mallory), "NotAllowed");
  });
});

describe("disputes", () => {
  let buyer, seller, reviewers, byKey;

  async function seedReviewers(n) {
    reviewers = [];
    for (let i = 0; i < n; i++) {
      const r = env.party({ usdc: 0, cry: 5_000 });
      await stake(r, 2_000);
      await poolOp("joinPool", r);
      reviewers.push(r);
    }
    byKey = new Map(reviewers.map((r) => [r.publicKey.toBase58(), r]));
    env.warp(DAY + 1); // join delay
  }

  async function deliveredDeal(opts = {}) {
    const deal = await createDeal(buyer, { seller, amount: 1000, bond: 100, ...opts });
    await accept(seller, deal);
    await dealAction("deliver", seller, deal, "https://x.com/nova/status/9");
    return deal;
  }

  async function drawAndSeat(deal) {
    const rand = await requestDraw(deal);
    env.warp(10, 2);
    env.reveal(rand);
    await draw(deal, rand, env.admin);
    await seat(deal, env.admin);
    const d = env.fetch("deal", deal);
    const r = env.fetch("round", roundPda(deal, d.round));
    return r.jurors.slice(0, r.jurorCount).map((j) => byKey.get(j.toBase58()));
  }

  async function vote(deal, jurors, rulings) {
    const salts = jurors.map(() => randomBytes(32));
    for (let i = 0; i < jurors.length; i++) if (rulings[i]) await commit(jurors[i], deal, rulings[i], salts[i]);
    env.warp(DAY);
    for (let i = 0; i < jurors.length; i++) if (rulings[i]) await reveal(jurors[i], deal, rulings[i], salts[i]);
    env.warp(DAY);
  }

  beforeEach(async () => {
    env = new Env();
    await env.initialize();
    buyer = env.party({ usdc: 10_000 });
    seller = env.party({ usdc: 1_000, cry: 1_000 });
  });

  it("full dispute with appeal: draws, commit-reveal, slashing, fees, solvency", async () => {
    await seedReviewers(9);
    const deal = await deliveredDeal();

    await fails(openRound("openDispute", env.party({ usdc: 100 }), deal), "NotAllowed");
    await openRound("openDispute", buyer, deal);
    expect(env.balance(vaultPda(deal))).toBe(USDC(1015));
    expect(env.fetch("config", configPda).pendingDraws).toBe(1);
    checkSolvency(deal);

    // committed but not revealed yet: no draw
    const pending = await requestDraw(deal);
    await fails(draw(deal, pending, env.admin), "RandomnessNotRevealed");
    env.warp(10, 2);
    env.reveal(pending);
    await draw(deal, pending, env.admin);
    await seat(deal, env.admin);
    const r1j = env.fetch("round", roundPda(deal, 1));
    const panel1 = r1j.jurors.slice(0, r1j.jurorCount).map((j) => byKey.get(j.toBase58()));
    expect(panel1).toHaveLength(3);
    for (const j of panel1) expect([buyer, seller].some((p) => p.publicKey.equals(j.publicKey))).toBe(false);

    // a seated juror's stake is locked until the case is tallied
    const r1 = env.fetch("round", roundPda(deal, 1));
    expect(env.fetch("stake", stakePda(panel1[0].publicKey)).activeCases).toBe(1);
    expect(env.now()).toBeLessThan(Number(r1.commitEnd));
    await fails(commit(env.party(), deal, RULING.buyer, randomBytes(32)), "NotAllowed");
    const salt = randomBytes(32);
    await commit(panel1[0], deal, RULING.buyer, salt);
    await fails(reveal(panel1[0], deal, RULING.buyer, salt), "TooEarly");
    await commit(panel1[1], deal, RULING.buyer, salt);
    await commit(panel1[2], deal, RULING.seller, salt);
    // everyone committed: reveal can start
    await fails(reveal(panel1[0], deal, RULING.seller, salt), "CommitmentMismatch");
    await reveal(panel1[0], deal, RULING.buyer, salt);
    await reveal(panel1[1], deal, RULING.buyer, salt);
    await reveal(panel1[2], deal, RULING.seller, salt);
    const loserStakeBefore = env.fetch("stake", stakePda(panel1[2].publicKey)).amount;
    await tally(deal, env.admin);
    checkSolvency(deal);
    checkStakeVault(reviewers);
    const d1 = env.fetch("deal", deal);
    expect(Object.keys(d1.lastRuling)[0]).toBe("buyer");
    const slashed = big(loserStakeBefore) - big(env.fetch("stake", stakePda(panel1[2].publicKey)).amount);
    expect(slashed).toBe(CRY(100)); // 10% of the 1000 min stake

    // juror fees: 15 USDC / 2 coherent jurors
    const j0 = env.tokenAccount(env.usdcMint, panel1[0].publicKey);
    await claimJurorFee(deal, 1, j0, env.admin);
    expect(env.balance(j0)).toBe(USDC(7.5));
    await fails(claimJurorFee(deal, 1, env.tokenAccount(env.usdcMint, panel1[2].publicKey), env.admin), "NothingToClaim");
    checkSolvency(deal);

    // buyer won, so buyer can't appeal; seller can
    await fails(openRound("appeal", buyer, deal), "NotAllowed");
    await openRound("appeal", seller, deal, "post is still up, see archive");
    checkSolvency(deal);
    const panel2 = await drawAndSeat(deal);
    expect(panel2).toHaveLength(5);
    for (const j of panel2) expect(panel1.some((p) => p.publicKey.equals(j.publicKey))).toBe(false);

    // appeal: 3 seller, 1 buyer, 1 absent -> seller wins and the ruling is final
    await vote(deal, panel2, [RULING.seller, RULING.seller, RULING.seller, RULING.buyer, null]);
    await tally(deal, env.admin);
    const d2 = env.fetch("deal", deal);
    expect(statusOf(d2)).toBe("released");
    checkSolvency(deal);
    checkStakeVault(reviewers);

    for (const j of panel2.slice(0, 3)) await claimJurorFee(deal, 2, env.tokenAccount(env.usdcMint, j.publicKey), env.admin);
    const j1 = env.tokenAccount(env.usdcMint, panel1[1].publicKey);
    await claimJurorFee(deal, 1, j1, env.admin);
    const sUsdc = seller.usdc;
    await claim("seller", deal, sUsdc, seller.cry, env.admin);
    await claim("treasury", deal, env.tokenAccount(env.usdcMint, env.treasury.publicKey), null, env.admin);
    checkSolvency(deal);
    await closeDeal(deal, env.admin);
  });

  it("randomness must be fresh, from Switchboard, and the one committed", async () => {
    await seedReviewers(5);
    const deal = await deliveredDeal();
    await openRound("openDispute", buyer, deal);
    await fails(requestDraw(deal, { randomness: env.randomness({ seedSlot: env.slot() - 5 }) }), "BadRandomness");
    await fails(requestDraw(deal, { randomness: env.randomness({ owner: Keypair.generate().publicKey }) }), "BadRandomness");
    const rand = await requestDraw(deal);
    env.warp(10, 2);
    // a different (attacker-controlled) revealed account is rejected
    const other = env.randomness({ seedSlot: env.slot() - 3 });
    env.reveal(other);
    await fails(draw(deal, other, env.admin), "BadRandomness");
    // re-committing the account (new value) after the fact makes it unusable
    recommit(env, rand);
    env.warp(2, 1);
    env.reveal(rand);
    await fails(draw(deal, rand, env.admin), "BadRandomness");
  });

  it("a reused randomness account's old reveal is never accepted as the new value", async () => {
    await seedReviewers(5);
    const deal = await deliveredDeal();
    await openRound("openDispute", buyer, deal);
    // committed now, but still carrying a reveal from the same slot as the new seed
    const stale = env.randomness({ seedSlot: env.slot() - 1, revealSlot: env.slot() - 1 });
    await requestDraw(deal, { randomness: stale });
    await fails(draw(deal, stale, env.admin), "RandomnessNotRevealed");
  });

  it("draw rules: keeper first, public fallback later, a revealed value can't be swapped, commits capped", async () => {
    await seedReviewers(5);
    const deal = await deliveredDeal();
    await openRound("openDispute", buyer, deal);
    // the losing-side party can't commit first and fish
    await fails(requestDraw(deal, { signer: seller }), "TooEarly");
    const rand = await requestDraw(deal);
    env.warp(10, 2);
    env.reveal(rand);
    // revealed: nobody (not even the keeper) can replace it after seeing the value
    env.warp(HOUR);
    await fails(requestDraw(deal), "BadState");
    env.warp(6 * HOUR);
    await fails(requestDraw(deal, { signer: seller }), "BadState");
    // ...but it can still be drawn late, with the same result
    await draw(deal, rand, seller);
    expect(env.fetch("round", roundPda(deal, 1)).jurorCount).toBe(3);

    // a commit that's never revealed: keeper retries after the delay, others after 6x
    const deal2 = await deliveredDeal();
    await openRound("openDispute", buyer, deal2);
    await requestDraw(deal2);
    await fails(requestDraw(deal2), "TooEarly");
    env.warp(HOUR);
    await fails(requestDraw(deal2, { signer: seller }), "TooEarly");
    await requestDraw(deal2);
    env.warp(6 * HOUR);
    await requestDraw(deal2, { signer: buyer });
    for (let i = 0; i < 2; i++) { env.warp(HOUR); await requestDraw(deal2); }
    env.warp(HOUR);
    await fails(requestDraw(deal2), "BadState"); // MAX_COMMITS reached
    env.warp(3 * DAY);
    await resolveStalled(deal2, env.admin);
    expect(statusOf(env.fetch("deal", deal2))).toBe("split");
  });

  it("dispute must be opened by a party within the review window", async () => {
    await seedReviewers(3);
    const deal = await deliveredDeal({ review: 2 * DAY });
    env.warp(2 * DAY);
    await fails(openRound("openDispute", buyer, deal), "TooLate");
  });

  it("empty pool: draw fails, redraw later, then stalled dispute splits and refunds the fee", async () => {
    const deal = await deliveredDeal();
    await openRound("openDispute", buyer, deal);
    const rand = await requestDraw(deal);
    env.warp(10, 2);
    env.reveal(rand);
    await draw(deal, rand, env.admin); // no reviewers: records failure, clears the randomness
    const r = env.fetch("round", roundPda(deal, 1));
    expect(r.jurorCount).toBe(0);
    expect(r.randomness.equals(PublicKey.default)).toBe(true);
    await fails(requestDraw(deal), "TooEarly");
    env.warp(HOUR);
    await requestDraw(deal);
    await fails(resolveStalled(deal, env.admin), "TooEarly");
    env.warp(3 * DAY);
    await resolveStalled(deal, env.admin);
    const d = env.fetch("deal", deal);
    expect(statusOf(d)).toBe("split");
    expect(env.fetch("config", configPda).pendingDraws).toBe(0);
    checkSolvency(deal);
    const before = env.balance(buyer.usdc);
    await claim("buyer", deal, buyer.usdc, null, env.admin);
    expect(env.balance(buyer.usdc) - before).toBe(USDC(500 + 15)); // half + dispute fee back
  });

  it("reviewers who join after a dispute opens can't be drawn for it", async () => {
    await seedReviewers(2);
    const deal = await deliveredDeal();
    await openRound("openDispute", buyer, deal);
    // a late joiner who sees the dispute
    const late = env.party({ cry: 5_000 });
    await stake(late, 2_000);
    await poolOp("joinPool", late);
    env.warp(2 * DAY);
    const rand = await requestDraw(deal); // snapshot includes `late`, but they joined after opening
    env.warp(10, 2);
    env.reveal(rand);
    await draw(deal, rand, env.admin);
    expect(env.fetch("round", roundPda(deal, 1)).jurorCount).toBe(0); // 2 eligible < 3 needed
  });

  it("no-show panel: everyone absent splits; absent jurors slashed and stake burned", async () => {
    await seedReviewers(3);
    const deal = await deliveredDeal();
    await openRound("openDispute", seller, deal);
    const panel = await drawAndSeat(deal);
    await fails(tally(deal, env.admin), "TooEarly");
    env.warp(2 * DAY + 1);
    const vaultBefore = env.balance(stakeVaultPda);
    await tally(deal, env.admin);
    expect(vaultBefore - env.balance(stakeVaultPda)).toBe(CRY(300)); // burned
    checkStakeVault(reviewers);
    expect(Object.keys(env.fetch("deal", deal).lastRuling)[0]).toBe("split");
    env.warp(2 * DAY);
    await dealAction("finalize", env.user(), deal);
    expect(statusOf(env.fetch("deal", deal))).toBe("split");
    checkSolvency(deal);
    expect(panel).toHaveLength(3);
  });

  it("staking: cooldown, pool membership and compaction", async () => {
    const r = env.party({ cry: 5_000 });
    await stake(r, 2_000);
    await fails(unstake(r, 1), "TooEarly");
    await poolOp("joinPool", r);
    await fails(poolOp("joinPool", r), "BadState");
    env.warp(8 * DAY);
    await fails(unstake(r, 1), "NotAllowed"); // still in the pool
    await poolOp("leavePool", r);
    await fails(unstake(r, 1), "TooEarly"); // leaving restarts the cooldown
    env.warp(7 * DAY);
    await unstake(r, 2_000);
    expect(env.balance(r.cry)).toBe(CRY(5_000));
    const compact = await program.methods.compactPool().accountsStrict({ config: configPda, pool: env.pool.publicKey }).instruction();
    env.send(compact, [r]);
    const pool = program.coder.accounts.decode("pool", Buffer.from(env.svm.getAccount(env.pool.publicKey).data));
    expect(pool.len).toBe(0);
  });
});

describe("NFT holder perks", () => {
  const MPL_CORE = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
  const perksPda = PublicKey.findProgramAddressSync([Buffer.from("perks")], program.programId)[0];
  const holderPda = (asset) => PublicKey.findProgramAddressSync([Buffer.from("holder"), asset.toBuffer()], program.programId)[0];
  let buyer, seller, collection;

  /** Fabricate a Metaplex Core AssetV1 account: key | owner | UA::Collection(collection) | name | uri | seq. */
  function coreAsset(owner, { coll = collection, address = Keypair.generate().publicKey, key = 1, programOwner = MPL_CORE } = {}) {
    const str = (s) => { const b = Buffer.from(s); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };
    const data = Buffer.concat([Buffer.from([key]), owner.toBuffer(), Buffer.from([2]), coll.toBuffer(), str("Everybody Cries #1"), str("https://x/1.json"), Buffer.from([0])]);
    env.set(address, data, programOwner);
    return address;
  }
  const moveAsset = (address, newOwner) => coreAsset(newOwner, { address });

  async function setPerks(coll, fee = 0, delay = DAY, signer = env.admin) {
    const ix = await program.methods.setPerks(coll, fee, bn(delay)).accountsStrict({
      admin: signer.publicKey, config: configPda, perks: perksPda, systemProgram: SystemProgram.programId,
    }).instruction();
    env.send(ix, [signer]);
  }
  async function register(owner, asset) {
    const ix = await program.methods.registerNft().accountsStrict({
      owner: owner.publicKey, perks: perksPda, asset, holder: holderPda(asset), systemProgram: SystemProgram.programId,
    }).instruction();
    env.send(ix, [owner]);
  }
  const proof = (...assets) => [perksPda, ...assets.flatMap((a) => [holderPda(a), a])];
  async function feeFor(remaining, { by = seller } = {}) {
    const deal = await createDeal(buyer, { seller: by, bond: 0 });
    await accept(by, deal, { remaining });
    return env.fetch("deal", deal).feeBps;
  }

  beforeEach(async () => {
    env = new Env();
    await env.initialize();
    buyer = env.party({ usdc: 10_000 });
    seller = env.party({ cry: 1_000 });
    collection = Keypair.generate().publicKey;
    await setPerks(collection, 0, DAY);
  });

  it("only the admin sets perks, within bounds", async () => {
    await fails(setPerks(collection, 0, DAY, seller), "NotAllowed");
    await fails(setPerks(collection, 501), "BadParams");
    await fails(setPerks(collection, 0, 31 * DAY), "BadParams");
    expect(env.fetch("perks", perksPda).holderFeeBps).toBe(0);
  });

  it("a registered seller pays 0% once the activation delay has passed", async () => {
    const nft = coreAsset(seller.publicKey);
    await register(seller, nft);
    expect(await feeFor(proof(nft))).toBe(200); // not active yet
    env.warp(DAY);
    expect(await feeFor(proof(nft))).toBe(0);
    expect(await feeFor([])).toBe(200); // old clients: no proof, normal fee
  });

  it("a registered buyer also gets 0% for the deal", async () => {
    const nft = coreAsset(buyer.publicKey);
    await register(buyer, nft);
    env.warp(DAY);
    expect(await feeFor(proof(nft))).toBe(0);
  });

  it("selling the NFT ends the perk; the new owner's clock starts over", async () => {
    const nft = coreAsset(seller.publicKey);
    await register(seller, nft);
    env.warp(DAY);
    const other = env.party({ cry: 1_000 });
    moveAsset(nft, other.publicKey);
    expect(await feeFor(proof(nft))).toBe(200); // seller no longer holds it
    await register(other, nft);
    expect(await feeFor(proof(nft), { by: other })).toBe(200);
    env.warp(DAY);
    expect(await feeFor(proof(nft), { by: other })).toBe(0);
    // handing it back doesn't revive the seller's old registration: the record now names `other`
    moveAsset(nft, seller.publicKey);
    expect(await feeFor(proof(nft))).toBe(200);
  });

  it("a borrowed NFT never counts: only the registered owner, holding it at accept", async () => {
    const lender = env.party();
    const nft = coreAsset(lender.publicKey);
    await register(lender, nft);
    env.warp(DAY);
    moveAsset(nft, seller.publicKey); // lent to the seller, who can't register it without restarting the clock
    expect(await feeFor(proof(nft))).toBe(200);
    await fails(register(lender, nft), "NotAllowed"); // the lender no longer holds it
  });

  it("only the owner registers, only collection NFTs, only real Core assets", async () => {
    const nft = coreAsset(seller.publicKey);
    await fails(register(buyer, nft), "NotAllowed");
    const fake = coreAsset(seller.publicKey, { coll: Keypair.generate().publicKey });
    await fails(register(seller, fake), "BadParams");
    const spoof = coreAsset(seller.publicKey, { programOwner: Keypair.generate().publicKey });
    await fails(register(seller, spoof), "BadParams");
    const burned = coreAsset(seller.publicKey, { key: 0 });
    await fails(register(seller, burned), "BadParams");
  });

  it("a third party's registration doesn't help, and junk proof is ignored", async () => {
    const stranger = env.party();
    const nft = coreAsset(stranger.publicKey);
    await register(stranger, nft);
    env.warp(DAY);
    expect(await feeFor(proof(nft))).toBe(200);
    const mine = coreAsset(seller.publicKey);
    await register(seller, mine);
    env.warp(DAY);
    expect(await feeFor([Keypair.generate().publicKey, holderPda(mine), mine])).toBe(200); // wrong perks account
    expect(await feeFor([perksPda, holderPda(nft), mine])).toBe(200); // holder of another asset
    expect(await feeFor(proof(nft, mine))).toBe(0); // second pair is the seller's
  });

  it("turning perks off, and the staker discount still applies", async () => {
    const nft = coreAsset(seller.publicKey);
    await register(seller, nft);
    env.warp(DAY);
    await setPerks(PublicKey.default, 0, DAY);
    expect(await feeFor(proof(nft))).toBe(200);
    await setPerks(collection, 150, DAY);
    expect(await feeFor(proof(nft))).toBe(150);
    const whale = env.party({ cry: 20_000 });
    await stake(whale, 10_000);
    const deal = await createDeal(buyer, { seller: whale, bond: 0 });
    await accept(whale, deal, { sellerStake: stakePda(whale.publicKey) });
    expect(env.fetch("deal", deal).feeBps).toBe(100); // lower of staker (1%) and holder (1.5%)
  });

  it("closing a registration: the owner any time, anyone once it has moved", async () => {
    const nft = coreAsset(seller.publicKey);
    await register(seller, nft);
    const close = async (signer) => {
      const ix = await program.methods.closeHolder().accountsStrict({ signer: signer.publicKey, asset: nft, holder: holderPda(nft) }).instruction();
      env.send(ix, [signer]);
    };
    await fails(close(buyer), "NotAllowed");
    moveAsset(nft, buyer.publicKey);
    await close(env.party());
    expect(env.svm.getAccount(holderPda(nft))).toBeNull();
  });
});

afterAll(() => {
  console.log("peak compute units:", JSON.stringify(CU, null, 1));
  // keep every instruction comfortably under the 1.4M per-transaction cap
  for (const [name, cu] of Object.entries(CU)) expect(cu, name).toBeLessThan(400_000);
});
