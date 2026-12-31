// Client for the Cry Escrow Solana program, used by the live app (and the e2e test).
import { BN, Program, utils } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram, Connection, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import idl from "./idl.json";
import nftDeployments from "./nft.json";
import { CLUSTER, CRY_DECIMALS, DEPLOYMENT, RPC_URL, USDC_DECIMALS } from "./config.js";
import { signMessage, signTransaction, walletState } from "./wallet.js";


export const RULING_NAME = ["None", "Seller", "Buyer", "Split"];
export const OPEN_SELLER = PublicKey.default.toBase58();
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const enumName = (e) => cap(Object.keys(e)[0]);

export const conn = DEPLOYMENT ? new Connection(RPC_URL, "confirmed") : null;
export const program = DEPLOYMENT
  ? new Program({ ...idl, address: DEPLOYMENT.programId }, { connection: conn })
  : null;

const PRIORITY_MICROLAMPORTS = Number(import.meta.env.VITE_PRIORITY_FEE ?? 20_000);

// ------------------------------------------------------------------ addresses

const pk = (x) => (x instanceof PublicKey ? x : new PublicKey(x));
const seed = (s) => new TextEncoder().encode(s);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
const u64le = (n) => new BN(n.toString()).toArrayLike(Uint8Array, "le", 8);
export const configPda = () => pda(seed("config"));
export const stakeVaultPda = () => pda(seed("stake_vault"));
export const stakePda = (owner) => pda(seed("stake"), pk(owner).toBytes());
export const dealPda = (buyer, nonce) => pda(seed("deal"), pk(buyer).toBytes(), u64le(nonce));
export const vaultPda = (deal) => pda(seed("vault"), pk(deal).toBytes());
export const bondPda = (deal) => pda(seed("bond"), pk(deal).toBytes());
export const roundPda = (deal, n) => pda(seed("round"), pk(deal).toBytes(), Uint8Array.of(n));
export const perksPda = () => pda(seed("perks"));
export const holderPda = (asset) => pda(seed("holder"), pk(asset).toBytes());
const usdcMint = () => new PublicKey(DEPLOYMENT.usdcMint);
const cryMint = () => new PublicKey(DEPLOYMENT.cryMint);
const ata = (mint, owner) => getAssociatedTokenAddressSync(mint, pk(owner), true);
const me = () => {
  const k = walletState().publicKey;
  if (!k) throw new Error("Connect a wallet first");
  return k;
};

// ------------------------------------------------------------------ units

const toUnits = (n, d) => {
  const [i, f = ""] = String(n).trim().split(".");
  if (!/^\d*$/.test(i) || !/^\d*$/.test(f) || f.length > d) throw new Error(`Invalid amount: ${n}`);
  return BigInt(i || "0") * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0");
};
const big = (x) => BigInt(x.toString(10));
const fromUnits = (v, d) => Number(big(v ?? 0)) / 10 ** d;
export const fmtUsdc = (v) => fromUnits(v, USDC_DECIMALS);
export const fmtCry = (v) => fromUnits(v, CRY_DECIMALS);
export const toUsdc = (n) => toUnits(n, USDC_DECIMALS);
export const toCry = (n) => toUnits(n, CRY_DECIMALS);
const bn = (x) => new BN(x.toString());

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// ------------------------------------------------------------------ errors + sending

export class TxError extends Error {
  constructor(err, logs = []) {
    const code = logs.join("\n").match(/Error Code: (\w+)/)?.[1];
    const insufficient = logs.some((l) => /insufficient (funds|lamports)/i.test(l));
    super(code || (insufficient ? "InsufficientFunds" : typeof err === "string" ? err : JSON.stringify(err)));
    this.code = code || (insufficient ? "InsufficientFunds" : null);
    this.logs = logs;
  }
}

async function buildTx(payer, ixs, units) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const budget = units
    ? [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS })]
    : [];
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message();
  return { tx: new VersionedTransaction(msg), blockhash, lastValidBlockHeight };
}

