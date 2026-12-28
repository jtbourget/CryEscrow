# Cry Escrow

> Everybody cries when they get ghosted. **Lock the deal first.**

Protected USDC deals for artists, developers, moderators and influencers who get hired in Telegram / X DMs.

1. The buyer creates a deal link (price, deadline, deliverables) and locks USDC in escrow.
2. The seller accepts by posting a small CRY bond, then delivers with proof.
3. The buyer approves the release, or payment releases automatically after the review window.
4. If they disagree, 3 randomly drawn, staked reviewers decide. The losing side can appeal once to 5 fresh reviewers.

The first niche is **paid influencer posts**. Software checks that the post went up on time, stays up for the agreed period, carries a paid-ad disclosure and tags the brand, so few deals need a human.

## Repo layout

| Path | What |
|---|---|
| `contracts/` | Hardhat project: `CryEscrow.sol` (escrow, disputes, staking), `CryToken.sol` (CRY), `mocks/MockUSDC.sol` |
| `web/` | Vite + React app in demo mode: a simulated chain in `localStorage` that mirrors the contract's rules |

## Run it

```bash
# contracts
cd contracts
npm install
npm test            # 15 tests: happy path, ghosting, disputes, appeals, staking
npm run deploy      # deploys mock USDC + CRY + escrow to the in-process Hardhat network

# web app
cd ../web
npm install
npm run dev         # open http://localhost:5173/?demo to start with sample deals
```

In the web app, use the black demo bar to switch between **Buyer**, **Seller** and **Reviewer**, and to skip time ahead (+12h / +3 days) to see auto-release, ghost refunds and vote deadlines.

## Contract rules (defaults)

| Rule | Value |
|---|---|
| Protocol fee on completed deals | 2% (1% if buyer or seller stakes ≥ 1,000 CRY) |
| Seller ghosts (no delivery by deadline) | Buyer refunded in full + 50% of the seller's CRY bond |
| Buyer silent after delivery | Anyone can release to seller once the review window ends |
| Dispute fee / appeal fee | 25 / 50 USDC, paid to reviewers who vote with the majority |
| Reviewer minimum stake | 5,000 CRY |
| Juror slash (minority vote or no vote) | 500 CRY, shared among majority jurors |
| Vote period / appeal window | 3 days / 2 days |
| Tie | 50/50 split |

Payments always settle in USDC. CRY is only used for bonds, reviewer stakes and fee discounts.

## Before real money: not done yet

- **Legal**: holding other people's money may trigger money-transmission rules. Get legal advice first.
- **Audit**: the contract is unaudited.
- **Randomness**: juror draw uses `block.prevrandao`; switch to a VRF (e.g. Chainlink VRF) before mainnet.
- **Verification oracle**: post checks run in the browser in the demo. In production they should run off-chain against platform APIs, with a liveness monitor, and post signed attestations.
- **Wallet integration**: the web app does not talk to the contract yet. Next step: wagmi/viem + a testnet deployment (Base Sepolia).
