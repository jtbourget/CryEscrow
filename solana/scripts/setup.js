// Deploy + initialize Cry Escrow on localnet or devnet with test mints, and write the addresses
// to solana/deployments/<cluster>.json and web/src/chain/deployments.json.
//
//   node scripts/setup.js --cluster localnet [--reviewers 5]
//   node scripts/setup.js --cluster devnet [--mock-usdc]
//
// Mainnet is refused on purpose: launch goes through the multisig process in docs/LAUNCH.md.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, createMint, getOrCreateAssociatedTokenAccount, mintTo,
} from "@solana/spl-token";
import {
  BN, CIRCLE_DEVNET_USDC, RPC, arg, cluster, connect, idl, loadKeypair, pdas, readDeployment, rel, writeDeployment,
} from "./lib.js";

const POOL_SIZE = 8 + 8 + 1024 * 40;
const HOUR = 3600, DAY = 86400;
const usdc = (n) => new BN(Math.round(n * 1e6));
const cry = (n) => new BN(n).mul(new BN(10).pow(new BN(9)));

/** Test-cluster parameters: shortest periods the program allows, so flows can be tried in a day or two. */
const params = () => ({
  feeBps: 200, stakerFeeBps: 100, bondSlashBps: 5000, jurorSlashBps: 1000,
  discountThreshold: cry(1_000), minReviewerStake: cry(1_000),
  disputeFee: usdc(15), appealFee: usdc(40), minDeal: usdc(5), maxDeal: usdc(50_000),
  commitPeriod: new BN(12 * HOUR), revealPeriod: new BN(12 * HOUR), appealPeriod: new BN(12 * HOUR),
  unstakeCooldown: new BN(2 * DAY), maxDrawDelay: new BN(DAY), redrawDelay: new BN(600), joinDelay: new BN(0),
});

const c = cluster();
if (c === "mainnet-beta") {
  console.error("Refusing mainnet. Mainnet launch uses a Squads multisig and an audited build: see docs/LAUNCH.md.");
  process.exit(1);
}
const payer = loadKeypair(".keys/dev-wallet.json", { create: true });
const keeper = loadKeypair(".keys/keeper.json", { create: true });
const programKp = loadKeypair("target/deploy/cry_escrow-keypair.json");
const { conn, program } = connect(c, payer);
const programId = programKp.publicKey;
if (programId.toBase58() !== idl.address) throw new Error("Program keypair doesn't match the IDL address. Rebuild.");
const P = pdas(programId);
console.log(`cluster   ${c} (${process.env.RPC_URL || RPC[c]})`);
console.log(`payer     ${payer.publicKey.toBase58()}`);
console.log(`program   ${programId.toBase58()}`);

// ---------------------------------------------------------------- SOL
const bal = await conn.getBalance(payer.publicKey);
if (c === "localnet" && bal < 50 * LAMPORTS_PER_SOL) {
  await conn.confirmTransaction(await conn.requestAirdrop(payer.publicKey, 100 * LAMPORTS_PER_SOL));
  await conn.confirmTransaction(await conn.requestAirdrop(keeper.publicKey, 10 * LAMPORTS_PER_SOL));
} else if (c === "devnet" && bal < 6 * LAMPORTS_PER_SOL && !(await conn.getAccountInfo(programId))) {
  console.error(`Deploying needs ~6 devnet SOL. Fund ${payer.publicKey.toBase58()} at https://faucet.solana.com and rerun.`);
  process.exit(1);
}

// ---------------------------------------------------------------- deploy
if (!(await conn.getAccountInfo(programId))) {
  // devnet builds must use Switchboard's devnet program id: `npm run build:devnet`
  const so = c === "devnet" ? rel("target/devnet/cry_escrow.so") : rel("target/deploy/cry_escrow.so");
  if (!existsSync(so)) throw new Error(`Missing ${so}. Run ${c === "devnet" ? "npm run build:devnet" : "npm run build"} first.`);
  console.log(`deploying ${so}…`);
  const r = spawnSync("solana", [
    "program", "deploy", so, "--program-id", rel("target/deploy/cry_escrow-keypair.json"),
    "--url", process.env.RPC_URL || RPC[c], "--keypair", rel(".keys/dev-wallet.json"),
    "--upgrade-authority", rel(".keys/dev-wallet.json"),
  ], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status || 1);
}