/** Simulate (to surface program errors before the wallet pops up), sign, send, confirm. */
async function send(ixs, onStatus, label = "transaction") {
  const payer = me();
  const first = await buildTx(payer, ixs);
  const sim = await conn.simulateTransaction(first.tx, { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) throw new TxError(sim.value.err, sim.value.logs || []);
  const units = Math.ceil((sim.value.unitsConsumed || 150_000) * 1.25) + 5_000;
  const { tx, blockhash, lastValidBlockHeight } = await buildTx(payer, ixs, units);
  onStatus?.(`Confirm “${label}” in your wallet…`);
  const signed = await signTransaction(tx.serialize());
  onStatus?.("Waiting for confirmation…");
  const sig = await conn.sendRawTransaction(signed, { skipPreflight: true, maxRetries: 5 });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) {
    const t = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
    throw new TxError(res.value.err, t?.meta?.logMessages || []);
  }
  return sig;
}

// ------------------------------------------------------------------ reads

async function tokenBalance(address) {
  try {
    return big((await conn.getTokenAccountBalance(address)).value.amount);
  } catch {
    return 0n;
  }
}

function parseTerms(terms) {
  try {
    return JSON.parse(terms);
  } catch {
    return { requirements: terms };
  }
}

function shapeDeal(address, d) {
  return {
    id: address.toBase58(),
    buyer: d.buyer.toBase58(),
    seller: d.seller.toBase58(),
    nonce: d.nonce.toString(),
    amount: fmtUsdc(d.amount),
    amountRaw: big(d.amount),
    bond: fmtCry(d.bond),
    bondRaw: big(d.bond),
    deadline: Number(d.deadline) * 1000,
    createdAt: Number(d.createdAt) * 1000,
    reviewWindow: Number(d.reviewWindow) * 1000,
    deliveredAt: Number(d.deliveredAt) ? Number(d.deliveredAt) * 1000 : null,
    feeBps: d.feeBps,
    bondSlashBps: d.bondSlashBps,
    status: enumName(d.status),
    round: d.round,
    disputeFee: fmtUsdc(d.disputeFee),
    appealFee: fmtUsdc(d.appealFee),
    termsHash: Array.from(d.termsHash, (b) => b.toString(16).padStart(2, "0")).join(""),
    termsRaw: d.terms,
    ...parseTerms(d.terms),
    evidence: d.evidence ? { url: d.evidence } : null,
    lastRuling: enumName(d.lastRuling),
    appealEnd: Number(d.appealEnd) * 1000,
    owed: {
      buyer: { usdc: fmtUsdc(d.owedBuyerUsdc), cry: fmtCry(d.owedBuyerCry) },
      seller: { usdc: fmtUsdc(d.owedSellerUsdc), cry: fmtCry(d.owedSellerCry) },
      treasury: { usdc: fmtUsdc(d.owedTreasuryUsdc), cry: 0 },
    },
    jurorFees: fmtUsdc(d.jurorFeesUsdc),
    rounds: [],
  };
}

export async function getDeal(id) {
  const address = pk(id);
  const d = await program.account.deal.fetchNullable(address);
  if (!d) return null;
  const deal = shapeDeal(address, d);
  for (let n = 1; n <= deal.round; n++) deal.rounds.push(await getRound(address, n));
  return deal;
}

