// Keeper: moves deals along when a deadline or window passes, so nobody has to babysit them.
// Every action here is also open to anyone (or to the parties) in the program; the keeper only
// gets first go at committing randomness for reviewer draws.
//
//   node scripts/keeper.js --cluster devnet [--once] [--keypair .keys/keeper.json]
//
// What it does each pass:
//   disputes  commit Switchboard randomness -> reveal + draw panel -> seat -> count votes,
//             or resolve without a panel once max_draw_delay passes
//   deals     auto-release after the review window, refund ghosted buyers, execute unappealed
//             rulings, and push payouts to parties whose token account already exists
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as sb from "@switchboard-xyz/on-demand";
import { arg, chainTime, cluster, connect, enumName, loadKeypair, pdas, readDeployment, sleep } from "./lib.js";
import { alertsEnabled, alertsPassDone, roundAlerts, wantsRuling } from "./alerts.js";

const c = cluster();
const keeper = loadKeypair(arg("keypair", process.env.KEEPER_KEYPAIR || ".keys/keeper.json"));
const { conn, program, provider } = connect(c, keeper);
const d0 = readDeployment(c);
if (!d0) throw new Error(`No deployment for ${c}`);
const P = pdas(program.programId);
const POOL = new PublicKey(d0.pool);
const PRIORITY = Number(process.env.PRIORITY_FEE ?? 20_000);
const MAX_COMMITS = 5;
const log = (...a) => console.log(new Date().toISOString(), ...a);

let sbProgram = null;
let queue = null;
async function switchboard() {
  if (c === "localnet") return null; // no Switchboard oracles on a local validator
  if (!sbProgram) {
    const pid = c === "devnet" ? sb.ON_DEMAND_DEVNET_PID : sb.ON_DEMAND_MAINNET_PID;
    sbProgram = await sb.AnchorUtils.loadProgramFromConnection(conn, provider.wallet, pid);
    queue = c === "devnet" ? sb.ON_DEMAND_DEVNET_QUEUE : sb.ON_DEMAND_MAINNET_QUEUE;
  }
  return sbProgram;
}

async function send(ixs, signers = [], label = "") {
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY }),
    ...ixs
  );
  const sig = await sendAndConfirmTransaction(conn, tx, [keeper, ...signers], { commitment: "confirmed" });
  log(`✓ ${label} ${sig}`);
  return sig;
}

const jurorMetas = (r) =>
  r.jurors.slice(0, r.jurorCount).map((j) => ({ pubkey: P.stake(j), isSigner: false, isWritable: true }));

async function randomnessState(r) {
  if (r.randomness.equals(PublicKey.default)) return "none";
  const info = await conn.getAccountInfo(r.randomness);
  if (!info) return "gone";
  const seed = info.data.readBigUInt64LE(104);
  const reveal = info.data.readBigUInt64LE(144);
  if (seed !== BigInt(r.seedSlot.toString())) return "recommitted";
  return reveal > seed ? "revealed" : "committed";
}

async function handleRound(dealKey, deal, roundKey, r, now, cfg) {
  const base = { config: P.config, deal: dealKey, round: roundKey };
  if (r.jurorCount === 0) {
    if (now >= Number(r.openedAt) + Number(cfg.maxDrawDelay)) {
      await send([await program.methods.resolveStalled().accountsStrict(base).instruction()], [], `resolve stalled ${dealKey}`);
      return;
    }
    const sbp = await switchboard();
    if (!sbp) return log(`dispute ${dealKey}: waiting for a panel (no Switchboard on ${c})`);
    const state = await randomnessState(r);
    if (state === "revealed" || state === "committed") {
      // ask the oracle to reveal, and draw in the same transaction
      try {
        const reveal = await new sb.Randomness(sbp, r.randomness).revealIx(keeper.publicKey);
        const draw = await program.methods.drawJurors().accountsStrict({ ...base, randomness: r.randomness, pool: POOL }).instruction();
        await send(state === "revealed" ? [draw] : [reveal, draw], [], `draw ${dealKey}`);
        return;
      } catch (e) {
        if (state === "revealed") throw e;
        log(`reveal not ready for ${dealKey}: ${e.message.split("\n")[0]}`);
      }
    }
    const due = r.drawCommits === 0 || now >= Number(r.requestedAt) + Number(cfg.redrawDelay);
    if (state !== "revealed" && due && r.drawCommits < MAX_COMMITS) {
      const rngKp = Keypair.generate();
      const [rng, createIx] = await sb.Randomness.create(sbp, rngKp, queue, keeper.publicKey);
      await send([createIx], [rngKp], `create randomness ${rng.pubkey}`);
      const commitIx = await rng.commitIx(queue, keeper.publicKey);
      const req = await program.methods.requestDraw().accountsStrict({
        signer: keeper.publicKey, ...base, randomness: rng.pubkey,
        previous: r.randomness.equals(PublicKey.default) ? null : r.randomness, pool: POOL,
      }).instruction();
      await send([commitIx, req], [], `commit draw ${dealKey}`);
    }
    return;
  }
  if (!r.seated) {
    const ix = await program.methods.seatJurors().accountsStrict(base).remainingAccounts(jurorMetas(r)).instruction();
    await send([ix], [], `seat ${dealKey}`);
    return;
  }
  const revealed = r.sellerVotes + r.buyerVotes;
  if (now >= Number(r.revealEnd) || revealed === r.jurorCount) {
    const ix = await program.methods.tally().accountsStrict({
      ...base, pool: POOL, cryMint: cfg.cryMint, stakeVault: P.stakeVault, tokenProgram: TOKEN_PROGRAM_ID,
    }).remainingAccounts(jurorMetas(r)).instruction();
    await send([ix], [], `tally ${dealKey}`);
  }
}

