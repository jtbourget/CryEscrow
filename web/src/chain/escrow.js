// Typed-ish wrappers around the CryEscrow contract for the live app.
import { decodeEventLog, encodeAbiParameters, erc20Abi, formatUnits, keccak256, parseUnits, toBytes } from "viem";
import escrowAbi from "./escrowAbi.json";
import { CHAIN_ID, CRY_DECIMALS, DEPLOYMENT, USDC_DECIMALS } from "./config.js";
import { publicClient, walletClient, walletState } from "./wallet.js";

export const STATUS = ["None", "Open", "Active", "Delivered", "Disputed", "Released", "Refunded", "Split", "Cancelled"];
export const RULING = { None: 0, Seller: 1, Buyer: 2, Split: 3 };
export const RULING_NAME = ["None", "Seller", "Buyer", "Split"];

const E = () => ({ address: DEPLOYMENT.escrow, abi: escrowAbi });
const read = (functionName, args = []) => publicClient.readContract({ ...E(), functionName, args });

export const fmtUsdc = (v) => Number(formatUnits(v ?? 0n, USDC_DECIMALS));
export const fmtCry = (v) => Number(formatUnits(v ?? 0n, CRY_DECIMALS));
export const toUsdc = (n) => parseUnits(String(n), USDC_DECIMALS);
export const toCry = (n) => parseUnits(String(n), CRY_DECIMALS);

// ------------------------------------------------------------------ reads

export async function getDeal(id) {
  const d = await read("deals", [BigInt(id)]);
  const [buyer, seller, amount, bond, deadline, reviewWindow, deliveredAt, feeBps, bondSlashBps, status, round, disputeFee, appealFee, termsHash, terms, evidenceURI] = d;
  if (status === 0) return null;
  let parsed = {};
  try {
    parsed = JSON.parse(terms);
  } catch {
    parsed = { requirements: terms };
  }
  const deal = {
    id: Number(id),
    buyer,
    seller,
    amount: fmtUsdc(amount),
    amountRaw: amount,
    bond: fmtCry(bond),
    bondRaw: bond,
    deadline: Number(deadline) * 1000,
    reviewWindow: Number(reviewWindow) * 1000,
    deliveredAt: deliveredAt ? Number(deliveredAt) * 1000 : null,
    feeBps: Number(feeBps),
    bondSlashBps: Number(bondSlashBps),
    status: STATUS[status],
    round: Number(round),
    disputeFee: fmtUsdc(disputeFee),
    disputeFeeRaw: disputeFee,
    appealFee: fmtUsdc(appealFee),
    appealFeeRaw: appealFee,
    termsHash,
    termsRaw: terms,
    ...parsed,
    evidence: evidenceURI ? { url: evidenceURI } : null,
    rounds: [],
  };
  for (let rn = 1; rn <= deal.round; rn++) deal.rounds.push(await getRound(id, rn));
  return deal;
}

export async function getRound(id, rn) {
  const [jurors, opener, commitEnd, revealEnd, appealEnd, commits, sellerVotes, buyerVotes, feePool, ruling, tallied] = await read("getRound", [BigInt(id), rn]);
  const [openedAt, lastRequestAt] = await read("roundTiming", [BigInt(id), rn]);
  const votes = {};
  const committed = {};
  for (const j of jurors) {
    committed[j] = (await read("commitments", [BigInt(id), rn, j])) !== "0x" + "0".repeat(64);
    votes[j] = RULING_NAME[await read("votes", [BigInt(id), rn, j])];
  }
  return {
    n: rn,
    jurors,
    opener,
    commitEnd: Number(commitEnd) * 1000,
    revealEnd: Number(revealEnd) * 1000,
    appealEnd: Number(appealEnd) * 1000,
    openedAt: Number(openedAt) * 1000,
    lastRequestAt: Number(lastRequestAt) * 1000,
    commits: Number(commits),
    sellerVotes: Number(sellerVotes),
    buyerVotes: Number(buyerVotes),
    feePool: fmtUsdc(feePool),
    ruling: tallied ? RULING_NAME[ruling] : null,
    committed,
    votes,
  };
}

