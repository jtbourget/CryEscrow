// Mainnet launch helper (docs/LAUNCH.md phase 3). Nothing is sent unless a command says so and you pass --send.
// The multisig signs `initialize` in Squads; this script only prepares and checks.
//
//   node scripts/mainnet.js params                     check mainnet-params.json against the program's bounds
//   node scripts/mainnet.js create-pool --payer <kp>   plan the pool account; add --send to create it (any wallet may pay)
//   node scripts/mainnet.js init-tx --vault <squads vault> --guardian <pk> --keeper <pk> --cry-mint <mint> --pool <pk>
//                                                      check everything on-chain, simulate initialize as the vault,
//                                                      and print the transaction to import into Squads
//   node scripts/mainnet.js status                     read-only check of the live config; writes deployments/<cluster>.json
//
// Options: --cluster (default mainnet-beta), --params <file>, --treasury <pk> (default: vault).
// RPC_URL should be a paid mainnet RPC. Test the whole flow on localnet first:
//   init-tx ... --cluster localnet --execute-with .keys/dev-wallet.json   (refused on mainnet)
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getMint } from "@solana/spl-token";
import { BN, RPC, arg, connect, idl, loadKeypair, pdas, readDeployment, rel, writeDeployment } from "./lib.js";
import anchor from "@coral-xyz/anchor";

const USDC_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const POOL_SIZE = 8 + 8 + 1024 * 40; // discriminator + len/pad + 1024 entries
const DAY = 86_400;
// mirror of Params::validate in programs/cry_escrow/src/lib.rs
const MAX_FEE_BPS = 500, BPS = 10_000, MIN_PHASE = 12 * 3600, MAX_PHASE = 14 * DAY, PUBLIC_DRAW_FACTOR = 6;

const cmd = process.argv[2];
const c = arg("cluster", "mainnet-beta");
if (!RPC[c]) throw new Error(`Unknown cluster ${c}`);
const mainnet = c === "mainnet-beta";
const say = (...a) => console.log(...a);
class Stop extends Error {}
// set the exit code and unwind (process.exit with open sockets crashes Node on Windows)
const fail = (m) => { console.error(`\n✕ ${m}`); process.exitCode = 1; throw new Stop(m); };
const pk = (name, required = true) => {
  const v = arg(name);
  if (!v || v === true) { if (required) fail(`--${name} <address> is required`); return null; }
  try { return new PublicKey(v); } catch { fail(`--${name} isn't a valid address: ${v}`); }
};

// ------------------------------------------------------------------ params

function duration(v, name) {
  const m = /^(\d+)\s*(s|m|h|d)?$/.exec(String(v));
  if (!m) fail(`${name}: use a duration like 30m, 12h or 2d (got ${v})`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: DAY }[m[2] || "s"];
}
const units = (n, decimals, name) => {
  if (n === null || n === undefined) fail(`${name} isn't set in the params file. Decide it (it depends on CRY's supply and price) and fill it in.`);
  if (!(Number(n) > 0)) fail(`${name} must be a positive number`);
  return new BN(Math.round(Number(n) * 10 ** decimals).toString());
};

