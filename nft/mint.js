// Everybody Cries: upload, collection and Core Candy Machine (paid in CRY).
//
//   node mint.js deploy --cluster devnet [--items 50] [--price 5000] [--limit 5]
//   node mint.js mint   --cluster devnet            (test mint with the dev wallet)
//   node mint.js status --cluster devnet
//
//   Mainnet (a paid RPC, a funded deployer wallet; everything ends up owned by the Squads vault):
//   RPC_URL=https://… node mint.js deploy --cluster mainnet-beta --payer <deployer.json> --vault <squads vault> \
//     --price <CRY> --start 2027-02-01T17:00:00Z            prints the plan and costs; add --yes to do it
//
// Resumable: every upload and account is recorded in deployments/<state>.json (default: the cluster name),
// so a rerun picks up where it stopped. Devnet signs with solana/.keys/dev-wallet.json unless --payer is given.
// With --vault, the collection, Candy Machine and Candy Guard authorities move to the vault at the end;
// the deployer keeps nothing. CRY from mints goes to the escrow treasury (the vault on mainnet).
import fs from "node:fs";
import path from "node:path";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createGenericFile, createNoopSigner, dateTime, generateSigner, keypairIdentity, publicKey, some, sol, transactionBuilder } from "@metaplex-foundation/umi";
import { irysUploader } from "@metaplex-foundation/umi-uploader-irys";
import { createCollection, mplCore, ruleSet, fetchCollection, updateCollection } from "@metaplex-foundation/mpl-core";
import {
  mplCandyMachine, create, addConfigLines, mintV1, fetchCandyMachine, safeFetchCandyGuard,
  setCandyMachineAuthority, setCandyGuardAuthority,
} from "@metaplex-foundation/mpl-core-candy-machine";
import { toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { findAssociatedTokenPda, createAssociatedToken, safeFetchToken, setComputeUnitLimit } from "@metaplex-foundation/mpl-toolbox";

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const OUT = path.join(ROOT, "out");
const SOLANA = path.join(ROOT, "..", "solana");
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));

const argv = process.argv.slice(2);
const cmd = argv[0];
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const cluster = arg("cluster", "devnet");
const mainnet = cluster === "mainnet-beta";
if (!["devnet", "localnet", "mainnet-beta"].includes(cluster)) throw new Error(`unknown cluster ${cluster}`);
const die = (m) => { console.error(`✕ ${m}`); process.exit(1); };
if (mainnet) {
  if (!process.env.RPC_URL) die("set RPC_URL to a paid mainnet RPC (the public one rate-limits uploads and config lines)");
  if (!arg("payer")) die("--payer <keypair.json> is required on mainnet: a funded deployer wallet (see the plan for how much SOL)");
  if (!arg("vault")) die("--vault <squads vault> is required on mainnet: it ends up owning the collection and Candy Machine");
  if (cmd === "deploy" && !arg("start")) die("--start <ISO time> is required on mainnet, so the mint doesn't open the moment it's created");
  if (cmd === "mint") die("no test mints on mainnet from this script; use the website");
}
const RPC = process.env.RPC_URL || { devnet: "https://api.devnet.solana.com", localnet: "http://127.0.0.1:8899" }[cluster];
const IRYS = mainnet ? "https://uploader.irys.xyz" : "https://devnet.irys.xyz";

const escrow = JSON.parse(fs.readFileSync(path.join(SOLANA, "deployments", `${cluster}.json`), "utf8"));
const stateFile = path.join(ROOT, "deployments", `${arg("state", cluster)}.json`);
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const WEB = path.join(ROOT, "..", "web", "src", "chain", "nft.json");
const save = () => {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
  // the web app reads the public addresses (not the upload cache) for every cluster from one file
  if (!state.candyMachine || arg("state")) return; // rehearsals with --state don't touch the web app
  const all = fs.existsSync(WEB) ? JSON.parse(fs.readFileSync(WEB, "utf8")) : {};
  const { collection, candyMachine, cryMint, treasury, price, limit, count } = state;
  all[cluster] = { ...all[cluster], name: cfg.name, collection, candyMachine, cryMint, treasury, priceCry: Number(price), limitPerWallet: limit, supply: count };
  fs.writeFileSync(WEB, JSON.stringify(all, null, 2) + "\n");
};

const umi = createUmi(RPC, "confirmed").use(mplCore()).use(mplCandyMachine()).use(irysUploader({ address: IRYS }));
const payerFile = arg("payer") ? path.resolve(arg("payer")) : path.join(SOLANA, ".keys", "dev-wallet.json");
const secret = Uint8Array.from(JSON.parse(fs.readFileSync(payerFile, "utf8")));
const wallet = umi.eddsa.createKeypairFromSecretKey(secret);
umi.use(keypairIdentity(wallet));

