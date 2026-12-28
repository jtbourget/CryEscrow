// End-to-end test of the live-mode Solana client (src/chain/*) against a local validator.
//   1. cd solana && npm run validator          (WSL / Linux / macOS)
//   2. cd solana && npm run setup:localnet     (deploys, initializes, seeds reviewers)
//   3. cd web && npm run test:e2e
// A stub Wallet Standard wallet signs with local keypairs, so the exact code the browser runs
// (instruction building, simulation, compute budget, signing, confirmation) is exercised.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519.js";

const mem = {};
globalThis.localStorage = {
  getItem: (k) => mem[k] ?? null,
  setItem: (k, v) => (mem[k] = String(v)),
  removeItem: (k) => delete mem[k],
};

const RPC = "http://127.0.0.1:8899";
const conn = new Connection(RPC, "confirmed");
const deployments = JSON.parse(readFileSync(new URL("../src/chain/deployments.json", import.meta.url), "utf8"));
const D = deployments.localnet;
const mintAuthority = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(new URL("../../solana/.keys/dev-wallet.json", import.meta.url), "utf8")))
);

function stubWallet(name, kp) {
  const account = { address: kp.publicKey.toBase58(), publicKey: kp.publicKey.toBytes(), chains: ["solana:localnet"], features: [] };
  return {
    name, version: "1.0.0", icon: "data:,", chains: ["solana:localnet"], accounts: [account],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "solana:signTransaction": {
        version: "1.0.0",
        signTransaction: async ({ transaction }) => {
          const tx = VersionedTransaction.deserialize(transaction);
          tx.sign([kp]);
          return [{ signedTransaction: tx.serialize() }];
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async ({ message }) => [{ signedMessage: message, signature: ed25519.sign(message, kp.secretKey.slice(0, 32)) }],
      },
    },
  };
}

let C, W;
const people = {};
async function person(name, { usdc = 0, cry = 0 } = {}) {
  const kp = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL));
  for (const [mint, amount, dec] of [[D.usdcMint, usdc, 6], [D.cryMint, cry, 9]]) {
    if (!amount) continue;
    const a = await getOrCreateAssociatedTokenAccount(conn, mintAuthority, new PublicKey(mint), kp.publicKey);
    await mintTo(conn, mintAuthority, new PublicKey(mint), a.address, mintAuthority, BigInt(amount) * 10n ** BigInt(dec));
  }
  W.registerWallet(stubWallet(name, kp));
  people[name] = kp;
  return kp;
}
const as = (name) => W.connect(name);
const addr = (name) => people[name].publicKey.toBase58();

const FORM = {
  kind: "influencer", title: "E2E launch thread", platform: "X", sellerHandle: "@e2e", requirements: "One thread #ad",
  mustMention: "@nova", disclosure: true, stayUpDays: 3, amount: 250, deadlineDays: 5, reviewDays: 3, bond: 100,
};