export async function getParams() {
  const names = ["feeBps", "stakerFeeBps", "disputeFee", "appealFee", "minDealAmount", "maxDealAmount", "discountThreshold",
    "minReviewerStake", "bondSlashBps", "maxDrawDelay", "redrawDelay", "paused"];
  const vals = await Promise.all(names.map((n) => read(n)));
  const p = Object.fromEntries(names.map((n, i) => [n, vals[i]]));
  return {
    feeBps: Number(p.feeBps),
    stakerFeeBps: Number(p.stakerFeeBps),
    disputeFee: fmtUsdc(p.disputeFee),
    appealFee: fmtUsdc(p.appealFee),
    minDeal: fmtUsdc(p.minDealAmount),
    maxDeal: fmtUsdc(p.maxDealAmount),
    discountThreshold: fmtCry(p.discountThreshold),
    minReviewerStake: fmtCry(p.minReviewerStake),
    bondSlashBps: Number(p.bondSlashBps),
    maxDrawDelay: Number(p.maxDrawDelay) * 1000,
    redrawDelay: Number(p.redrawDelay) * 1000,
    paused: p.paused,
  };
}

export async function getAccount(addr) {
  const [usdc, cry, staked, usdcOwed, cryOwed, unlockAt, active, reviewer, feeBps, deals, cases] = await Promise.all([
    publicClient.readContract({ address: DEPLOYMENT.usdc, abi: erc20Abi, functionName: "balanceOf", args: [addr] }),
    publicClient.readContract({ address: DEPLOYMENT.cry, abi: erc20Abi, functionName: "balanceOf", args: [addr] }),
    read("staked", [addr]),
    read("usdcOwed", [addr]),
    read("cryOwed", [addr]),
    read("unlockAt", [addr]),
    read("activeCases", [addr]),
    read("isReviewer", [addr]),
    read("feeFor", [addr, "0x0000000000000000000000000000000000000000"]),
    read("dealsOf", [addr]),
    read("casesOf", [addr]),
  ]);
  return {
    usdc: fmtUsdc(usdc),
    cry: fmtCry(cry),
    staked: fmtCry(staked),
    usdcOwed: fmtUsdc(usdcOwed),
    cryOwed: fmtCry(cryOwed),
    unlockAt: Number(unlockAt) * 1000,
    activeCases: Number(active),
    reviewer,
    feeBps: Number(feeBps),
    deals: [...deals].map(Number).reverse(),
    cases: [...new Set([...cases].map(Number))].reverse(),
  };
}

export const chainNow = async () => Number((await publicClient.getBlock()).timestamp) * 1000;

// ------------------------------------------------------------------ writes

async function send(functionName, args, onStatus) {
  const wc = walletClient();
  onStatus?.(`Confirm “${functionName}” in your wallet…`);
  const { request } = await publicClient.simulateContract({ ...E(), functionName, args, account: walletState().account });
  const hash = await wc.writeContract(request);
  onStatus?.("Waiting for confirmation…");
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Transaction reverted");
  return receipt;
}

async function ensureAllowance(token, amount, onStatus) {
  if (amount === 0n) return;
  const owner = walletState().account;
  const current = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, DEPLOYMENT.escrow] });
  if (current >= amount) return;
  onStatus?.("Approve the exact amount in your wallet…");
  const { request } = await publicClient.simulateContract({
    address: token, abi: erc20Abi, functionName: "approve", args: [DEPLOYMENT.escrow, amount], account: owner,
  });
  const hash = await walletClient().writeContract(request);
  await publicClient.waitForTransactionReceipt({ hash });
}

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

export async function createDeal(f, onStatus) {
  const amount = toUsdc(f.amount);
  const bond = toCry(f.bond || 0);
  const deadline = BigInt(Math.floor((await chainNow()) / 1000) + Number(f.deadlineDays) * 86400);
  const reviewDays = Math.max(Number(f.reviewDays), f.kind === "influencer" ? Number(f.stayUpDays) : 0);
  const seller = /^0x[0-9a-fA-F]{40}$/.test(f.sellerAddress || "") ? f.sellerAddress : "0x0000000000000000000000000000000000000000";
  await ensureAllowance(DEPLOYMENT.usdc, amount, onStatus);
  const receipt = await send("createDeal", [seller, amount, bond, deadline, BigInt(reviewDays * 86400), termsJson(f)], onStatus);
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: escrowAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "DealCreated") return Number(ev.args.id);
    } catch {
      /* not ours */
    }
  }
  throw new Error("Deal created but id not found in receipt");
}

