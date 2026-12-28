// Demo escrow engine. Mirrors the rules in solana/programs/cry_escrow/src/lib.rs so the whole
// flow can be tried in the browser without a wallet. State lives in localStorage.
import { verifyPost } from "./verify.js";

export const DAY = 24 * 60 * 60 * 1000;
export const HOUR = 60 * 60 * 1000;

export const PARAMS = {
  feeBps: 200,
  stakerFeeBps: 100,
  discountThreshold: 1000, // CRY
  bondSlashBps: 5000,
  jurorSlash: 500, // CRY (10% of 5,000 min stake)
  minReviewerStake: 5000,
  disputeFee: 25, // USDC
  appealFee: 50,
  votePeriod: 3 * DAY,
  appealPeriod: 2 * DAY,
  firstPanel: 3,
  appealPanel: 5,
};

const KEY = "cry-escrow-demo-v1";

const REVIEWERS = [
  "mod_kai", "nina.eth", "0xbramble", "sora_reviews", "deltaDAO",
  "quietmint", "lex_onchain", "bettyboop.sol", "graywhale", "pixelpriest",
];

function fresh() {
  return {
    offset: 0,
    persona: "buyer",
    names: { buyer: "you.eth", seller: "@creator" },
    staked: { buyer: 0, seller: 0 },
    wallets: { buyer: 5000, seller: 120 },
    cry: { buyer: 2500, seller: 3000 },
    protocolUsdc: 0,
    reviewers: REVIEWERS.map((name) => ({ name, staked: 5000, owed: 0, active: 0 })),
    deals: {},
  };
}

let state = load();
const listeners = new Set();

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...fresh(), ...JSON.parse(raw) };
  } catch {
    /* ignore corrupted state */
  }
  return fresh();
}

