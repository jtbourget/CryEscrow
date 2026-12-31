// Devnet test of the Everybody Cries client (src/chain/mint.js and the NFT perk part of escrow.js).
// It mints a real NFT from the devnet Candy Machine with the dev wallet, registers it, and checks the fee.
//   VITE_SOLANA_CLUSTER=devnet npx vitest run test/nft.devnet.test.js --testTimeout=180000
// For "active" to be true right away, run `npm run perks -- --cluster devnet --collection <c> --delay 0` first
// (and put the delay back afterwards).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Keypair, VersionedTransaction } from "@solana/web3.js";

const mem = {};
globalThis.localStorage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => (mem[k] = String(v)), removeItem: (k) => delete mem[k] };

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL("../../solana/.keys/dev-wallet.json", import.meta.url), "utf8"))));
const account = { address: kp.publicKey.toBase58(), publicKey: kp.publicKey.toBytes(), chains: ["solana:devnet"], features: [] };
const stub = {
  name: "dev", version: "1.0.0", icon: "data:,", chains: ["solana:devnet"], accounts: [account],
  features: {
    "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
    "solana:signTransaction": {
      version: "1.0.0",
      // like a real wallet: add our signature, keep the asset key's
      signTransaction: async ({ transaction }) => {
        const tx = VersionedTransaction.deserialize(transaction);
        tx.sign([kp]);
        return [{ signedTransaction: tx.serialize() }];
      },
    },
  },
};

describe("Everybody Cries on devnet", () => {
  it("mints with CRY, finds the NFT, registers it and shows the holder fee", async () => {
    const W = await import("../src/chain/wallet.js");
    const C = await import("../src/chain/escrow.js");
    const M = await import("../src/chain/mint.js");
    W.registerWallet(stub);
    await W.connect("dev");
    expect(C.NFT?.candyMachine).toBeTruthy();

    const before = await M.mintStatus();
    const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
    const cryAta = getAssociatedTokenAddressSync(new (await import("@solana/web3.js")).PublicKey(C.NFT.cryMint), kp.publicKey);
    const cry = async () => (await C.conn.getTokenAccountBalance(cryAta)).value.amount;
    const cryBefore = await cry();
    const asset = await M.mintNft();
    const after = await M.mintStatus();
    expect(after.minted).toBe(before.minted + 1);
    // dev wallet is also the devnet treasury, so the CRY it paid comes straight back
    expect(await cry()).toBe(cryBefore);

    let st = await C.nftStatus(kp.publicKey);
    const mine = st.nfts.find((n) => n.asset === asset);
    expect(mine, "minted NFT found by owner + collection").toBeTruthy();
    expect(mine.name).toMatch(/^Everybody Cries #\d+$/);
    expect(mine.registered).toBe(false);
    const meta = await M.nftMetadata(mine.uri);
    expect(meta.image).toMatch(/^https:\/\//);
    expect(meta.attributes.find((a) => a.trait_type === "Character")).toBeTruthy();

    await C.registerNft(asset);
    st = await C.nftStatus(kp.publicKey);
    const reg = st.nfts.find((n) => n.asset === asset);
    expect(reg.registered).toBe(true);
    if (st.perks.activationDelay === 0) {
      expect(reg.active).toBe(true);
      const acct = await C.getAccount(kp.publicKey.toBase58());
      expect(acct.nftHolder).toBe(true);
      expect(acct.feeBps).toBe(st.perks.holderFeeBps);
    }
    console.log(JSON.stringify({ asset, name: mine.name, image: meta.image, minted: `${after.minted}/${after.available}`, nfts: st.nfts.length }, null, 1));
  });
});
