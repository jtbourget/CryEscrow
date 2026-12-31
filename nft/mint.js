// Everybody Cries: upload, collection and Core Candy Machine (paid in CRY).
//
//   node mint.js deploy --cluster devnet [--items 50] [--price 5000] [--limit 5]
//   node mint.js mint   --cluster devnet            (test mint with the dev wallet)
//   node mint.js status --cluster devnet
//
// Resumable: every upload and account is recorded in deployments/<cluster>.json, so a rerun picks up
// where it stopped. Devnet signs with solana/.keys/dev-wallet.json (admin and treasury there).
// Mainnet is refused here: the collection and Candy Machine there are created for the Squads vault.
import fs from "node:fs";
import path from "node:path";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createGenericFile, generateSigner, keypairIdentity, publicKey, some, sol, transactionBuilder } from "@metaplex-foundation/umi";
import { irysUploader } from "@metaplex-foundation/umi-uploader-irys";
import { createCollection, mplCore, ruleSet, fetchCollection } from "@metaplex-foundation/mpl-core";
import {
  mplCandyMachine, create, addConfigLines, mintV1, fetchCandyMachine, safeFetchCandyGuard,
} from "@metaplex-foundation/mpl-core-candy-machine";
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
if (cluster !== "devnet" && cluster !== "localnet") {
  console.error("mint.js runs on devnet only. Mainnet goes through the Squads vault (see docs/NFT.md).");
  process.exit(1);
}
const RPC = process.env.RPC_URL || { devnet: "https://api.devnet.solana.com", localnet: "http://127.0.0.1:8899" }[cluster];
const IRYS = { devnet: "https://devnet.irys.xyz", localnet: "https://devnet.irys.xyz" }[cluster];

const escrow = JSON.parse(fs.readFileSync(path.join(SOLANA, "deployments", `${cluster}.json`), "utf8"));
const stateFile = path.join(ROOT, "deployments", `${cluster}.json`);
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const WEB = path.join(ROOT, "..", "web", "src", "chain", "nft.json");
const save = () => {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
  // the web app reads the public addresses (not the upload cache) for every cluster from one file
  if (!state.candyMachine) return;
  const all = fs.existsSync(WEB) ? JSON.parse(fs.readFileSync(WEB, "utf8")) : {};
  const { collection, candyMachine, cryMint, treasury, price, limit, count } = state;
  all[cluster] = { name: cfg.name, collection, candyMachine, cryMint, treasury, priceCry: Number(price), limitPerWallet: limit, supply: count };
  fs.writeFileSync(WEB, JSON.stringify(all, null, 2) + "\n");
};

const umi = createUmi(RPC, "confirmed").use(mplCore()).use(mplCandyMachine()).use(irysUploader({ address: IRYS }));
const secret = Uint8Array.from(JSON.parse(fs.readFileSync(path.join(SOLANA, ".keys", "dev-wallet.json"), "utf8")));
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
  await status();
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
  }, null, 2));
}

const commands = { deploy, mint, status };
if (!commands[cmd]) {
  console.error("usage: node mint.js deploy|mint|status --cluster devnet [--items N] [--price CRY] [--limit N]");
  process.exit(1);
}
await commands[cmd]();
