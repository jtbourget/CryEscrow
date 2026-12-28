import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchPost, parsePostUrl } from "../src/platforms.js";
import { buildReport } from "../src/checks.js";

const DAY = 86_400_000;

test("parses X, YouTube and generic URLs", () => {
  assert.deepEqual(parsePostUrl("https://x.com/kat/status/123?s=20"), { platform: "x", id: "123", handle: "kat" });
  assert.deepEqual(parsePostUrl("https://twitter.com/kat/status/9"), { platform: "x", id: "9", handle: "kat" });
  assert.equal(parsePostUrl("https://youtu.be/abc_DEF").id, "abc_DEF");
  assert.equal(parsePostUrl("https://www.youtube.com/watch?v=xyz").id, "xyz");
  assert.equal(parsePostUrl("https://youtube.com/shorts/s1").id, "s1");
  assert.equal(parsePostUrl("https://tiktok.com/@a/video/1").platform, "web");
  assert.equal(parsePostUrl("javascript:alert(1)"), null);
  assert.equal(parsePostUrl("not a url"), null);
});

test("reads an X post through the API", async () => {
  const fake = async (url, opts) => {
    assert.match(url, /api\.x\.com\/2\/tweets\/123/);
    assert.equal(opts.headers.authorization, "Bearer T");
    return { ok: true, status: 200, json: async () => ({ data: { text: "gm @nova #ad", created_at: "2026-12-01T00:00:00Z" }, includes: { users: [{ username: "kat" }] } }) };
  };
  const p = await fetchPost("https://x.com/kat/status/123", { X_BEARER_TOKEN: "T" }, fake);
  assert.deepEqual(p, { supported: true, live: true, text: "gm @nova #ad", postedAt: Date.parse("2026-12-01T00:00:00Z"), author: "@kat" });
});

test("a deleted X post is not live", async () => {
  const p = await fetchPost("https://x.com/kat/status/1", { X_BEARER_TOKEN: "T" }, async () => ({ ok: true, status: 200, json: async () => ({ errors: [{}] }) }));
  assert.equal(p.live, false);
});

test("falls back to liveness without an API key", async () => {
  const p = await fetchPost("https://x.com/kat/status/1", {}, async () => ({ status: 200 }));
  assert.deepEqual(p, { supported: false, live: true });
});

const deal = { deadline: Date.parse("2026-12-05"), deliveredAt: Date.parse("2026-12-01"), reviewWindow: 7 * DAY, disclosure: true, mustMention: "@nova", stayUpDays: 7, sellerHandle: "@kat" };

test("all checks pass once the stay-up period is complete", () => {
  const obs = { url: "https://x.com/kat/status/1", supported: true, text: "gm @nova #ad", postedAt: deal.deliveredAt, author: "@kat" };
  const r = buildReport(deal, obs, deal.deliveredAt + 8 * DAY);
  assert.equal(r.failed, 0);
  assert.equal(r.pending, 0);
  assert.equal(r.summary, "All checks pass.");
});

test("flags missing disclosure, wrong author and early removal", () => {
  const obs = { url: "https://x.com/imposter/status/1", supported: true, text: "gm @nova", postedAt: deal.deliveredAt, author: "@imposter", removedAt: deal.deliveredAt + 2 * DAY };
  const r = buildReport(deal, obs, deal.deliveredAt + 3 * DAY);
  const failed = r.checks.filter((c) => c.state === "fail").map((c) => c.id).sort();
  assert.deepEqual(failed, ["author", "disclosure", "stayup"]);
});

test("without platform data, text checks wait for a human instead of failing", () => {
  const r = buildReport(deal, { url: "https://tiktok.com/@kat/video/1", supported: false }, deal.deliveredAt + DAY);
  assert.equal(r.failed, 0);
  assert.equal(r.checks.find((c) => c.id === "disclosure").state, "pending");
});

test("reports are ed25519-signed and tampering is detected", async () => {
  const { Keypair } = await import("@solana/web3.js");
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSigner, verifyReport } = await import("../src/sign.js");
  const kp = Keypair.generate();
  const file = join(mkdtempSync(join(tmpdir(), "cry-")), "key.json");
  writeFileSync(file, JSON.stringify([...kp.secretKey]));
  const signer = loadSigner({ VERIFIER_KEYPAIR: file });
  assert.equal(signer.publicKey, kp.publicKey.toBase58());
  const body = { cluster: "devnet", deal: "D1", summary: "All checks passed", checks: [] };
  const report = { ...body, signer: signer.publicKey, signature: signer.sign(JSON.stringify(body)) };
  assert.equal(verifyReport(report, kp.publicKey.toBase58()), true);
  assert.equal(verifyReport({ ...report, summary: "tampered" }, kp.publicKey.toBase58()), false);
  assert.equal(verifyReport(report, Keypair.generate().publicKey.toBase58()), false);
});
