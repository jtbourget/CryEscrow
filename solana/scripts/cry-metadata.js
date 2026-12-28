// Attach Metaplex metadata (name, symbol, logo, website / X / Telegram links) to the CRY mint.
// Must run BEFORE the mint authority is revoked: Metaplex requires the mint authority's signature.
//
//   node scripts/cry-metadata.js --mint <MINT> [--payer deployer.json] [--url <RPC>] [--send]
//
// Without --send it only simulates. The update authority is the multisig vault, so the links can
// later be changed through Squads (the off-chain JSON at the URI can also be edited at any time).
import fs from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createSignerFromKeypair, keypairIdentity, publicKey } from "@metaplex-foundation/umi";
import { mplTokenMetadata, createMetadataAccountV3, findMetadataPda } from "@metaplex-foundation/mpl-token-metadata";
import { toWeb3JsTransaction } from "@metaplex-foundation/umi-web3js-adapters";

const VAULT = "4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const URI = "https://cryescrow.com/token/cry.json";
const NAME = "Cry Escrow";
const SYMBOL = "CRY";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const SEND = args.includes("--send");
const MINT = opt("--mint");
const MONIKERS = { "mainnet-beta": "https://api.mainnet-beta.solana.com", m: "https://api.mainnet-beta.solana.com", devnet: "https://api.devnet.solana.com", d: "https://api.devnet.solana.com", localhost: "http://127.0.0.1:8899", l: "http://127.0.0.1:8899" };
const rawUrl = opt("--url", process.env.RPC_URL || "mainnet-beta");
const URL_ = MONIKERS[rawUrl] || rawUrl;
const PAYER = opt("--payer", "deployer.json");
const UPDATE_AUTHORITY = opt("--update-authority", VAULT);
const META_URI = opt("--uri", URI);

class Stop extends Error {}
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exitCode = 1;
  throw new Stop();
};
const ok = (m) => console.log(`✓ ${m}`);

async function main() {
  if (!MINT) fail("pass --mint <CRY mint address>");
  const conn = new Connection(URL_, "confirmed");
  const mint = new PublicKey(MINT);

  // The payer must also be the mint authority
  if (!fs.existsSync(PAYER)) fail(`${PAYER} not found`);
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(PAYER, "utf8")));
  const umi = createUmi(URL_).use(mplTokenMetadata());
  const signer = createSignerFromKeypair(umi, umi.eddsa.createKeypairFromSecretKey(secret));
  umi.use(keypairIdentity(signer));

  const info = await conn.getAccountInfo(mint);
  if (!info) fail(`mint ${MINT} doesn't exist on this cluster`);
  if (info.owner.toBase58() !== TOKEN_PROGRAM) fail(`mint is owned by ${info.owner.toBase58()}, not the classic SPL Token program`);
  const d = info.data;
  const hasAuth = d.readUInt32LE(0) === 1;
  const auth = hasAuth ? new PublicKey(d.subarray(4, 36)).toBase58() : null;
  const decimals = d[44];
  const hasFreeze = d.readUInt32LE(46) === 1;
  if (auth !== signer.publicKey.toString()) fail(`mint authority is ${auth ?? "revoked"}, not ${signer.publicKey} (${PAYER}). Metadata must be added before revoking it.`);
  ok(`mint ${MINT} · ${decimals} decimals · mint authority ${auth} · freeze ${hasFreeze ? "SET" : "none"}`);

  const [pda] = findMetadataPda(umi, { mint: publicKey(MINT) });
  if (await conn.getAccountInfo(new PublicKey(pda))) fail(`metadata already exists (${pda}). Change it through the update authority instead.`);

  // The JSON must be live and complete before it's referenced on-chain
  const res = await fetch(META_URI).catch((e) => fail(`can't fetch ${META_URI}: ${e.message}`));
  if (!res.ok) fail(`${META_URI} returned ${res.status}. Deploy the website first.`);
  const meta = await res.json().catch(() => fail(`${META_URI} isn't valid JSON. Is the website with web/public/token deployed?`));
  if (meta.name !== NAME || meta.symbol !== SYMBOL) fail(`JSON name/symbol (${meta.name}/${meta.symbol}) don't match ${NAME}/${SYMBOL}`);
  for (const k of ["website", "twitter", "telegram"]) if (!meta.extensions?.[k]) fail(`extensions.${k} is empty in ${META_URI}`);
  const img = await fetch(meta.image, { method: "HEAD" }).catch(() => null);
  if (!img?.ok) fail(`logo ${meta.image} isn't reachable`);
  ok(`metadata JSON live: ${meta.extensions.website} · ${meta.extensions.twitter} · ${meta.extensions.telegram}`);

  const builder = createMetadataAccountV3(umi, {
    mint: publicKey(MINT),
    mintAuthority: signer,
    payer: signer,
    updateAuthority: publicKey(UPDATE_AUTHORITY),
    data: { name: NAME, symbol: SYMBOL, uri: META_URI, sellerFeeBasisPoints: 0, creators: null, collection: null, uses: null },
    isMutable: true,
    collectionDetails: null,
  });

  const bal = await conn.getBalance(new PublicKey(signer.publicKey.toString()));
  console.log(`  payer ${signer.publicKey} has ${bal / 1e9} SOL (needs ~0.006)`);
  console.log(`  metadata ${pda} · update authority ${UPDATE_AUTHORITY} · uri ${META_URI}`);

  if (!SEND) {
    const tx = toWeb3JsTransaction(await builder.buildAndSign(umi));
    const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    if (sim.value.err) {
      console.log(sim.value.logs?.join("\n"));
      fail(`simulation failed: ${JSON.stringify(sim.value.err)}`);
    }
    ok(`simulation passed (${sim.value.unitsConsumed} CU). Run again with --send to create it.`);
    return;
  }
  const { signature } = await builder.sendAndConfirm(umi);
  const bs58 = (await import("bs58")).default;
  ok(`metadata created: ${bs58.encode(signature)}`);
}

main().catch((e) => {
  if (!(e instanceof Stop)) {
    console.error(e);
    process.exitCode = 1;
  }
});
