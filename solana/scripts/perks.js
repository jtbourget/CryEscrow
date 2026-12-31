// NFT holder perks: show them, or set them on localnet/devnet with the dev wallet (the admin there).
//
//   npm run perks -- --cluster devnet                       show the current perks
//   npm run perks -- --cluster devnet --collection <addr> [--fee-bps 0] [--delay 86400]
//   npm run perks -- --cluster devnet --off                 turn the holder fee off
//   npm run perks -- --cluster devnet --register <asset>    register a dev-wallet NFT for the perk
//
// Mainnet: the admin is the Squads vault, so use `npm run mainnet -- perks-tx` to build the transaction.
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { arg, BN, cluster, connect, loadKeypair } from "./lib.js";

const c = cluster();
if (c === "mainnet-beta") throw new Error("On mainnet the admin is the Squads vault: npm run mainnet -- perks-tx");
const admin = loadKeypair(".keys/dev-wallet.json");
const { program } = connect(c, admin);
const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], program.programId);
const [perks] = PublicKey.findProgramAddressSync([Buffer.from("perks")], program.programId);

const show = async () => {
  const p = await program.account.perks.fetchNullable(perks);
  if (!p) return console.log(`perks ${perks}: not set`);
  console.log(JSON.stringify({
    perks: perks.toBase58(),
    collection: p.collection.equals(PublicKey.default) ? "off" : p.collection.toBase58(),
    holderFeeBps: p.holderFeeBps,
    activationDelaySeconds: p.activationDelay.toNumber(),
  }, null, 2));
};

const collection = arg("off") ? PublicKey.default : arg("collection") ? new PublicKey(arg("collection")) : null;
if (collection) {
  const fee = Number(arg("fee-bps", 0));
  const delay = Number(arg("delay", 86_400));
  const sig = await program.methods.setPerks(collection, fee, new BN(delay))
    .accountsStrict({ admin: admin.publicKey, config, perks, systemProgram: SystemProgram.programId })
    .rpc();
  console.log(`set_perks: ${sig}`);
}
// --register <asset>: register a collection NFT held by the dev wallet (devnet testing).
if (arg("register")) {
  const asset = new PublicKey(arg("register"));
  const [holder] = PublicKey.findProgramAddressSync([Buffer.from("holder"), asset.toBuffer()], program.programId);
  const sig = await program.methods.registerNft()
    .accountsStrict({ owner: admin.publicKey, perks, asset, holder, systemProgram: SystemProgram.programId })
    .rpc();
  const h = await program.account.holder.fetch(holder);
  console.log(`register_nft: ${sig}\nholder ${holder} owner ${h.owner} active from ${new Date(h.activeFrom.toNumber() * 1000).toISOString()}`);
}
await show();
