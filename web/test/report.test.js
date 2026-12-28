// The app must accept reports signed by the verifier's own code, and nothing else.
import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";
import { verifyReport } from "../src/chain/report.js";
import { loadSigner } from "../../verifier/src/sign.js";

const kp = Keypair.generate();
const signer = loadSigner({ VERIFIER_SECRET: utils.bytes.bs58.encode(kp.secretKey) });
// Same shape and signing as verifier/src/index.js
const body = { deal: "E4iKe4KMWqUQtkN1ffUpqiPmjHgA5TxSo148H43rAMYr", cluster: "devnet", summary: "All checks pass", checkedAt: 1735300000000, checks: [{ id: "live", state: "pass", label: "Post is live", detail: "" }] };
const report = JSON.parse(JSON.stringify({ ...body, signer: signer.publicKey, signature: signer.sign(JSON.stringify(body)) }, null, 2));

describe("verifier report signatures", () => {
  it("accepts a report signed by the published key", () => {
    expect(verifyReport(report, signer.publicKey)).toBe(true);
  });
  it("rejects other signers, edits and a missing key", () => {
    expect(verifyReport(report, Keypair.generate().publicKey.toBase58())).toBe(false);
    expect(verifyReport({ ...report, summary: "Tampered" }, signer.publicKey)).toBe(false);
    expect(verifyReport(report, "")).toBe(false);
  });
});
