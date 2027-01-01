// Repairs the mainnet Everybody Cries metadata after the first upload paired names, traits and images wrongly.
//
// Cause: the Irys uploader returns a batch's URIs in the order uploads *finish*, not the order the files were
// given, and mint.js assumed the latter. The images were matched to items by content (gallery.js writes that map
// to deployments/mainnet-beta-images.json). Every step here works one item at a time and checks what it reads back.
//
//   RPC_URL=… node fix-metadata.js upload --payer <deployer.json>   upload corrected metadata, one file per upload
//   RPC_URL=… node fix-metadata.js verify                          re-read every uploaded file and compare with out/
//   RPC_URL=… node fix-metadata.js close  --payer <deployer.json>   move the guard's start date far ahead (lent authority)
//   RPC_URL=… node fix-metadata.js apply  --payer <deployer.json>   overwrite the Candy Machine's config lines
//   RPC_URL=… node fix-metadata.js check                           read every config line back from chain
//   RPC_URL=… node fix-metadata.js open --start <ISO> --payer <deployer.json> --vault <vault> [--yes]
//                                                                  set the start date, then return both authorities
//
// Progress is kept in deployments/mainnet-beta.json under "fix", so every command can be rerun safely.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createGenericFile, dateTime, keypairIdentity, publicKey, some } from "@metaplex-foundation/umi";
import { irysUploader } from "@metaplex-foundation/umi-uploader-irys";
import { mplCore } from "@metaplex-foundation/mpl-core";
import {
  mplCandyMachine, addConfigLines, fetchCandyMachine, fetchCandyGuard, updateCandyGuard,
  setCandyMachineAuthority, setCandyGuardAuthority,
} from "@metaplex-foundation/mpl-core-candy-machine";
import { setComputeUnitLimit } from "@metaplex-foundation/mpl-toolbox";

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const OUT = path.join(ROOT, "out");
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const argv = process.argv.slice(2);
const cmd = argv[0];
const arg = (n) => { const i = argv.indexOf(`--${n}`); return i === -1 ? undefined : argv[i + 1]; };
const die = (m) => { console.error(`✕ ${m}`); process.exit(1); };
if (!process.env.RPC_URL) die("set RPC_URL to the paid mainnet RPC");

const stateFile = path.join(ROOT, "deployments", "mainnet-beta.json");
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
state.fix ??= { uris: {} };
const fix = state.fix;
const count = state.count;
const images = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "mainnet-beta-images.json"), "utf8"));
if (Object.keys(images).length !== count) die("deployments/mainnet-beta-images.json is incomplete: run node gallery.js first");

const umi = createUmi(process.env.RPC_URL, "confirmed").use(mplCore()).use(mplCandyMachine()).use(irysUploader({ address: "https://uploader.irys.xyz" }));
const payer = arg("payer");
const wallet = payer ? umi.eddsa.createKeypairFromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.resolve(payer), "utf8")))) : null;
if (wallet) umi.use(keypairIdentity(wallet));
const needWallet = () => wallet || die("--payer <deployer.json> is required for this command");

/** The metadata item n should have: the generated file, pointing at its own image (matched by content). */
function expected(n) {
  const m = JSON.parse(fs.readFileSync(path.join(OUT, "metadata", `${n}.json`), "utf8"));
  m.image = images[n];
  m.properties.files = [{ uri: images[n], type: "image/jpeg" }];
  return m;
}
const nameOf = (n) => `${cfg.name} #${n + 1}`;

