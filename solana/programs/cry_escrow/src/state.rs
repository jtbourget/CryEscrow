use anchor_lang::prelude::*;

pub const BPS: u64 = 10_000;
pub const MAX_FEE_BPS: u16 = 500; // the fee can never exceed 5%
pub const MAX_TERMS: usize = 1024;
pub const MAX_EVIDENCE: usize = 200;
pub const MAX_REASON: usize = 300;
pub const FIRST_PANEL: usize = 3;
pub const APPEAL_PANEL: usize = 5;
pub const MAX_POOL: usize = 1024;
pub const MIN_PHASE: i64 = 12 * 3600;
pub const MAX_PHASE: i64 = 14 * 86_400;
pub const DAY: i64 = 86_400;
/// Randomness commits allowed per round (first draw + retries); after that the round can only
/// resolve without a panel. Caps how many panels anyone could fish through.
pub const MAX_COMMITS: u8 = 5;
/// Non-keepers may commit randomness only after this many redraw delays (liveness fallback).
pub const PUBLIC_DRAW_FACTOR: i64 = 6;

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,          // should be a Squads multisig behind a time lock
    pub pending_admin: Pubkey,  // two-step admin transfer
    pub guardian: Pubkey,       // may pause only
    pub keeper: Pubkey,         // commits randomness for draws first; anyone may after a delay
    pub treasury: Pubkey,       // wallet whose USDC ATA receives protocol fees
    pub usdc_mint: Pubkey,
    pub cry_mint: Pubkey,
    pub pool: Pubkey,           // zero-copy reviewer pool account
    pub fee_bps: u16,
    pub staker_fee_bps: u16,
    pub bond_slash_bps: u16,
    pub juror_slash_bps: u16,
    pub discount_threshold: u64,
    pub min_reviewer_stake: u64,
    pub dispute_fee: u64,
    pub appeal_fee: u64,
    pub min_deal: u64,
    pub max_deal: u64,
    pub commit_period: i64,
    pub reveal_period: i64,
    pub appeal_period: i64,
    pub unstake_cooldown: i64,
    pub max_draw_delay: i64,
    pub redraw_delay: i64,
    pub join_delay: i64,        // new reviewers can't be drawn until this long after joining
    pub pending_draws: u32,     // rounds waiting for a panel; pool compaction waits for 0
    pub paused: bool,
    pub bump: u8,
    pub stake_vault_bump: u8,
}

/// Reviewer pool. Zero-copy because it's far larger than the 32 KB BPF heap.
/// Entries are append-only while any draw is pending, so indices can't be shuffled
/// between a randomness commit and the draw.
#[account(zero_copy)]
#[repr(C)]
pub struct Pool {
    pub len: u32,
    pub _pad: u32,
    pub entries: [PoolEntry; MAX_POOL],
}

#[zero_copy]
#[repr(C)]
pub struct PoolEntry {
    pub reviewer: Pubkey,
    /// Eligible for draws opened at or after this time. i64::MAX = inactive (left / slashed).
    pub active_from: i64,
}

pub const INACTIVE: i64 = i64::MAX;

#[account]
#[derive(InitSpace)]
pub struct Stake {
    pub owner: Pubkey,
    pub amount: u64,
    pub unlock_at: i64,
    pub active_cases: u16,
    pub in_pool: bool,
    pub bump: u8,
}