describe("live mode against a local validator", () => {
  beforeAll(async () => {
    if (!D) throw new Error("No localnet deployment. Run `npm run setup:localnet` in solana/ first.");
    await conn.getVersion().catch(() => {
      throw new Error("No validator at " + RPC + ". Run `npm run validator` in solana/.");
    });
    W = await import("../src/chain/wallet.js");
    C = await import("../src/chain/escrow.js");
    await person("buyer", { usdc: 2000 });
    await person("seller", { cry: 5000 });
    await person("stranger", { usdc: 100, cry: 100 });
  });

  it("reads config", async () => {
    const p = await C.getParams();
    expect(p.feeBps).toBe(200);
    expect(p.keeper).toBe(D.keeper);
  });

  it("happy path: lock, accept, deliver, approve, claim, close", async () => {
    await as("buyer");
    const id = await C.createDeal({ ...FORM, sellerAddress: addr("seller") });
    let d = await C.getDeal(id);
    expect(d.status).toBe("Open");
    expect(d.title).toBe("E2E launch thread");
    expect(d.seller).toBe(addr("seller"));

    await as("stranger");
    await expect(C.accept(d)).rejects.toMatchObject({ code: "NotAllowed" });

    await as("seller");
    await C.accept(d);
    await C.deliver(id, "https://x.com/e2e/status/1");
    d = await C.getDeal(id);
    expect(d.status).toBe("Delivered");
    expect(d.evidence.url).toBe("https://x.com/e2e/status/1");
    // the program error surfaces from simulation, before any wallet prompt
    await expect(C.approveRelease(id)).rejects.toMatchObject({ code: "NotAllowed" });

    await as("buyer");
    await C.approveRelease(id);
    d = await C.getDeal(id);
    expect(d.status).toBe("Released");
    expect(d.owed.seller).toEqual({ usdc: 245, cry: 100 });

    await as("seller");
    const before = await C.getAccount(addr("seller"));
    await C.claim(d, "seller");
    const after = await C.getAccount(addr("seller"));
    expect(after.usdc - before.usdc).toBe(245);
    expect(after.cry - before.cry).toBe(100);
    await expect(C.claim(await C.getDeal(id), "seller")).rejects.toMatchObject({ code: "NothingToClaim" });

    // anyone can push the treasury's fee; then the buyer closes and gets the SOL deposit back
    await C.claim(await C.getDeal(id), "treasury");
    await as("buyer");
    const sol = await conn.getBalance(people.buyer.publicKey);
    await C.closeDeal(await C.getDeal(id));
    expect(await C.getDeal(id)).toBeNull();
    expect(await conn.getBalance(people.buyer.publicKey)).toBeGreaterThan(sol);
  });

  it("open link: first acceptor becomes the seller; buyer can cancel an unaccepted deal", async () => {
    await as("buyer");
    const open = await C.createDeal({ ...FORM, bond: 0, amount: 20 });
    expect((await C.getDeal(open)).seller).toBe(C.OPEN_SELLER);
    await as("stranger");
    await C.accept(await C.getDeal(open));
    expect((await C.getDeal(open)).seller).toBe(addr("stranger"));

    await as("buyer");
    const id = await C.createDeal({ ...FORM, amount: 30 });
    await C.cancel(id);
    const d = await C.getDeal(id);
    expect(d.status).toBe("Cancelled");
    const before = (await C.getAccount(addr("buyer"))).usdc;
    await C.claim(d, "buyer");
    expect((await C.getAccount(addr("buyer"))).usdc - before).toBe(30);
  });

  it("lists my deals and rejects bad input", async () => {
    const acct = await C.getAccount(addr("buyer"));
    expect(acct.deals.length).toBeGreaterThanOrEqual(2);
    expect(acct.deals.every((d) => d.buyer === addr("buyer") || d.seller === addr("buyer"))).toBe(true);
    await as("buyer");
    await expect(C.createDeal({ ...FORM, amount: 1 })).rejects.toMatchObject({ code: "AmountOutOfRange" });
    await expect(C.createDeal({ ...FORM, amount: 1_000_000 })).rejects.toMatchObject({ code: "NotEnoughUsdc" });
    await expect(C.createDeal({ ...FORM, sellerAddress: "0x1234" })).rejects.toThrow(/valid Solana address/);
  });

  it("staking: stake, join the pool, get the staker fee", async () => {
    await as("seller");
    await C.stake(1500);
    await C.joinReviewers();
    const a = await C.getAccount(addr("seller"));
    expect(a.staked).toBe(1500);
    expect(a.reviewer).toBe(true);
    expect(a.feeBps).toBe(100);
    await expect(C.unstake(1)).rejects.toMatchObject({ code: "NotAllowed" });
  });

  it("opening a dispute charges the fee and waits for the keeper's draw", async () => {
    await as("buyer");
    const id = await C.createDeal({ ...FORM, sellerAddress: addr("seller"), bond: 0 });
    await as("seller");
    await C.accept(await C.getDeal(id));
    await C.deliver(id, "https://x.com/e2e/status/2");
    await as("buyer");
    const before = (await C.getAccount(addr("buyer"))).usdc;
    await C.openDispute(await C.getDeal(id), "The post never mentioned @nova");
    const d = await C.getDeal(id);
    expect(d.status).toBe("Disputed");
    expect(d.rounds[0]).toMatchObject({ n: 1, jurors: [], drawCommits: 0, feePool: 15 });
    expect(before - (await C.getAccount(addr("buyer"))).usdc).toBe(15);
  });

  it("sealed-vote commitment matches the program's layout", async () => {
    const deal = Keypair.generate().publicKey.toBase58();
    const juror = Keypair.generate().publicKey;
    const salt = new Uint8Array(32).fill(7);
    const ours = await C.voteCommitment(deal, 2, juror, "Buyer", salt);
    const expected = createHash("sha256")
      .update(Buffer.concat([new PublicKey(deal).toBuffer(), Buffer.from([2]), juror.toBuffer(), Buffer.from([2]), Buffer.from(salt)]))
      .digest();
    expect(Buffer.from(ours).equals(expected)).toBe(true);
  });
});
