// Test harness: runs the real program binary in LiteSVM (an in-process Solana VM) so tests can
// move the clock and fabricate Switchboard randomness accounts. No validator needed.
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { address as kitAddress, getTransactionDecoder } from "@solana/kit";
import {
  Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MintLayout, AccountLayout, MINT_SIZE, ACCOUNT_SIZE,
} from "@solana/spl-token";
import anchor from "@coral-xyz/anchor";

const { Program, BN } = anchor;
export { BN };

const ROOT = new URL("..", import.meta.url);
export const idl = JSON.parse(readFileSync(new URL("target/idl/cry_escrow.json", ROOT), "utf8"));
export const PROGRAM_ID = new PublicKey(idl.address);
const SO = new URL("target/deploy/cry_escrow.so", ROOT);
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const SB = new PublicKey("SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv");
const SB_DISC = Buffer.from([10, 66, 229, 135, 220, 239, 217, 114]);

export const USDC = (n) => BigInt(Math.round(n * 1e6));
export const CRY = (n) => BigInt(n) * 10n ** 9n;
export const HOUR = 3600, DAY = 86400;
export const POOL_SIZE = 8 + 8 + 1024 * 40;

export const program = new Program(idl, { connection: null, publicKey: PublicKey.default });
export const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const u64le = (n) => new BN(n.toString()).toArrayLike(Buffer, "le", 8);
export const configPda = pda(Buffer.from("config"));
export const stakeVaultPda = pda(Buffer.from("stake_vault"));
export const stakePda = (owner) => pda(Buffer.from("stake"), owner.toBuffer());
export const dealPda = (buyer, nonce) => pda(Buffer.from("deal"), buyer.toBuffer(), u64le(nonce));
export const vaultPda = (deal) => pda(Buffer.from("vault"), deal.toBuffer());
export const bondPda = (deal) => pda(Buffer.from("bond"), deal.toBuffer());
export const roundPda = (deal, n) => pda(Buffer.from("round"), deal.toBuffer(), Buffer.from([n]));

export const defaultParams = () => ({
  feeBps: 200, stakerFeeBps: 100, bondSlashBps: 5000, jurorSlashBps: 1000,
  discountThreshold: new BN(CRY(10_000).toString()),
  minReviewerStake: new BN(CRY(1_000).toString()),
  disputeFee: new BN(USDC(15).toString()), appealFee: new BN(USDC(40).toString()),
  minDeal: new BN(USDC(5).toString()), maxDeal: new BN(USDC(50_000).toString()),
  commitPeriod: new BN(DAY), revealPeriod: new BN(DAY), appealPeriod: new BN(2 * DAY),
  unstakeCooldown: new BN(7 * DAY), maxDrawDelay: new BN(3 * DAY),
  redrawDelay: new BN(HOUR), joinDelay: new BN(DAY),
});

/**
 * LiteSVM 1.x speaks @solana/kit types; Anchor's client builds web3.js v1 transactions.
 * This keeps the tests on web3.js and converts at the edge (addresses as strings, tx as wire bytes).
 */
class Svm {
  constructor() {
    this.inner = new LiteSVM();
    this.decoder = getTransactionDecoder();
  }
  setAccount(pubkey, { lamports, data, owner, executable }) {
    this.inner.setAccount({
      address: kitAddress(pubkey.toBase58()), data: Uint8Array.from(data), executable,
      lamports: BigInt(lamports), programAddress: kitAddress(owner.toBase58()), space: BigInt(data.length),
    });
  }
  getAccount(pubkey) {
    const a = this.inner.getAccount(kitAddress(pubkey.toBase58()));
    if (!a.exists) return null;
    return { data: a.data, owner: new PublicKey(a.programAddress), lamports: a.lamports, executable: a.executable };
  }
  airdrop(pubkey, lamports) { return this.inner.airdrop(kitAddress(pubkey.toBase58()), BigInt(lamports)); }
  minimumBalanceForRentExemption(n) { return this.inner.minimumBalanceForRentExemption(BigInt(n)); }
  latestBlockhash() { return this.inner.latestBlockhash(); }
  expireBlockhash() { this.inner.expireBlockhash(); }
  getClock() { return this.inner.getClock(); }
  setClock(c) { this.inner.setClock(c); }
  warpToSlot(s) { this.inner.warpToSlot(BigInt(s)); }
  sendTransaction(tx) { return this.inner.sendTransaction(this.decoder.decode(tx.serialize())); }
}

export class Env {
  constructor() {
    this.svm = new Svm();
    this.svm.warpToSlot(1000n);
    this.deployUpgradeable();
    this.admin = this.user(100);
    this.guardian = this.user(1);
    this.treasury = this.user(1);
    this.keeper = this.user(10);
    this.usdcMint = Keypair.generate().publicKey;
    this.cryMint = Keypair.generate().publicKey;
    this.putMint(this.usdcMint, 6);
    this.putMint(this.cryMint, 9);
    this.pool = Keypair.generate();
  }

