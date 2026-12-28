# Cry Escrow: path to real money

The code side is built and tested. What's left is mostly people and paperwork. Do the phases in order, because each one gates the next.

## Phase 0: Legal (before anything touches real funds)

This isn't legal advice. These are the questions to bring to a crypto-specialist lawyer in your jurisdiction:

- [ ] **Money transmission.** Does running the frontend and keeper for an escrow program make you a money transmitter (FinCEN 2019 CVC guidance, state MTLs, or EU/UK equivalents)? Does it matter that your multisig can upgrade and pause the program?
- [ ] **CRY token.** Reviewers earn fees for staking. Could that make CRY a security (Howey)? A safer first step: CRY held only by the treasury and allow-listed reviewers, not sold.
- [ ] **Sanctions / KYC.** OFAC screening in the frontend? KYC above some deal size?
- [ ] **Terms of Service + Privacy Policy.** Drafts are in `web/public/legal/terms.html` and `privacy.html`, and they're linked through `VITE_TOS_URL` / `VITE_PRIVACY_URL` in `web/.env.production` and `.env.development`. Have counsel review them, fill every highlighted `[…]` placeholder, then remove the yellow "Draft" notice. **Setting `VITE_TOS_URL` opens the mainnet app**, so don't build for mainnet while the pages still say Draft.
- [ ] **Entity** (LLC/foundation) to own the domain, multisig, treasury and program.
- [ ] **Advertising rules.** You facilitate paid promotions (FTC / ASA). Confirm your obligations.
- [ ] **Tax** treatment of protocol fees and reviewer rewards.

## Phase 1: Audit

- [ ] Freeze the program and tag the commit. Build it reproducibly (`solana-verify build`) so anyone can match the on-chain bytes to the source.
- [ ] Send `docs/SECURITY.md` + the repo to 2–3 Solana audit firms for quotes.
- [ ] Fix findings, then get the fix review. Publish the report in `docs/audits/`.
- [ ] Set up a bug bounty (e.g. Immunefi) sized to the TVL cap.

## Phase 2: Devnet beta

1. **Keys.** `npm run setup:devnet` creates `solana/.keys/dev-wallet.json` (deployer, admin, treasury and guardian on devnet) and `.keys/keeper.json`. Fund the dev wallet with ~6 devnet SOL at faucet.solana.com.
2. **Build for devnet** (Switchboard has a different program id there):
   ```bash
   cd solana
   npm run build:devnet          # target/devnet/cry_escrow.so
   npm run idl                   # WSL: IDL + copy to web/src/chain/idl.json
   npm run setup:devnet          # deploys, creates test CRY, initializes with Circle devnet USDC
   ```
   Testers get devnet USDC at faucet.circle.com, and test CRY with `npm run faucet -- <address> --cluster devnet`. Pass `--mock-usdc` to setup if you want a USDC mint you control.
3. **Keeper.** Fund `.keys/keeper.json` with ~1 devnet SOL and run `npm run keeper -- --cluster devnet` on an always-on host. It creates Switchboard randomness accounts (a small rent deposit each), so watch its balance. **This is the first real test of the Switchboard commit/reveal path**: open a dispute and confirm the panel gets drawn and seated.
4. **Verifier.** `verifier/.env` is set up for devnet with a dedicated key in `verifier/.keys/verifier.json` (public key `GZo8yuemqM2jPhTBCbof8sSsKu1c9yt72tfk5rNQem6j`, published in the README and as `VITE_VERIFIER_PUBKEY`). Still to do: add `X_BEARER_TOKEN` and `YOUTUBE_API_KEY`, host it behind HTTPS (e.g. a small VPS with Caddy, or Fly.io / Render), set `ALLOWED_ORIGIN` to the site's origin and `VITE_VERIFIER_URL` to the verifier's HTTPS URL in `web/.env.production`. Use a different key for mainnet.
5. **Web.** `VITE_SOLANA_CLUSTER=devnet VITE_VERIFIER_URL=https://verifier.example npm run build`, then host `web/dist` on any static host.
6. Seed 10+ reviewers (`node scripts/setup.js --cluster devnet --reviewers 10` makes test ones), then run real deals with friendly creators: happy path, ghosting, disputes, appeals, stalled draws.

## Phase 3: Mainnet guarded launch

`scripts/setup.js` refuses mainnet. `scripts/mainnet.js` (`npm run mainnet -- <command>`) prepares and checks each step, but it never signs for the multisig and sends nothing unless a command takes `--send`. Rehearse the whole sequence on localnet first (step 5 shows how). Use a paid mainnet RPC for every command: `export RPC_URL=https://…`.

**Before you start:** phases 0–2 are done, the audit's fixes are merged, the legal pages have counsel's text with the Draft notice removed (a mainnet web build fails until then), and a devnet dispute has been drawn and seated through Switchboard.

