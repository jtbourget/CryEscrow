// Cry Escrow verifier: watches Delivered deals on Solana, checks the post on its platform,
// re-checks until the stay-up period is over, and serves signed reports over HTTP.
//
// Env: HOST, CLUSTER, RPC_URL, PROGRAM_ID (or DEPLOYMENT_FILE), VERIFIER_KEYPAIR,
//      X_BEARER_TOKEN, YOUTUBE_API_KEY, WEBHOOK_URL, PORT, DATA_DIR, POLL_MS, RECHECK_MINUTES, ALLOWED_ORIGIN
import "./env.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { Program } from "@coral-xyz/anchor";
import bs58 from "bs58";
import { fetchPost } from "./platforms.js";
import { buildReport } from "./checks.js";
import { loadSigner } from "./sign.js";

const env = process.env;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(env.DATA_DIR || "data");
const CLUSTER = env.CLUSTER || "devnet";
const RPC = { localnet: "http://127.0.0.1:8899", devnet: "https://api.devnet.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com" };
const POLL_MS = Number(env.POLL_MS || 15_000);
const RECHECK_MS = Number(env.RECHECK_MINUTES || 60) * 60_000;
const PORT = Number(env.PORT || 8787);
const idl = JSON.parse(fs.readFileSync(env.IDL_FILE || path.join(HERE, "../../web/src/chain/idl.json"), "utf8"));
// Program's coder decodes with camelCase names (deliveredAt, reviewWindow…), like the web app
const coder = new Program(idl, { connection: null }).coder.accounts;
const STATUS = idl.types.find((t) => t.name === "Status").type.variants.map((v) => v.name);
const STATUS_OFFSET = 148; // 8 discriminator + buyer, seller, nonce … appeal_fee (checked on decode)
const DEAL_ID = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function programId() {
  if (env.PROGRAM_ID) return new PublicKey(env.PROGRAM_ID);
  const file = env.DEPLOYMENT_FILE || path.join(HERE, "../../solana/deployments", `${CLUSTER}.json`);
  return new PublicKey(JSON.parse(fs.readFileSync(file, "utf8")).programId);
}

// ------------------------------------------------------------------ storage

fs.mkdirSync(path.join(DATA, "reports"), { recursive: true });
const stateFile = path.join(DATA, "state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { watch: {} };
const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const reportPath = (id) => path.join(DATA, "reports", `${CLUSTER}-${id}.json`);

// ------------------------------------------------------------------ chain

/** Chain time in ms from the Clock sysvar, so "stayed up N days" matches the program's clock. */
async function chainNow(conn) {
  const info = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
  return Number(info.data.readBigInt64LE(32)) * 1000;
}

function shapeDeal(id, d) {
  let terms = {};
  try {
    terms = JSON.parse(d.terms);
  } catch {
    /* free-text terms */
  }
  return {
    id,
    status: STATUS.find((n) => n.toLowerCase() === Object.keys(d.status)[0]),
    deadline: Number(d.deadline) * 1000,
    deliveredAt: Number(d.deliveredAt) * 1000,
    reviewWindow: Number(d.reviewWindow) * 1000,
    evidenceURI: d.evidence,
    kind: terms.kind,
    disclosure: !!terms.disclosure,
    mustMention: terms.mustMention || "",
    stayUpDays: Number(terms.stayUpDays) || 0,
    sellerHandle: terms.sellerHandle || "",
  };
}

async function readDeal(conn, id) {
  const info = await conn.getAccountInfo(new PublicKey(id));
  return info ? shapeDeal(id, coder.decode("deal", info.data)) : null;
}

/** Find deals that are Delivered (or Disputed) and start watching them. */
async function scanDeliveries(conn, pid) {
  for (const name of ["Delivered", "Disputed"]) {
    const accounts = await conn.getProgramAccounts(pid, {
      filters: [
        { memcmp: coder.memcmp("deal") },
        { memcmp: { offset: STATUS_OFFSET, bytes: bs58.encode([STATUS.indexOf(name)]) } },
      ],
    });
    for (const { pubkey, account } of accounts) {
      const id = pubkey.toBase58();
      const d = shapeDeal(id, coder.decode("deal", account.data));
      if (d.status !== name || !d.evidenceURI) continue; // layout guard
      if (!state.watch[id]) {
        state.watch[id] = { url: d.evidenceURI, firstSeen: Date.now(), nextCheck: 0 };
        console.log(`watching deal ${id}: ${d.evidenceURI}`);
      }
    }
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

async function checkDeal(conn, pid, signer, id, w) {
  const deal = await readDeal(conn, id);
  const now = await chainNow(conn);
  if (!deal || !["Delivered", "Disputed"].includes(deal.status)) {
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
  const wallNow = Date.now();

  const result = buildReport(deal, { url: w.url, ...w }, now);
  const body = {
    cluster: CLUSTER,
    program: pid.toBase58(),
    deal: id,
    url: w.url,
    checkedAt: now,
    platformData: post.supported,
    ...result,
  };
  const signature = signer.sign(JSON.stringify(body));
  fs.writeFileSync(reportPath(id), JSON.stringify({ ...body, signer: signer.publicKey, signature }, null, 2));

  if (result.failed && !w.alerted) {
    w.alerted = true;
    await notify({ text: `Cry Escrow deal ${id}: ${result.summary}`, deal: id, checks: result.checks });
  }
  // keep watching until the stay-up period is over (or the review window ends), then stop
  const stayUntil = (w.postedAt || deal.deliveredAt) + deal.stayUpDays * 86_400_000;
  w.nextCheck = now >= Math.max(stayUntil, deal.deliveredAt + deal.reviewWindow) ? Infinity : wallNow + RECHECK_MS;
}

// ------------------------------------------------------------------ http

function serve(signer) {
  const origin = env.ALLOWED_ORIGIN || "*";
  http
    .createServer((req, res) => {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("content-type", "application/json");
      const m = req.url.match(/^\/reports\/([a-z-]+)\/([^/?]+)$/);
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, cluster: CLUSTER, signer: signer.publicKey, watching: Object.keys(state.watch).length }));
      if (m && m[1] === CLUSTER && DEAL_ID.test(m[2]) && fs.existsSync(reportPath(m[2]))) return res.end(fs.readFileSync(reportPath(m[2])));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    })
    .listen(PORT, env.HOST || "0.0.0.0", () => console.log(`verifier http on ${env.HOST || "0.0.0.0"}:${PORT}`));
}

// ------------------------------------------------------------------ main

async function main() {
  const signer = loadSigner(env);
  const pid = programId();
  const conn = new Connection(env.RPC_URL || RPC[CLUSTER], "confirmed");
  if (!env.X_BEARER_TOKEN) console.warn("No X_BEARER_TOKEN: X posts get liveness checks only.");
  if (!env.YOUTUBE_API_KEY) console.warn("No YOUTUBE_API_KEY: YouTube videos get liveness checks only.");
  console.log(`verifier for ${pid.toBase58()} on ${CLUSTER}, signer ${signer.publicKey}`);
  serve(signer);
  for (;;) {
    try {
      await scanDeliveries(conn, pid);
      for (const [id, w] of Object.entries(state.watch)) {
        if (Date.now() < (w.nextCheck ?? 0)) continue;
        try {
          await checkDeal(conn, pid, signer, id, w);
        } catch (e) {
          console.error(`deal ${id}:`, e.message);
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
