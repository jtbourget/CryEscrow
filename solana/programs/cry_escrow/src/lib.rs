//! Cry Escrow: "Everybody cries when they get ghosted. Lock the deal first."
//!
//! USDC escrow for creator / freelancer deals made in DMs, on Solana.
//!  1. Buyer creates a deal (price, deadline, deliverables) and locks USDC in a per-deal vault.
//!  2. Seller accepts by locking a CRY bond, then delivers with evidence.
//!  3. Buyer approves -> release. Buyer silent -> anyone can release after the review window.
//!  4. Disagreement -> reviewers drawn with Switchboard randomness from the staked pool vote
//!     with commit-reveal. The losing side may appeal once to 5 fresh reviewers.
//!
//! Safety properties (see docs/SECURITY.md):
//!  - Every deal has its own USDC and CRY vault owned by the deal PDA. No code path lets the
//!    admin move them.
//!  - Fees, bond slash and dispute fees are snapshotted per deal.
//!  - Settlement credits balances; each party claims separately, so a frozen token account on
//!    one side can't block the other.
//!  - Pause only blocks new deals and acceptances.
//!  - If no panel can be seated within `max_draw_delay`, the dispute resolves without jurors.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;
use anchor_spl::token::{self, Burn, CloseAccount, Mint, Token, TokenAccount, Transfer};

pub mod errors;
pub mod randomness;
pub mod state;

use errors::EscrowError;
use state::*;

declare_id!("DA3kDcNqsuDaTBFL7QEhsALvK9hRaTnhHFN7RzCr7Ko1");

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Params {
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
    pub join_delay: i64,
}

impl Params {
    fn validate(&self, usdc_unit: u64) -> Result<()> {
        let ok = self.fee_bps <= MAX_FEE_BPS
            && self.staker_fee_bps <= self.fee_bps
            && self.bond_slash_bps as u64 <= BPS
            && self.juror_slash_bps <= 2_000
            && self.min_reviewer_stake > 0
            && self.dispute_fee <= 500 * usdc_unit
            && self.appeal_fee <= 1_000 * usdc_unit
            && self.min_deal > 0
            && self.min_deal <= self.max_deal
            && (MIN_PHASE..=MAX_PHASE).contains(&self.commit_period)
            && (MIN_PHASE..=MAX_PHASE).contains(&self.reveal_period)
            && (MIN_PHASE..=MAX_PHASE).contains(&self.appeal_period)
            && (DAY..=30 * DAY).contains(&self.unstake_cooldown)
            && (DAY..=30 * DAY).contains(&self.max_draw_delay)
            && (60..=DAY).contains(&self.redraw_delay)
            // the public fallback must kick in well before a dispute resolves without a panel
            && self.redraw_delay * PUBLIC_DRAW_FACTOR * 2 <= self.max_draw_delay
            && (0..=7 * DAY).contains(&self.join_delay)
            // a juror must not be able to exit before a case they sit on is decided
            && self.unstake_cooldown > self.commit_period + self.reveal_period;
        require!(ok, EscrowError::BadParams);
        Ok(())
    }

    fn apply(&self, c: &mut Config) {
        c.fee_bps = self.fee_bps;
        c.staker_fee_bps = self.staker_fee_bps;
        c.bond_slash_bps = self.bond_slash_bps;
        c.juror_slash_bps = self.juror_slash_bps;
        c.discount_threshold = self.discount_threshold;
        c.min_reviewer_stake = self.min_reviewer_stake;
        c.dispute_fee = self.dispute_fee;
        c.appeal_fee = self.appeal_fee;
        c.min_deal = self.min_deal;
        c.max_deal = self.max_deal;
        c.commit_period = self.commit_period;
        c.reveal_period = self.reveal_period;
        c.appeal_period = self.appeal_period;
        c.unstake_cooldown = self.unstake_cooldown;
        c.max_draw_delay = self.max_draw_delay;
        c.redraw_delay = self.redraw_delay;
        c.join_delay = self.join_delay;
    }
}

#[program]
pub mod cry_escrow {
    use super::*;

    // ============================================================ admin

    /// One-time setup. Only the program's upgrade authority can call it, so nobody can
    /// front-run initialization with their own mints or admin.
    pub fn initialize(ctx: Context<Initialize>, treasury: Pubkey, guardian: Pubkey, keeper: Pubkey, params: Params) -> Result<()> {
        let usdc_unit = 10u64.pow(ctx.accounts.usdc_mint.decimals as u32);
        params.validate(usdc_unit)?;
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.pending_admin = Pubkey::default();
        c.guardian = guardian;
        c.keeper = keeper;
        c.treasury = treasury;
        c.usdc_mint = ctx.accounts.usdc_mint.key();
        c.cry_mint = ctx.accounts.cry_mint.key();
        c.pool = ctx.accounts.pool.key();
        params.apply(c);
        c.pending_draws = 0;
        c.paused = false;
        c.bump = ctx.bumps.config;
        c.stake_vault_bump = ctx.bumps.stake_vault;
        ctx.accounts.pool.load_init()?.len = 0;
        Ok(())
    }

    /// Only affects deals created / accepted afterwards (values are snapshotted per deal).
    pub fn set_params(ctx: Context<AdminOnly>, params: Params) -> Result<()> {
        let unit = 10u64.pow(6);
        params.validate(unit)?;
        params.apply(&mut ctx.accounts.config);
        emit!(ParamsChanged {});
        Ok(())
    }