export async function accept(deal, onStatus) {
  // Seller re-hashes the terms they are looking at; contract rejects if the buyer's terms differ.
  const hash = keccak256(toBytes(deal.termsRaw));
  await ensureAllowance(DEPLOYMENT.cry, deal.bondRaw, onStatus);
  return send("accept", [BigInt(deal.id), hash], onStatus);
}

export const cancel = (id, s) => send("cancel", [BigInt(id)], s);
export const deliver = (id, url, s) => send("deliver", [BigInt(id), url], s);
export const approveRelease = (id, s) => send("approve", [BigInt(id)], s);
export const claimAfterReview = (id, s) => send("claimAfterReview", [BigInt(id)], s);
export const refundGhosted = (id, s) => send("refundGhosted", [BigInt(id)], s);
export const tally = (id, s) => send("tally", [BigInt(id)], s);
export const finalize = (id, s) => send("finalize", [BigInt(id)], s);
export const requestRedraw = (id, s) => send("requestRedraw", [BigInt(id)], s);
export const resolveStalled = (id, s) => send("resolveStalled", [BigInt(id)], s);
export const withdraw = (s) => send("withdraw", [], s);
export const joinReviewers = (s) => send("joinReviewers", [], s);
export const leaveReviewers = (s) => send("leaveReviewers", [], s);
export const unstake = (amt, s) => send("unstake", [toCry(amt)], s);

export async function openDispute(deal, reason, onStatus) {
  await ensureAllowance(DEPLOYMENT.usdc, deal.disputeFeeRaw, onStatus);
  return send("openDispute", [BigInt(deal.id), reason.slice(0, 500)], onStatus);
}

export async function appeal(deal, reason, onStatus) {
  await ensureAllowance(DEPLOYMENT.usdc, deal.appealFeeRaw, onStatus);
  return send("appeal", [BigInt(deal.id), reason.slice(0, 500)], onStatus);
}

export async function stake(amount, onStatus) {
  const v = toCry(amount);
  await ensureAllowance(DEPLOYMENT.cry, v, onStatus);
  return send("stake", [v], onStatus);
}

// ------------------------------------------------------------------ sealed votes

const voteKey = (id, rn, who) => `cry-vote:${CHAIN_ID}:${DEPLOYMENT.escrow}:${id}:${rn}:${who.toLowerCase()}`;

/** Salt = hash of a wallet signature, so it can be re-derived on any device; also cached locally. */
async function deriveSalt(id, rn) {
  const msg = `Cry Escrow juror salt\nChain ${CHAIN_ID}\nEscrow ${DEPLOYMENT.escrow}\nDeal ${id} round ${rn}\n\nSigning this is free and does not move funds.`;
  const sig = await walletClient().signMessage({ message: msg });
  return keccak256(sig);
}

export function savedVote(id, rn) {
  const who = walletState().account;
  if (!who) return null;
  try {
    return JSON.parse(localStorage.getItem(voteKey(id, rn, who)));
  } catch {
    return null;
  }
}

export async function commitVote(id, rn, ruling, onStatus) {
  const who = walletState().account;
  onStatus?.("Sign the salt message (free)…");
  const salt = await deriveSalt(id, rn);
  const commitment = keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint8" }, { type: "address" }, { type: "uint8" }, { type: "bytes32" }],
      [BigInt(id), rn, who, RULING[ruling], salt]
    )
  );
  localStorage.setItem(voteKey(id, rn, who), JSON.stringify({ ruling, salt }));
  return send("commitVote", [BigInt(id), commitment], onStatus);
}

export async function revealVote(id, rn, onStatus, fallbackRuling) {
  const saved = savedVote(id, rn);
  const ruling = saved?.ruling || fallbackRuling;
  if (!ruling) throw new Error("Pick the ruling you committed to");
  const salt = saved?.salt || (await deriveSalt(id, rn));
  return send("revealVote", [BigInt(id), RULING[ruling], salt], onStatus);
}
