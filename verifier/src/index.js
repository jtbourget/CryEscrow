// Cry Escrow verifier: watches Delivered deals, checks the post on its platform,
// re-checks until the stay-up period is over, and serves signed reports over HTTP.
//
// Env: RPC_URL, CHAIN_ID, ESCROW_ADDRESS (or DEPLOYMENT_FILE), VERIFIER_KEY,
//      X_BEARER_TOKEN, YOUTUBE_API_KEY, WEBHOOK_URL, PORT, DATA_DIR, POLL_MS, RECHECK_MINUTES, ALLOWED_ORIGIN
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createPublicClient, http as httpTransport, parseAbiItem } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { fetchPost } from "./platforms.js";
import { buildReport } from "./checks.js";

const env = process.env;
const DATA = path.resolve(env.DATA_DIR || "data");
const CHAIN_ID = Number(env.CHAIN_ID || 84532);
const POLL_MS = Number(env.POLL_MS || 15_000);
const RECHECK_MS = Number(env.RECHECK_MINUTES || 60) * 60_000;
const PORT = Number(env.PORT || 8787);

function loadEscrow() {
  if (env.ESCROW_ADDRESS) return { escrow: env.ESCROW_ADDRESS, deployBlock: Number(env.START_BLOCK || 0) };
  const file = env.DEPLOYMENT_FILE || path.resolve("../contracts/deployments", { 8453: "base", 84532: "baseSepolia", 31337: "localhost" }[CHAIN_ID] + ".json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const DEAL_ABI = [
  {
    type: "function", name: "deals", stateMutability: "view", inputs: [{ type: "uint256" }],
    outputs: [
      { name: "buyer", type: "address" }, { name: "seller", type: "address" }, { name: "amount", type: "uint128" },
      { name: "bond", type: "uint128" }, { name: "deadline", type: "uint64" }, { name: "reviewWindow", type: "uint64" },
      { name: "deliveredAt", type: "uint64" }, { name: "feeBps", type: "uint16" }, { name: "bondSlashBps", type: "uint16" },
      { name: "status", type: "uint8" }, { name: "round", type: "uint8" }, { name: "disputeFee", type: "uint96" },
      { name: "appealFee", type: "uint96" }, { name: "termsHash", type: "bytes32" }, { name: "terms", type: "string" },
      { name: "evidenceURI", type: "string" },
    ],
  },
];
const DELIVERED = parseAbiItem("event Delivered(uint256 indexed id, string evidenceURI)");
const STATUS = ["None", "Open", "Active", "Delivered", "Disputed", "Released", "Refunded", "Split", "Cancelled"];

// ------------------------------------------------------------------ storage

fs.mkdirSync(path.join(DATA, "reports"), { recursive: true });
const stateFile = path.join(DATA, "state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { cursor: null, watch: {} };
const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const reportPath = (id) => path.join(DATA, "reports", `${CHAIN_ID}-${Number(id)}.json`);

// ------------------------------------------------------------------ chain

async function readDeal(client, escrow, id) {
  const d = await client.readContract({ address: escrow, abi: DEAL_ABI, functionName: "deals", args: [BigInt(id)] });
  let terms = {};
  try {
    terms = JSON.parse(d[14]);
  } catch {
    /* free-text terms */
  }
  return {
    id: Number(id),
    status: STATUS[d[9]],
    deadline: Number(d[4]) * 1000,
    deliveredAt: Number(d[6]) * 1000,
    reviewWindow: Number(d[5]) * 1000,
    evidenceURI: d[15],
    kind: terms.kind,
    disclosure: !!terms.disclosure,
    mustMention: terms.mustMention || "",
    stayUpDays: Number(terms.stayUpDays) || 0,
    sellerHandle: terms.sellerHandle || "",
  };
}

async function scanNewDeliveries(client, escrow, startBlock) {
  const latest = await client.getBlockNumber();
  let from = state.cursor ? BigInt(state.cursor) + 1n : BigInt(startBlock);
  while (from <= latest) {
    const to = from + 1999n > latest ? latest : from + 1999n;
    const logs = await client.getLogs({ address: escrow, event: DELIVERED, fromBlock: from, toBlock: to });
    for (const l of logs) {
      const id = Number(l.args.id);
      state.watch[id] ??= { url: l.args.evidenceURI, firstSeen: Date.now(), nextCheck: 0 };
      console.log(`watching deal #${id}: ${l.args.evidenceURI}`);
    }
    state.cursor = to.toString();
    from = to + 1n;
  }
  saveState();
}

// ------------------------------------------------------------------ checking

async function notify(payload) {
  if (!env.WEBHOOK_URL) return;
  try {
    await fetch(env.WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  } catch (e) {
    console.error("webhook failed", e.message);
  }
}

async function checkDeal(client, escrow, signer, id, w) {
  const deal = await readDeal(client, escrow, id);
  const now = Date.now();
  if (!["Delivered", "Disputed"].includes(deal.status)) {
    delete state.watch[id]; // settled
    return;
  }
  if (deal.kind !== "influencer") {
    w.nextCheck = Infinity;
    return;
  }
  const post = await fetchPost(w.url, env);
  w.supported = post.supported;
  if (post.text) w.text = post.text;
  if (post.postedAt) w.postedAt = post.postedAt;
  if (post.author) w.author = post.author;
  if (!post.live && !w.removedAt) w.removedAt = now;
  if (post.live && w.removedAt && !w.removalConfirmed) w.removedAt = null; // transient outage, it's back
  if (!post.live && w.removedAt && now - w.removedAt > 2 * RECHECK_MS) w.removalConfirmed = true;

  const result = buildReport(deal, { url: w.url, ...w }, now);
  const body = {
    chainId: CHAIN_ID,
    escrow,
    dealId: Number(id),
    url: w.url,
    checkedAt: now,
    platformData: post.supported,
    ...result,
  };
  const signature = await signer.signMessage({ message: JSON.stringify(body) });
  fs.writeFileSync(reportPath(id), JSON.stringify({ ...body, signer: signer.address, signature }, null, 2));

  if (result.failed && !w.alerted) {
    w.alerted = true;
    await notify({ text: `Cry Escrow deal #${id}: ${result.summary}`, dealId: Number(id), checks: result.checks });
  }
  // keep watching until the stay-up period is over (or the review window ends), then stop
  const stayUntil = (w.postedAt || deal.deliveredAt) + deal.stayUpDays * 86_400_000;
  w.nextCheck = now >= Math.max(stayUntil, deal.deliveredAt + deal.reviewWindow) ? Infinity : now + RECHECK_MS;
}

// ------------------------------------------------------------------ http

function serve() {
  const origin = env.ALLOWED_ORIGIN || "*";
  http
    .createServer((req, res) => {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("content-type", "application/json");
      const m = req.url.match(/^\/reports\/(\d+)\/(\d+)$/);
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, chainId: CHAIN_ID, watching: Object.keys(state.watch).length, cursor: state.cursor }));
      if (m && Number(m[1]) === CHAIN_ID && fs.existsSync(reportPath(m[2]))) return res.end(fs.readFileSync(reportPath(m[2])));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    })
    .listen(PORT, () => console.log(`verifier http on :${PORT}`));
}