    pub fn set_roles(ctx: Context<AdminOnly>, treasury: Pubkey, guardian: Pubkey, keeper: Pubkey) -> Result<()> {
        require_keys_neq!(treasury, Pubkey::default(), EscrowError::BadParams);
        let c = &mut ctx.accounts.config;
        c.treasury = treasury;
        c.guardian = guardian;
        c.keeper = keeper;
        emit!(ParamsChanged {});
        Ok(())
    }

    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        ctx.accounts.config.pending_admin = new_admin;
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require_keys_eq!(ctx.accounts.new_admin.key(), c.pending_admin, EscrowError::NotAllowed);
        c.admin = c.pending_admin;
        c.pending_admin = Pubkey::default();
        emit!(ParamsChanged {});
        Ok(())
    }

    /// Admin or guardian. Blocks new deals and acceptances only.
    pub fn pause(ctx: Context<PauseCtx>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        require!(who == c.admin || who == c.guardian, EscrowError::NotAllowed);
        c.paused = true;
        emit!(PausedChanged { paused: true });
        Ok(())
    }

    pub fn unpause(ctx: Context<AdminOnly>) -> Result<()> {
        ctx.accounts.config.paused = false;
        emit!(PausedChanged { paused: false });
        Ok(())
    }

    // ============================================================ deals

    pub fn create_deal(
        ctx: Context<CreateDeal>,
        nonce: u64,
        seller: Pubkey,
        amount: u64,
        bond: u64,
        deadline: i64,
        review_window: i64,
        terms: String,
    ) -> Result<()> {
        let c = &ctx.accounts.config;
        let now = Clock::get()?.unix_timestamp;
        require!(!c.paused, EscrowError::Paused);
        require!(amount >= c.min_deal && amount <= c.max_deal, EscrowError::AmountOutOfRange);
        require!(deadline > now && deadline <= now + 180 * DAY, EscrowError::BadParams);
        require!((DAY..=30 * DAY).contains(&review_window), EscrowError::BadParams);
        require!(!terms.is_empty() && terms.len() <= MAX_TERMS, EscrowError::BadParams);
        require_keys_neq!(seller, ctx.accounts.buyer.key(), EscrowError::BadParams);

        let d = &mut ctx.accounts.deal;
        d.buyer = ctx.accounts.buyer.key();
        d.seller = seller;
        d.nonce = nonce;
        d.amount = amount;
        d.bond = bond;
        d.deadline = deadline;
        d.review_window = review_window;
        d.created_at = now;
        d.bond_slash_bps = c.bond_slash_bps;
        d.dispute_fee = c.dispute_fee;
        d.appeal_fee = c.appeal_fee;
        d.status = Status::Open;
        d.terms_hash = hashv(&[terms.as_bytes()]).to_bytes();
        d.terms = terms;
        d.last_ruling = Ruling::None;
        d.bump = ctx.bumps.deal;
        d.vault_bump = ctx.bumps.vault;
        d.bond_vault_bump = ctx.bumps.bond_vault;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.buyer_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.buyer.to_account_info(),
                },
            ),
            amount,
        )?;
        emit!(DealCreated { deal: d.key(), buyer: d.buyer, seller, amount, bond, deadline });
        Ok(())
    }

    /// Buyer takes the money back while nobody has accepted.
    pub fn cancel(ctx: Context<DealAction>) -> Result<()> {
        let d = &mut ctx.accounts.deal;
        require_keys_eq!(ctx.accounts.signer.key(), d.buyer, EscrowError::NotAllowed);
        require!(d.status == Status::Open, EscrowError::BadState);
        d.status = Status::Cancelled;
        d.owed_buyer_usdc = d.amount;
        emit!(Settled { deal: d.key(), status: d.status });
        Ok(())
    }

    /// Seller accepts and locks the CRY bond. `terms_hash` must match what the seller read.
    ///
    /// NFT holder fee: remaining accounts may carry `[perks, holder, asset]` and optionally a second
    /// `[holder, asset]`, for the buyer and/or the seller. A valid, active registration by either
    /// party sets the deal's fee to `perks.holder_fee_bps` if that is lower. Clients that pass no
    /// remaining accounts behave exactly as before.
    pub fn accept<'info>(ctx: Context<'_, '_, 'info, 'info, Accept<'info>>, terms_hash: [u8; 32]) -> Result<()> {
        let holder_fee = holder_fee_bps(ctx.remaining_accounts, &ctx.accounts.deal.buyer, &ctx.accounts.seller.key())?;
        let c = &ctx.accounts.config;
        let now = Clock::get()?.unix_timestamp;
        let seller = ctx.accounts.seller.key();
        let d = &mut ctx.accounts.deal;
        require!(!c.paused, EscrowError::Paused);
        require!(d.status == Status::Open, EscrowError::BadState);
        require!(now <= d.deadline, EscrowError::TooLate);
        require!(terms_hash == d.terms_hash, EscrowError::TermsMismatch);
        if d.seller == Pubkey::default() {
            require_keys_neq!(seller, d.buyer, EscrowError::NotAllowed);
            d.seller = seller;
        } else {
            require_keys_eq!(seller, d.seller, EscrowError::NotAllowed);
        }
        let staked = |s: &Option<Account<Stake>>| s.as_ref().map(|s| s.amount).unwrap_or(0);
        let discounted = staked(&ctx.accounts.buyer_stake) >= c.discount_threshold
            || staked(&ctx.accounts.seller_stake) >= c.discount_threshold;
        d.fee_bps = if discounted { c.staker_fee_bps } else { c.fee_bps };
        if let Some(bps) = holder_fee {
            d.fee_bps = d.fee_bps.min(bps);
        }
        d.status = Status::Active;
        if d.bond > 0 {
            d.bond_locked = true;
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.seller_cry.to_account_info(),
                        to: ctx.accounts.bond_vault.to_account_info(),
                        authority: ctx.accounts.seller.to_account_info(),
                    },
                ),
                d.bond,
            )?;
        }
        emit!(DealAccepted { deal: d.key(), seller, fee_bps: d.fee_bps });
        Ok(())
    }

    pub fn deliver(ctx: Context<DealAction>, evidence: String) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &mut ctx.accounts.deal;
        require_keys_eq!(ctx.accounts.signer.key(), d.seller, EscrowError::NotAllowed);
        require!(d.status == Status::Active, EscrowError::BadState);
        require!(now <= d.deadline, EscrowError::TooLate);
        require!(!evidence.is_empty() && evidence.len() <= MAX_EVIDENCE, EscrowError::BadParams);
        d.status = Status::Delivered;
        d.delivered_at = now;
        d.evidence = evidence.clone();
        emit!(Delivered { deal: d.key(), evidence });
        Ok(())
    }

    /// Buyer is happy (can approve early, before formal delivery).
    pub fn approve(ctx: Context<DealAction>) -> Result<()> {
        let d = &mut ctx.accounts.deal;
        require_keys_eq!(ctx.accounts.signer.key(), d.buyer, EscrowError::NotAllowed);
        require!(matches!(d.status, Status::Active | Status::Delivered), EscrowError::BadState);
        settle(d, Ruling::Seller)
    }

    /// Buyer went quiet: anyone can release once the review window has passed.
    pub fn claim_after_review(ctx: Context<DealAction>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &mut ctx.accounts.deal;
        require!(d.status == Status::Delivered, EscrowError::BadState);
        require!(now >= d.delivered_at + d.review_window, EscrowError::TooEarly);
        settle(d, Ruling::Seller)
    }

    /// Seller ghosted: deadline passed with no delivery. Buyer refunded + part of the bond.
    pub fn refund_ghosted(ctx: Context<DealAction>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &mut ctx.accounts.deal;
        require!(d.status == Status::Active, EscrowError::BadState);
        require!(now > d.deadline, EscrowError::TooEarly);
        settle(d, Ruling::Buyer)
    }

    // ============================================================ disputes

    /// Buyer or seller disputes a delivery during the review window. The keeper then commits
    /// randomness for the panel draw (`request_draw`).
    pub fn open_dispute(ctx: Context<OpenRound>, reason: String) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &ctx.accounts.deal;
        let who = ctx.accounts.opener.key();
        require!(who == d.buyer || who == d.seller, EscrowError::NotAllowed);
        require!(d.status == Status::Delivered && d.round == 0, EscrowError::BadState);
        require!(now < d.delivered_at + d.review_window, EscrowError::TooLate);
        let fee = d.dispute_fee;
        open_round(ctx, reason, fee)
    }

    /// The losing side (either side after a split) appeals once to 5 fresh reviewers.
    pub fn appeal(ctx: Context<OpenRound>, reason: String) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &ctx.accounts.deal;
        let who = ctx.accounts.opener.key();
        require!(d.status == Status::Disputed && d.round == 1, EscrowError::BadState);
        require!(d.last_ruling != Ruling::None, EscrowError::BadState);
        require!(now < d.appeal_end, EscrowError::TooLate);
        let loser = match d.last_ruling {
            Ruling::Seller => who == d.buyer,
            Ruling::Buyer => who == d.seller,
            _ => who == d.buyer || who == d.seller,
        };
        require!(loser, EscrowError::NotAllowed);
        let fee = d.appeal_fee;
        open_round(ctx, reason, fee)
    }

    /// Commit Switchboard randomness for this round's panel. Send Switchboard's `commitIx` for
    /// `randomness` in the same transaction. The keeper may do the first commit immediately and
    /// retry after `redraw_delay`; anyone else may only after PUBLIC_DRAW_FACTOR x that, so a
    /// dead keeper can't stall disputes. At most MAX_COMMITS per round.
    pub fn request_draw(ctx: Context<RequestDraw>) -> Result<()> {
        let clock = Clock::get()?;
        let c = &ctx.accounts.config;
        let d = &ctx.accounts.deal;
        let r = &mut ctx.accounts.round;
        require!(d.status == Status::Disputed && r.n == d.round, EscrowError::BadState);
        require!(r.juror_count == 0 && !r.tallied, EscrowError::BadState);
        require!(r.draw_commits < MAX_COMMITS, EscrowError::BadState);
        let wait = if ctx.accounts.signer.key() == c.keeper {
            if r.draw_commits == 0 { 0 } else { c.redraw_delay }
        } else {
            c.redraw_delay * PUBLIC_DRAW_FACTOR
        };
        require!(clock.unix_timestamp >= r.requested_at + wait, EscrowError::TooEarly);
        if r.randomness != Pubkey::default() {
            // a revealed, still-valid value must be drawn, not replaced
            let prev = ctx.accounts.previous.as_ref().ok_or(EscrowError::BadRandomness)?;
            require_keys_eq!(prev.key(), r.randomness, EscrowError::BadRandomness);
            if randomness::revealed_value(prev, r.seed_slot).is_ok() {
                return err!(EscrowError::BadState);
            }
        }
        r.seed_slot = randomness::require_fresh(&ctx.accounts.randomness, &clock)?;
        r.randomness = ctx.accounts.randomness.key();
        r.requested_at = clock.unix_timestamp;
        r.draw_commits += 1;
        r.pool_len = ctx.accounts.pool.load()?.len; // safe: the value is fixed but unknown
        emit!(DrawRequested { deal: r.deal, round: r.n, randomness: r.randomness });
        Ok(())
    }

    /// Once Switchboard has revealed the committed value, pick the panel from the pool snapshot
    /// taken at commit. Anyone can call.
    pub fn draw_jurors(ctx: Context<DrawJurors>) -> Result<()> {
        let d = &ctx.accounts.deal;
        let r = &mut ctx.accounts.round;
        let value = randomness::revealed_value(&ctx.accounts.randomness, r.seed_slot)?;
        require!(d.status == Status::Disputed && r.n == d.round, EscrowError::BadState);
        require!(r.juror_count == 0, EscrowError::BadState);

        let size = if r.n == 1 { FIRST_PANEL } else { APPEAL_PANEL };
        let mut exclude = vec![d.buyer, d.seller];
        if r.n == 2 {
            exclude.extend_from_slice(&d.first_jurors);
        }
        let picked = {
            let pool = ctx.accounts.pool.load()?;
            pick(&pool, r.pool_len, &value, size, r.opened_at, &exclude)
        };
        if picked.len() < size {
            // pool too small: wait for reviewers, then request_draw again
            r.randomness = Pubkey::default();
            emit!(DrawFailed { deal: d.key(), round: r.n });
            return Ok(());
        }
        for (i, j) in picked.iter().enumerate() {
            r.jurors[i] = *j;
        }
        r.juror_count = size as u8;
        let c = &mut ctx.accounts.config;
        c.pending_draws = c.pending_draws.saturating_sub(1);
        emit!(JurorsDrawn { deal: d.key(), round: r.n, jurors: picked });
        Ok(())
    }

    /// Pass the drawn jurors' stake accounts (in panel order) as remaining accounts.
    /// Locks their stake for the case and starts the voting clock. Anyone can call.
    pub fn seat_jurors<'info>(ctx: Context<'_, '_, 'info, 'info, SeatJurors<'info>>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let r = &mut ctx.accounts.round;
        require!(r.juror_count > 0 && !r.seated, EscrowError::BadState);
        let n = r.juror_count as usize;
        require!(ctx.remaining_accounts.len() == n, EscrowError::BadJurorAccounts);
        for (i, ai) in ctx.remaining_accounts.iter().enumerate() {
            let mut s = load_stake(ai, &r.jurors[i])?;
            s.active_cases = s.active_cases.checked_add(1).ok_or(EscrowError::Overflow)?;
            s.exit(&crate::ID)?;
        }
        r.seated = true;
        r.commit_end = now + c.commit_period;
        r.reveal_end = r.commit_end + c.reveal_period;
        emit!(JurorsSeated { deal: r.deal, round: r.n, commit_end: r.commit_end, reveal_end: r.reveal_end });
        Ok(())
    }

    /// commitment = sha256(deal ‖ round ‖ juror ‖ ruling_u8 ‖ salt)
    pub fn commit_vote(ctx: Context<JurorAction>, commitment: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let juror = ctx.accounts.juror.key();
        let r = &mut ctx.accounts.round;
        require!(r.seated && !r.tallied, EscrowError::BadState);
        require!(now < r.commit_end, EscrowError::TooLate);
        let i = r.juror_index(&juror).ok_or(EscrowError::NotAllowed)?;
        require!(r.commitments[i] == [0u8; 32] && commitment != [0u8; 32], EscrowError::BadState);
        r.commitments[i] = commitment;
        r.commits += 1;
        emit!(VoteCommitted { deal: r.deal, round: r.n, juror });
        Ok(())
    }

    /// Reveal after the commit phase ends (or once every juror has committed).
    pub fn reveal_vote(ctx: Context<JurorAction>, ruling: Ruling, salt: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let juror = ctx.accounts.juror.key();
        let r = &mut ctx.accounts.round;
        require!(r.seated && !r.tallied, EscrowError::BadState);
        require!(now >= r.commit_end || r.commits == r.juror_count, EscrowError::TooEarly);
        require!(now < r.reveal_end, EscrowError::TooLate);
        require!(matches!(ruling, Ruling::Seller | Ruling::Buyer), EscrowError::BadParams);
        let i = r.juror_index(&juror).ok_or(EscrowError::NotAllowed)?;
        require!(r.votes[i] == Ruling::None, EscrowError::BadState);
        let h = commitment_hash(&r.deal, r.n, &juror, ruling, &salt);
        require!(h == r.commitments[i], EscrowError::CommitmentMismatch);
        r.votes[i] = ruling;
        if ruling == Ruling::Seller {
            r.seller_votes += 1;
        } else {
            r.buyer_votes += 1;
        }
        emit!(VoteRevealed { deal: r.deal, round: r.n, juror, ruling });
        Ok(())
    }

    /// Count votes once all jurors revealed or the reveal phase ended. Pass the jurors'
    /// stake accounts (panel order) as remaining accounts. Coherent jurors share the fee
    /// and the stake slashed from incoherent / absent ones.
    pub fn tally<'info>(ctx: Context<'_, '_, 'info, 'info, Tally<'info>>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let r = &mut ctx.accounts.round;
        let d = &mut ctx.accounts.deal;
        require!(d.status == Status::Disputed && r.n == d.round, EscrowError::BadState);
        require!(r.seated && !r.tallied, EscrowError::BadState);
        let n = r.juror_count as usize;
        let revealed = (r.seller_votes + r.buyer_votes) as usize;
        require!(now >= r.reveal_end || revealed == n, EscrowError::TooEarly);
        require!(ctx.remaining_accounts.len() == n, EscrowError::BadJurorAccounts);

        let ruling = if r.seller_votes > r.buyer_votes {
            Ruling::Seller
        } else if r.buyer_votes > r.seller_votes {
            Ruling::Buyer
        } else {
            Ruling::Split
        };
        r.ruling = ruling;
        r.tallied = true;

        let slash_unit = (c.min_reviewer_stake as u128 * c.juror_slash_bps as u128 / BPS as u128) as u64;
        let mut stakes = Vec::with_capacity(n);
        let mut pot: u64 = 0;
        let mut good: u64 = 0;
        {
            let mut pool = ctx.accounts.pool.load_mut()?;
            for (i, ai) in ctx.remaining_accounts.iter().enumerate() {
                let mut s = load_stake(ai, &r.jurors[i])?;
                s.active_cases = s.active_cases.saturating_sub(1);
                if coherent(r.votes[i], ruling) {
                    good += 1;
                } else {
                    let cut = slash_unit.min(s.amount);
                    s.amount -= cut;
                    pot += cut;
                    if s.in_pool && s.amount < c.min_reviewer_stake {
                        deactivate(&mut pool, &s.owner);
                        s.in_pool = false;
                    }
                    emit!(JurorSlashed { juror: s.owner, amount: cut });
                }
                stakes.push(s);
            }
        }

        let fee = r.fee_pool;
        if good == 0 {
            d.owed_treasury_usdc += fee;
            if pot > 0 {
                // nobody earned the slashed stake: burn it
                let seeds: &[&[u8]] = &[b"config", &[c.bump]];
                token::burn(
                    CpiContext::new_with_signer(
                        ctx.accounts.token_program.to_account_info(),
                        Burn {
                            mint: ctx.accounts.cry_mint.to_account_info(),
                            from: ctx.accounts.stake_vault.to_account_info(),
                            authority: c.to_account_info(),
                        },
                        &[seeds],
                    ),
                    pot,
                )?;
            }
        } else {
            let share = fee / good;
            r.fee_share = share;
            d.juror_fees_usdc += share * good;
            d.owed_treasury_usdc += fee - share * good;
            let cry_share = pot / good;
            let mut cry_dust = pot - cry_share * good;
            for (i, s) in stakes.iter_mut().enumerate() {
                if coherent(r.votes[i], ruling) {
                    s.amount += cry_share + cry_dust;
                    cry_dust = 0;
                }
            }
        }
        for s in stakes.iter() {
            s.exit(&crate::ID)?;
        }
        emit!(Tallied { deal: d.key(), round: r.n, ruling });

        if r.n == 2 {
            settle(d, ruling)?; // appeal ruling is final
        } else {
            d.last_ruling = ruling;
            d.appeal_end = now + c.appeal_period;
            r.appeal_end = d.appeal_end;
            d.first_jurors.copy_from_slice(&r.jurors[..FIRST_PANEL]);
        }
        Ok(())
    }

    /// Execute a first-round ruling once the appeal window closes unchallenged.
    pub fn finalize(ctx: Context<DealAction>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &mut ctx.accounts.deal;
        require!(d.status == Status::Disputed && d.round == 1, EscrowError::BadState);
        require!(d.last_ruling != Ruling::None, EscrowError::BadState);
        require!(now >= d.appeal_end, EscrowError::TooEarly);
        let ruling = d.last_ruling;
        settle(d, ruling)
    }

    /// No panel within `max_draw_delay`: round 1 splits 50/50, a stalled appeal leaves the first
    /// ruling standing. The round's fee goes back to whoever paid it.
    pub fn resolve_stalled(ctx: Context<ResolveStalled>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &mut ctx.accounts.config;
        let r = &mut ctx.accounts.round;
        let d = &mut ctx.accounts.deal;
        require!(d.status == Status::Disputed && r.n == d.round, EscrowError::BadState);
        require!(!r.seated, EscrowError::BadState);
        require!(now >= r.opened_at + c.max_draw_delay, EscrowError::TooEarly);
        if r.juror_count == 0 {
            c.pending_draws = c.pending_draws.saturating_sub(1);
        }
        r.tallied = true;
        let fee = r.fee_pool;
        r.fee_pool = 0;
        if r.opener == d.buyer {
            d.owed_buyer_usdc += fee;
        } else {
            d.owed_seller_usdc += fee;
        }
        emit!(StalledResolved { deal: d.key(), round: r.n });
        let ruling = if r.n == 1 { Ruling::Split } else { d.last_ruling };
        settle(d, ruling)
    }

    // ============================================================ claims

    /// Pay out what a settled deal owes a party. Anyone can call; funds only go to token
    /// accounts owned by that party (or the configured treasury).
    pub fn claim(ctx: Context<Claim>, party: Party) -> Result<()> {
        let d = &mut ctx.accounts.deal;
        let owner = match party {
            Party::Buyer => d.buyer,
            Party::Seller => d.seller,
            Party::Treasury => ctx.accounts.config.treasury,
        };
        require_keys_eq!(ctx.accounts.to_usdc.owner, owner, EscrowError::NotAllowed);
        let (usdc, cry) = match party {
            Party::Buyer => (std::mem::take(&mut d.owed_buyer_usdc), std::mem::take(&mut d.owed_buyer_cry)),
            Party::Seller => (std::mem::take(&mut d.owed_seller_usdc), std::mem::take(&mut d.owed_seller_cry)),
            Party::Treasury => (std::mem::take(&mut d.owed_treasury_usdc), 0),
        };
        require!(usdc > 0 || cry > 0, EscrowError::NothingToClaim);
        let nonce = d.nonce.to_le_bytes();
        let seeds: &[&[u8]] = &[b"deal", d.buyer.as_ref(), &nonce, &[d.bump]];
        let tp = ctx.accounts.token_program.to_account_info();
        if usdc > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    tp.clone(),
                    Transfer {
                        from: ctx.accounts.vault.to_account_info(),
                        to: ctx.accounts.to_usdc.to_account_info(),
                        authority: d.to_account_info(),
                    },
                    &[seeds],
                ),
                usdc,
            )?;
        }
        if cry > 0 {
            let to_cry = ctx.accounts.to_cry.as_ref().ok_or(EscrowError::BadParams)?;
            require_keys_eq!(to_cry.owner, owner, EscrowError::NotAllowed);
            token::transfer(
                CpiContext::new_with_signer(
                    tp,
                    Transfer {
                        from: ctx.accounts.bond_vault.to_account_info(),
                        to: to_cry.to_account_info(),
                        authority: d.to_account_info(),
                    },
                    &[seeds],
                ),
                cry,
            )?;
        }
        emit!(Claimed { deal: d.key(), owner, usdc, cry });
        Ok(())
    }

    /// A coherent juror's share of the dispute fee. Anyone can call; pays the juror.
    pub fn claim_juror_fee(ctx: Context<ClaimJurorFee>) -> Result<()> {
        let r = &mut ctx.accounts.round;
        let d = &mut ctx.accounts.deal;
        let juror = ctx.accounts.to_usdc.owner;
        require!(r.tallied, EscrowError::BadState);
        let i = r.juror_index(&juror).ok_or(EscrowError::NotAllowed)?;
        require!(!r.fee_claimed[i] && coherent(r.votes[i], r.ruling) && r.fee_share > 0, EscrowError::NothingToClaim);
        r.fee_claimed[i] = true;
        d.juror_fees_usdc -= r.fee_share;
        let nonce = d.nonce.to_le_bytes();
        let seeds: &[&[u8]] = &[b"deal", d.buyer.as_ref(), &nonce, &[d.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.to_usdc.to_account_info(),
                    authority: d.to_account_info(),
                },
                &[seeds],
            ),
            r.fee_share,
        )?;
        emit!(Claimed { deal: d.key(), owner: juror, usdc: r.fee_share, cry: 0 });
        Ok(())
    }

    /// Once everything is paid out, close the vaults and the deal and return rent to the buyer.
    pub fn close_deal(ctx: Context<CloseDeal>) -> Result<()> {
        let d = &ctx.accounts.deal;
        require!(
            matches!(d.status, Status::Released | Status::Refunded | Status::Split | Status::Cancelled),
            EscrowError::BadState
        );
        require!(
            d.owed_buyer_usdc == 0 && d.owed_seller_usdc == 0 && d.owed_treasury_usdc == 0
                && d.owed_buyer_cry == 0 && d.owed_seller_cry == 0 && d.juror_fees_usdc == 0,
            EscrowError::BadState
        );
        let nonce = d.nonce.to_le_bytes();
        let seeds: &[&[u8]] = &[b"deal", d.buyer.as_ref(), &nonce, &[d.bump]];
        for vault in [ctx.accounts.vault.to_account_info(), ctx.accounts.bond_vault.to_account_info()] {
            token::close_account(CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                CloseAccount {
                    account: vault,
                    destination: ctx.accounts.buyer.to_account_info(),
                    authority: d.to_account_info(),
                },
                &[seeds],
            ))?;
        }
        Ok(())
    }

    // ============================================================ NFT holder perks

    /// Admin: set (or turn off, with Pubkey::default()) the holder collection and its fee.
    /// Only affects deals accepted afterwards.
    pub fn set_perks(ctx: Context<SetPerks>, collection: Pubkey, holder_fee_bps: u16, activation_delay: i64) -> Result<()> {
        require!(holder_fee_bps <= MAX_FEE_BPS, EscrowError::BadParams);
        require!((0..=MAX_ACTIVATION_DELAY).contains(&activation_delay), EscrowError::BadParams);
        let p = &mut ctx.accounts.perks;
        p.collection = collection;
        p.holder_fee_bps = holder_fee_bps;
        p.activation_delay = activation_delay;
        p.bump = ctx.bumps.perks;
        emit!(PerksChanged { collection, holder_fee_bps, activation_delay });
        Ok(())
    }

    /// The asset's owner registers it for the holder fee. It counts after `activation_delay`.
    /// The NFT stays in the owner's wallet; selling or moving it ends the perk (checked at accept).
    pub fn register_nft(ctx: Context<RegisterNft>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &ctx.accounts.perks;
        let owner = ctx.accounts.owner.key();
        require!(p.collection != Pubkey::default(), EscrowError::NotAllowed);
        let (asset_owner, collection) = core_asset(&ctx.accounts.asset).ok_or(EscrowError::BadParams)?;
        require_keys_eq!(asset_owner, owner, EscrowError::NotAllowed);
        require_keys_eq!(collection, p.collection, EscrowError::BadParams);
        let h = &mut ctx.accounts.holder;
        // same owner registering again keeps their clock; a new owner starts over
        if h.owner != owner {
            h.owner = owner;
            h.active_from = now + p.activation_delay;
        }
        h.asset = ctx.accounts.asset.key();
        h.bump = ctx.bumps.holder;
        emit!(NftRegistered { asset: h.asset, owner, active_from: h.active_from });
        Ok(())
    }

    /// Close a registration and refund its rent to the caller: the registered owner any time,
    /// or anyone once the asset has left that owner (sold, moved or burned).
    pub fn close_holder(ctx: Context<CloseHolder>) -> Result<()> {
        let h = &ctx.accounts.holder;
        let signer = ctx.accounts.signer.key();
        let still_owned = core_asset(&ctx.accounts.asset).map(|(o, _)| o == h.owner).unwrap_or(false);
        require!(signer == h.owner || !still_owned, EscrowError::NotAllowed);
        Ok(())
    }

    // ============================================================ staking

    pub fn stake(ctx: Context<StakeCtx>, amount: u64) -> Result<()> {
        require!(amount > 0, EscrowError::BadParams);
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let s = &mut ctx.accounts.stake;
        s.owner = ctx.accounts.owner.key();
        s.bump = ctx.bumps.stake;
        s.amount = s.amount.checked_add(amount).ok_or(EscrowError::Overflow)?;
        // fresh stake is locked so it can't be flash-staked for a discount or a jury seat
        s.unlock_at = s.unlock_at.max(now + c.unstake_cooldown);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_cry.to_account_info(),
                    to: ctx.accounts.stake_vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        emit!(StakeChanged { owner: s.owner, amount: s.amount });
        Ok(())
    }

    pub fn unstake(ctx: Context<UnstakeCtx>, amount: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let s = &mut ctx.accounts.stake;
        require!(!s.in_pool && s.active_cases == 0, EscrowError::NotAllowed);
        require!(now >= s.unlock_at, EscrowError::TooEarly);
        require!(amount > 0 && amount <= s.amount, EscrowError::BadParams);
        s.amount -= amount;
        let seeds: &[&[u8]] = &[b"config", &[c.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.stake_vault.to_account_info(),
                    to: ctx.accounts.owner_cry.to_account_info(),
                    authority: c.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        emit!(StakeChanged { owner: s.owner, amount: s.amount });
        Ok(())
    }

    pub fn join_pool(ctx: Context<PoolCtx>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let s = &mut ctx.accounts.stake;
        require!(s.amount >= c.min_reviewer_stake, EscrowError::BadParams);
        require!(!s.in_pool, EscrowError::BadState);
        let mut pool = ctx.accounts.pool.load_mut()?;
        let len = pool.len as usize;
        require!(len < MAX_POOL, EscrowError::PoolFull);
        pool.entries[len] = PoolEntry { reviewer: s.owner, active_from: now + c.join_delay };
        pool.len += 1;
        s.in_pool = true;
        emit!(PoolChanged { reviewer: s.owner, joined: true });
        Ok(())
    }

    pub fn leave_pool(ctx: Context<PoolCtx>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let s = &mut ctx.accounts.stake;
        require!(s.in_pool, EscrowError::BadState);
        let mut pool = ctx.accounts.pool.load_mut()?;
        deactivate(&mut pool, &s.owner);
        s.in_pool = false;
        s.unlock_at = s.unlock_at.max(now + c.unstake_cooldown);
        emit!(PoolChanged { reviewer: s.owner, joined: false });
        Ok(())
    }

    /// Housekeeping: physically remove inactive entries. Only when no draw is pending,
    /// because removal reorders indices. Anyone can call.
    pub fn compact_pool(ctx: Context<CompactPool>) -> Result<()> {
        require!(ctx.accounts.config.pending_draws == 0, EscrowError::TooEarly);
        let mut pool = ctx.accounts.pool.load_mut()?;
        let mut i = 0usize;
        while i < pool.len as usize {
            if pool.entries[i].active_from == INACTIVE {
                let last = pool.len as usize - 1;
                pool.entries[i] = pool.entries[last];
                pool.len -= 1;
            } else {
                i += 1;
            }
        }
        Ok(())
    }
}

// ================================================================ helpers

pub fn commitment_hash(deal: &Pubkey, round: u8, juror: &Pubkey, ruling: Ruling, salt: &[u8; 32]) -> [u8; 32] {
    hashv(&[deal.as_ref(), &[round], juror.as_ref(), &[ruling as u8], salt]).to_bytes()
}

fn pick(pool: &Pool, len: u32, value: &[u8; 32], size: usize, as_of: i64, exclude: &[Pubkey]) -> Vec<Pubkey> {
    let mut out: Vec<Pubkey> = Vec::with_capacity(size);
    let len = (len as usize).min(MAX_POOL);
    if len == 0 {
        return out;
    }
    for t in 0..(size as u64 * 30) {
        if out.len() == size {
            break;
        }
        let h = hashv(&[value, &t.to_le_bytes()]).to_bytes();
        let idx = (u64::from_le_bytes(h[..8].try_into().unwrap()) % len as u64) as usize;
        let e = &pool.entries[idx];
        if e.active_from > as_of || exclude.contains(&e.reviewer) || out.contains(&e.reviewer) {
            continue;
        }
        out.push(e.reviewer);
    }
    out
}

/// Owner and collection of a Metaplex Core asset, or None if the account isn't a live Core
/// asset that belongs to a collection.
fn core_asset(ai: &AccountInfo) -> Option<(Pubkey, Pubkey)> {
    if ai.owner != &MPL_CORE {
        return None;
    }
    let data = ai.try_borrow_data().ok()?;
    if data.len() < 66 || data[0] != CORE_ASSET_V1 || data[33] != CORE_UA_COLLECTION {
        return None;
    }
    let owner = Pubkey::try_from(&data[1..33]).ok()?;
    let collection = Pubkey::try_from(&data[34..66]).ok()?;
    Some((owner, collection))
}

/// The holder fee if `remaining` proves the buyer or seller holds an active registered NFT.
/// Layout: [perks, holder, asset] or [perks, holder, asset, holder, asset]. Anything that
/// doesn't check out is ignored (normal fee), never an error, so a stale client can still accept.
fn holder_fee_bps<'info>(remaining: &'info [AccountInfo<'info>], buyer: &Pubkey, seller: &Pubkey) -> Result<Option<u16>> {
    if remaining.is_empty() {
        return Ok(None);
    }
    let perks_ai = &remaining[0];
    let (perks_key, _) = Pubkey::find_program_address(&[b"perks"], &crate::ID);
    if perks_ai.key() != perks_key {
        return Ok(None);
    }
    let Ok(perks) = Account::<Perks>::try_from(perks_ai) else { return Ok(None) };
    if perks.collection == Pubkey::default() {
        return Ok(None);
    }
    let now = Clock::get()?.unix_timestamp;
    for pair in remaining[1..].chunks(2).take(2) {
        let [holder_ai, asset_ai] = pair else { continue };
        let (expected, _) = Pubkey::find_program_address(&[b"holder", asset_ai.key.as_ref()], &crate::ID);
        if holder_ai.key() != expected {
            continue;
        }
        let Ok(h) = Account::<Holder>::try_from(holder_ai) else { continue };
        let Some((asset_owner, collection)) = core_asset(asset_ai) else { continue };
        let party = h.owner == *buyer || h.owner == *seller;
        if party && h.asset == asset_ai.key() && asset_owner == h.owner && collection == perks.collection && now >= h.active_from {
            return Ok(Some(perks.holder_fee_bps));
        }
    }
    Ok(None)
}

fn deactivate(pool: &mut Pool, who: &Pubkey) {
    for i in 0..pool.len as usize {
        if pool.entries[i].reviewer == *who && pool.entries[i].active_from != INACTIVE {
            pool.entries[i].active_from = INACTIVE;
        }
    }
}

fn load_stake<'info>(ai: &'info AccountInfo<'info>, juror: &Pubkey) -> Result<Account<'info, Stake>> {
    let (expected, _) = Pubkey::find_program_address(&[b"stake", juror.as_ref()], &crate::ID);
    require_keys_eq!(ai.key(), expected, EscrowError::BadJurorAccounts);
    require!(ai.is_writable, EscrowError::BadJurorAccounts);
    Account::<Stake>::try_from(ai)
}

fn open_round(ctx: Context<OpenRound>, reason: String, fee: u64) -> Result<()> {
    require!(reason.len() <= MAX_REASON, EscrowError::BadParams);
    let clock = Clock::get()?;
    let d = &mut ctx.accounts.deal;
    d.status = Status::Disputed;
    d.round += 1;
    let r = &mut ctx.accounts.round;
    r.deal = d.key();
    r.n = d.round;
    r.opener = ctx.accounts.opener.key();
    r.opened_at = clock.unix_timestamp;
    r.requested_at = clock.unix_timestamp;
    r.fee_pool = fee;
    r.ruling = Ruling::None;
    r.bump = ctx.bumps.round;
    ctx.accounts.config.pending_draws += 1;
    if fee > 0 {
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.opener_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.opener.to_account_info(),
                },
            ),
            fee,
        )?;
    }
    emit!(DisputeOpened { deal: d.key(), round: r.n, opener: r.opener, reason });
    Ok(())
}

