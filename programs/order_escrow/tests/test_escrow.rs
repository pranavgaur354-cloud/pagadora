mod common;

use anchor_lang::prelude::Pubkey;
use common::*;
use order_escrow::{instructions::FulfilmentStatus as F, state::OrderStatus};
use solana_keypair::Keypair;
use solana_signer::Signer;

const ID: [u8; 16] = [1; 16];
const AMOUNT: u64 = 5_807_797;

fn funded() -> Env {
    let mut e = Env::new();
    e.init();
    e.create(ID).unwrap();
    e
}

// ---------- config ----------

#[test]
fn initialize_config_stores_keys_and_cannot_run_twice() {
    let mut e = Env::new();
    e.init();
    let c = e.config();
    assert_eq!(c.admin, e.admin.pubkey());
    assert_eq!(c.settle_authority, e.settle.pubkey());
    assert_eq!(c.quote_signer, e.quoter.pubkey());
    assert_eq!(c.usdc_mint, e.mint);
    assert_eq!(c.treasury, e.treasury);
    assert_eq!(c.grace_period_secs, GRACE);

    let ix = e.ix_init_config(e.admin.pubkey(), e.params());
    let admin = e.admin.insecure_clone();
    assert_err(e.send(ix, &[&admin]), "already in use");
}

#[test]
fn initialize_config_rejects_negative_grace_and_foreign_treasury() {
    let mut e = Env::new();
    let mut p = e.params();
    p.grace_period_secs = -1;
    let ix = e.ix_init_config(e.admin.pubkey(), p);
    let admin = e.admin.insecure_clone();
    assert_err(e.send(ix, &[&admin]), "InvalidGracePeriod");

    let other_mint = Pubkey::new_unique();
    e.put_mint(other_mint);
    let bad_treasury = Pubkey::new_unique();
    e.put_token_account(bad_treasury, other_mint, Pubkey::new_unique(), 0);
    e.treasury = bad_treasury;
    let ix = e.ix_init_config(e.admin.pubkey(), e.params());
    assert_err(e.send(ix, &[&admin]), "ConstraintTokenMint");
}

#[test]
fn req_03_refuses_grace_period_under_an_hour_at_setup() {
    let mut e = Env::new();
    let mut p = e.params();
    p.grace_period_secs = 3_599;
    let ix = e.ix_init_config(e.admin.pubkey(), p);
    let admin = e.admin.insecure_clone();
    assert_err(e.send(ix, &[&admin]), "InvalidGracePeriod");
    assert!(e.svm.get_account(&config_pda()).is_none());
}

#[test]
fn req_08_refuses_grace_period_under_an_hour_on_change() {
    let mut e = Env::new();
    e.init();
    let mut p = e.params();
    p.grace_period_secs = 3_599;
    let ix = e.ix_update_config(e.admin.pubkey(), p, e.treasury);
    let admin = e.admin.insecure_clone();
    assert_err(e.send(ix, &[&admin]), "InvalidGracePeriod");
    assert_eq!(e.config().grace_period_secs, GRACE);
}

#[test]
fn req_50_only_the_upgrade_authority_can_set_up() {
    let mut e = Env::new();
    let stranger = Keypair::new();
    e.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let ix = e.ix_init_config(stranger.pubkey(), e.params());
    assert_err(e.send(ix, &[&stranger]), "Unauthorized");
    assert!(e.svm.get_account(&config_pda()).is_none());

    // A program deployed without an upgrade authority (immutable) cannot be set up at all.
    e.set_upgrade_authority(None);
    let ix = e.ix_init_config(e.admin.pubkey(), e.params());
    let admin = e.admin.insecure_clone();
    assert_err(e.send(ix, &[&admin]), "Unauthorized");
}

#[test]
fn update_config_is_admin_only() {
    let mut e = Env::new();
    e.init();
    let new_settle = Keypair::new();
    let mut p = e.params();
    p.settle_authority = new_settle.pubkey();

    let stranger = Keypair::new();
    e.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let ix = e.ix_update_config(stranger.pubkey(), p.clone(), e.treasury);
    assert_err(e.send(ix, &[&stranger]), "Unauthorized");

    let ix = e.ix_update_config(e.admin.pubkey(), p, e.treasury);
    let admin = e.admin.insecure_clone();
    e.send(ix, &[&admin]).unwrap();
    assert_eq!(e.config().settle_authority, new_settle.pubkey());
}

// ---------- create_order ----------

#[test]
fn create_order_moves_usdc_into_escrow() {
    let e = funded();
    assert_eq!(e.token_balance(escrow_pda(&ID)), AMOUNT);
    assert_eq!(e.token_balance(e.user_token), 100_000_000 - AMOUNT);
    let o = e.order(&ID);
    assert_eq!(o.status, OrderStatus::Funded);
    assert_eq!(o.user, e.user.pubkey());
    assert_eq!(o.amount_usdc, AMOUNT);
    assert_eq!(o.quote_hash, [7; 32]);
    assert_eq!(o.treasury_vault, e.treasury);
    assert_eq!(o.rent_payer, e.payer.pubkey());
}