function loadParams(cryDecimals = 9) {
  const file = rel(arg("params", "mainnet-params.json"));
  const p = JSON.parse(readFileSync(file, "utf8"));
  const out = {
    feeBps: p.feeBps, stakerFeeBps: p.stakerFeeBps, bondSlashBps: p.bondSlashBps, jurorSlashBps: p.jurorSlashBps,
    discountThreshold: units(p.discountThresholdCry, cryDecimals, "discountThresholdCry"),
    minReviewerStake: units(p.minReviewerStakeCry, cryDecimals, "minReviewerStakeCry"),
    disputeFee: units(p.disputeFeeUsdc, 6, "disputeFeeUsdc"), appealFee: units(p.appealFeeUsdc, 6, "appealFeeUsdc"),
    minDeal: units(p.minDealUsdc, 6, "minDealUsdc"), maxDeal: units(p.maxDealUsdc, 6, "maxDealUsdc"),
    commitPeriod: new BN(duration(p.commitPeriod, "commitPeriod")), revealPeriod: new BN(duration(p.revealPeriod, "revealPeriod")),
    appealPeriod: new BN(duration(p.appealPeriod, "appealPeriod")), unstakeCooldown: new BN(duration(p.unstakeCooldown, "unstakeCooldown")),
    maxDrawDelay: new BN(duration(p.maxDrawDelay, "maxDrawDelay")), redrawDelay: new BN(duration(p.redrawDelay, "redrawDelay")),
    joinDelay: new BN(duration(p.joinDelay, "joinDelay")),
  };
  const n = (k) => Number(out[k].toString());
  const u = 1e6;
  const rules = [
    [out.feeBps <= MAX_FEE_BPS, `feeBps ≤ ${MAX_FEE_BPS}`],
    [out.stakerFeeBps <= out.feeBps, "stakerFeeBps ≤ feeBps"],
    [out.bondSlashBps <= BPS, "bondSlashBps ≤ 10000"],
    [out.jurorSlashBps <= 2000, "jurorSlashBps ≤ 2000"],
    [n("disputeFee") <= 500 * u, "disputeFee ≤ 500 USDC"],
    [n("appealFee") <= 1000 * u, "appealFee ≤ 1000 USDC"],
    [n("minDeal") <= n("maxDeal"), "minDeal ≤ maxDeal"],
    ...["commitPeriod", "revealPeriod", "appealPeriod"].map((k) => [n(k) >= MIN_PHASE && n(k) <= MAX_PHASE, `${k} between 12h and 14d`]),
    [n("unstakeCooldown") >= DAY && n("unstakeCooldown") <= 30 * DAY, "unstakeCooldown between 1d and 30d"],
    [n("maxDrawDelay") >= DAY && n("maxDrawDelay") <= 30 * DAY, "maxDrawDelay between 1d and 30d"],
    [n("redrawDelay") >= 60 && n("redrawDelay") <= DAY, "redrawDelay between 1m and 1d"],
    [n("redrawDelay") * PUBLIC_DRAW_FACTOR * 2 <= n("maxDrawDelay"), "redrawDelay × 12 ≤ maxDrawDelay (public draw fallback)"],
    [n("joinDelay") >= 0 && n("joinDelay") <= 7 * DAY, "joinDelay between 0 and 7d"],
    [n("unstakeCooldown") > n("commitPeriod") + n("revealPeriod"), "unstakeCooldown > commit + reveal"],
  ];
  const bad = rules.filter(([ok]) => !ok).map(([, m]) => m);
  if (bad.length) fail(`params break the program's bounds:\n  - ${bad.join("\n  - ")}`);
  return { params: out, raw: p, file };
}

function showParams({ raw, file }) {
  say(`params    ${file}`);
  for (const [k, v] of Object.entries(raw)) if (!k.startsWith("_")) say(`  ${k.padEnd(22)} ${v}`);
  say("✓ params are within the program's bounds");
}

// ------------------------------------------------------------------ on-chain checks

async function checkProgram(conn, programId, vault) {
  const info = await conn.getAccountInfo(programId);
  if (!info) fail(`program ${programId} isn't deployed on ${c}`);
  if (!info.owner.equals(LOADER)) fail("program isn't owned by the upgradeable loader");
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER)[0];
  const pd = await conn.getAccountInfo(programData);
  // ProgramData: u32 tag, u64 slot, Option<Pubkey> authority, then the ELF
  const hasAuth = pd.data[12] === 1;
  const auth = hasAuth ? new PublicKey(pd.data.subarray(13, 45)) : null;
  const elf = pd.data.subarray(45);
  let end = elf.length; while (end > 0 && elf[end - 1] === 0) end--;
  const hash = createHash("sha256").update(elf.subarray(0, end)).digest("hex");
  say(`program   ${programId} (code sha256 ${hash.slice(0, 16)}…; compare with solana-verify)`);
  say(`authority ${auth ? auth.toBase58() : "none (immutable)"}`);
  if (vault && (!auth || !auth.equals(vault))) {
    fail(`the upgrade authority must be the Squads vault before initialize:\n  solana program set-upgrade-authority ${programId} --new-upgrade-authority ${vault} --skip-new-upgrade-authority-signer-check`);
  }
  return { programData, auth };
}