/// Credit balances for a ruling. The deal is final afterwards; tokens move on `claim`.
fn settle(d: &mut Account<Deal>, ruling: Ruling) -> Result<()> {
    let amount = d.amount;
    let bond = if d.bond_locked { d.bond } else { 0 };
    let fee_of = |x: u64| (x as u128 * d.fee_bps as u128 / BPS as u128) as u64;
    match ruling {
        Ruling::Seller => {
            let fee = fee_of(amount);
            d.owed_seller_usdc += amount - fee;
            d.owed_treasury_usdc += fee;
            d.owed_seller_cry += bond;
            d.status = Status::Released;
        }
        Ruling::Buyer => {
            let slashed = (bond as u128 * d.bond_slash_bps as u128 / BPS as u128) as u64;
            d.owed_buyer_usdc += amount;
            d.owed_buyer_cry += slashed;
            d.owed_seller_cry += bond - slashed;
            d.status = Status::Refunded;
        }
        _ => {
            let half = amount / 2;
            let seller_gross = amount - half;
            let fee = fee_of(seller_gross);
            d.owed_buyer_usdc += half;
            d.owed_seller_usdc += seller_gross - fee;
            d.owed_treasury_usdc += fee;
            d.owed_seller_cry += bond;
            d.status = Status::Split;
        }
    }
    emit!(Settled { deal: d.key(), status: d.status });
    Ok(())
}