#[test]
fn create_order_requires_the_configured_quote_signer() {
    let mut e = Env::new();
    e.init();
    let fake = Keypair::new();
    let mut a = e.create_args(ID);
    a.quote_signer = fake.pubkey();
    let ix = e.ix_create(a);
    let (p, u) = (e.payer.insecure_clone(), e.user.insecure_clone());
    assert_err(e.send(ix, &[&p, &u, &fake]), "Unauthorized");
}

#[test]
fn create_order_rejects_wrong_mint() {
    let mut e = Env::new();
    e.init();
    let fake_mint = Pubkey::new_unique();
    e.put_mint(fake_mint);
    let fake_token = Pubkey::new_unique();
    e.put_token_account(fake_token, fake_mint, e.user.pubkey(), 100_000_000);
    let mut a = e.create_args(ID);
    a.mint = fake_mint;
    a.user_token = fake_token;
    let ix = e.ix_create(a);
    let (p, u, q) = (e.payer.insecure_clone(), e.user.insecure_clone(), e.quoter.insecure_clone());
    assert_err(e.send(ix, &[&p, &u, &q]), "WrongMint");
}

#[test]
fn create_order_rejects_bad_amount_and_expiry() {
    let mut e = Env::new();
    e.init();
    let (p, u, q) = (e.payer.insecure_clone(), e.user.insecure_clone(), e.quoter.insecure_clone());
    let cases: [(fn(&mut CreateArgs), &str); 4] = [
        (|a| a.amount = 0, "ZeroAmount"),
        (|a| a.expiry = NOW, "QuoteExpired"),           // expiry == now counts as expired
        (|a| a.expiry = NOW - 1, "QuoteExpired"),
        (|a| a.expiry = NOW + 601, "QuoteExpiryTooFar"),
    ];
    for (i, (mutate, err)) in cases.into_iter().enumerate() {
        let mut a = e.create_args([10 + i as u8; 16]);
        mutate(&mut a);
        let ix = e.ix_create(a);
        assert_err(e.send(ix, &[&p, &u, &q]), err);
    }
}

#[test]
fn create_order_rejects_insufficient_funds_and_duplicate_id() {
    let mut e = Env::new();
    e.init();
    let (p, u, q) = (e.payer.insecure_clone(), e.user.insecure_clone(), e.quoter.insecure_clone());
    let mut a = e.create_args([9; 16]);
    a.amount = 100_000_001;
    let ix = e.ix_create(a);
    assert_err(e.send(ix, &[&p, &u, &q]), "insufficient funds");

    e.create(ID).unwrap();
    assert_err(e.create(ID), "already in use");
}

#[test]
fn create_order_rejects_spending_someone_elses_tokens() {
    let mut e = Env::new();
    e.init();
    let victim_token = Pubkey::new_unique();
    e.put_token_account(victim_token, e.mint, Pubkey::new_unique(), 100_000_000);
    let mut a = e.create_args(ID);
    a.user_token = victim_token;
    let ix = e.ix_create(a);
    let (p, u, q) = (e.payer.insecure_clone(), e.user.insecure_clone(), e.quoter.insecure_clone());
    assert_err(e.send(ix, &[&p, &u, &q]), "ConstraintTokenOwner");
}

// ---------- set_status ----------

#[test]
fn set_status_follows_the_state_machine() {
    let mut e = funded();
    assert_err(e.status(&ID, F::Fulfilled), "InvalidTransition"); // must go through Fulfilling
    e.status(&ID, F::Fulfilling).unwrap();
    assert_err(e.status(&ID, F::Fulfilling), "InvalidTransition");
    e.status(&ID, F::Fulfilled).unwrap();
    assert_eq!(e.order(&ID).status, OrderStatus::Fulfilled);
    assert_err(e.status(&ID, F::Failed), "InvalidTransition");
}

#[test]
fn set_status_is_settle_authority_only() {
    let mut e = funded();
    let user = e.user.insecure_clone();
    let ix = e.ix_status(&ID, user.pubkey(), F::Fulfilling);
    assert_err(e.send(ix, &[&user]), "Unauthorized");
}

// ---------- settle_order ----------

#[test]
fn settle_pays_treasury_closes_escrow_and_returns_rent() {
    let mut e = funded();
    e.status(&ID, F::Fulfilling).unwrap();
    e.status(&ID, F::Fulfilled).unwrap();
    let payer_before = e.lamports(e.payer.pubkey());
    let escrow_rent = e.lamports(escrow_pda(&ID));
    e.settle(&ID).unwrap();
    assert_eq!(e.token_balance(e.treasury), AMOUNT);
    assert!(e.svm.get_account(&escrow_pda(&ID)).map_or(true, |a| a.lamports == 0));
    assert_eq!(e.lamports(e.payer.pubkey()), payer_before + escrow_rent);
    assert_eq!(e.order(&ID).status, OrderStatus::Settled);
    assert_err(e.settle(&ID), "AccountNotInitialized"); // escrow gone; cannot settle twice
}