/** Treasury and CRY mint from the escrow Config account (Anchor: 8-byte discriminator, then fields in order). */
async function escrowConfig() {
  const [config] = umi.eddsa.findPda(publicKey(escrow.programId), [Buffer.from("config")]);
  const acc = await umi.rpc.getAccount(config);
  if (!acc.exists) throw new Error(`escrow config ${config} not found on ${cluster}`);
  const at = (i) => publicKey(acc.data.slice(8 + 32 * i, 8 + 32 * (i + 1)));
  const treasury = at(4);
  const cryMint = at(6);
  const mint = await umi.rpc.getAccount(cryMint);
  const decimals = mint.data[44];
  return { treasury, cryMint, decimals };
}

async function send(builder, label) {
  const res = await builder.prepend(setComputeUnitLimit(umi, { units: 800_000 })).sendAndConfirm(umi, { confirm: { commitment: "confirmed" } });
  if (label) console.log(`${label}: ok`);
  return res;
}

// ------------------------------------------------------------------ upload
async function upload(count) {
  state.uris ??= {};
  state.collectionUri ??= null;
  const todo = [...Array(count).keys()].filter((n) => !state.uris[n]);
  console.log(`uploading ${todo.length} of ${count} items to Irys (${IRYS})`);
  const BATCH = 10;
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const images = batch.map((n) => createGenericFile(fs.readFileSync(path.join(OUT, "images", `${n}.jpg`)), `${n}.jpg`, { contentType: "image/jpeg" }));
    const imageUris = await umi.uploader.upload(images);
    const metas = batch.map((n, j) => {
      const m = JSON.parse(fs.readFileSync(path.join(OUT, "metadata", `${n}.json`), "utf8"));
      m.image = imageUris[j];
      m.properties.files = [{ uri: imageUris[j], type: "image/jpeg" }];
      return createGenericFile(JSON.stringify(m), `${n}.json`, { contentType: "application/json" });
    });
    const metaUris = await umi.uploader.upload(metas);
    batch.forEach((n, j) => (state.uris[n] = metaUris[j]));
    save();
    console.log(`  ${Object.keys(state.uris).length}/${count}`);
  }
  if (!state.collectionUri) {
    const [img] = await umi.uploader.upload([createGenericFile(fs.readFileSync(path.join(OUT, "collection.jpg")), "collection.jpg", { contentType: "image/jpeg" })]);
    const meta = JSON.parse(fs.readFileSync(path.join(OUT, "collection.json"), "utf8"));
    meta.image = img;
    meta.properties.files = [{ uri: img, type: "image/jpeg" }];
    state.collectionUri = await umi.uploader.uploadJson(meta);
    save();
  }
}

/** Longest shared prefix of the URIs, so config lines store only the unique tail (cheaper account). */
function uriPrefix(uris) {
  let p = uris[0];
  for (const u of uris) while (!u.startsWith(p)) p = p.slice(0, -1);
  return p;
}