  // Deploy under the upgradeable loader with `admin` as upgrade authority, like a real deploy,
  // so `initialize`'s upgrade-authority check is exercised.
  deployUpgradeable() {
    this.upgradeAuthority = Keypair.generate();
    this.svm.airdrop(this.upgradeAuthority.publicKey, 100_000_000_000n);
    const elf = readFileSync(SO);
    const programData = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER)[0];
    const pd = Buffer.alloc(45 + elf.length);
    pd.writeUInt32LE(3, 0);
    pd[12] = 1;
    this.upgradeAuthority.publicKey.toBuffer().copy(pd, 13);
    elf.copy(pd, 45);
    this.set(programData, pd, LOADER);
    const p = Buffer.alloc(36);
    p.writeUInt32LE(2, 0);
    programData.toBuffer().copy(p, 4);
    this.set(PROGRAM_ID, p, LOADER, true);
    this.programData = programData;
  }

  set(address, data, owner, executable = false) {
    this.svm.setAccount(address, {
      lamports: Number(this.svm.minimumBalanceForRentExemption(BigInt(data.length))),
      data, owner, executable, rentEpoch: 0,
    });
  }

  user(sol = 10) {
    const k = Keypair.generate();
    this.svm.airdrop(k.publicKey, BigInt(sol * 1e9));
    return k;
  }

  putMint(address, decimals) {
    const data = Buffer.alloc(MINT_SIZE);
    MintLayout.encode({
      mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 18n,
      decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
    }, data);
    this.set(address, data, TOKEN_PROGRAM_ID);
  }

  /** A token account for `owner` holding `amount`. Returns its address. */
  tokenAccount(mint, owner, amount = 0n) {
    const address = Keypair.generate().publicKey;
    const data = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode({
      mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1,
      isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0,
      closeAuthority: PublicKey.default,
    }, data);
    this.set(address, data, TOKEN_PROGRAM_ID);
    return address;
  }

  balance(tokenAccount) {
    const a = this.svm.getAccount(tokenAccount);
    return a ? AccountLayout.decode(Buffer.from(a.data)).amount : null;
  }

  fetch(name, address) {
    const a = this.svm.getAccount(address);
    if (!a) return null;
    return program.coder.accounts.decode(name, Buffer.from(a.data));
  }

  now() { return Number(this.svm.getClock().unixTimestamp); }
  slot() { return Number(this.svm.getClock().slot); }

  warp(seconds, slots = 1) {
    const c = this.svm.getClock();
    c.unixTimestamp += BigInt(seconds);
    this.svm.setClock(c);
    this.svm.warpToSlot(c.slot + BigInt(slots));
  }

  /** Fabricate a Switchboard randomness account at the given seed/reveal slots. */
  randomness({ seedSlot, revealSlot = 0, value = randomBytes(32), owner = SB, address } = {}) {
    const d = Buffer.alloc(408);
    SB_DISC.copy(d, 0);
    d.writeBigUInt64LE(BigInt(seedSlot ?? this.slot() - 1), 104);
    d.writeBigUInt64LE(BigInt(revealSlot), 144);
    Buffer.from(value).copy(d, 152);
    const key = address ?? Keypair.generate().publicKey;
    this.set(key, d, owner);
    return key;
  }

  /** Simulates Switchboard's reveal of a committed account. */
  reveal(address, value = randomBytes(32)) {
    const a = this.svm.getAccount(address);
    const d = Buffer.from(a.data);
    d.writeBigUInt64LE(BigInt(this.slot()), 144);
    Buffer.from(value).copy(d, 152);
    this.set(address, d, a.owner);
  }

  /** Send instructions. Throws with program logs on failure. */
  send(ixs, signers) {
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
    tx.add(...[ixs].flat());
    tx.recentBlockhash = this.svm.latestBlockhash();
    tx.feePayer = signers[0].publicKey;
    tx.sign(...signers);
    const res = this.svm.sendTransaction(tx);
    this.svm.expireBlockhash();
    if (res instanceof FailedTransactionMetadata) {
      const logs = res.meta().logs().join("\n");
      const err = new Error(`tx failed: ${JSON.stringify(res.err(), (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n${logs}`);
      err.logs = logs;
      throw err;
    }
    const ixName = res.logs().find((l) => l.startsWith("Program log: Instruction: "))?.slice(26);
    if (ixName) CU[ixName] = Math.max(CU[ixName] ?? 0, Number(res.computeUnitsConsumed()));
    return res;
  }

  async initialize(params = defaultParams(), signer = this.upgradeAuthority) {
    const createPool = SystemProgram.createAccount({
      fromPubkey: signer.publicKey, newAccountPubkey: this.pool.publicKey,
      lamports: Number(this.svm.minimumBalanceForRentExemption(BigInt(POOL_SIZE))),
      space: POOL_SIZE, programId: PROGRAM_ID,
    });
    const ix = await program.methods
      .initialize(this.treasury.publicKey, this.guardian.publicKey, this.keeper.publicKey, params)
      .accountsStrict({
        admin: signer.publicKey, config: configPda, pool: this.pool.publicKey,
        usdcMint: this.usdcMint, cryMint: this.cryMint, stakeVault: stakeVaultPda,
        program: PROGRAM_ID, programData: this.programData,
        tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      })
      .instruction();
    this.send([createPool, ix], [signer, this.pool]);
    this.admin = signer;
  }

  /** A funded participant with USDC and CRY token accounts. */
  party({ usdc = 0, cry = 0 } = {}) {
    const kp = this.user(10);
    kp.usdc = this.tokenAccount(this.usdcMint, kp.publicKey, USDC(usdc));
    kp.cry = this.tokenAccount(this.cryMint, kp.publicKey, CRY(cry));
    return kp;
  }
}

export const commitment = (deal, round, juror, ruling, salt) =>
  createHash("sha256").update(Buffer.concat([
    deal.toBuffer(), Buffer.from([round]), juror.toBuffer(), Buffer.from([ruling]), salt,
  ])).digest();

/** Peak compute units per instruction seen in this run. */
export const CU = {};

export const RULING = { seller: 1, buyer: 2 };

/** Simulates Switchboard re-committing an account (new seed, value cleared). */
export function recommit(env, address) {
  const a = env.svm.getAccount(address);
  const d = Buffer.from(a.data);
  d.writeBigUInt64LE(BigInt(env.slot() - 1), 104);
  d.writeBigUInt64LE(0n, 144);
  d.fill(0, 152, 184);
  env.set(address, d, a.owner);
}
