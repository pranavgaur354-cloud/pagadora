//! Base-layer delegation behaviour, run against the real MagicBlock delegation program
//! (tests/fixtures/dlp.so, dumped from devnet). The ephemeral-rollup half (status updates on
//! the ER, commit + undelegate) runs on devnet: see packages/sdk/test/devnet.e2e.test.ts.
mod common;

use anchor_lang::{
    prelude::Pubkey,
    solana_program::{instruction::Instruction, system_program},
    InstructionData, ToAccountMetas,
};
use common::*;
use order_escrow::instructions::FulfilmentStatus as F;
use solana_keypair::Keypair;
use solana_signer::Signer;

const DLP: Pubkey = Pubkey::from_str_const("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const ID: [u8; 16] = [3; 16];

fn with_dlp() -> Env {
    let mut e = Env::new();
    e.svm.add_program(DLP, include_bytes!("fixtures/dlp.so")).unwrap();
    e.init();
    e
}

fn ix_delegate(id: &[u8; 16], payer: Pubkey) -> Instruction {
    let pda = order_pda(id);
    Instruction::new_with_bytes(
        order_escrow::id(),
        &order_escrow::instruction::DelegateOrder { validator: None }.data(),
        order_escrow::accounts::DelegateOrder {
            payer,
            config: config_pda(),
            buffer_pda: Pubkey::find_program_address(&[b"buffer", pda.as_ref()], &order_escrow::id()).0,
            delegation_record_pda: Pubkey::find_program_address(&[b"delegation", pda.as_ref()], &DLP).0,
            delegation_metadata_pda: Pubkey::find_program_address(&[b"delegation-metadata", pda.as_ref()], &DLP).0,
            pda,
            owner_program: order_escrow::id(),
            delegation_program: DLP,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    )
}

#[test]
fn delegating_hands_the_order_to_the_delegation_program_but_not_the_escrow() {
    let mut e = with_dlp();
    e.create(ID).unwrap();
    let s = e.settle.insecure_clone();
    e.send(ix_delegate(&ID, s.pubkey()), &[&s]).unwrap();

    assert_eq!(e.svm.get_account(&order_pda(&ID)).unwrap().owner, DLP);
    // Token custody stays with the config PDA on the base layer.
    assert_eq!(e.token_balance(escrow_pda(&ID)), 5_807_797);
}

#[test]
fn base_layer_cannot_move_funds_while_delegated() {
    let mut e = with_dlp();
    e.create(ID).unwrap();
    let s = e.settle.insecure_clone();
    e.send(ix_delegate(&ID, s.pubkey()), &[&s]).unwrap();

    assert_err(e.refund(&ID), "AccountOwnedByWrongProgram");
    assert_err(e.status(&ID, F::Fulfilling), "AccountOwnedByWrongProgram");
    e.set_clock(NOW + 60 + GRACE + 1);
    let user = e.user.insecure_clone();
    assert_err(e.expire_by(&ID, &user), "AccountOwnedByWrongProgram");
    assert_eq!(e.token_balance(escrow_pda(&ID)), 5_807_797);
}

#[test]
fn only_the_settle_authority_can_delegate_and_only_funded_orders() {
    let mut e = with_dlp();
    e.create(ID).unwrap();
    let stranger = Keypair::new();
    e.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    assert_err(e.send(ix_delegate(&ID, stranger.pubkey()), &[&stranger]), "Unauthorized");

    e.status(&ID, F::Fulfilling).unwrap();
    let s = e.settle.insecure_clone();
    assert_err(e.send(ix_delegate(&ID, s.pubkey()), &[&s]), "InvalidTransition");
}

#[test]
fn delegate_rejects_an_account_that_is_not_an_order() {
    let mut e = with_dlp();
    e.create(ID).unwrap();
    // Point `pda` at the config account (owned by us, but not an Order).
    let s = e.settle.insecure_clone();
    let mut ix = ix_delegate(&ID, s.pubkey());
    let pos = ix.accounts.iter().position(|m| m.pubkey == order_pda(&ID)).unwrap();
    ix.accounts[pos].pubkey = config_pda();
    assert!(e.send(ix, &[&s]).is_err());
    assert_eq!(e.svm.get_account(&config_pda()).unwrap().owner, order_escrow::id());
}
