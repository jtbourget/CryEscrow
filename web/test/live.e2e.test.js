// End-to-end test of the live-mode chain layer (src/chain/*) against a local Hardhat node.
//   1. cd contracts && npx hardhat node
//   2. cd contracts && npm run local-setup     (deploys, seeds reviewers, acts as VRF oracle)
//   3. cd web && npm run test:e2e
// A stub EIP-1193 wallet forwards to the node's unlocked accounts, so the exact code the
// browser runs (viem wallet + public clients, allowances, commit-reveal salts) is exercised.
import { beforeAll, describe, expect, it } from "vitest";

const RPC = "http://127.0.0.1:8545";
let id = 0;
const rpc = async (method, params = []) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), j.error);
  return j.result;
};

const listeners = {};
let current = null;
const mem = {};
globalThis.localStorage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => (mem[k] = String(v)) };
globalThis.window = {
  location: { origin: "http://localhost", pathname: "/" },
  ethereum: {
    on: (ev, cb) => (listeners[ev] = cb),
    request: async ({ method, params }) => {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return current ? [current] : [];
      if (method === "eth_chainId") return "0x7a69";
      return rpc(method, params);
    },
  },
};

let C, W, accounts;
const as = async (i) => {
  current = accounts[i];
  listeners.accountsChanged?.([current]);
  await W.connect();
};
const travel = async (secs) => {
  await rpc("evm_increaseTime", [secs]);
  await rpc("evm_mine");
};
const waitFor = async (fn, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 500));
  }
};

const FORM = {
  kind: "influencer", title: "E2E launch thread", platform: "X", sellerHandle: "@e2e", requirements: "One thread #ad",
  mustMention: "@nova", disclosure: true, stayUpDays: 3, amount: 250, deadlineDays: 5, reviewDays: 3, bond: 100,
};

describe("live mode against a local chain", () => {
  beforeAll(async () => {
    accounts = await rpc("eth_accounts");
    W = await import("../src/chain/wallet.js");
    C = await import("../src/chain/escrow.js");
  });

  it("happy path: create, accept, deliver, approve", async () => {
    await as(2);
    const before = (await C.getAccount(accounts[3])).usdc;
    const dealId = await C.createDeal({ ...FORM, sellerAddress: accounts[3] });
    let d = await C.getDeal(dealId);
    expect(d.status).toBe("Open");
    expect(d.title).toBe(FORM.title);

    await as(3);
    await C.accept(d);
    await C.deliver(dealId, "https://x.com/e2e/status/1");
    await as(2);
    await C.approveRelease(dealId);
    d = await C.getDeal(dealId);
    expect(d.status).toBe("Released");
    expect((await C.getAccount(accounts[3])).usdc - before).toBeCloseTo(245, 5);
  });

  it("dispute: VRF draws a panel, sealed votes, reveal, tally, finalize", async () => {
    await as(2);
    const dealId = await C.createDeal({ ...FORM, sellerAddress: ZERO_OK() });
    await as(4); // open link: account #4 accepts
    await C.accept(await C.getDeal(dealId));
    await C.deliver(dealId, "https://x.com/e2e/status/2");
    await as(2);
    await C.openDispute(await C.getDeal(dealId), "No #ad in the post");

    const round = await waitFor(async () => {
      const r = (await C.getDeal(dealId)).rounds[0];
      return r.jurors.length === 3 ? r : null;
    });
    const idx = round.jurors.map((j) => accounts.findIndex((a) => a.toLowerCase() === j.toLowerCase()));
    expect(idx.every((i) => i >= 5)).toBe(true);

    for (const i of idx) {
      await as(i);
      await C.commitVote(dealId, 1, "Buyer");
      expect(C.savedVote(dealId, 1).ruling).toBe("Buyer");
    }
    for (const i of idx) {
      await as(i);
      await C.revealVote(dealId, 1);
    }
    await C.tally(dealId);
    let d = await C.getDeal(dealId);
    expect(d.rounds[0].ruling).toBe("Buyer");
    expect((await C.getAccount(accounts[idx[0]])).usdcOwed).toBeGreaterThan(0);

    await travel(2 * 86400 + 60);
    await C.finalize(dealId);
    d = await C.getDeal(dealId);
    expect(d.status).toBe("Refunded");

    await as(idx[0]);
    await C.withdraw();
    expect((await C.getAccount(accounts[idx[0]])).usdcOwed).toBe(0);
  });

  it("reveal works on a fresh device by re-deriving the salt from a signature", async () => {
    await as(2);
    const dealId = await C.createDeal({ ...FORM, sellerAddress: accounts[3] });
    await as(3);
    await C.accept(await C.getDeal(dealId));
    await C.deliver(dealId, "https://x.com/e2e/status/3");
    await C.openDispute(await C.getDeal(dealId), "Buyer is stalling");
    const r = await waitFor(async () => ((await C.getDeal(dealId)).rounds[0].jurors.length ? (await C.getDeal(dealId)).rounds[0] : null));
    const i = accounts.findIndex((a) => a.toLowerCase() === r.jurors[0].toLowerCase());
    await as(i);
    await C.commitVote(dealId, 1, "Seller");
    for (const k of Object.keys(mem)) delete mem[k]; // wipe local storage: new device
    await travel(2 * 86400 + 60);
    await C.revealVote(dealId, 1, undefined, "Seller");
    expect((await C.getDeal(dealId)).rounds[0].votes[r.jurors[0]]).toBe("Seller");
  });

  it("reports friendly contract errors", async () => {
    await as(2);
    const dealId = await C.createDeal({ ...FORM, sellerAddress: accounts[3] });
    await as(4);
    await expect(C.accept(await C.getDeal(dealId))).rejects.toThrow(/NotAllowed/);
  });
});

function ZERO_OK() {
  return "";
}