export async function getRound(deal, n) {
  const r = await program.account.round.fetch(roundPda(deal, n));
  const jurors = r.jurors.slice(0, r.jurorCount).map((j) => j.toBase58());
  const committed = {};
  const votes = {};
  const feeClaimed = {};
  jurors.forEach((j, i) => {
    committed[j] = r.commitments[i].some((b) => b !== 0);
    votes[j] = enumName(r.votes[i]);
    feeClaimed[j] = r.feeClaimed[i];
  });
  return {
    n,
    jurors,
    opener: r.opener.toBase58(),
    openedAt: Number(r.openedAt) * 1000,
    requestedAt: Number(r.requestedAt) * 1000,
    drawCommits: r.drawCommits,
    randomness: r.randomness.toBase58(),
    seated: r.seated,
    commitEnd: Number(r.commitEnd) * 1000,
    revealEnd: Number(r.revealEnd) * 1000,
    appealEnd: Number(r.appealEnd) * 1000,
    commits: r.commits,
    sellerVotes: r.sellerVotes,
    buyerVotes: r.buyerVotes,
    feePool: fmtUsdc(r.feePool),
    feeShare: fmtUsdc(r.feeShare),
    ruling: r.tallied ? enumName(r.ruling) : null,
    tallied: r.tallied,
    committed,
    votes,
    feeClaimed,
  };
}

export async function getParams() {
  const c = await program.account.config.fetch(configPda());
  return {
    feeBps: c.feeBps,
    stakerFeeBps: c.stakerFeeBps,
    disputeFee: fmtUsdc(c.disputeFee),
    appealFee: fmtUsdc(c.appealFee),
    minDeal: fmtUsdc(c.minDeal),
    maxDeal: fmtUsdc(c.maxDeal),
    discountThreshold: fmtCry(c.discountThreshold),
    minReviewerStake: fmtCry(c.minReviewerStake),
    bondSlashBps: c.bondSlashBps,
    maxDrawDelay: Number(c.maxDrawDelay) * 1000,
    redrawDelay: Number(c.redrawDelay) * 1000,
    joinDelay: Number(c.joinDelay) * 1000,
    paused: c.paused,
    keeper: c.keeper.toBase58(),
    treasury: c.treasury.toBase58(),
  };
}

const ROUND_JURORS_OFFSET = 8 + 32 + 1 + 32 + 8 + 32 + 8 + 8 + 1 + 4;

// Pool (zero-copy): disc 8, len u32, pad u32, then entries of { reviewer 32, active_from i64 }.
// Returns when `owner` becomes drawable (ms), or null if they have no active entry.
const POOL_INACTIVE = 2n ** 63n - 1n;
async function poolActiveFrom(owner) {
  const info = await conn.getAccountInfo(new PublicKey(DEPLOYMENT.pool));
  if (!info) return null;
  const d = info.data;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const me = owner.toBytes();
  const len = v.getUint32(8, true);
  for (let i = 0; i < len; i++) {
    const o = 16 + i * 40;
    let match = true;
    for (let k = 0; k < 32 && match; k++) match = d[o + k] === me[k];
    if (!match) continue;
    const t = v.getBigInt64(o + 32, true);
    if (t !== POOL_INACTIVE) return Number(t) * 1000;
  }
  return null;
}

export async function getAccount(addr) {
  const owner = pk(addr);
  const [usdc, cry, stake, params, asBuyer, asSeller, ...juror] = await Promise.all([
    tokenBalance(ata(usdcMint(), owner)),
    tokenBalance(ata(cryMint(), owner)),
    program.account.stake.fetchNullable(stakePda(owner)),
    getParams(),
    program.account.deal.all([{ memcmp: { offset: 8, bytes: owner.toBase58() } }]),
    program.account.deal.all([{ memcmp: { offset: 40, bytes: owner.toBase58() } }]),
    ...[0, 1, 2, 3, 4].map((i) =>
      program.account.round.all([{ memcmp: { offset: ROUND_JURORS_OFFSET + 32 * i, bytes: owner.toBase58() } }])
    ),
  ]);
  const deals = [...asBuyer, ...asSeller]
    .map((x) => shapeDeal(x.publicKey, x.account))
    .sort((a, b) => b.createdAt - a.createdAt);
  const cases = [...new Set(juror.flat().map((x) => x.account.deal.toBase58()))];
  const staked = stake ? fmtCry(stake.amount) : 0;
  const drawableFrom = stake?.inPool ? await poolActiveFrom(owner) : null;
  const nft = await nftStatus(owner).catch(() => null);
  const stakerFee = staked >= params.discountThreshold ? params.stakerFeeBps : params.feeBps;
  return {
    usdc: fmtUsdc(usdc),
    cry: fmtCry(cry),
    sol: (await conn.getBalance(owner)) / 1e9,
    staked,
    unlockAt: stake ? Number(stake.unlockAt) * 1000 : 0,
    activeCases: stake?.activeCases ?? 0,
    reviewer: !!stake?.inPool,
    drawableFrom,
    feeBps: nft?.active ? Math.min(stakerFee, nft.perks.holderFeeBps) : stakerFee,
    nftHolder: !!nft?.active,
    deals,
    cases,
  };
}