#[test]
fn settle_requires_fulfilled() {
    let mut e = funded();
    assert_err(e.settle(&ID), "InvalidTransition");
    e.status(&ID, F::Fulfilling).unwrap();
    assert_err(e.settle(&ID), "InvalidTransition");
}

#[test]
fn settle_rejects_wrong_signer_and_wrong_treasury() {
    let mut e = funded();
    e.status(&ID, F::Fulfilling).unwrap();
    e.status(&ID, F::Fulfilled).unwrap();

    let user = e.user.insecure_clone();
    let ix = e.ix_settle(&ID, user.pubkey(), e.treasury);
    assert_err(e.send(ix, &[&user]), "Unauthorized");

    let thief = Pubkey::new_unique();
    e.put_token_account(thief, e.mint, Pubkey::new_unique(), 0);
    let s = e.settle.insecure_clone();
    let ix = e.ix_settle(&ID, s.pubkey(), thief);
    assert_err(e.send(ix, &[&s]), "WrongTreasury");
}

// ---------- refund_order ----------

#[test]
fn refund_from_funded_returns_everything() {
    let mut e = funded();
    e.refund(&ID).unwrap();
    assert_eq!(e.token_balance(e.user_token), 100_000_000);
    assert_eq!(e.order(&ID).status, OrderStatus::Refunded);
}

#[test]
fn refund_after_failed_fulfilment() {
    let mut e = funded();
    e.status(&ID, F::Fulfilling).unwrap();
    assert_err(e.refund(&ID), "InvalidTransition"); // mid-fulfilment: must fail first
    e.status(&ID, F::Failed).unwrap();
    e.refund(&ID).unwrap();
    assert_eq!(e.token_balance(e.user_token), 100_000_000);
}

#[test]
fn refund_is_refused_once_fulfilled() {
    let mut e = funded();
    e.status(&ID, F::Fulfilling).unwrap();
    e.status(&ID, F::Fulfilled).unwrap();
    assert_err(e.refund(&ID), "InvalidTransition");
}

#[test]
fn refund_is_settle_authority_only_and_only_to_the_user() {
    let mut e = funded();
    let user = e.user.insecure_clone();
    let ix = e.ix_refund(&ID, user.pubkey(), e.user_token, false);
    assert_err(e.send(ix, &[&user]), "Unauthorized");

    let elsewhere = Pubkey::new_unique();
    e.put_token_account(elsewhere, e.mint, Pubkey::new_unique(), 0);
    let s = e.settle.insecure_clone();
    let ix = e.ix_refund(&ID, s.pubkey(), elsewhere, false);
    assert_err(e.send(ix, &[&s]), "WrongRefundDestination");
}

// ---------- expire_order ----------

#[test]
fn expire_is_permissionless_after_expiry_plus_grace() {
    let mut e = funded();
    let stranger = Keypair::new();
    e.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();

    e.set_clock(NOW + 60 + GRACE); // exactly at deadline: not yet
    assert_err(e.expire_by(&ID, &stranger), "NotExpiredYet");

    e.set_clock(NOW + 60 + GRACE + 1);
    e.expire_by(&ID, &stranger).unwrap();
    assert_eq!(e.token_balance(e.user_token), 100_000_000);
    assert_eq!(e.order(&ID).status, OrderStatus::Expired);
}

#[test]
fn expire_works_mid_fulfilment_and_after_failure_but_never_after_fulfilled() {
    for path in [&[F::Fulfilling][..], &[F::Fulfilling, F::Failed][..], &[F::Fulfilling, F::Fulfilled][..]] {
        let mut e = funded();
        for s in path { e.status(&ID, *s).unwrap(); }
        e.set_clock(NOW + 60 + GRACE + 1);
        let user = e.user.insecure_clone();
        let res = e.expire_by(&ID, &user);
        if path.last() == Some(&F::Fulfilled) {
            assert_err(res, "InvalidTransition");
        } else {
            res.unwrap();
        }
    }
}

#[test]
fn expire_cannot_redirect_funds() {
    let mut e = funded();
    e.set_clock(NOW + 60 + GRACE + 1);
    let attacker = Keypair::new();
    e.svm.airdrop(&attacker.pubkey(), 1_000_000_000).unwrap();
    let attacker_token = Pubkey::new_unique();
    e.put_token_account(attacker_token, e.mint, attacker.pubkey(), 0);
    let ix = e.ix_refund(&ID, attacker.pubkey(), attacker_token, true);
    assert_err(e.send(ix, &[&attacker]), "WrongRefundDestination");
}

#[test]
fn terminal_orders_cannot_move() {
    let mut e = funded();
    e.refund(&ID).unwrap();
    assert_err(e.status(&ID, F::Fulfilling), "InvalidTransition");
    e.set_clock(NOW + 60 + GRACE + 1);
    let user = e.user.insecure_clone();
    assert_err(e.expire_by(&ID, &user), "AccountNotInitialized"); // escrow already closed
}
