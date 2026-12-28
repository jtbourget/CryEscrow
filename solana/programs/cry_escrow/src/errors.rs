use anchor_lang::prelude::*;

#[error_code]
pub enum EscrowError {
    #[msg("Your wallet can't do that on this deal")]
    NotAllowed,
    #[msg("The deal isn't in the right state for that")]
    BadState,
    #[msg("Invalid input")]
    BadParams,
    #[msg("Too early for that")]
    TooEarly,
    #[msg("Too late: that window has closed")]
    TooLate,
    #[msg("Amount is outside the allowed deal size")]
    AmountOutOfRange,
    #[msg("New deals are paused")]
    Paused,
    #[msg("The terms changed since you read them")]
    TermsMismatch,
    #[msg("Randomness account is invalid or not fresh")]
    BadRandomness,
    #[msg("Randomness hasn't been revealed in this slot")]
    RandomnessNotRevealed,
    #[msg("Reviewer pool is full")]
    PoolFull,
    #[msg("Wrong juror stake accounts")]
    BadJurorAccounts,
    #[msg("Vote doesn't match the sealed commitment")]
    CommitmentMismatch,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Arithmetic overflow")]
    Overflow,
}