export async function chainNow() {
  try {
    const t = await conn.getBlockTime(await conn.getSlot("confirmed"));
    if (t) return t * 1000;
  } catch {
    /* fall through */
  }
  return Date.now();
}

// ------------------------------------------------------------------ deals

/** Canonical terms JSON (key order fixed) so the hash is reproducible. */
export function termsJson(f) {
  return JSON.stringify({
    v: 1,
    kind: f.kind,
    title: f.title,
    platform: f.platform,
    sellerHandle: f.sellerHandle || "",
    requirements: f.requirements,
    mustMention: f.mustMention || "",
    disclosure: !!f.disclosure,
    stayUpDays: Number(f.stayUpDays) || 0,
  });
}

/** Any valid Solana address (multisig vaults are off-curve and still fine as sellers). */
export function validAddress(a) {
  try {
    return new PublicKey(a).toBase58() === a;
  } catch {
    return false;
  }
}

export async function createDeal(f, onStatus) {
  const buyer = me();
  const amount = toUsdc(f.amount);
  const bond = toCry(f.bond || 0);
  const now = Math.floor((await chainNow()) / 1000);
  const deadline = now + Math.round(Number(f.deadlineDays) * 86400);
  const reviewDays = Math.max(Number(f.reviewDays), f.kind === "influencer" ? Number(f.stayUpDays) : 0);
  const sellerText = (f.sellerAddress || "").trim();
  if (sellerText && !validAddress(sellerText)) throw new Error("That seller address isn't a valid Solana address");
  const seller = sellerText ? new PublicKey(sellerText) : PublicKey.default;
  const terms = termsJson(f);
  if (new TextEncoder().encode(terms).length > 1024) throw new Error("Terms are too long (1 KB max). Shorten the requirements.");
  const buyerUsdc = ata(usdcMint(), buyer);
  if ((await tokenBalance(buyerUsdc)) < amount) throw new TxError("", ["Error Code: NotEnoughUsdc"]);
  const nonce = new BN(crypto.getRandomValues(new Uint8Array(8)), "le");
  const deal = dealPda(buyer, nonce);
  const ix = await program.methods
    .createDeal(nonce, seller, bn(amount), bn(bond), bn(deadline), bn(reviewDays * 86400), terms)
    .accountsStrict({
      buyer, config: configPda(), deal, usdcMint: usdcMint(), cryMint: cryMint(),
      vault: vaultPda(deal), bondVault: bondPda(deal), buyerUsdc,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .instruction();
  await send([ix], onStatus, "Lock USDC");
  return deal.toBase58();
}

async function existing(...addresses) {
  const infos = await conn.getMultipleAccountsInfo(addresses);
  return addresses.map((a, i) => (infos[i] ? a : null));
}

export async function accept(deal, onStatus) {
  const seller = me();
  // The seller re-hashes the terms they're reading; the program rejects it if they differ.
  const hash = await sha256(new TextEncoder().encode(deal.termsRaw));
  const sellerCry = ata(cryMint(), seller);
  const [buyerStake, sellerStake] = await existing(stakePda(deal.buyer), stakePda(seller));
  // Everybody Cries holders (buyer or seller) get the holder fee: prove it with the registered NFT.
  const proof = await holderProof([pk(deal.buyer), seller]);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(seller, sellerCry, seller, cryMint()),
    await program.methods.accept([...hash]).accountsStrict({
      seller, config: configPda(), deal: pk(deal.id), bondVault: bondPda(deal.id), sellerCry,
      buyerStake, sellerStake, tokenProgram: TOKEN_PROGRAM_ID,
    }).remainingAccounts(proof).instruction(),
  ];
  return send(ixs, onStatus, "Accept & lock bond");
}

const dealAction = (name, label) => async (id, ...rest) => {
  const onStatus = rest.pop();
  const ix = await program.methods[name](...rest).accountsStrict({ signer: me(), deal: pk(id) }).instruction();
  return send([ix], onStatus, label);
};
export const cancel = dealAction("cancel", "Cancel deal");
export const deliver = (id, url, s) => dealAction("deliver", "Submit delivery")(id, url.slice(0, 200), s);
export const approveRelease = dealAction("approve", "Release payment");
export const claimAfterReview = dealAction("claimAfterReview", "Release payment");
export const refundGhosted = dealAction("refundGhosted", "Refund buyer");
export const finalize = dealAction("finalize", "Execute ruling");

/** Pay out what a settled deal owes `party` (buyer, seller or treasury). Anyone can send it. */
export async function claim(deal, party, onStatus) {
  const payer = me();
  const owner = pk(party === "treasury" ? (await getParams()).treasury : deal[party]);
  const owed = deal.owed[party];
  const toUsdc = ata(usdcMint(), owner);
  const toCry = owed.cry > 0 ? ata(cryMint(), owner) : null;
  const ixs = [createAssociatedTokenAccountIdempotentInstruction(payer, toUsdc, owner, usdcMint())];
  if (toCry) ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, toCry, owner, cryMint()));
  ixs.push(await program.methods.claim({ [party]: {} }).accountsStrict({
    config: configPda(), deal: pk(deal.id), vault: vaultPda(deal.id), bondVault: bondPda(deal.id), toUsdc, toCry,
    tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction());
  return send(ixs, onStatus, "Claim payout");
}

export async function claimJurorFee(deal, n, juror, onStatus) {
  const payer = me();
  const toUsdc = ata(usdcMint(), juror);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(payer, toUsdc, pk(juror), usdcMint()),
    await program.methods.claimJurorFee().accountsStrict({
      config: configPda(), deal: pk(deal.id), round: roundPda(deal.id, n), vault: vaultPda(deal.id), toUsdc,
      tokenProgram: TOKEN_PROGRAM_ID,
    }).instruction(),
  ];
  return send(ixs, onStatus, "Claim reviewer fee");
}