/// Metaplex Core program; collection NFTs are Core assets owned by it.
pub const MPL_CORE: Pubkey = anchor_lang::solana_program::pubkey!("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
/// Core AssetV1 layout: key (1 = AssetV1) | owner (32) | update authority tag (2 = Collection) | collection (32) | ...
pub const CORE_ASSET_V1: u8 = 1;
pub const CORE_UA_COLLECTION: u8 = 2;
pub const MAX_ACTIVATION_DELAY: i64 = 30 * DAY;

/// Holder perks for the Everybody Cries NFT collection. Separate from Config so the live
/// Config account keeps its size. Pubkey::default() collection = perks off.
#[account]
#[derive(InitSpace)]
pub struct Perks {
    pub collection: Pubkey,
    pub holder_fee_bps: u16,
    /// A registration only counts this long after it was made, so an NFT can't be borrowed
    /// (or flash-loaned) for the moment a deal is accepted.
    pub activation_delay: i64,
    pub bump: u8,
}

/// One registration per asset (PDA ["holder", asset]). Registering again from a new owner
/// overwrites it and restarts the delay, so passing one NFT around never gives two wallets the perk.
#[account]
#[derive(InitSpace)]
pub struct Holder {
    pub asset: Pubkey,
    pub owner: Pubkey,
    pub active_from: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum Status {
    Open,
    Active,
    Delivered,
    Disputed,
    Released,
    Refunded,
    Split,
    Cancelled,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum Ruling {
    None,
    Seller,
    Buyer,
    Split,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Party {
    Buyer,
    Seller,
    Treasury,
}

#[account]
#[derive(InitSpace)]
pub struct Deal {
    pub buyer: Pubkey,
    pub seller: Pubkey,          // Pubkey::default() = open link
    pub nonce: u64,
    pub amount: u64,             // USDC base units
    pub bond: u64,               // CRY base units
    pub deadline: i64,
    pub review_window: i64,
    pub delivered_at: i64,
    pub created_at: i64,
    pub fee_bps: u16,            // snapshotted at accept
    pub bond_slash_bps: u16,     // snapshotted at create
    pub dispute_fee: u64,        // snapshotted at create
    pub appeal_fee: u64,
    pub status: Status,
    pub round: u8,
    pub bond_locked: bool,
    pub terms_hash: [u8; 32],
    #[max_len(MAX_TERMS)]
    pub terms: String,
    #[max_len(MAX_EVIDENCE)]
    pub evidence: String,
    // Settlement is pull-based: each party claims separately, so a frozen USDC
    // account on one side can never block the other side's payout.
    pub owed_buyer_usdc: u64,
    pub owed_seller_usdc: u64,
    pub owed_treasury_usdc: u64,
    pub owed_buyer_cry: u64,
    pub owed_seller_cry: u64,
    pub juror_fees_usdc: u64,    // reserved for coherent jurors' claims
    pub last_ruling: Ruling,     // first-round ruling (appealable until appeal_end)
    pub appeal_end: i64,
    pub first_jurors: [Pubkey; FIRST_PANEL], // excluded from the appeal panel
    pub bump: u8,
    pub vault_bump: u8,
    pub bond_vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Round {
    pub deal: Pubkey,
    pub n: u8,
    pub opener: Pubkey,
    pub opened_at: i64,
    pub randomness: Pubkey,      // Switchboard randomness account committed for this draw
    pub seed_slot: u64,          // its seed slot at commit; a re-committed account no longer matches
    pub requested_at: i64,       // last commit (or the opening, before the first commit)
    pub draw_commits: u8,
    pub pool_len: u32,           // pool snapshot: only entries below this index can be drawn
    pub jurors: [Pubkey; APPEAL_PANEL],
    pub juror_count: u8,
    pub seated: bool,
    pub commit_end: i64,
    pub reveal_end: i64,
    pub appeal_end: i64,
    pub commitments: [[u8; 32]; APPEAL_PANEL],
    pub votes: [Ruling; APPEAL_PANEL],
    pub fee_claimed: [bool; APPEAL_PANEL],
    pub commits: u8,
    pub seller_votes: u8,
    pub buyer_votes: u8,
    pub fee_pool: u64,
    pub fee_share: u64,
    pub ruling: Ruling,
    pub tallied: bool,
    pub bump: u8,
}

impl Round {
    pub fn juror_index(&self, who: &Pubkey) -> Option<usize> {
        self.jurors[..self.juror_count as usize].iter().position(|j| j == who)
    }
}

pub fn coherent(vote: Ruling, ruling: Ruling) -> bool {
    vote != Ruling::None && (ruling == Ruling::Split || vote == ruling)
}