// ------------------------------------------------------------------ deploy
async function deploy() {
  const count = Number(arg("items", Object.values(cfg.supply).reduce((a, b) => a + b, 0)));
  const price = BigInt(arg("price", 5000));
  const limit = Number(arg("limit", 5));
  const { treasury, cryMint, decimals } = await escrowConfig();
  console.log(`cluster ${cluster}  wallet ${wallet.publicKey}  treasury ${treasury}  CRY ${cryMint}`);
  console.log(`items ${count}  price ${price} CRY  limit ${limit}/wallet  royalties ${cfg.royaltyBps / 100}%`);

  const vault = arg("vault") ? publicKey(arg("vault")) : null;
  if (mainnet && vault && vault !== treasury) die(`the escrow treasury is ${treasury}, not the vault ${vault}`);
  if (!(await plan(count))) return;

  await upload(count);

  if (!state.collection) {
    const collection = generateSigner(umi);
    await send(
      createCollection(umi, {
        collection,
        name: cfg.name,
        uri: state.collectionUri,
        plugins: [{ type: "Royalties", basisPoints: cfg.royaltyBps, creators: [{ address: treasury, percentage: 100 }], ruleSet: ruleSet("None") }],
      }),
      `collection ${collection.publicKey}`,
    );
    state.collection = collection.publicKey;
    save();
  }

  // CRY payments land in the treasury's CRY account; it must exist before anyone mints.
  const [destinationAta] = findAssociatedTokenPda(umi, { mint: cryMint, owner: treasury });
  if (!(await safeFetchToken(umi, destinationAta))) await send(createAssociatedToken(umi, { mint: cryMint, owner: treasury }), "treasury CRY account");

  if (!state.candyMachine) {
    // A busy RPC can simulate against a node that hasn't seen the new collection yet (Initialize then panics on empty data).
    for (let i = 0; !(await umi.rpc.getAccount(publicKey(state.collection))).exists; i++) {
      if (i > 30) die(`collection ${state.collection} not visible on the RPC`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    const uris = [...Array(count).keys()].map((n) => state.uris[n]);
    const prefixUri = uriPrefix(uris);
    const candyMachine = generateSigner(umi);
    await send(
      await create(umi, {
        candyMachine,
        collection: publicKey(state.collection),
        collectionUpdateAuthority: umi.identity,
        itemsAvailable: count,
        isMutable: true,
        configLineSettings: some({
          prefixName: `${cfg.name} #`,
          nameLength: String(count).length,
          prefixUri,
          uriLength: Math.max(...uris.map((u) => u.length - prefixUri.length)),
          isSequential: false,
        }),
        guards: {
          tokenPayment: some({ amount: price * 10n ** BigInt(decimals), mint: cryMint, destinationAta }),
          mintLimit: some({ id: 1, limit }),
          botTax: some({ lamports: sol(0.005), lastInstruction: true }),
          ...(arg("start") ? { startDate: some({ date: dateTime(arg("start")) }) } : {}),
        },
      }),
      `candy machine ${candyMachine.publicKey}`,
    );
    Object.assign(state, { candyMachine: candyMachine.publicKey, prefixUri, count, price: price.toString(), limit, cryMint, treasury });
    state.loaded = 0;
    save();
  }

  // Load config lines (name tail = item number, uri tail after the shared prefix).
  const CHUNK = 10;
  while (state.loaded < count) {
    const index = state.loaded;
    const configLines = [...Array(Math.min(CHUNK, count - index)).keys()].map((k) => ({
      name: String(index + k + 1),
      uri: state.uris[index + k].slice(state.prefixUri.length),
    }));
    await send(addConfigLines(umi, { candyMachine: publicKey(state.candyMachine), index, configLines }));
    state.loaded = index + configLines.length;
    save();
    if (state.loaded % 100 < CHUNK || state.loaded === count) console.log(`  config lines ${state.loaded}/${count}`);
  }
  if (vault) await handoff(vault);
  await status();
}

/** Show what deploy will do and cost. On mainnet nothing happens without --yes. */
async function plan(count) {
  const files = [...Array(count).keys()].filter((n) => !state.uris?.[n]).flatMap((n) => [
    path.join(OUT, "images", `${n}.jpg`), path.join(OUT, "metadata", `${n}.json`),
  ]);
  const missing = files.find((f) => !fs.existsSync(f));
  if (missing) die(`${missing} is missing: run npm run generate first`);
  const bytes = files.reduce((s, f) => s + fs.statSync(f).size, 0);
  const upload = bytes ? Number((await umi.uploader.getUploadPrice([createGenericFile(new Uint8Array(bytes), "all")])).basisPoints) / 1e9 : 0;
  // Candy Machine account: ~header + per item (name tail + uri tail + 4) + bitmasks; config lines are ~45 bytes each
  const cmBytes = 1000 + count * (String(count).length + 50) + 2 * Math.ceil(count / 8) + 4 * count;
  const cmRent = Number(await umi.rpc.getRent(cmBytes).then((r) => r.basisPoints)) / 1e9;
  const txs = Math.ceil(count / 10) + 10;
  const balance = Number((await umi.rpc.getBalance(wallet.publicKey)).basisPoints) / 1e9;
  const need = upload * 1.2 + cmRent + 0.05 + txs * 0.0001;
  console.log(`plan: upload ${(bytes / 1e6).toFixed(0)} MB (~${upload.toFixed(4)} SOL to Irys) · Candy Machine rent ~${cmRent.toFixed(3)} SOL · ~${txs} transactions`);
  console.log(`      deployer ${wallet.publicKey} has ${balance.toFixed(3)} SOL; needs ~${need.toFixed(3)} SOL`);
  if (arg("vault")) console.log(`      at the end the collection, Candy Machine and Candy Guard authorities move to ${arg("vault")}`);
  if (arg("start")) console.log(`      minting opens ${new Date(arg("start")).toISOString()}`);
  if (balance < need) die("the deployer needs more SOL");
  if (mainnet && !argv.includes("--yes")) {
    console.log("\nNothing sent. Rerun with --yes to upload and create everything.");
    return false;
  }
  return true;
}

/** Give the vault every authority; the deployer keeps none. Each step is recorded, so a rerun resumes. */
async function handoff(vault) {
  state.handoff ??= {};
  const cm = publicKey(state.candyMachine);
  const candyMachine = await fetchCandyMachine(umi, cm);
  if (!state.handoff.guard) {
    await send(setCandyGuardAuthority(umi, { candyGuard: candyMachine.mintAuthority, newAuthority: vault }), `candy guard authority → ${vault}`);
    state.handoff.guard = true; save();
  }
  if (!state.handoff.machine) {
    await send(setCandyMachineAuthority(umi, { candyMachine: cm, newAuthority: vault }), `candy machine authority → ${vault}`);
    state.handoff.machine = true; save();
  }
  if (!state.handoff.collection) {
    await send(updateCollection(umi, { collection: publicKey(state.collection), newUpdateAuthority: vault }), `collection update authority → ${vault}`);
    state.handoff.collection = true; save();
  }
  state.vault = vault; save();
}

// ------------------------------------------------------------------ mint / status
async function mint() {
  const cm = await fetchCandyMachine(umi, publicKey(state.candyMachine));
  const asset = generateSigner(umi);
  await send(
    transactionBuilder().add(
      mintV1(umi, {
        candyMachine: cm.publicKey,
        asset,
        collection: cm.collectionMint,
        mintArgs: {
          tokenPayment: some({ mint: publicKey(state.cryMint), destinationAta: findAssociatedTokenPda(umi, { mint: publicKey(state.cryMint), owner: publicKey(state.treasury) })[0] }),
          mintLimit: some({ id: 1 }),
        },
      }),
    ),
    `minted ${asset.publicKey}`,
  );
}

async function status() {
  if (!state.candyMachine) return console.log("not deployed yet");
  const cm = await fetchCandyMachine(umi, publicKey(state.candyMachine));
  const guard = await safeFetchCandyGuard(umi, cm.mintAuthority);
  const col = await fetchCollection(umi, cm.collectionMint);
  console.log(JSON.stringify({
    cluster, collection: col.publicKey, collectionName: col.name, minted: Number(cm.itemsRedeemed), available: Number(cm.data.itemsAvailable),
    loaded: cm.itemsLoaded, candyMachine: cm.publicKey, candyGuard: guard?.publicKey, priceCry: state.price, limitPerWallet: state.limit,
    authorities: { collection: col.updateAuthority, candyMachine: cm.authority, candyGuard: guard?.authority },
  }, null, 2));
}

// ------------------------------------------------------------------ lend-tx (Squads)
/**
 * Squads transaction: the vault lends the Candy Machine and Candy Guard authorities to the deployer, so it can
 * correct config lines or guards; `deploy` then hands them back. Simulated as the vault before printing, along
 * with a config-line overwrite, so a rejection shows up now rather than after the time lock.
 */
async function lendTx() {
  const vault = publicKey(arg("vault"));
  const cm = await fetchCandyMachine(umi, publicKey(state.candyMachine));
  const guard = await safeFetchCandyGuard(umi, cm.mintAuthority);
  if (cm.authority !== vault || guard?.authority !== vault) die(`the vault doesn't hold both authorities (machine ${cm.authority}, guard ${guard?.authority})`);
  const v = createNoopSigner(vault);
  const ixs = [
    ...setCandyMachineAuthority(umi, { candyMachine: cm.publicKey, authority: v, newAuthority: wallet.publicKey }).getInstructions(),
    ...setCandyGuardAuthority(umi, { candyGuard: guard.publicKey, authority: v, newAuthority: wallet.publicKey }).getInstructions(),
  ].map(toWeb3JsInstruction);
  const conn = new Connection(RPC, "confirmed");
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const vaultKey = new PublicKey(vault);
  const simulate = async (list) => {
    const t = new Transaction({ feePayer: vaultKey, recentBlockhash: blockhash }).add(...list);
    const { value } = await conn.simulateTransaction(t);
    if (value.err) die(`simulation failed: ${JSON.stringify(value.err)}\n${(value.logs || []).join("\n")}`);
    return { t, units: value.unitsConsumed };
  };
  const { t, units } = await simulate(ixs);
  console.log(`✓ simulated as the vault: Candy Machine and Candy Guard authority → ${wallet.publicKey} (${units} CU)`);
  // Overwriting an existing config line must be allowed, or the loan is pointless.
  const line = cm.items[0];
  const overwrite = addConfigLines(umi, { candyMachine: cm.publicKey, authority: v, index: 0, configLines: [{ name: line.name.slice(`${cfg.name} #`.length), uri: line.uri.slice(state.prefixUri.length) }] }).getInstructions().map(toWeb3JsInstruction);
  await simulate(overwrite);
  console.log("✓ simulated a config-line overwrite at index 0 by the Candy Machine authority");
  const ser = t.serialize({ requireAllSignatures: false, verifySignatures: false });
  console.log(`\nImport into Squads (Developers → TX Builder → Import, base58), approve and execute:\n  base58: ${bs58.encode(ser)}`);
}

const commands = { deploy, mint, status, "lend-tx": lendTx };
if (!commands[cmd]) {
  console.error("usage: node mint.js deploy|mint|status|lend-tx --cluster devnet [--items N] [--price CRY] [--limit N]");
  process.exit(1);
}
await commands[cmd]();
