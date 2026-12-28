# Cry Escrow: security model and audit brief

This is the document to hand an auditor. It says what the program must guarantee, who can do what, what we already test, and what we know is weak.

**Status: not audited.** Don't initialize on mainnet with user funds until an external audit of the exact commit you deploy is complete and its findings are fixed. `scripts/setup.js` refuses mainnet on purpose.

## Scope

| File | What | Lines |
|---|---|---|
| `solana/programs/cry_escrow/src/lib.rs` | Instructions, account contexts, settlement, draw, tally | ~1,330 |
| `solana/programs/cry_escrow/src/state.rs` | Accounts (Config, Pool, Stake, Deal, Round), constants | ~190 |
| `solana/programs/cry_escrow/src/randomness.rs` | Reading Switchboard On-Demand randomness accounts | ~90 |
| `solana/programs/cry_escrow/src/errors.rs` | Error codes | ~35 |

Also worth a review: `web/src/chain/*` (transaction building, salt derivation), `solana/scripts/keeper.js` (privileged only for the first randomness commit), `verifier/` (off-chain, signs reports, can't move funds).

Dependencies: anchor-lang / anchor-spl 0.31.1 (SPL Token classic), bytemuck. No Switchboard crate: its account is parsed by byte offset (layout checked against Switchboard's on-chain IDL, see `randomness.rs`). Built with `cargo build-sbf` (SBPF v3), ~630 KB.

## Accounts

| Account | Seeds / owner | Holds |
|---|---|---|
| Config | `["config"]` | admin, pending admin, guardian, keeper, treasury, mints, pool address, parameters, `pending_draws`, paused |
| Pool | client-allocated, zero-copy, address stored in Config | up to 1,024 `(reviewer, active_from)` entries |
| Stake vault | `["stake_vault"]`, token authority = Config | all staked CRY |
| Stake | `["stake", owner]` | amount, unlock time, active cases, in-pool flag |
| Deal | `["deal", buyer, nonce]` | terms (≤ 1 KB) + sha256, snapshotted fees, status, owed balances |
| USDC vault | `["vault", deal]`, token authority = Deal | the deal's USDC plus dispute fees |
| Bond vault | `["bond", deal]`, token authority = Deal | the seller's CRY bond |
| Round | `["round", deal, n]` | panel, randomness pin, commitments, votes, fee pool |

Every deal has its own vaults, so one deal's accounting error can't spend another deal's money.

## Actors and powers

| Actor | Can | Cannot |
|---|---|---|
| Buyer | create & fund deals, cancel before acceptance, approve, dispute, appeal (if losing), close a paid-out deal | take funds back after acceptance except via ghost refund or ruling |
| Seller | accept (with bond), deliver, dispute, appeal (if losing) | get paid before approval / review window / ruling |
| Anyone | release after review window, refund a ghosted deal, seat a drawn panel, tally, finalize, resolve a stalled dispute, draw with revealed randomness, push a payout to its rightful owner, close a drained deal (rent to buyer), compact the pool | change who gets paid |
| Keeper | commit randomness for a draw immediately, retry after `redraw_delay` | commit more than 5 times per round; replace a revealed value; anything else |
| Anyone (fallback) | commit randomness once `6 × redraw_delay` has passed since the last commit | same limits as the keeper |
| Reviewer (staked ≥ `min_reviewer_stake`) | join the pool, be drawn, commit and reveal | vote without being drawn, unstake while in the pool, in a case or before cooldown |
| Admin (should be a Squads multisig vault with a time lock) | pause / unpause; change parameters within hard bounds (future deals only); set treasury, guardian, keeper; hand over admin in two steps | move vault or stake funds; change a live deal's fee, bond slash or dispute fees; decide disputes |
| Guardian | pause | unpause or anything else |
| **Program upgrade authority** | **replace the program code** | — (see threats) |
| Treasury | receives protocol fees via `claim(Treasury)` (anyone can push it) | anything else |
| Verifier service | sign off-chain reports | anything on-chain |

`initialize` only succeeds when signed by the program's upgrade authority, so nobody can front-run setup with their own mints or admin.

## Invariants

These must hold after every transaction. **I1** and **I2** are asserted after each step of the program tests (`checkSolvency`, `checkStakeVault` in `solana/tests/escrow.test.js`).

- **I1 (USDC solvency, per deal):** `vault.amount == (unsettled ? amount : 0) + owed_buyer + owed_seller + owed_treasury + juror_fees + Σ fee_pool of untallied rounds`.
- **I2 (CRY solvency):** `bond_vault.amount == (unsettled && bond_locked ? bond : 0) + owed_buyer_cry + owed_seller_cry`, and `stake_vault.amount == Σ stake.amount`.
- **I3:** A deal settles once. `Released`, `Refunded`, `Split` and `Cancelled` are terminal; each owed balance is zeroed when claimed.
- **I4:** Fee, bond slash, dispute and appeal fees are fixed at creation/acceptance.
- **I5:** Payouts are pull-based per party, so a frozen account on one side never blocks the other. Claims only pay token accounts owned by the rightful party.
- **I6:** Pause never blocks delivery, release, refunds, disputes, voting or claims.
- **I7:** Every dispute ends: a panel is seated, or after `max_draw_delay` anyone can resolve it without one.
- **I8:** A juror's vote is hidden until the commit phase ends or every juror has committed.
- **I9:** Jurors are never the buyer or seller, appeal jurors never sat on round 1, and only reviewers active before the dispute opened can be drawn.
- **I10:** Once randomness is committed for a round, the value it reveals is the only one that can seat that panel. It can't be replaced after reveal, and a re-committed account is rejected.

## Randomness design

1. A dispute opens with no randomness. The keeper creates a Switchboard randomness account and sends Switchboard's `commit` together with `request_draw` in one transaction. The program requires `seed_slot == clock.slot - 1` and pins that seed slot, plus a snapshot of the pool length.
2. The value is fixed by the commit but unknown until the oracle reveals it. `draw_jurors` accepts it any time later, as long as the account still carries the pinned seed and `reveal_slot > seed_slot`. Drawing late gives nobody a choice.
3. `request_draw` refuses to replace a revealed, still-valid value. If the oracle never reveals, a new commit is allowed after the delay, at most 5 times. After that the round can only resolve without a panel.

**Trust assumptions:** the Switchboard oracle (TEE) produces the value honestly and deterministically from the seed. The keeper, or anyone who controls a randomness account they created, can learn the value from the oracle before landing the reveal. They could then re-commit or close the account to force another try. This is bounded by the 5-commit cap and by delays, and it is visible on-chain (`DrawRequested` events). Monitor for rounds with more than one commit.

## Threats and mitigations

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Upgrade authority ships malicious code** and drains vaults | Upgrade authority = Squads multisig with a time lock, published. Consider making the program immutable (`--final`) once stable | Trust in the multisig signers until frozen |
| Predictable or chosen juror draw | Switchboard commit-reveal with seed pinning (above); pool snapshot at commit; join-time eligibility | Oracle trust; keeper fishing bounded at 5 tries |
| Party joins the pool after seeing a dispute | Only entries with `active_from ≤ opened_at` are eligible; `join_delay` | Sybil accounts that joined earlier |
| Herding / copying votes | Commit-reveal: `sha256(deal ‖ round ‖ juror ‖ ruling ‖ salt)`, salt = sha256 of a wallet signature | Off-chain collusion |
| Bribery / collusion | Random draw; slashing for minority/no-show votes; appeal to 5 fresh jurors | Rich attacker with many reviewer accounts (Sybil). Use a high minimum stake, pool growth, monitoring |
| Flash-staking for a fee discount or jury seat | New stake locks for `unstake_cooldown`; eligibility needs `active_from ≤ opened_at` | — |
| Buyer changes terms after the seller reads them | Terms are immutable; `accept` takes the seller's sha256 and fails on mismatch | — |
| Frozen / blacklisted USDC account bricks settlement | Credit at settlement, claim per party | Frozen party waits until unfrozen |
| Account substitution (fake vault, fake stake, fake randomness) | Vaults and rounds are PDA-checked; juror stake accounts are re-derived from the panel and must be writable and program-owned; randomness must be owned by the Switchboard program, carry its discriminator, and equal the round's pinned key | — |
| Payout redirection | `claim` checks the destination token account's owner equals the party (or the configured treasury) | — |
| Compute exhaustion | Heaviest instruction ~40k CU in tests (tally, 5 jurors); draw tries ≤ 30 × panel size | — |
| Tiny pool | Draw records failure and clears the randomness; retry later, then I7 | Disputes slow down until the pool grows |
| Pool full (1,024) | `PoolFull`; inactive entries removed by permissionless `compact_pool` when no draw is pending | Raise capacity with a pool migration if needed |
| Parameter abuse by admin | Hard bounds: fee ≤ 5%, dispute fee ≤ 500 USDC, appeal ≤ 1,000 USDC, juror slash ≤ 20%, phases 12h–14d, cooldown > commit + reveal, public draw fallback well before `max_draw_delay` | Admin is still trusted within bounds |
| Admin key loss | Two-step handover; guardian separate | — |

## Known limitations (decide before launch)

1. **Sybil reviewers.** One entity with enough CRY can hold many pool seats. Consider stake-weighted draws, reputation, or an allow-listed reviewer set at first.
2. **Ties split 50/50.** A juror who doesn't reveal can cause a tie. They're slashed, but the outcome is still a split.
3. **Slashing is fixed-size** (a share of the minimum stake), not proportional to the deal. Keep `max_deal` low at launch.
4. **USDC decimals assumed 6** in `set_params` bounds. Fine for USDC; revisit for any other mint.
5. **SPL Token classic only.** USDC is classic; Token-2022 mints aren't supported.
6. **Round accounts aren't closed**, so the opener's rent for a round stays locked (~0.005 SOL). Randomness accounts are owned by whoever created them (the keeper can close its own).
7. **The verifier is advisory.** The program doesn't read its reports.

## Tooling results

- `npm test` in `solana/` (WSL): 20 LiteSVM tests on the deployable binary, with solvency checks after every step and compute-unit ceilings.
- `cargo test -p cry-escrow --lib`: Switchboard layout and discriminator.
- `npm run test:e2e` in `web/`: the browser client against a local validator (create, accept, deliver, approve, claim, close, cancel, open link, staking, dispute opening, error mapping).
- Recommended before audit: `cargo clippy`, a static analyzer such as sec3 X-ray, and fuzzing of `settle` / `tally` amounts (e.g. Trident).

## Reporting a vulnerability

Email security@<your-domain> (set this up before launch) or use Immunefi once the bounty is live. Please don't open public issues for security bugs.