// ================================================================ accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Box<Account<'info, Config>>,
    /// Pre-allocated by the client (too big to create inside a program).
    #[account(zero)]
    pub pool: AccountLoader<'info, Pool>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    pub cry_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = admin, seeds = [b"stake_vault"], bump, token::mint = cry_mint, token::authority = config)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ EscrowError::NotAllowed)]
    pub program: Program<'info, crate::program::CryEscrow>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ EscrowError::NotAllowed)]
    pub program_data: Account<'info, ProgramData>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::NotAllowed)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct SetPerks<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::NotAllowed)]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = admin, space = 8 + Perks::INIT_SPACE, seeds = [b"perks"], bump)]
    pub perks: Box<Account<'info, Perks>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RegisterNft<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"perks"], bump = perks.bump)]
    pub perks: Box<Account<'info, Perks>>,
    /// CHECK: parsed as a Metaplex Core asset in `core_asset` (program owner, key, owner, collection)
    pub asset: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = owner, space = 8 + Holder::INIT_SPACE,
        seeds = [b"holder", asset.key().as_ref()], bump)]
    pub holder: Box<Account<'info, Holder>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CloseHolder<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    /// CHECK: parsed as a Metaplex Core asset; must be the registered asset
    #[account(address = holder.asset)]
    pub asset: UncheckedAccount<'info>,
    #[account(mut, close = signer, seeds = [b"holder", asset.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub new_admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct PauseCtx<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct CreateDeal<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = buyer, space = 8 + Deal::INIT_SPACE,
        seeds = [b"deal", buyer.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(address = config.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(address = config.cry_mint)]
    pub cry_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = buyer, seeds = [b"vault", deal.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = deal)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = buyer, seeds = [b"bond", deal.key().as_ref()], bump,
        token::mint = cry_mint, token::authority = deal)]
    pub bond_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = buyer)]
    pub buyer_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DealAction<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
}