1. **Keys and multisig.**
   - Create a Squads v4 multisig (e.g. 2-of-3 hardware wallets) with a **time lock** of 24–48h. Its **vault** is the admin, the treasury and the program's upgrade authority. Send the vault ~0.05 SOL; it pays the config's rent at initialize.
   - **Guardian:** a separate hardware wallet, so a pause doesn't wait for the time lock.
   - **Keeper:** a new hot key with ~1 SOL and no other power (`solana-keygen new -o keeper-mainnet.json`, kept off this repo's devnet `.keys/keeper.json`).
   - **Verifier:** a new signing key, not the devnet one.
   - **Deployer:** a temporary hot wallet that pays for the deploy (~5 SOL) and the pool account (~0.29 SOL). It keeps no power after step 3.

2. **Program id.** Generate a fresh program keypair and keep it offline: `solana-keygen new -o cry_escrow-mainnet-keypair.json`. On a release branch, put its address in `declare_id!` in `programs/cry_escrow/src/lib.rs` and under a new `[programs.mainnet]` in `Anchor.toml`, then rebuild (`npm run build`, the mainnet Switchboard build) and regenerate the IDL (`npm run idl`). `mainnet.js` refuses to run if the IDL and program id disagree. Keep the devnet keypair in `target/deploy/` as it is. The devnet deployment keeps the old id, so devnet testing stays on the main branch.

3. **Deploy and hand over.** Build the audited, tagged commit reproducibly in WSL/Linux with Docker running: `cd solana && solana-verify build --library-name cry_escrow --arch v3` (`cargo install solana-verify --locked`; the image version is pinned by `[workspace.metadata.cli]` in `solana/Cargo.toml`). Check `solana-verify get-executable-hash target/deploy/cry_escrow.so`, and don't run `npm run build` afterwards: it overwrites the file. Then:
   ```bash
   solana program deploy target/deploy/cry_escrow.so --program-id cry_escrow-mainnet-keypair.json \
     --url "$RPC_URL" --keypair deployer.json --upgrade-authority deployer.json --with-compute-unit-price 10000
   solana program set-upgrade-authority <program id> --new-upgrade-authority <squads vault> \
     --skip-new-upgrade-authority-signer-check --url "$RPC_URL" --keypair deployer.json --upgrade-authority deployer.json
   solana-verify verify-from-repo --url "$RPC_URL" --program-id <program id> <repo url>
   ```
   Check the vault address character by character before handing over: a wrong address loses the program.

4. **CRY mint.** Create it with counsel's decision on supply and distribution (`spl-token create-token --decimals 9`), mint the supply to the vault or treasury, then revoke the mint authority if supply is fixed. Don't give it a freeze authority.

5. **Initialize through the multisig.**
   1. Fill in `solana/mainnet-params.json`. `discountThresholdCry` and `minReviewerStakeCry` are blank on purpose: they depend on CRY's supply and price. Then check: `npm run mainnet -- params`.
   2. Create the pool account (any wallet may pay; it gets no power): `npm run mainnet -- create-pool --payer deployer.json`, then repeat with `--send`. Its keypair is saved in `solana/.keys/mainnet-beta-pool.json`.
   3. Build and simulate initialize as the vault:
      ```bash
      npm run mainnet -- init-tx --vault <squads vault> --guardian <guardian> --keeper <keeper> \
        --cry-mint <CRY mint> --pool <pool>
      ```
      It checks the upgrade authority is the vault, USDC is native (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), the pool is a zeroed program-owned account, and the params are within the program's bounds. It then simulates `initialize` signed by the vault and prints the transaction in base58 and base64.
   4. Import it in Squads as a vault transaction, have every signer check the roles it prints, approve, wait out the time lock and execute.
   5. `npm run mainnet -- status` confirms the live config and writes the `mainnet-beta` entry to `solana/deployments/` and `web/src/chain/deployments.json`.

   **Rehearsal:** run the same sequence against a fresh local validator with your dev wallet standing in for the vault. Pass `--cluster localnet --usdc-mint <mock USDC>` to each command, and add `--execute-with .keys/dev-wallet.json` to `init-tx` to execute it (refused on mainnet).

6. **Seed the reviewer pool.** Start with known people with enough stake each, and at least 15 reviewers so appeals can always draw 5 fresh ones. They stake and join from the app. `status` shows the count.

7. **Web.** Build with `VITE_SOLANA_CLUSTER=mainnet-beta`, `VITE_RPC_URL` (paid; public RPCs block `getProgramAccounts`), `VITE_TOS_URL`, `VITE_PRIVACY_URL`, `VITE_VERIFIER_URL` and the mainnet `VITE_VERIFIER_PUBKEY`. The deployments entry comes from step 5.5.

8. **Services.** Run the keeper with `KEEPER_KEYPAIR=keeper-mainnet.json RPC_URL=… npm run keeper -- --cluster mainnet-beta`, and the verifier with `CLUSTER=mainnet-beta`, its mainnet key and the same paid RPC.

9. Raise limits through the multisig (`set_params`) as confidence grows. Once the code is stable, consider making the program immutable.

## Phase 4: Operations

- [ ] **Monitoring.** Alert on: program upgrades (`ProgramData` changes), Squads proposals, `PausedChanged`, `ParamsChanged`, `DrawFailed`, rounds with more than one randomness commit, keeper SOL balance, and any break in vault solvency (per-deal vault balance vs owed balances, see SECURITY.md I1). Helius webhooks or a cron script work.
- [ ] **Incident runbook.** The guardian pauses new deals (existing deals keep working); post on status channels; the multisig handles follow-up.
- [ ] **Keeper uptime.** If it stops, anyone can commit draws after 6× `redraw_delay`, and every release and claim is permissionless, but users will be confused. Run two keepers on separate hosts: one with the configured keeper key, the other acting as the public fallback.
- [ ] **Verifier uptime.** If it's down, reviewers check posts by hand. It's advisory.
- [ ] **Support.** A channel where buyers and sellers can ask how disputes work. Staff never decide disputes.

## What the operators can never do (tell users this)

Move escrowed money, change a live deal's terms or fees, or decide a dispute. Fee and limit changes only apply to new deals and are capped in the program (fee ≤ 5%). The one exception is upgrading the program itself. That goes through the multisig and its time lock, which is why the program should be made immutable once it's stable.