// ---------------------------------------------------------------- mints
const prev = readDeployment(c) || {};
async function mintExists(m) {
  return !!m && !!(await conn.getAccountInfo(new PublicKey(m)));
}
let usdcMint = prev.usdcMint;
if (!(await mintExists(usdcMint))) {
  usdcMint = c === "devnet" && !arg("mock-usdc") ? CIRCLE_DEVNET_USDC
    : (await createMint(conn, payer, payer.publicKey, null, 6)).toBase58();
}
let cryMint = prev.cryMint;
if (!(await mintExists(cryMint))) cryMint = (await createMint(conn, payer, payer.publicKey, null, 9)).toBase58();
console.log(`usdc      ${usdcMint}${usdcMint === CIRCLE_DEVNET_USDC ? " (Circle devnet: get test USDC at https://faucet.circle.com)" : " (mock, mint with npm run faucet)"}`);
console.log(`cry       ${cryMint} (test token)`);

// ---------------------------------------------------------------- initialize
let pool = prev.pool;
const cfg = await program.account.config.fetchNullable(P.config);
if (cfg) {
  pool = cfg.pool.toBase58();
  if (cfg.usdcMint.toBase58() !== usdcMint || cfg.cryMint.toBase58() !== cryMint) {
    throw new Error("Program is already initialized with different mints. Use a fresh program id or cluster.");
  }
  console.log("config    already initialized");
} else {
  const poolKp = Keypair.generate();
  const createPool = SystemProgram.createAccount({
    fromPubkey: payer.publicKey, newAccountPubkey: poolKp.publicKey, space: POOL_SIZE, programId,
    lamports: await conn.getMinimumBalanceForRentExemption(POOL_SIZE),
  });
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
  await program.methods
    .initialize(payer.publicKey, payer.publicKey, keeper.publicKey, params())
    .accountsStrict({
      admin: payer.publicKey, config: P.config, pool: poolKp.publicKey, usdcMint: new PublicKey(usdcMint),
      cryMint: new PublicKey(cryMint), stakeVault: P.stakeVault, program: programId, programData,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .preInstructions([createPool])
    .signers([poolKp])
    .rpc();
  pool = poolKp.publicKey.toBase58();
  console.log(`config    initialized (treasury + guardian = payer, keeper = ${keeper.publicKey.toBase58()})`);
}

writeDeployment(c, { programId: programId.toBase58(), usdcMint, cryMint, pool, keeper: keeper.publicKey.toBase58() });
console.log(`wrote     solana/deployments/${c}.json and web/src/chain/deployments.json`);

// ---------------------------------------------------------------- reviewers (test clusters)
const n = Number(arg("reviewers", c === "localnet" ? 5 : 0));
for (let i = 0; i < n; i++) {
  const r = loadKeypair(`.keys/reviewer-${i + 1}.json`, { create: true });
  if (await program.account.stake.fetchNullable(P.stake(r.publicKey))) continue;
  if (c === "localnet") await conn.confirmTransaction(await conn.requestAirdrop(r.publicKey, 2 * LAMPORTS_PER_SOL));
  else {
    const fund = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: r.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL });
    await sendAndConfirmTransaction(conn, new Transaction().add(fund), [payer]);
  }
  const acct = await getOrCreateAssociatedTokenAccount(conn, payer, new PublicKey(cryMint), r.publicKey);
  await mintTo(conn, payer, new PublicKey(cryMint), acct.address, payer, BigInt(2_000) * 10n ** 9n);
  const { program: rp } = connect(c, r);
  await rp.methods.stake(cry(2_000)).accountsStrict({
    owner: r.publicKey, config: P.config, stake: P.stake(r.publicKey), stakeVault: P.stakeVault, ownerCry: acct.address,
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).rpc();
  await rp.methods.joinPool().accountsStrict({
    owner: r.publicKey, config: P.config, stake: P.stake(r.publicKey), pool: new PublicKey(pool),
  }).rpc();
  console.log(`reviewer  ${r.publicKey.toBase58()} staked 2,000 CRY and joined the pool`);
}
console.log("done");