#[derive(Accounts)]
pub struct Accept<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"bond", deal.key().as_ref()], bump = deal.bond_vault_bump)]
    pub bond_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.cry_mint, token::authority = seller)]
    pub seller_cry: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [b"stake", deal.buyer.as_ref()], bump = buyer_stake.bump)]
    pub buyer_stake: Option<Account<'info, Stake>>,
    #[account(seeds = [b"stake", seller.key().as_ref()], bump = seller_stake.bump)]
    pub seller_stake: Option<Account<'info, Stake>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct OpenRound<'info> {
    #[account(mut)]
    pub opener: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(init, payer = opener, space = 8 + Round::INIT_SPACE,
        seeds = [b"round", deal.key().as_ref(), &[deal.round + 1]], bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"vault", deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.usdc_mint, token::authority = opener)]
    pub opener_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestDraw<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"round", deal.key().as_ref(), &[deal.round]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    /// CHECK: Switchboard randomness account, validated in `randomness::require_fresh`.
    pub randomness: UncheckedAccount<'info>,
    /// CHECK: the round's current randomness account, if any; checked in the handler.
    pub previous: Option<UncheckedAccount<'info>>,
    #[account(address = config.pool)]
    pub pool: AccountLoader<'info, Pool>,
}

#[derive(Accounts)]
pub struct DrawJurors<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"round", deal.key().as_ref(), &[deal.round]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    /// CHECK: must be the account committed for this round; read in `randomness::revealed_value`.
    #[account(address = round.randomness @ EscrowError::BadRandomness)]
    pub randomness: UncheckedAccount<'info>,
    #[account(address = config.pool)]
    pub pool: AccountLoader<'info, Pool>,
}

