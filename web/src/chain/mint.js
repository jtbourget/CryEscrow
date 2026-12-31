// Everybody Cries mint (Metaplex Core Candy Machine, paid in CRY). Loaded only by the NFT page:
// the Metaplex libraries stay out of the rest of the app.
import { VersionedTransaction } from "@solana/web3.js";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createNoopSigner, generateSigner, publicKey, signerIdentity, some } from "@metaplex-foundation/umi";
import { fetchCandyMachine, mintV1, mplCandyMachine } from "@metaplex-foundation/mpl-core-candy-machine";
import { findAssociatedTokenPda, setComputeUnitLimit, setComputeUnitPrice } from "@metaplex-foundation/mpl-toolbox";
import { RPC_URL } from "./config.js";
import { NFT, TxError, conn } from "./escrow.js";
import { signTransaction, walletState } from "./wallet.js";

const umi = NFT ? createUmi(RPC_URL, "confirmed").use(mplCandyMachine()) : null;

/** Minted / available, straight from the Candy Machine. */
export async function mintStatus() {
  const cm = await fetchCandyMachine(umi, publicKey(NFT.candyMachine));
  return { minted: Number(cm.itemsRedeemed), available: Number(cm.data.itemsAvailable) };
}

/** Mint one NFT to the connected wallet. Returns the new asset address. */
export async function mintNft(onStatus) {
  const owner = walletState().publicKey;
  if (!owner) throw new Error("Connect a wallet first");
  // The wallet signs last, through Wallet Standard; umi only needs its address here.
  const wallet = createNoopSigner(publicKey(owner.toBase58()));
  umi.use(signerIdentity(wallet));
  const asset = generateSigner(umi);
  const destinationAta = findAssociatedTokenPda(umi, { mint: publicKey(NFT.cryMint), owner: publicKey(NFT.treasury) })[0];
  const cm = await fetchCandyMachine(umi, publicKey(NFT.candyMachine));

  onStatus?.("Preparing mint…");
  const latest = await umi.rpc.getLatestBlockhash({ commitment: "confirmed" });
  const builder = setComputeUnitLimit(umi, { units: 400_000 })
    .add(setComputeUnitPrice(umi, { microLamports: Number(import.meta.env.VITE_PRIORITY_FEE ?? 20_000) }))
    .add(mintV1(umi, {
      candyMachine: cm.publicKey,
      collection: cm.collectionMint,
      asset,
      mintArgs: {
        tokenPayment: some({ mint: publicKey(NFT.cryMint), destinationAta }),
        mintLimit: some({ id: 1 }),
      },
    }))
    .setFeePayer(wallet)
    .setBlockhash(latest);
  const built = await builder.buildAndSign(umi); // signs with the new asset key only
  const bytes = umi.transactions.serialize(built);

  // Surface guard errors (not enough CRY, limit reached, sold out) before the wallet pops up.
  const sim = await conn.simulateTransaction(VersionedTransaction.deserialize(bytes), { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) throw new TxError(sim.value.err, sim.value.logs || []);

  onStatus?.("Confirm “Mint NFT” in your wallet…");
  const signed = await signTransaction(bytes);
  onStatus?.("Waiting for confirmation…");
  const sig = await conn.sendRawTransaction(signed, { skipPreflight: true, maxRetries: 5 });
  const { blockhash, lastValidBlockHeight } = latest;
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new TxError(res.value.err, []);
  return asset.publicKey.toString();
}

const metaCache = new Map();
/** Image and attributes from an NFT's metadata JSON. */
export async function nftMetadata(uri) {
  if (!metaCache.has(uri)) metaCache.set(uri, fetch(uri).then((r) => r.json()).catch(() => null));
  return metaCache.get(uri);
}
