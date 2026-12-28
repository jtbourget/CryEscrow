// Test tokens for a wallet on localnet / devnet (mock mints created by setup.js only).
//   node scripts/faucet.js <address> [--usdc 1000] [--cry 5000] [--cluster localnet]
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { CIRCLE_DEVNET_USDC, arg, cluster, connect, loadKeypair, readDeployment } from "./lib.js";

const c = cluster();
if (c === "mainnet-beta") throw new Error("No faucet on mainnet");
const to = new PublicKey(process.argv[2] || "");
const d = readDeployment(c);
if (!d) throw new Error(`No deployment for ${c}. Run setup first.`);
const payer = loadKeypair(".keys/dev-wallet.json");
const { conn } = connect(c, payer);

if (c === "localnet") await conn.confirmTransaction(await conn.requestAirdrop(to, 2 * LAMPORTS_PER_SOL));
for (const [mint, amount, decimals, name] of [
  [d.usdcMint, Number(arg("usdc", 1000)), 6, "USDC"],
  [d.cryMint, Number(arg("cry", 5000)), 9, "CRY"],
]) {
  if (mint === CIRCLE_DEVNET_USDC) {
    console.log("USDC is Circle's devnet mint: get it at https://faucet.circle.com");
    continue;
  }
  const acct = await getOrCreateAssociatedTokenAccount(conn, payer, new PublicKey(mint), to, true);
  await mintTo(conn, payer, new PublicKey(mint), acct.address, payer, BigInt(Math.round(amount * 10 ** decimals)));
  console.log(`sent ${amount} ${name} to ${to.toBase58()}`);
}