#[derive(Accounts)]
pub struct SeatJurors<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"round", deal.key().as_ref(), &[deal.round]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

#[derive(Accounts)]
pub struct JurorAction<'info> {
    pub juror: Signer<'info>,
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"round", deal.key().as_ref(), &[deal.round]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

#[derive(Accounts)]
pub struct Tally<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"round", deal.key().as_ref(), &[deal.round]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, address = config.pool)]
    pub pool: AccountLoader<'info, Pool>,
    #[account(mut, address = config.cry_mint)]
    pub cry_mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [b"stake_vault"], bump = config.stake_vault_bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ResolveStalled<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"round", deal.key().as_ref(), &[deal.round]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"vault", deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"bond", deal.key().as_ref()], bump = deal.bond_vault_bump)]
    pub bond_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub to_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.cry_mint)]
    pub to_cry: Option<Box<Account<'info, TokenAccount>>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimJurorFee<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, constraint = round.deal == deal.key() @ EscrowError::BadState)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"vault", deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub to_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CloseDeal<'info> {
    /// CHECK: rent goes back to the buyer who paid it.
    #[account(mut, address = deal.buyer)]
    pub buyer: UncheckedAccount<'info>,
    #[account(mut, close = buyer)]
    pub deal: Box<Account<'info, Deal>>,
    #[account(mut, seeds = [b"vault", deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"bond", deal.key().as_ref()], bump = deal.bond_vault_bump)]
    pub bond_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct StakeCtx<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = owner, space = 8 + Stake::INIT_SPACE, seeds = [b"stake", owner.key().as_ref()], bump)]
    pub stake: Box<Account<'info, Stake>>,
    #[account(mut, seeds = [b"stake_vault"], bump = config.stake_vault_bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.cry_mint, token::authority = owner)]
    pub owner_cry: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UnstakeCtx<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"stake", owner.key().as_ref()], bump = stake.bump)]
    pub stake: Box<Account<'info, Stake>>,
    #[account(mut, seeds = [b"stake_vault"], bump = config.stake_vault_bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.cry_mint, token::authority = owner)]
    pub owner_cry: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct PoolCtx<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"stake", owner.key().as_ref()], bump = stake.bump)]
    pub stake: Box<Account<'info, Stake>>,
    #[account(mut, address = config.pool)]
    pub pool: AccountLoader<'info, Pool>,
}