async function fetchJson(u) {
  for (let a = 0; ; a++) {
    try { const r = await fetch(u); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
    catch (e) { if (a >= 5) throw new Error(`${u}: ${e.message}`); await new Promise((res) => setTimeout(res, 1000 * 2 ** a)); }
  }
}
async function send(builder, label) {
  await builder.prepend(setComputeUnitLimit(umi, { units: 400_000 })).sendAndConfirm(umi, { confirm: { commitment: "confirmed" } });
  if (label) console.log(`${label}: ok`);
}
async function pool(ids, size, fn) {
  for (let i = 0; i < ids.length; i += size) await Promise.all(ids.slice(i, i + size).map(fn));
}

// ------------------------------------------------------------------ upload / verify
async function upload() {
  needWallet();
  const todo = [...Array(count).keys()].filter((n) => !fix.uris[n]);
  console.log(`corrected metadata: ${count - todo.length} uploaded, ${todo.length} to go`);
  if (!todo.length) return;
  const files = todo.map((n) => JSON.stringify(expected(n)));
  // Fund Irys once for everything, so each single-file upload below finds the balance and sends no funding tx.
  const price = await umi.uploader.getUploadPrice(files.map((f) => createGenericFile(f, "x.json", { contentType: "application/json" })));
  const withMargin = { ...price, basisPoints: (price.basisPoints * 13n) / 10n + 1_000_000n };
  console.log(`funding Irys with ${(Number(withMargin.basisPoints) / 1e9).toFixed(6)} SOL`);
  await umi.uploader.fund(withMargin);
  let done = 0;
  await pool(todo, 8, async (n, j) => {
    const file = createGenericFile(JSON.stringify(expected(n)), `${n}.json`, { contentType: "application/json" });
    const [uri] = await umi.uploader.upload([file]); // one file per call: the returned URI can only be this file's
    fix.uris[n] = uri;
    if (++done % 40 === 0) { save(); console.log(`  ${count - todo.length + done}/${count}`); }
  });
  save();
  console.log(`uploaded ${done}; run verify next`);
}

async function verify() {
  if (Object.keys(fix.uris).length !== count) die("upload isn't complete");
  const prefix = state.prefixUri;
  const bad = [];
  let done = 0;
  await pool([...Array(count).keys()], 24, async (n) => {
    const uri = fix.uris[n];
    if (!uri.startsWith(prefix) || uri.length - prefix.length > 44) bad.push(`${n}: URI ${uri} doesn't fit the Candy Machine's ${prefix} + 44 chars`);
    const got = await fetchJson(uri);
    if (got.name !== nameOf(n)) bad.push(`${n}: name ${got.name}`);
    else if (!isDeepStrictEqual(got, expected(n))) bad.push(`${n}: content differs from out/metadata/${n}.json + its image`);
    if (++done % 400 === 0) console.log(`  ${done}/${count}`);
  });
  if (new Set(Object.values(fix.uris)).size !== count) bad.push("duplicate URIs");
  if (bad.length) { console.log(bad.slice(0, 20).join("\n")); die(`${bad.length} problems`); }
  fix.verified = true; save();
  console.log(`✓ all ${count} corrected metadata files read back: right name, traits and image`);
}

// ------------------------------------------------------------------ chain
async function machine() {
  const cm = await fetchCandyMachine(umi, publicKey(state.candyMachine));
  const guard = await fetchCandyGuard(umi, cm.mintAuthority);
  return { cm, guard };
}
async function requireLent() {
  needWallet();
  const { cm, guard } = await machine();
  if (cm.authority !== wallet.publicKey || guard.authority !== wallet.publicKey) {
    die(`the deployer doesn't hold the authorities yet (machine ${cm.authority}, guard ${guard.authority}): execute the Squads loan first`);
  }
  if (Number(cm.itemsRedeemed) > 0) console.log(`! ${cm.itemsRedeemed} already minted; those assets keep their old metadata until the vault updates them`);
  return { cm, guard };
}
async function setStart(guard, iso, label) {
  const guards = { ...guard.guards, startDate: some({ date: dateTime(iso) }) };
  await send(updateCandyGuard(umi, { candyGuard: guard.publicKey, guards, groups: guard.groups }), label);
}

async function close() {
  const { guard } = await requireLent();
  await setStart(guard, "2099-01-01T00:00:00Z", "minting closed at the Candy Guard (start 2099-01-01)");
}

async function apply() {
  if (!fix.verified) die("run verify first");
  const { cm } = await requireLent();
  fix.applied ??= 0;
  const CHUNK = 10;
  while (fix.applied < count) {
    const index = fix.applied;
    const configLines = [...Array(Math.min(CHUNK, count - index)).keys()].map((k) => ({
      name: String(index + k + 1),
      uri: fix.uris[index + k].slice(state.prefixUri.length),
    }));
    await send(addConfigLines(umi, { candyMachine: cm.publicKey, index, configLines }));
    fix.applied = index + configLines.length;
    save();
    if (fix.applied % 200 < CHUNK || fix.applied === count) console.log(`  config lines ${fix.applied}/${count}`);
  }
  state.uris = { ...fix.uris };
  save();
  console.log("config lines replaced; run check next");
}

async function check() {
  const { cm } = await machine();
  const bad = [];
  if (cm.items.length !== count || cm.itemsLoaded !== count) bad.push(`loaded ${cm.itemsLoaded}, items ${cm.items.length}`);
  for (const it of cm.items) {
    if (it.name !== nameOf(it.index)) bad.push(`${it.index}: name ${it.name}`);
    if (it.uri !== fix.uris[it.index]) bad.push(`${it.index}: uri ${it.uri}`);
  }
  // Spot-check through the chain itself: what a minted NFT at that slot would carry.
  const sample = [0, 1, 2, 11, 500, 1111, 1500, 2000, 2221];
  await Promise.all(sample.map(async (n) => {
    const it = cm.items[n];
    const m = await fetchJson(it.uri);
    if (m.name !== it.name || m.image !== images[n]) bad.push(`${n}: on-chain line → ${m.name}, ${m.image}`);
  }));
  if (bad.length) { console.log(bad.slice(0, 20).join("\n")); die(`${bad.length} problems`); }
  fix.checked = true; save();
  console.log(`✓ all ${count} config lines on chain match the corrected metadata (name #n → metadata #n → image of #n)`);
}

async function open() {
  const start = arg("start");
  const vault = arg("vault");
  if (!start || Number.isNaN(Date.parse(start))) die("--start <ISO time> is required");
  if (!vault) die("--vault is required");
  if (!fix.checked) die("run check first");
  const { cm, guard } = await requireLent();
  console.log(`will set minting to open ${new Date(start).toISOString()} and return the Candy Machine and Candy Guard to ${vault}`);
  if (!argv.includes("--yes")) return console.log("Nothing sent. Rerun with --yes.");
  await setStart(guard, start, `start date ${new Date(start).toISOString()}`);
  await send(setCandyGuardAuthority(umi, { candyGuard: guard.publicKey, newAuthority: publicKey(vault) }), `candy guard authority → ${vault}`);
  await send(setCandyMachineAuthority(umi, { candyMachine: cm.publicKey, newAuthority: publicKey(vault) }), `candy machine authority → ${vault}`);
  const after = await machine();
  if (after.cm.authority !== vault || after.guard.authority !== vault) die("authorities didn't move; check status");
  console.log(`✓ the vault holds both authorities again; minting opens ${new Date(start).toISOString()}`);
}

const commands = { upload, verify, close, apply, check, open };
if (!commands[cmd]) die("usage: node fix-metadata.js upload|verify|close|apply|check|open");
await commands[cmd]();