function commit() {
  localStorage.setItem(KEY, JSON.stringify(state));
  state = { ...state };
  listeners.forEach((l) => l(state));
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const getState = () => state;
export const now = () => Date.now() + state.offset;

export function resetDemo() {
  state = fresh();
  commit();
}

export function setPersona(p) {
  state.persona = p;
  commit();
}

export function timeTravel(ms) {
  state.offset += ms;
  commit();
}

export function stakeForDiscount(who, amount) {
  if (state.cry[who] < amount) throw new Error("Not enough CRY");
  state.cry[who] -= amount;
  state.staked[who] += amount;
  commit();
}

// ------------------------------------------------------------------ helpers

const newId = () => Math.random().toString(36).slice(2, 8);
const log = (d, msg) => d.log.push({ at: now(), msg });
const fail = (msg) => {
  throw new Error(msg);
};

export function feeBpsFor() {
  const s = state.staked;
  return s.buyer >= PARAMS.discountThreshold || s.seller >= PARAMS.discountThreshold
    ? PARAMS.stakerFeeBps
    : PARAMS.feeBps;
}

export function getDeal(id) {
  return state.deals[id];
}

export function listDeals() {
  return Object.values(state.deals).sort((a, b) => b.createdAt - a.createdAt);
}

// ------------------------------------------------------------------ deal lifecycle

export function createDeal(input) {
  const amount = Number(input.amount);
  if (!(amount > 0)) fail("Enter a price above 0");
  if (amount > state.wallets.buyer) fail("Not enough USDC in your wallet");
  const id = input.id && !state.deals[input.id] ? input.id : newId();
  const t = now();
  const deal = {
    id,
    kind: input.kind,
    title: input.title || "Untitled deal",
    platform: input.platform,
    sellerHandle: input.sellerHandle,
    requirements: input.requirements,
    mustMention: input.mustMention,
    disclosure: !!input.disclosure,
    stayUpDays: Number(input.stayUpDays) || 0,
    amount,
    bond: Number(input.bond) || 0,
    deadline: t + Number(input.deadlineDays) * DAY,
    reviewWindow: Math.max(Number(input.reviewDays), input.kind === "influencer" ? Number(input.stayUpDays) : 0) * DAY,
    createdAt: t,
    buildSeconds: input.buildSeconds,
    status: "Open",
    evidence: null,
    deliveredAt: null,
    rounds: [],
    payout: null,
    log: [],
  };
  state.wallets.buyer -= amount;
  state.deals[id] = deal;
  log(deal, `Buyer locked ${amount} USDC in escrow`);
  commit();
  return id;
}

export function cancelDeal(id) {
  const d = getDeal(id);
  if (d.status !== "Open") fail("Only unaccepted deals can be cancelled");
  d.status = "Cancelled";
  state.wallets.buyer += d.amount;
  log(d, "Buyer cancelled; USDC returned");
  commit();
}

export function acceptDeal(id) {
  const d = getDeal(id);
  if (d.status !== "Open") fail("Deal is not open");
  if (now() > d.deadline) fail("Deadline already passed");
  if (state.cry.seller < d.bond) fail(`You need ${d.bond} CRY for the seller bond`);
  state.cry.seller -= d.bond;
  d.status = "Active";
  d.acceptedAt = now();
  log(d, d.bond ? `Seller accepted and locked a ${d.bond} CRY bond` : "Seller accepted");
  commit();
}

export function deliverDeal(id, evidence) {
  const d = getDeal(id);
  if (d.status !== "Active") fail("Deal is not active");
  if (now() > d.deadline) fail("Too late: the deadline has passed");
  d.status = "Delivered";
  d.deliveredAt = now();
  d.evidence = { ...evidence, postedAt: evidence.postedAt ?? now(), removedAt: null };
  log(d, "Seller submitted delivery");
  commit();
}

/** Demo-only: simulate the seller deleting the post, to see verification fail. */
export function simulateRemoval(id) {
  const d = getDeal(id);
  if (!d.evidence) return;
  d.evidence.removedAt = now();
  log(d, "Monitor: post is no longer live");
  commit();
}

export function approveDeal(id) {
  const d = getDeal(id);
  if (d.status !== "Active" && d.status !== "Delivered") fail("Nothing to approve");
  log(d, "Buyer approved the release");
  pay(d, "Seller");
  commit();
}

export function reviewEndsAt(d) {
  return d.deliveredAt ? d.deliveredAt + d.reviewWindow : null;
}

export function claimAfterReview(id) {
  const d = getDeal(id);
  if (d.status !== "Delivered") fail("Not delivered");
  if (now() < reviewEndsAt(d)) fail("Review window still open");
  const v = verifyPost(d, now());
  if (d.kind === "influencer" && v.failed.length) {
    fail("Automatic checks failed — the buyer should open a dispute");
  }
  log(d, "Review window passed with no objection: auto-release");
  pay(d, "Seller");
  commit();
}

export function refundGhosted(id) {
  const d = getDeal(id);
  if (d.status !== "Active") fail("Not active");
  if (now() <= d.deadline) fail("Seller still has time");
  log(d, "Seller missed the deadline: refund + bond slash");
  pay(d, "Buyer");
  commit();
}

// ------------------------------------------------------------------ disputes

function draw(d, size) {
  const exclude = new Set(d.rounds.flatMap((r) => r.jurors));
  const pool = state.reviewers.filter((r) => r.staked >= PARAMS.minReviewerStake && !exclude.has(r.name));
  if (pool.length < size) fail("Not enough eligible reviewers");
  const picked = [];
  while (picked.length < size) {
    const c = pool[Math.floor(Math.random() * pool.length)];
    if (!picked.includes(c.name)) picked.push(c.name);
  }
  picked.forEach((n) => state.reviewers.find((r) => r.name === n).active++);
  return picked;
}

function openRound(d, by, reason, fee, size) {
  const wallet = by === "buyer" ? "buyer" : "seller";
  if (state.wallets[wallet] < fee) fail(`Need ${fee} USDC for the fee`);
  state.wallets[wallet] -= fee;
  d.rounds.push({
    n: d.rounds.length + 1,
    by,
    reason,
    jurors: draw(d, size),
    votes: {},
    feePool: fee,
    voteEnd: now() + PARAMS.votePeriod,
    appealEnd: null,
    ruling: null,
  });
}

export function openDispute(id, by, reason) {
  const d = getDeal(id);
  if (d.status !== "Delivered") fail("Only delivered deals can be disputed");
  if (now() >= reviewEndsAt(d)) fail("Review window closed");
  openRound(d, by, reason, PARAMS.disputeFee, PARAMS.firstPanel);
  d.status = "Disputed";
  log(d, `${by === "buyer" ? "Buyer" : "Seller"} opened a dispute (${PARAMS.disputeFee} USDC). 3 reviewers drawn.`);
  commit();
}

export const currentRound = (d) => d.rounds[d.rounds.length - 1];

export function castVote(id, juror, ruling) {
  const d = getDeal(id);
  const r = currentRound(d);
  if (d.status !== "Disputed" || !r || r.ruling) fail("No open vote");
  if (now() >= r.voteEnd) fail("Vote period over");
  if (!r.jurors.includes(juror)) fail("Not on this panel");
  if (r.votes[juror]) fail("Already voted");
  r.votes[juror] = ruling;
  log(d, `${juror} voted (round ${r.n})`);
  commit();
}

export function canTally(d) {
  const r = currentRound(d);
  if (!r || r.ruling || d.status !== "Disputed") return false;
  return Object.keys(r.votes).length === r.jurors.length || now() >= r.voteEnd;
}

export function tally(id) {
  const d = getDeal(id);
  if (!canTally(d)) fail("Still voting");
  const r = currentRound(d);
  const s = Object.values(r.votes).filter((v) => v === "Seller").length;
  const b = Object.values(r.votes).filter((v) => v === "Buyer").length;
  r.ruling = s > b ? "Seller" : b > s ? "Buyer" : "Split";

  const good = r.jurors.filter((j) => r.votes[j] && (r.ruling === "Split" || r.votes[j] === r.ruling));
  let pot = 0;
  r.slashed = [];
  for (const j of r.jurors) {
    const rev = state.reviewers.find((x) => x.name === j);
    rev.active--;
    if (!good.includes(j)) {
      const cut = Math.min(PARAMS.jurorSlash, rev.staked);
      rev.staked -= cut;
      pot += cut;
      r.slashed.push(j);
    }
  }
  if (good.length) {
    for (const j of good) {
      const rev = state.reviewers.find((x) => x.name === j);
      rev.owed += r.feePool / good.length;
      rev.staked += pot / good.length;
    }
  } else {
    state.protocolUsdc += r.feePool;
  }
  log(d, `Round ${r.n} ruling: ${rulingLabel(r.ruling)}${r.slashed.length ? ` · slashed ${r.slashed.join(", ")}` : ""}`);

  if (r.n >= 2) {
    log(d, "Appeal ruling is final");
    pay(d, r.ruling);
  } else {
    r.appealEnd = now() + PARAMS.appealPeriod;
  }
  commit();
}

export function appeal(id, by, reason) {
  const d = getDeal(id);
  const r = currentRound(d);
  if (d.status !== "Disputed" || !r?.ruling || r.n !== 1) fail("Nothing to appeal");
  if (now() >= r.appealEnd) fail("Appeal window closed");
  const loser = r.ruling === "Split" || (r.ruling === "Seller" ? by === "buyer" : by === "seller");
  if (!loser) fail("Only the losing side can appeal");
  openRound(d, by, reason, PARAMS.appealFee, PARAMS.appealPanel);
  log(d, `Appeal filed (${PARAMS.appealFee} USDC). 5 fresh reviewers drawn.`);
  commit();
}

export function finalize(id) {
  const d = getDeal(id);
  const r = currentRound(d);
  if (d.status !== "Disputed" || !r?.ruling || r.n !== 1) fail("Nothing to finalize");
  if (now() < r.appealEnd) fail("Appeal window still open");
  log(d, "No appeal: ruling executed");
  pay(d, r.ruling);
  commit();
}

export function withdrawReviewerFees(name) {
  const rev = state.reviewers.find((r) => r.name === name);
  rev.owed = 0;
  commit();
}

export const rulingLabel = (r) =>
  ({ Seller: "pay the seller", Buyer: "refund the buyer", Split: "split 50/50" })[r] ?? r;

// ------------------------------------------------------------------ payouts

function pay(d, ruling) {
  const feeBps = feeBpsFor();
  if (ruling === "Seller") {
    const fee = (d.amount * feeBps) / 10000;
    state.protocolUsdc += fee;
    state.wallets.seller += d.amount - fee;
    state.cry.seller += d.bond;
    d.status = "Released";
    d.payout = { seller: d.amount - fee, buyer: 0, fee, bondSlashed: 0 };
  } else if (ruling === "Buyer") {
    const slashed = (d.bond * PARAMS.bondSlashBps) / 10000;
    state.wallets.buyer += d.amount;
    state.cry.buyer += slashed;
    state.cry.seller += d.bond - slashed;
    d.status = "Refunded";
    d.payout = { seller: 0, buyer: d.amount, fee: 0, bondSlashed: slashed };
  } else {
    const half = d.amount / 2;
    const fee = (half * feeBps) / 10000;
    state.protocolUsdc += fee;
    state.wallets.buyer += half;
    state.wallets.seller += half - fee;
    state.cry.seller += d.bond;
    d.status = "Split";
    d.payout = { seller: half - fee, buyer: half, fee, bondSlashed: 0 };
  }
}

// ------------------------------------------------------------------ samples

export function loadSamples() {
  const prev = state.persona;
  const base = {
    kind: "influencer",
    platform: "X",
    disclosure: true,
    stayUpDays: 7,
    reviewDays: 3,
    deadlineDays: 5,
    bond: 100,
    buildSeconds: 41,
  };
  const a = createDeal({
    ...base,
    id: "nova01",
    title: "Launch thread for $NOVA mint",
    sellerHandle: "@cryptoKat",
    requirements: "One thread, 4+ posts, pinned for 7 days. Link to nova.xyz in the first post.",
    mustMention: "@novaxyz",
    amount: 450,
  });
  acceptDeal(a);
  const b = createDeal({
    ...base,
    id: "drip02",
    title: "TikTok review of the Drip wallet",
    platform: "TikTok",
    sellerHandle: "@moonmax",
    requirements: "60s+ video showing a real swap in Drip wallet.",
    mustMention: "#dripwallet",
    amount: 800,
  });
  acceptDeal(b);
  deliverDeal(b, {
    url: "https://tiktok.com/@moonmax/video/7312",
    text: "Tried the new #dripwallet swap flow… honestly smooth. Link in bio",
  });
  openDispute(b, "buyer", "No paid-ad disclosure anywhere in the video or caption.");
  createDeal({
    ...base,
    kind: "custom",
    id: "mods03",
    title: "Discord moderation — 2 weeks, EU hours",
    platform: "Discord",
    sellerHandle: "",
    requirements: "Cover 08:00–16:00 CET daily, weekly report.",
    mustMention: "",
    disclosure: false,
    stayUpDays: 0,
    amount: 300,
    bond: 0,
    deadlineDays: 14,
  });
  state.persona = prev;
  commit();
}
