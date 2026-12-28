//! Reading Switchboard On-Demand randomness accounts.
//!
//! We read the account bytes directly instead of linking the Switchboard SDK (which pins its
//! own Solana crate versions). Layout of `RandomnessAccountData`, checked against the IDL
//! Switchboard publishes on-chain (discriminator = sha256("account:RandomnessAccountData")[..8]):
//!
//! | offset | field          | type      |
//! |--------|----------------|-----------|
//! | 0      | discriminator  | [u8; 8]   |
//! | 8      | authority      | Pubkey    |
//! | 40     | queue          | Pubkey    |
//! | 72     | seed_slothash  | [u8; 32]  |
//! | 104    | seed_slot      | u64       |
//! | 112    | oracle         | Pubkey    |
//! | 144    | reveal_slot    | u64       |
//! | 152    | value          | [u8; 32]  |
//! | 184    | lut_slot, reserved, secp256k1 signer… (480 bytes total) |
//!
//! Flow (Switchboard's documented commit/reveal pattern):
//!  1. The keeper creates a randomness account and sends `commitIx` + our `request_draw` in ONE
//!     transaction. We require `seed_slot == clock.slot - 1`, so the value is fixed by the
//!     commit but nobody can know it yet, and we pin that seed slot in the round.
//!  2. Later, `revealIx` (+ usually our `draw_jurors`). We require the pinned seed slot to be
//!     unchanged and the value revealed. Since the value was fixed at commit, revealing or
//!     drawing late gives nobody a choice.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::pubkey;

use crate::errors::EscrowError;

pub const SB_MAINNET: Pubkey = pubkey!("SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv");
pub const SB_DEVNET: Pubkey = pubkey!("Aio4gaXjXzJNVLtzwtNVmSqGKpANtXhybbkhtAC94ji2");
const DISCRIMINATOR: [u8; 8] = [10, 66, 229, 135, 220, 239, 217, 114];
const SIZE: usize = 184; // we read up to the end of `value`

pub fn switchboard_program() -> Pubkey {
    if cfg!(feature = "devnet") {
        SB_DEVNET
    } else {
        SB_MAINNET
    }
}

fn read_u64(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

fn data<'a>(acc: &'a AccountInfo) -> Result<std::cell::Ref<'a, &'a mut [u8]>> {
    require_keys_eq!(*acc.owner, switchboard_program(), EscrowError::BadRandomness);
    let d = acc.try_borrow_data()?;
    require!(d.len() >= SIZE && d[..8] == DISCRIMINATOR, EscrowError::BadRandomness);
    Ok(d)
}

/// Check a randomness account was committed in the previous slot (so its value is fixed but
/// unknown). Returns the seed slot to pin.
pub fn require_fresh(acc: &AccountInfo, clock: &Clock) -> Result<u64> {
    let d = data(acc)?;
    let seed = read_u64(&d, 104);
    require!(seed == clock.slot.saturating_sub(1), EscrowError::BadRandomness);
    Ok(seed)
}

/// Read the value once revealed. The value is fixed by the commit, so the reveal slot doesn't
/// matter, but the account must still carry the seed we pinned: re-committing it changes the
/// value, and that must not be usable.
pub fn revealed_value(acc: &AccountInfo, seed_slot: u64) -> Result<[u8; 32]> {
    let d = data(acc)?;
    require!(read_u64(&d, 104) == seed_slot, EscrowError::BadRandomness);
    let reveal = read_u64(&d, 144);
    // strictly after the seed: a reused account can carry an older reveal (and value)
    require!(reveal > seed_slot, EscrowError::RandomnessNotRevealed);
    Ok(d[152..184].try_into().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offsets_match_switchboard_layout() {
        // discriminator, authority, queue, seed_slothash | seed_slot, oracle | reveal_slot | value
        assert_eq!(8 + 32 + 32 + 32, 104);
        assert_eq!(104 + 8 + 32, 144);
        assert_eq!(144 + 8, 152);
        assert_eq!(152 + 32, SIZE);
        let disc = anchor_lang::solana_program::hash::hash(b"account:RandomnessAccountData").to_bytes();
        assert_eq!(disc[..8], DISCRIMINATOR);
    }
}
