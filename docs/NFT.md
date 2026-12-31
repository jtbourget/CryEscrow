# Everybody Cries NFT: mainnet runbook

2,222 Metaplex Core NFTs (7 characters), minted with CRY through a Core Candy Machine. Holders who
register their NFT pay **0% protocol fees** on Cry Escrow deals, as buyer or seller, 1 day after registering.

Everything below was rehearsed on devnet with the same scripts: program upgrade from a vault-owned buffer,
`set_perks`, upload, collection, Candy Machine, handoff of every authority to a stand-in vault, and a mint
after the handoff. Nothing in this runbook sends a mainnet transaction unless a step says `--yes` or you
approve it in Squads.

## What you need

| | |
|---|---|
| Paid mainnet RPC | `export RPC_URL=https://…` (Helius, Triton, QuickNode). The public RPC rate-limits uploads and the app's lookups. |
| Deployer wallet | A hot keypair file with **~2.5 SOL**: ~1.75 SOL program buffer (returned to the vault after the upgrade), ~0.12 SOL program extension, ~0.45 SOL upload + Candy Machine rent + fees. It ends up owning nothing. |
| Squads vault | `4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7`: upgrade authority, admin and treasury. Keep ~0.01 SOL in it. |
| Decisions | Mint price in CRY, mint start time, and counsel's view on selling fee-discount NFTs for CRY (docs/LAUNCH.md). |

Not audited: the program change is small (a new `Perks`/`Holder` account pair and an optional proof read in
`accept`; no new money movement), but it upgrades a live program. Have it reviewed with the rest of
docs/SECURITY.md before step 3, and use the Squads time lock as the last check.

## 1. Build and check

```bash
cd solana && npm run build && npm run idl && npm test        # mainnet build (declare_id DA3k…), 29 tests
node scripts/mainnet.js status                                # live config, program hash, roles
cd ../nft && npm run generate                                 # out/: 2,222 JPEGs + metadata; open out/preview.html
```

## 2. Program buffer (deployer pays, vault controls)

```bash
cd solana
solana program extend DA3kDcNqsuDaTBFL7QEhsALvK9hRaTnhHFN7RzCr7Ko1 50000 --keypair <deployer.json> --url $RPC_URL
solana program write-buffer target/deploy/cry_escrow.so --keypair <deployer.json> --url $RPC_URL --with-compute-unit-price 10000
solana program set-buffer-authority <buffer> --new-buffer-authority 4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7 --keypair <deployer.json> --url $RPC_URL
```

## 3. Upgrade through Squads

```bash
node scripts/mainnet.js upgrade-tx --vault 4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7 --buffer <buffer>
```

It refuses unless the buffer holds exactly `target/deploy/cry_escrow.so` and the vault controls it, then
simulates the upgrade as the vault and prints the transaction. Import it in Squads, have every signer check
the buffer hash it printed, approve, wait out the time lock, execute. The buffer's rent returns to the vault.
Then `node scripts/mainnet.js status` shows the new code hash.

## 4. Collection and Candy Machine (deployer pays, vault ends up owning)

```bash
cd nft
node mint.js deploy --cluster mainnet-beta --payer <deployer.json> \
  --vault 4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7 --price 10000 --limit 5 --start <ISO time>
```

That prints the plan and costs only. Add `--yes` to run it: upload to Arweave (Irys), create the collection
(5% royalties to the treasury), create the Candy Machine (CRY payment to the treasury, 5 per wallet, bot tax,
start date), load 2,222 items, then hand the collection, Candy Machine and Candy Guard to the vault. It's
resumable: if it stops, run the same command again. `node mint.js status --cluster mainnet-beta --payer … --vault …`
shows the authorities, which must all be the vault. It also writes the addresses to `web/src/chain/nft.json`.

## 5. Turn on the holder fee through Squads

```bash
cd solana
node scripts/mainnet.js perks-tx --vault 4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7 --collection <collection> --fee-bps 0 --delay 1d
```

Import, approve, execute. It can run before minting opens; registrations only count 1 day after they're made.
`--off` turns it off again; a different `--fee-bps` changes it for deals accepted afterwards.

## 6. Website

Commit `web/src/chain/nft.json` and `idl.json`, build with `VITE_SOLANA_CLUSTER=mainnet-beta` and a paid
`VITE_RPC_URL`, deploy. The NFTs tab mints, lists the wallet's NFTs and registers them; accepting a deal
attaches the holder proof automatically. After the mint, list the collection on Magic Eden and Tensor
(their creator portals) for secondary trading.

## Changing things later (all through Squads, as the vault)

- Price, limit, start/end: `updateCandyGuard` on the Candy Guard.
- Holder fee or delay: `perks-tx`.
- Royalties: the collection's Royalties plugin (update authority = vault).
