#![allow(dead_code)]
use anchor_lang::{
    prelude::{Clock, Pubkey},
    solana_program::{instruction::Instruction, system_program},
    AccountDeserialize, InstructionData, ToAccountMetas,
};
use anchor_spl::token::spl_token;
use litesvm::{types::FailedTransactionMetadata, LiteSVM};
use order_escrow::{instructions::*, state::*, CONFIG_SEED, ESCROW_SEED, ORDER_SEED};
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

pub const DECIMALS: u8 = 6;
pub const GRACE: i64 = 3_600;
pub const NOW: i64 = 1_797_000_000;
pub const BPF_UPGRADEABLE: Pubkey = anchor_lang::solana_program::bpf_loader_upgradeable::ID;

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub settle: Keypair,
    pub quoter: Keypair,
    pub payer: Keypair,
    pub user: Keypair,
    pub mint: Pubkey,
    pub treasury: Pubkey,
    pub user_token: Pubkey,
}

pub fn config_pda() -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &order_escrow::id()).0
}
pub fn order_pda(id: &[u8; 16]) -> Pubkey {
    Pubkey::find_program_address(&[ORDER_SEED, id], &order_escrow::id()).0
}
pub fn escrow_pda(id: &[u8; 16]) -> Pubkey {
    Pubkey::find_program_address(&[ESCROW_SEED, id], &order_escrow::id()).0
}

