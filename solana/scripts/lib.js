// Shared helpers for the setup / faucet / keeper scripts. Node only.
// These scripts never read the global Solana CLI config: keys live in solana/.keys/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";

export const { AnchorProvider, BN, Program, Wallet } = anchor;
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const rel = (...p) => path.join(ROOT, ...p);
// target/ only exists where the program was built; servers use the copy committed for the web app.
const IDL_FILE = [rel("target/idl/cry_escrow.json"), rel("../web/src/chain/idl.json")].find((p) => existsSync(p));
if (!IDL_FILE) throw new Error("No IDL: run `npm run idl`, or keep web/src/chain/idl.json in the checkout");
export const idl = JSON.parse(readFileSync(IDL_FILE, "utf8"));

export const RPC = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
};
export const CIRCLE_DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

export function cluster() {
  const c = arg("cluster", process.env.CLUSTER || "localnet");
  if (!RPC[c]) throw new Error(`Unknown cluster ${c} (localnet | devnet | mainnet-beta)`);
  return c;
}

export function loadKeypair(file, { create = false } = {}) {
  const p = path.isAbsolute(file) ? file : rel(file);
  if (!existsSync(p)) {
    if (!create) throw new Error(`Missing keypair ${p}`);
    mkdirSync(path.dirname(p), { recursive: true });
    const kp = Keypair.generate();
    writeFileSync(p, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
    return kp;
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
}

export function connect(c, signer) {
  const conn = new Connection(process.env.RPC_URL || RPC[c], "confirmed");
  const provider = new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" });
  const deployment = readDeployment(c);
  const program = new Program(deployment?.programId ? { ...idl, address: deployment.programId } : idl, provider);
  return { conn, provider, program };
}

export const deploymentFile = (c) => rel("deployments", `${c}.json`);
export function readDeployment(c) {
  return existsSync(deploymentFile(c)) ? JSON.parse(readFileSync(deploymentFile(c), "utf8")) : null;
}
export function writeDeployment(c, data) {
  mkdirSync(rel("deployments"), { recursive: true });
  writeFileSync(deploymentFile(c), JSON.stringify(data, null, 2) + "\n");
  // the web app reads every cluster from one file
  const web = path.join(ROOT, "..", "web", "src", "chain", "deployments.json");
  const all = existsSync(web) ? JSON.parse(readFileSync(web, "utf8")) : {};
  all[c] = data;
  writeFileSync(web, JSON.stringify(all, null, 2) + "\n");
}

export const pdas = (programId) => {
  const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const u64le = (n) => new BN(n.toString()).toArrayLike(Buffer, "le", 8);
  return {
    config: pda(Buffer.from("config")),
    stakeVault: pda(Buffer.from("stake_vault")),
    stake: (o) => pda(Buffer.from("stake"), o.toBuffer()),
    deal: (b, n) => pda(Buffer.from("deal"), b.toBuffer(), u64le(n)),
    vault: (d) => pda(Buffer.from("vault"), d.toBuffer()),
    bond: (d) => pda(Buffer.from("bond"), d.toBuffer()),
    round: (d, n) => pda(Buffer.from("round"), d.toBuffer(), Buffer.from([n])),
  };
};

/** Chain time (seconds) from the Clock sysvar: deadlines are judged against this, not the wall clock. */
export async function chainTime(conn) {
  const info = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
  return Number(info.data.readBigInt64LE(32));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const enumName = (e) => Object.keys(e)[0];
