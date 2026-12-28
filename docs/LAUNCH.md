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

`scripts/setup.js` refuses mainnet. Do it by hand, deliberately:

1. **Multisig.** Create a Squads v4 multisig (e.g. 2-of-3 hardware wallets) with a **time lock** of 24–48h. Its vault is the admin, the treasury, and the program's upgrade authority. Use a separate hardware wallet for the guardian, a separate hot key for the keeper (little SOL, no other power), and a separate verifier key.
2. **Program id.** Generate a fresh program keypair for mainnet and keep it offline. Build the audited commit with `solana-verify build` and deploy it. Hand the upgrade authority to the multisig with `solana program set-upgrade-authority <id> --new-upgrade-authority <squads vault>`, then verify the build on-chain (`solana-verify verify-from-repo`).
3. **Initialize through the multisig.** `initialize` must be signed by the upgrade authority (the Squads vault). Propose a transaction that creates the pool account (40,976 bytes, owned by the program, using an ephemeral signer) and calls `initialize(treasury = vault, guardian, keeper, params)` with:
   - `usdc_mint = EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` (native USDC)
   - the CRY mint (decide supply and mint authority with counsel; revoke the mint authority if supply is fixed)
   - guarded-launch params, e.g. `min_deal` 10 USDC, `max_deal` 5,000 USDC, 1–2 day commit and reveal, 2-day appeal, 7-day cooldown, 3–7 day `max_draw_delay`, `redraw_delay` 10–30 min, `join_delay` 1–2 days.
4. **Seed the reviewer pool.** Start with known people, with enough stake each, and at least 15 reviewers so appeals can always draw 5 fresh ones.
5. **Web.** Build with `VITE_SOLANA_CLUSTER=mainnet-beta`, `VITE_RPC_URL` (a paid RPC; public RPCs block `getProgramAccounts`), `VITE_TOS_URL`, `VITE_PRIVACY_URL` and `VITE_VERIFIER_URL`. Add a `mainnet-beta` entry (programId, usdcMint, cryMint, pool, keeper) to `web/src/chain/deployments.json`.
6. Run the keeper (`--cluster mainnet-beta`) and the verifier with the same paid RPC.
7. Raise limits through the multisig as confidence grows. Once the code is stable, consider making the program immutable.

## Phase 4: Operations

- [ ] **Monitoring.** Alert on: program upgrades (`ProgramData` changes), Squads proposals, `PausedChanged`, `ParamsChanged`, `DrawFailed`, rounds with more than one randomness commit, keeper SOL balance, and any break in vault solvency (per-deal vault balance vs owed balances, see SECURITY.md I1). Helius webhooks or a cron script work.
- [ ] **Incident runbook.** The guardian pauses new deals (existing deals keep working); post on status channels; the multisig handles follow-up.
- [ ] **Keeper uptime.** If it stops, anyone can commit draws after 6× `redraw_delay`, and every release and claim is permissionless, but users will be confused. Run two keepers on separate hosts: one with the configured keeper key, the other acting as the public fallback.
- [ ] **Verifier uptime.** If it's down, reviewers check posts by hand. It's advisory.
- [ ] **Support.** A channel where buyers and sellers can ask how disputes work. Staff never decide disputes.

## What the operators can never do (tell users this)

Move escrowed money, change a live deal's terms or fees, or decide a dispute. Fee and limit changes only apply to new deals and are capped in the program (fee ≤ 5%). The one exception is upgrading the program itself. That goes through the multisig and its time lock, which is why the program should be made immutable once it's stable.
