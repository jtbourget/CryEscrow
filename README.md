# Cry Escrow

> Everybody cries when they get ghosted. **Lock the deal first.**

Protected USDC deals on **Solana** for artists, developers, moderators and influencers who get hired in Telegram / X DMs.

1. The buyer creates a deal link (price, deadline, deliverables) and locks USDC in a vault owned by that deal.
2. The seller accepts by locking a small CRY bond, then delivers with proof.
3. The buyer approves the release, or it releases automatically after the review window.
4. If they disagree, 3 reviewers drawn with **Switchboard randomness** from a staked pool vote in secret (**commit-reveal**). The losing side can appeal once to 5 fresh reviewers.

The first niche is **paid influencer posts**. A verifier service reads the post from the platform and checks it went up on time, stays up, carries #ad and tags the brand, so few deals need a human.

**Status:** code-complete and tested for a guarded launch, **not audited**. Read [docs/LAUNCH.md](docs/LAUNCH.md) before real money touches it. [docs/SECURITY.md](docs/SECURITY.md) is the audit brief.

## Repo layout

| Path | What |
|---|---|
| `solana/programs/cry_escrow/` | Anchor 0.31 program: escrow, per-deal vaults, Switchboard juror draw, commit-reveal voting, staking, claims |
| `solana/tests/` | Program tests in LiteSVM (real binary, clock control, fabricated Switchboard accounts) |
| `solana/scripts/` | `setup.js` (deploy + init on localnet/devnet), `faucet.js` (test tokens), `keeper.js` (draws, releases, payouts) |
| `web/` | Vite + React. **Demo mode** (simulated, `#/`) and **live mode** (Solana wallet + program, `#/app`) |
| `verifier/` | Node service: watches deliveries, checks posts via X / YouTube APIs, serves ed25519-signed reports |
| `docs/` | Security model / audit brief, launch checklist |

**Verifier signing keys** (reports signed by any other key are hidden by the app; `GET /health` on the verifier also returns its key):

| Cluster | Verifier public key |
|---|---|
| devnet | `GZo8yuemqM2jPhTBCbof8sSsKu1c9yt72tfk5rNQem6j` |

The EVM (Base) version lives in git history (commit `a034a7a`).

## Toolchain

Solana CLI 4.x, Anchor CLI 0.31.1, Rust, Node 20+. On Windows, use WSL for `anchor idl build`, the program tests (LiteSVM has no Windows build) and the local validator. `npm run build` works on Windows too.

The program builds as **SBPF v3**. Mainnet and devnet no longer accept v0–v2 deployments (SIMD-0500 is active on both).

## Run everything locally

```bash
# 1. validator (WSL / Linux / macOS)
cd solana && npm install && npm run validator

# 2. build, deploy, initialize, seed 5 reviewers (new terminal)
cd solana && npm run build && npm run idl && npm run setup:localnet
npm run faucet -- <your wallet address> --usdc 1000 --cry 5000

# 3. web app (new terminal)
cd web && npm install
VITE_SOLANA_CLUSTER=localnet VITE_VERIFIER_URL=http://127.0.0.1:8787 npm run dev
#   demo: http://localhost:5173/?demo   live: http://localhost:5173/#/app
#   point your wallet (Phantom / Solflare / Backpack) at http://127.0.0.1:8899

# 4. verifier and keeper (optional, new terminals)
cd verifier && npm install && npm start        # reads verifier/.env (see .env.example)
cd solana && npm run keeper -- --cluster localnet
```

There are no Switchboard oracles on a local validator, so disputes there can't draw a panel. They resolve without one after `max_draw_delay`. Use devnet to try the whole dispute flow.

Keys for local work live in `solana/.keys/` (gitignored). The scripts never read or change your global Solana CLI config.

## Tests

| Command | What it covers |
|---|---|
| `cd solana && npm test` (WSL) | 20 tests on the real program binary: lifecycle, open links, terms hash, fee snapshot, staker discount, pause/guardian, admin handover, upgrade-authority-only init, claims can't be redirected, Switchboard checks (stale, foreign, swapped, re-committed, reused accounts), keeper-first draws with public fallback and a commit cap, join-after-dispute exclusion, commit-reveal, slashing and burning, appeals, stalled disputes, staking cooldowns, pool compaction, vault solvency after every step, compute-unit ceilings |
| `cargo test -p cry-escrow --lib` (WSL) | Switchboard account layout and discriminator |
| `cd web && npm run test:e2e` | Live client end to end against a local validator with a stub Wallet Standard wallet (needs steps 1–2) |
| `cd verifier && npm test` | URL parsing, X API reads, check logic, report signatures |

## Program rules (defaults, admin-adjustable within hard limits, never for live deals)

| Rule | Value |
|---|---|
| Fee on completed deals | 2% (1% if buyer or seller stakes ≥ the discount threshold), capped at 5% in code |
| Seller ghosts | Buyer refunded + 50% of the seller's bond |
| Buyer silent after delivery | Anyone can release once the review window ends (1–30 days) |
| Dispute / appeal fee | Paid to reviewers who vote with the majority |
| Voting | Sealed commit, then reveal, then an appeal window (each 12h–14d) |
| Reviewer slash | Up to 20% of the minimum stake for minority or missing votes; burned if nobody voted with the majority |
| Panel draw | Keeper commits Switchboard randomness; anyone can after 6× the redraw delay; at most 5 commits per round |
| No panel within `max_draw_delay` | Resolves without reviewers (50/50 split on round 1, first ruling stands on appeal, fee refunded) |
| Payouts | Credited at settlement, then claimed per party, so one frozen USDC account can't block the other side |
| Rent | The buyer pays the deal's account deposit (~0.02 SOL) and gets it back when the paid-out deal is closed |

Payments always settle in USDC. CRY is only used for bonds, reviewer stakes and fee discounts.