#[derive(Accounts)]
pub struct CompactPool<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.pool)]
    pub pool: AccountLoader<'info, Pool>,
}

// ================================================================ events

#[event]
pub struct ParamsChanged {}
#[event]
pub struct PausedChanged {
    pub paused: bool,
}
#[event]
pub struct PerksChanged {
    pub collection: Pubkey,
    pub holder_fee_bps: u16,
    pub activation_delay: i64,
}
#[event]
pub struct NftRegistered {
    pub asset: Pubkey,
    pub owner: Pubkey,
    pub active_from: i64,
}
#[event]
pub struct DealCreated {
    pub deal: Pubkey,
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub amount: u64,
    pub bond: u64,
    pub deadline: i64,
}
#[event]
pub struct DealAccepted {
    pub deal: Pubkey,
    pub seller: Pubkey,
    pub fee_bps: u16,
}
#[event]
pub struct Delivered {
    pub deal: Pubkey,
    pub evidence: String,
}
#[event]
pub struct Settled {
    pub deal: Pubkey,
    pub status: Status,
}
#[event]
pub struct DisputeOpened {
    pub deal: Pubkey,
    pub round: u8,
    pub opener: Pubkey,
    pub reason: String,
}
#[event]
pub struct DrawRequested {
    pub deal: Pubkey,
    pub round: u8,
    pub randomness: Pubkey,
}
#[event]
pub struct DrawFailed {
    pub deal: Pubkey,
    pub round: u8,
}
#[event]
pub struct JurorsDrawn {
    pub deal: Pubkey,
    pub round: u8,
    pub jurors: Vec<Pubkey>,
}
#[event]
pub struct JurorsSeated {
    pub deal: Pubkey,
    pub round: u8,
    pub commit_end: i64,
    pub reveal_end: i64,
}
#[event]
pub struct VoteCommitted {
    pub deal: Pubkey,
    pub round: u8,
    pub juror: Pubkey,
}
#[event]
pub struct VoteRevealed {
    pub deal: Pubkey,
    pub round: u8,
    pub juror: Pubkey,
    pub ruling: Ruling,
}
#[event]
pub struct Tallied {
    pub deal: Pubkey,
    pub round: u8,
    pub ruling: Ruling,
}
#[event]
pub struct StalledResolved {
    pub deal: Pubkey,
    pub round: u8,
}
#[event]
pub struct JurorSlashed {
    pub juror: Pubkey,
    pub amount: u64,
}
#[event]
pub struct Claimed {
    pub deal: Pubkey,
    pub owner: Pubkey,
    pub usdc: u64,
    pub cry: u64,
}
#[event]
pub struct StakeChanged {
    pub owner: Pubkey,
    pub amount: u64,
}
#[event]
pub struct PoolChanged {
    pub reviewer: Pubkey,
    pub joined: bool,
}