impl Env {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        let bytes = include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/order_escrow.so"));
        svm.add_program(order_escrow::id(), bytes).unwrap();
        let (admin, settle, quoter, payer, user) =
            (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&admin, &settle, &quoter, &payer, &user] {
            svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        }
        let mut env = Env {
            svm, admin, settle, quoter, payer, user,
            mint: Pubkey::new_unique(), treasury: Pubkey::new_unique(), user_token: Pubkey::new_unique(),
        };
        env.set_clock(NOW);
        let admin_key = env.admin.pubkey();
        env.set_upgrade_authority(Some(admin_key));
        env.put_mint(env.mint);
        let vault_owner = Pubkey::new_unique(); // stands in for the Squads vault
        env.put_token_account(env.treasury, env.mint, vault_owner, 0);
        env.put_token_account(env.user_token, env.mint, env.user.pubkey(), 100_000_000);
        env
    }

    /// The program's data account under the upgradeable loader (seeds [program_id]).
    pub fn program_data() -> Pubkey {
        Pubkey::find_program_address(&[order_escrow::id().as_ref()], &BPF_UPGRADEABLE).0
    }

    /// add_program deploys with no upgrade authority; tests deploy as `admin`, like devnet.
    /// ProgramData layout: u32 tag, u64 slot, Option<Pubkey> (1-byte tag + 32 bytes).
    pub fn set_upgrade_authority(&mut self, authority: Option<Pubkey>) {
        let key = Self::program_data();
        let mut acc = self.svm.get_account(&key).unwrap();
        match authority {
            Some(a) => { acc.data[12] = 1; acc.data[13..45].copy_from_slice(a.as_ref()); }
            None => { acc.data[12] = 0; acc.data[13..45].fill(0); }
        }
        self.svm.set_account(key, acc).unwrap();
    }

    pub fn set_clock(&mut self, unix: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = unix;
        self.svm.set_sysvar(&c);
    }

    pub fn put_mint(&mut self, key: Pubkey) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint {
            mint_authority: None.into(), supply: 1_000_000_000_000, decimals: DECIMALS,
            is_initialized: true, freeze_authority: None.into(),
        }.pack_into_slice(&mut data);
        self.put(key, data);
    }

    pub fn put_token_account(&mut self, key: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint, owner, amount, delegate: None.into(), state: spl_token::state::AccountState::Initialized,
            is_native: None.into(), delegated_amount: 0, close_authority: None.into(),
        }.pack_into_slice(&mut data);
        self.put(key, data);
    }

    fn put(&mut self, key: Pubkey, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(key, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }).unwrap();
    }

    pub fn token_balance(&self, key: Pubkey) -> u64 {
        spl_token::state::Account::unpack(&self.svm.get_account(&key).unwrap().data).unwrap().amount
    }

    pub fn lamports(&self, key: Pubkey) -> u64 {
        self.svm.get_account(&key).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Result<(), FailedTransactionMetadata> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&signers[0].pubkey()), &bh);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
        self.svm.send_transaction(tx).map(|_| ())
    }

    pub fn order(&self, id: &[u8; 16]) -> Order {
        let acc = self.svm.get_account(&order_pda(id)).unwrap();
        Order::try_deserialize(&mut &acc.data[..]).unwrap()
    }

    pub fn config(&self) -> Config {
        let acc = self.svm.get_account(&config_pda()).unwrap();
        Config::try_deserialize(&mut &acc.data[..]).unwrap()
    }

    // ---- instruction builders ----

    pub fn params(&self) -> ConfigParams {
        ConfigParams { settle_authority: self.settle.pubkey(), quote_signer: self.quoter.pubkey(), grace_period_secs: GRACE }
    }

    pub fn ix_init_config(&self, admin: Pubkey, params: ConfigParams) -> Instruction {
        Instruction::new_with_bytes(
            order_escrow::id(),
            &order_escrow::instruction::InitializeConfig { params }.data(),
            order_escrow::accounts::InitializeConfig {
                admin, config: config_pda(), usdc_mint: self.mint, treasury: self.treasury,
                program: order_escrow::id(), program_data: Self::program_data(),
                system_program: system_program::ID,
            }.to_account_metas(None),
        )
    }

    pub fn init(&mut self) {
        let ix = self.ix_init_config(self.admin.pubkey(), self.params());
        let admin = self.admin.insecure_clone();
        self.send(ix, &[&admin]).unwrap();
    }

    pub fn ix_update_config(&self, admin: Pubkey, params: ConfigParams, treasury: Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            order_escrow::id(),
            &order_escrow::instruction::UpdateConfig { params }.data(),
            order_escrow::accounts::UpdateConfig { admin, config: config_pda(), treasury }.to_account_metas(None),
        )
    }

    pub fn ix_create(&self, a: CreateArgs) -> Instruction {
        Instruction::new_with_bytes(
            order_escrow::id(),
            &order_escrow::instruction::CreateOrder {
                order_id: a.id, amount_usdc: a.amount, quote_hash: [7; 32], quote_expiry: a.expiry,
            }.data(),
            order_escrow::accounts::CreateOrder {
                payer: self.payer.pubkey(), user: self.user.pubkey(), quote_signer: a.quote_signer,
                config: config_pda(), mint: a.mint, user_token: a.user_token,
                order: order_pda(&a.id), escrow: escrow_pda(&a.id),
                token_program: spl_token::ID, system_program: system_program::ID,
            }.to_account_metas(None),
        )
    }

    pub fn create_args(&self, id: [u8; 16]) -> CreateArgs {
        CreateArgs { id, amount: 5_807_797, expiry: NOW + 60, quote_signer: self.quoter.pubkey(), mint: self.mint, user_token: self.user_token }
    }

    pub fn create(&mut self, id: [u8; 16]) -> Result<(), FailedTransactionMetadata> {
        let ix = self.ix_create(self.create_args(id));
        let (p, u, q) = (self.payer.insecure_clone(), self.user.insecure_clone(), self.quoter.insecure_clone());
        self.send(ix, &[&p, &u, &q])
    }

    pub fn ix_status(&self, id: &[u8; 16], signer: Pubkey, status: FulfilmentStatus) -> Instruction {
        Instruction::new_with_bytes(
            order_escrow::id(),
            &order_escrow::instruction::SetStatus { status }.data(),
            order_escrow::accounts::SetStatus { settle_authority: signer, config: config_pda(), order: order_pda(id) }
                .to_account_metas(None),
        )
    }

    pub fn status(&mut self, id: &[u8; 16], status: FulfilmentStatus) -> Result<(), FailedTransactionMetadata> {
        let ix = self.ix_status(id, self.settle.pubkey(), status);
        let s = self.settle.insecure_clone();
        self.send(ix, &[&s])
    }

    pub fn ix_settle(&self, id: &[u8; 16], signer: Pubkey, treasury: Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            order_escrow::id(),
            &order_escrow::instruction::SettleOrder {}.data(),
            order_escrow::accounts::Settle {
                settle_authority: signer, config: config_pda(), order: order_pda(id), mint: self.mint,
                escrow: escrow_pda(id), treasury, rent_payer: self.payer.pubkey(), token_program: spl_token::ID,
            }.to_account_metas(None),
        )
    }

    pub fn settle(&mut self, id: &[u8; 16]) -> Result<(), FailedTransactionMetadata> {
        let ix = self.ix_settle(id, self.settle.pubkey(), self.treasury);
        let s = self.settle.insecure_clone();
        self.send(ix, &[&s])
    }

    pub fn ix_refund(&self, id: &[u8; 16], caller: Pubkey, user_token: Pubkey, expire: bool) -> Instruction {
        let data = if expire { order_escrow::instruction::ExpireOrder {}.data() } else { order_escrow::instruction::RefundOrder {}.data() };
        Instruction::new_with_bytes(
            order_escrow::id(),
            &data,
            order_escrow::accounts::Refund {
                caller, config: config_pda(), order: order_pda(id), mint: self.mint, escrow: escrow_pda(id),
                user_token, rent_payer: self.payer.pubkey(), token_program: spl_token::ID,
            }.to_account_metas(None),
        )
    }

    pub fn refund(&mut self, id: &[u8; 16]) -> Result<(), FailedTransactionMetadata> {
        let ix = self.ix_refund(id, self.settle.pubkey(), self.user_token, false);
        let s = self.settle.insecure_clone();
        self.send(ix, &[&s])
    }

    pub fn expire_by(&mut self, id: &[u8; 16], caller: &Keypair) -> Result<(), FailedTransactionMetadata> {
        let ix = self.ix_refund(id, caller.pubkey(), self.user_token, true);
        self.send(ix, &[caller])
    }
}

#[derive(Clone, Copy)]
pub struct CreateArgs {
    pub id: [u8; 16],
    pub amount: u64,
    pub expiry: i64,
    pub quote_signer: Pubkey,
    pub mint: Pubkey,
    pub user_token: Pubkey,
}

/// Assert a tx failed with the given Anchor error code (custom program error 6000 + index).
pub fn assert_err(res: Result<(), FailedTransactionMetadata>, needle: &str) {
    let err = res.expect_err("expected failure");
    let logs = err.meta.logs.join("\n");
    assert!(
        logs.contains(needle) || format!("{:?}", err.err).contains(needle),
        "expected `{needle}` in error; got {:?}\nlogs:\n{logs}", err.err
    );
}