// ------------------------------------------------------------------ main

async function main() {
  if (!env.VERIFIER_KEY) throw new Error("Set VERIFIER_KEY (a dedicated key used only to sign reports)");
  const signer = privateKeyToAccount(env.VERIFIER_KEY);
  const { escrow, deployBlock } = loadEscrow();
  const client = createPublicClient({ transport: httpTransport(env.RPC_URL || "https://sepolia.base.org") });
  if (!env.X_BEARER_TOKEN) console.warn("No X_BEARER_TOKEN: X posts get liveness checks only.");
  if (!env.YOUTUBE_API_KEY) console.warn("No YOUTUBE_API_KEY: YouTube videos get liveness checks only.");
  console.log(`verifier for ${escrow} on chain ${CHAIN_ID}, signer ${signer.address}`);
  serve();
  for (;;) {
    try {
      await scanNewDeliveries(client, escrow, deployBlock);
      for (const [id, w] of Object.entries(state.watch)) {
        if (Date.now() < (w.nextCheck ?? 0)) continue;
        try {
          await checkDeal(client, escrow, signer, id, w);
        } catch (e) {
          console.error(`deal #${id}:`, e.message);
          w.nextCheck = Date.now() + 5 * 60_000;
        }
      }
      saveState();
    } catch (e) {
      console.error("loop:", e.message);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