async function checkMint(conn, mint, label, decimals) {
  const m = await getMint(conn, mint).catch(() => fail(`${label} mint ${mint} doesn't exist on ${c} (or isn't an SPL Token classic mint)`));
  if (decimals !== undefined && m.decimals !== decimals) fail(`${label} mint has ${m.decimals} decimals, expected ${decimals}`);
  say(`${label.padEnd(9)} ${mint} · ${m.decimals} decimals · supply ${Number(m.supply) / 10 ** m.decimals} · mint authority ${m.mintAuthority?.toBase58() ?? "revoked"} · freeze ${m.freezeAuthority?.toBase58() ?? "none"}`);
  return m;
}

// ------------------------------------------------------------------ commands

async function main() {
const deployment = readDeployment(c);
const programId = new PublicKey(arg("program-id", deployment?.programId || idl.address));
if (!programId.equals(new PublicKey(idl.address))) {
  fail(`program id ${programId} doesn't match the IDL (${idl.address}). Set declare_id! to the mainnet id, rebuild, and run npm run idl.`);
}
const P = pdas(programId);
const dummy = Keypair.generate(); // read-only provider identity; never signs anything here
const { conn, program } = connect(c, dummy);
say(`cluster   ${c} (${process.env.RPC_URL || RPC[c]})`);
if (mainnet && !process.env.RPC_URL) say("note      set RPC_URL to a paid mainnet RPC; the public one rate-limits");

if (cmd === "params") {
  showParams(loadParams());
} else if (cmd === "create-pool") {
  const payerPath = arg("payer");
  if (!payerPath || payerPath === true) fail("--payer <keypair.json> is required (it only pays rent; it gets no power)");
  const payer = loadKeypair(payerPath);
  const keyFile = `.keys/${c}-pool.json`;
  const poolKp = loadKeypair(keyFile, { create: true }); // reused if the command is re-run
  const rent = await conn.getMinimumBalanceForRentExemption(POOL_SIZE);
  say(`pool      ${poolKp.publicKey} (keypair saved in solana/${keyFile})`);
  say(`size      ${POOL_SIZE} bytes, owner ${programId}, rent ${rent / LAMPORTS_PER_SOL} SOL paid by ${payer.publicKey}`);
  const existing = await conn.getAccountInfo(poolKp.publicKey);
  if (existing) {
    if (!existing.owner.equals(programId) || existing.data.length !== POOL_SIZE) fail("an account already exists at that address with the wrong owner or size");
    say("✓ pool account already exists. Pass it to init-tx with --pool");
  } else if (!arg("send")) {
    say("\ndry run. Add --send to create it.");
  } else {
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Number(process.env.PRIORITY_FEE || 10_000) }),
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: poolKp.publicKey, space: POOL_SIZE, lamports: rent, programId }),
    );
    const sig = await sendAndConfirmTransaction(conn, tx, [payer, poolKp]);
    say(`✓ created pool account: ${sig}`);
  }
} else if (cmd === "init-tx") {
  if (mainnet && arg("execute-with")) fail("--execute-with is for localnet/devnet rehearsals. On mainnet the Squads vault executes initialize.");
  const vault = pk("vault"), guardian = pk("guardian"), keeper = pk("keeper"), cryMint = pk("cry-mint"), pool = pk("pool");
  const treasury = pk("treasury", false) || vault;
  const usdcMint = mainnet ? new PublicKey(USDC_MAINNET) : pk("usdc-mint");
  if (guardian.equals(vault) && mainnet) say("warning   guardian = vault. LAUNCH.md recommends a separate hardware wallet so pausing is fast");
  if (keeper.equals(vault) || keeper.equals(guardian)) fail("the keeper must be its own hot key, not the vault or guardian");

  const { programData } = await checkProgram(conn, programId, vault);
  const vaultSol = await conn.getBalance(vault);
  if (vaultSol < 0.01 * LAMPORTS_PER_SOL) fail(`the vault ${vault} needs ~0.01 SOL to pay rent for the config and stake vault (has ${vaultSol / LAMPORTS_PER_SOL})`);
  if (await program.account.config.fetchNullable(P.config)) fail("the program is already initialized. Use status.");
  await checkMint(conn, usdcMint, "usdc", 6);
  const cry = await checkMint(conn, cryMint, "cry");
  if (cry.freezeAuthority) say("warning   CRY has a freeze authority. Consider revoking it so stakes and bonds can't be frozen");
  const poolInfo = await conn.getAccountInfo(pool);
  if (!poolInfo) fail(`pool ${pool} doesn't exist. Run create-pool first.`);
  if (!poolInfo.owner.equals(programId) || poolInfo.data.length !== POOL_SIZE || poolInfo.data.some((b) => b !== 0)) {
    fail(`pool ${pool} must be ${POOL_SIZE} zeroed bytes owned by the program`);
  }
  say(`pool      ${pool} ✓ zeroed, owned by the program`);
  const loaded = loadParams(cry.decimals);
  showParams(loaded);

  const ix = await program.methods
    .initialize(treasury, guardian, keeper, loaded.params)
    .accountsStrict({
      admin: vault, config: P.config, pool, usdcMint, cryMint, stakeVault: P.stakeVault, program: programId, programData,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .instruction();
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = new Transaction({ feePayer: vault, recentBlockhash: blockhash }).add(ix);

  // Simulate exactly as the vault would execute it (signature checks off: the vault signs inside Squads).
  const { value } = await conn.simulateTransaction(tx);
  if (value.err) fail(`initialize failed in simulation: ${JSON.stringify(value.err)}\n${(value.logs || []).join("\n")}`);
  say(`✓ simulated initialize as the vault: ${value.unitsConsumed ?? "?"} compute units`);
  say(`\nroles     admin + upgrade authority = ${vault}\n          treasury = ${treasury}\n          guardian = ${guardian}\n          keeper   = ${keeper}`);
  say(`\nThe vault pays rent for the config and stake vault (~0.004 SOL): keep a little SOL in it.`);

  const executeWith = arg("execute-with");
  if (executeWith && executeWith !== true) {
    const signer = loadKeypair(executeWith);
    if (!signer.publicKey.equals(vault)) fail("--execute-with must be the --vault key in a rehearsal");
    const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [signer]);
    say(`✓ executed (rehearsal): ${sig}`);
  } else {
    const ser = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    say("\nImport into Squads (Developers → Transaction builder / import), review, approve and execute:");
    say(`  base58: ${anchor.utils.bytes.bs58.encode(ser)}`);
    say(`  base64: ${ser.toString("base64")}`);
    say("\nAfter it executes: node scripts/mainnet.js status");
  }
} else if (cmd === "status") {
  await checkProgram(conn, programId);
  const cfg = await program.account.config.fetchNullable(P.config);
  if (!cfg) fail("not initialized yet");
  const dec = (await getMint(conn, cfg.cryMint)).decimals;
  const t = (v, d) => Number(v.toString()) / 10 ** d;
  say(`admin     ${cfg.admin}${cfg.pendingAdmin.equals(PublicKey.default) ? "" : ` (pending: ${cfg.pendingAdmin})`}`);
  say(`treasury  ${cfg.treasury}\nguardian  ${cfg.guardian}\nkeeper    ${cfg.keeper}\npool      ${cfg.pool}`);
  say(`usdc      ${cfg.usdcMint}${mainnet && cfg.usdcMint.toBase58() !== USDC_MAINNET ? "  ✕ NOT native USDC" : ""}\ncry       ${cfg.cryMint}`);
  say(`paused    ${cfg.paused}`);
  say(`fees      ${cfg.feeBps / 100}% (${cfg.stakerFeeBps / 100}% for stakers) · dispute ${t(cfg.disputeFee, 6)} · appeal ${t(cfg.appealFee, 6)} USDC`);
  say(`deals     ${t(cfg.minDeal, 6)}–${t(cfg.maxDeal, 6)} USDC · min reviewer stake ${t(cfg.minReviewerStake, dec)} CRY`);
  const pool = await conn.getAccountInfo(cfg.pool);
  say(`reviewers ${pool.data.readUInt32LE(8)} in the pool${mainnet && pool.data.readUInt32LE(8) < 15 ? " (seed at least 15 before opening)" : ""}`);
  const data = { programId: programId.toBase58(), usdcMint: cfg.usdcMint.toBase58(), cryMint: cfg.cryMint.toBase58(), pool: cfg.pool.toBase58(), keeper: cfg.keeper.toBase58() };
  writeDeployment(c, data);
  say(`✓ wrote solana/deployments/${c}.json and web/src/chain/deployments.json`);
} else {
  say(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(0, 14).join("\n"));
}
}

main().catch((e) => {
  if (!(e instanceof Stop)) { console.error(e); process.exitCode = 1; }
});