/** Close a fully paid-out deal; the rent goes back to the buyer. */
export async function closeDeal(deal, onStatus) {
  const ix = await program.methods.closeDeal().accountsStrict({
    buyer: pk(deal.buyer), deal: pk(deal.id), vault: vaultPda(deal.id), bondVault: bondPda(deal.id),
    tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  return send([ix], onStatus, "Close deal");
}

// ------------------------------------------------------------------ disputes

async function openRound(name, deal, reason, onStatus, label) {
  const opener = me();
  const ix = await program.methods[name](reason.slice(0, 300)).accountsStrict({
    opener, config: configPda(), deal: pk(deal.id), round: roundPda(deal.id, deal.round + 1),
    vault: vaultPda(deal.id), openerUsdc: ata(usdcMint(), opener),
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).instruction();
  return send([ix], onStatus, label);
}
export const openDispute = (deal, reason, s) => openRound("openDispute", deal, reason, s, "Open dispute");
export const appeal = (deal, reason, s) => openRound("appeal", deal, reason, s, "File appeal");

const jurorMetas = (round) => round.jurors.map((j) => ({ pubkey: stakePda(j), isSigner: false, isWritable: true }));

export async function seatJurors(deal, onStatus) {
  const r = deal.rounds[deal.round - 1];
  const ix = await program.methods.seatJurors().accountsStrict({
    config: configPda(), deal: pk(deal.id), round: roundPda(deal.id, deal.round),
  }).remainingAccounts(jurorMetas(r)).instruction();
  return send([ix], onStatus, "Seat reviewers");
}

export async function tally(deal, onStatus) {
  const r = deal.rounds[deal.round - 1];
  const ix = await program.methods.tally().accountsStrict({
    config: configPda(), deal: pk(deal.id), round: roundPda(deal.id, deal.round), pool: new PublicKey(DEPLOYMENT.pool),
    cryMint: cryMint(), stakeVault: stakeVaultPda(), tokenProgram: TOKEN_PROGRAM_ID,
  }).remainingAccounts(jurorMetas(r)).instruction();
  return send([ix], onStatus, "Count votes");
}

export async function resolveStalled(deal, onStatus) {
  const ix = await program.methods.resolveStalled().accountsStrict({
    config: configPda(), deal: pk(deal.id), round: roundPda(deal.id, deal.round),
  }).instruction();
  return send([ix], onStatus, "Resolve without panel");
}

// ------------------------------------------------------------------ staking

export async function stake(amount, onStatus) {
  const owner = me();
  const ix = await program.methods.stake(bn(toCry(amount))).accountsStrict({
    owner, config: configPda(), stake: stakePda(owner), stakeVault: stakeVaultPda(), ownerCry: ata(cryMint(), owner),
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).instruction();
  return send([ix], onStatus, "Stake CRY");
}

export async function unstake(amount, onStatus) {
  const owner = me();
  const ownerCry = ata(cryMint(), owner);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(owner, ownerCry, owner, cryMint()),
    await program.methods.unstake(bn(toCry(amount))).accountsStrict({
      owner, config: configPda(), stake: stakePda(owner), stakeVault: stakeVaultPda(), ownerCry,
      tokenProgram: TOKEN_PROGRAM_ID,
    }).instruction(),
  ];
  return send(ixs, onStatus, "Unstake CRY");
}

const poolOp = (name, label) => async (onStatus) => {
  const owner = me();
  const ix = await program.methods[name]().accountsStrict({
    owner, config: configPda(), stake: stakePda(owner), pool: new PublicKey(DEPLOYMENT.pool),
  }).instruction();
  return send([ix], onStatus, label);
};
export const joinReviewers = poolOp("joinPool", "Join reviewer pool");
export const leaveReviewers = poolOp("leavePool", "Leave reviewer pool");

// ------------------------------------------------------------------ sealed votes

const voteKey = (id, n, who) => `cry-vote:${CLUSTER}:${DEPLOYMENT.programId}:${id}:${n}:${who}`;

/** Salt = sha256 of a wallet signature, so it can be re-derived on any device; also cached locally. */
async function deriveSalt(id, n) {
  const msg = `Cry Escrow juror salt\nCluster ${CLUSTER}\nProgram ${DEPLOYMENT.programId}\nDeal ${id} round ${n}\n\nSigning this is free and does not move funds.`;
  return sha256(await signMessage(msg));
}

export function savedVote(id, n) {
  const who = walletState().publicKey?.toBase58();
  if (!who) return null;
  try {
    return JSON.parse(localStorage.getItem(voteKey(id, n, who)));
  } catch {
    return null;
  }
}

export async function voteCommitment(dealId, n, juror, ruling, salt) {
  const r = RULING_NAME.indexOf(ruling);
  return sha256(new Uint8Array([...pk(dealId).toBytes(), n, ...pk(juror).toBytes(), r, ...salt]));
}

export async function commitVote(id, n, ruling, onStatus) {
  const juror = me();
  onStatus?.("Sign the salt message (free)…");
  const salt = await deriveSalt(id, n);
  const commitment = await voteCommitment(id, n, juror, ruling, salt);
  localStorage.setItem(voteKey(id, n, juror.toBase58()), JSON.stringify({ ruling }));
  const ix = await program.methods.commitVote([...commitment]).accountsStrict({
    juror, deal: pk(id), round: roundPda(id, n),
  }).instruction();
  return send([ix], onStatus, "Seal vote");
}

export async function revealVote(id, n, onStatus, fallbackRuling) {
  const juror = me();
  const ruling = savedVote(id, n)?.ruling || fallbackRuling;
  if (!ruling) throw new Error("Pick the ruling you sealed");
  onStatus?.("Sign the salt message again (free)…");
  const salt = await deriveSalt(id, n);
  const ix = await program.methods.revealVote({ [ruling.toLowerCase()]: {} }, [...salt]).accountsStrict({
    juror, deal: pk(id), round: roundPda(id, n),
  }).instruction();
  return send([ix], onStatus, "Reveal vote");
}

// ------------------------------------------------------------------ Everybody Cries NFT perks

export const NFT = nftDeployments[CLUSTER] || null;
const MPL_CORE = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");

/** The holder perk, or null when it's off. */
export async function getPerks() {
  const p = await program.account.perks.fetchNullable(perksPda());
  if (!p || p.collection.equals(PublicKey.default)) return null;
  return { collection: p.collection, holderFeeBps: p.holderFeeBps, activationDelay: Number(p.activationDelay) * 1000 };
}

function readString(data, at) {
  const len = new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
  return [new TextDecoder().decode(data.subarray(at + 4, at + 4 + len)), at + 4 + len];
}

/**
 * Core assets of `collection` owned by `owner`. AssetV1 starts with key (1) | owner | UA::Collection (2) | collection,
 * so one 66-byte memcmp finds exactly those.
 */
export async function nftsOf(owner, collection) {
  const prefix = Uint8Array.from([1, ...pk(owner).toBytes(), 2, ...pk(collection).toBytes()]);
  const accounts = await conn.getProgramAccounts(MPL_CORE, {
    filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(prefix) } }],
  });
  return accounts
    .map(({ pubkey, account }) => {
      const [name, next] = readString(account.data, 66);
      const [uri] = readString(account.data, next);
      return { asset: pubkey.toBase58(), name, uri };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** The wallet's collection NFTs with their registration, and whether any gives the perk right now. */
export async function nftStatus(owner, perks) {
  perks ??= await getPerks();
  if (!perks) return { perks: null, nfts: [], active: false };
  const nfts = await nftsOf(owner, perks.collection);
  const infos = nfts.length ? await conn.getMultipleAccountsInfo(nfts.map((n) => holderPda(n.asset))) : [];
  const who = pk(owner);
  const now = Date.now();
  const list = nfts.map((n, i) => {
    const h = infos[i] ? program.coder.accounts.decode("holder", infos[i].data) : null;
    const registered = !!h && h.owner.equals(who);
    const activeFrom = registered ? Number(h.activeFrom) * 1000 : null;
    return { ...n, registered, activeFrom, active: registered && activeFrom <= now };
  });
  return { perks, nfts: list, active: list.some((n) => n.active) };
}

/** Remaining accounts for accept: [perks, holder, asset] (+ a second pair) for parties with an active NFT. */
async function holderProof(parties) {
  const perks = await getPerks().catch(() => null);
  if (!perks) return [];
  const pairs = [];
  for (const party of parties) {
    const { nfts } = await nftStatus(party, perks).catch(() => ({ nfts: [] }));
    const n = nfts.find((x) => x.active);
    if (n) pairs.push(holderPda(n.asset), pk(n.asset));
  }
  if (!pairs.length) return [];
  return [perksPda(), ...pairs].map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }));
}

export async function registerNft(asset, onStatus) {
  const owner = me();
  const ix = await program.methods.registerNft().accountsStrict({
    owner, perks: perksPda(), asset: pk(asset), holder: holderPda(asset), systemProgram: SystemProgram.programId,
  }).instruction();
  return send([ix], onStatus, "Register NFT");
}