async function pushClaims(dealKey, d, cfg) {
  const parties = [
    ["buyer", d.buyer, d.owedBuyerUsdc, d.owedBuyerCry],
    ["seller", d.seller, d.owedSellerUsdc, d.owedSellerCry],
    ["treasury", cfg.treasury, d.owedTreasuryUsdc, null],
  ];
  for (const [party, owner, u, k] of parties) {
    if (u.isZero() && (!k || k.isZero())) continue;
    const toUsdc = getAssociatedTokenAddressSync(cfg.usdcMint, owner, true);
    const toCry = k && !k.isZero() ? getAssociatedTokenAddressSync(cfg.cryMint, owner, true) : null;
    // only pay into accounts that already exist: the keeper doesn't fund other people's rent
    const infos = await conn.getMultipleAccountsInfo([toUsdc, ...(toCry ? [toCry] : [])]);
    if (infos.some((x) => !x)) continue;
    const ix = await program.methods.claim({ [party]: {} }).accountsStrict({
      config: P.config, deal: dealKey, vault: P.vault(dealKey), bondVault: P.bond(dealKey), toUsdc, toCry,
      tokenProgram: TOKEN_PROGRAM_ID,
    }).instruction();
    await send([ix], [], `pay ${party} ${dealKey}`).catch((e) => log(`claim ${party} ${dealKey} failed: ${e.message}`));
  }
}

async function pass() {
  const now = await chainTime(conn);
  const cfg = await program.account.config.fetch(P.config);
  const deals = await program.account.deal.all();
  for (const { publicKey: key, account: d } of deals) {
    const status = enumName(d.status);
    const act = (name) => program.methods[name]().accountsStrict({ signer: keeper.publicKey, deal: key }).instruction();
    try {
      if (status === "delivered" && now >= Number(d.deliveredAt) + Number(d.reviewWindow)) {
        await send([await act("claimAfterReview")], [], `auto-release ${key}`);
      } else if (status === "active" && now > Number(d.deadline)) {
        await send([await act("refundGhosted")], [], `refund ghosted ${key}`);
      } else if (status === "disputed") {
        const roundKey = P.round(key, d.round);
        const r = await program.account.round.fetch(roundKey);
        await alert(key, r, now);
        if (!r.tallied) await handleRound(key, d, roundKey, r, now, cfg);
        else if (d.round === 1 && enumName(d.lastRuling) !== "none" && now >= Number(d.appealEnd)) {
          await send([await act("finalize")], [], `finalize ${key}`);
        }
      } else if (["released", "refunded", "split", "cancelled"].includes(status)) {
        // an appeal settles at its tally, so its ruling alert is sent from here
        if (d.round > 0 && wantsRuling(key, d.round)) {
          const r = await program.account.round.fetchNullable(P.round(key, d.round));
          if (r) await alert(key, r, now);
        }
        await pushClaims(key, d, cfg);
      }
    } catch (e) {
      log(`deal ${key} (${status}): ${e.message.split("\n")[0]}`);
    }
  }
  alertsPassDone();
}

// Telegram problems are logged, never allowed to stop the keeper's real work.
async function alert(key, r, now) {
  await roundAlerts(key, r, now).catch((e) => log(`alerts: ${key}: ${e.message}`));
}

log(`keeper ${keeper.publicKey.toBase58()} on ${c}${alertsEnabled ? " · Telegram alerts on" : ""}`);
const cfg = await program.account.config.fetch(P.config);
if (!cfg.keeper.equals(keeper.publicKey)) log("note: this key isn't the configured keeper; it can only commit draws after the public delay");
do {
  await pass().catch((e) => log("pass failed:", e.message));
  if (arg("once")) break;
  await sleep(Number(process.env.KEEPER_INTERVAL_MS || 20_000));
} while (true);
