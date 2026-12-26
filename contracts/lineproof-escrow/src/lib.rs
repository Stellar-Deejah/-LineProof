#![cfg_attr(not(test), no_std)]
use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol};

/// TTL threshold: renew if remaining TTL is below this many ledgers (~13.8 hours at 5s/ledger)
const TTL_THRESHOLD: u32 = 10_000;
/// TTL extension target: extend to this many ledgers (~1 year at 5s/ledger)
const TTL_EXTEND_TO: u32 = 6_307_200;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EscrowStatus {
    Active,
    Released,
    Refunded,
    Expired,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRecord {
    pub queue_id: Symbol,
    pub identity: Address,
    pub amount: i128,
    pub asset: Address,
    pub status: EscrowStatus,
    pub created_at: u64,
    pub expires_at: u64,
    pub released_at: Option<u64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowConfig {
    pub queue_id: Symbol,
    pub min_deposit: i128,
    pub max_deposit: i128,
    pub hold_period_days: u64,
    pub admin: Address,
}

pub trait Escrow {
    fn deposit(env: Env, caller: Address, queue_id: Symbol, amount: i128, asset: Address);
    fn release(env: Env, admin: Address, identity: Address, queue_id: Symbol);
    fn refund(env: Env, admin: Address, identity: Address, queue_id: Symbol);
    fn expire(env: Env, identity: Address, queue_id: Symbol);
    fn get_record(env: Env, identity: Address, queue_id: Symbol) -> Option<EscrowRecord>;
    fn get_config(env: Env, queue_id: Symbol) -> EscrowConfig;
    fn set_config(env: Env, admin: Address, config: EscrowConfig);
    fn get_total_held(env: Env, queue_id: Symbol) -> i128;
    fn propose_admin(env: Env, current_admin: Address, queue_id: Symbol, proposed_admin: Address);
    fn accept_admin(env: Env, queue_id: Symbol, proposed_admin: Address);
    fn get_pending_admin(env: Env, queue_id: Symbol) -> Option<Address>;
}

#[contract]
pub struct EscrowImpl;

#[contractimpl]
impl Escrow for EscrowImpl {
    fn deposit(env: Env, caller: Address, queue_id: Symbol, amount: i128, asset: Address) {
        caller.require_auth();
        if amount <= 0 {
            panic!("amount must be positive");
        }
        let key = Self::record_key(&env, &caller, &queue_id);
        if env.storage().persistent().has(&key) {
            panic!("existing escrow record");
        }
        let created_at = env.ledger().timestamp();
        let config_key = Self::config_key(&env, &queue_id);
        let config: EscrowConfig = env
            .storage()
            .persistent()
            .get(&config_key)
            .unwrap_or_else(|| panic!("escrow_not_configured"));
        if amount < config.min_deposit || amount > config.max_deposit {
            panic!("amount outside configured bounds");
        }
        let record = EscrowRecord {
            queue_id: queue_id.clone(),
            identity: caller.clone(),
            amount,
            asset,
            status: EscrowStatus::Active,
            created_at,
            expires_at: created_at + (config.hold_period_days * 86400),
            released_at: None,
        };
        env.storage().persistent().set(&key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        // Update running total for the queue
        let total_key = Self::total_key(&env, &queue_id);
        let current: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
        env.storage().persistent().set(&total_key, &(current + amount));
        env.storage()
            .persistent()
            .extend_ttl(&total_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        emit(&env, Symbol::new(&env, "Deposited"), queue_id, &caller, amount);
    }

    fn release(env: Env, admin: Address, identity: Address, queue_id: Symbol) {
        Self::require_queue_admin(&env, &admin, &queue_id);
        let mut record = Self::load_record(&env, &identity, &queue_id);
        if !matches!(record.status, EscrowStatus::Active) {
            panic!("escrow not active");
        }
        record.status = EscrowStatus::Released;
        record.released_at = Some(env.ledger().timestamp());
        let key = Self::record_key(&env, &identity, &queue_id);
        env.storage().persistent().set(&key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::decrement_total(&env, &queue_id, record.amount);
        emit(&env, Symbol::new(&env, "Released"), queue_id, &identity, record.amount);
    }

    fn refund(env: Env, admin: Address, identity: Address, queue_id: Symbol) {
        Self::require_queue_admin(&env, &admin, &queue_id);
        let mut record = Self::load_record(&env, &identity, &queue_id);
        if !matches!(record.status, EscrowStatus::Active) {
            panic!("escrow not active");
        }
        record.status = EscrowStatus::Refunded;
        record.released_at = Some(env.ledger().timestamp());
        let key = Self::record_key(&env, &identity, &queue_id);
        env.storage().persistent().set(&key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::decrement_total(&env, &queue_id, record.amount);
        emit(&env, Symbol::new(&env, "Refunded"), queue_id, &identity, record.amount);
    }

    fn expire(env: Env, identity: Address, queue_id: Symbol) {
        let mut record = Self::load_record(&env, &identity, &queue_id);
        if env.ledger().timestamp() < record.expires_at {
            panic!("not expired");
        }
        if !matches!(record.status, EscrowStatus::Active) {
            panic!("escrow not active");
        }
        record.status = EscrowStatus::Expired;
        record.released_at = Some(env.ledger().timestamp());
        let key = Self::record_key(&env, &identity, &queue_id);
        env.storage().persistent().set(&key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::decrement_total(&env, &queue_id, record.amount);
        emit(&env, Symbol::new(&env, "Expired"), queue_id, &identity, record.amount);
    }

    fn get_record(env: Env, identity: Address, queue_id: Symbol) -> Option<EscrowRecord> {
        let key = Self::record_key(&env, &identity, &queue_id);
        if env.storage().persistent().has(&key) {
            Some(Self::load_record(&env, &identity, &queue_id))
        } else {
            None
        }
    }

    fn get_config(env: Env, queue_id: Symbol) -> EscrowConfig {
        let key = Self::config_key(&env, &queue_id);
        env.storage().persistent().get(&key).unwrap_or(EscrowConfig {
            queue_id,
            min_deposit: 0,
            max_deposit: i128::MAX,
            hold_period_days: 30,
            admin: env.current_contract_address(),
        })
    }

    fn set_config(env: Env, admin: Address, config: EscrowConfig) {
        admin.require_auth();
        let key = Self::config_key(&env, &config.queue_id);
        if let Some(existing) = env.storage().persistent().get::<_, EscrowConfig>(&key) {
            if existing.admin != admin {
                panic!("unauthorized");
            }
        }
        if config.min_deposit > config.max_deposit {
            panic!("min_deposit_exceeds_max");
        }
        if config.hold_period_days == 0 {
            panic!("hold_period_must_be_positive");
        }
        env.storage().persistent().set(&key, &config);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn propose_admin(env: Env, current_admin: Address, queue_id: Symbol, proposed_admin: Address) {
        Self::require_queue_admin(&env, &current_admin, &queue_id);
        let key = Self::pending_admin_key(&env, &queue_id);
        env.storage().persistent().set(&key, &proposed_admin);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn accept_admin(env: Env, queue_id: Symbol, proposed_admin: Address) {
        proposed_admin.require_auth();
        let pending_key = Self::pending_admin_key(&env, &queue_id);
        let pending: Address = env
            .storage()
            .persistent()
            .get(&pending_key)
            .unwrap_or_else(|| panic!("not_pending_admin"));
        if pending != proposed_admin {
            panic!("not_pending_admin");
        }
        let config_key = Self::config_key(&env, &queue_id);
        let mut config: EscrowConfig = env
            .storage()
            .persistent()
            .get(&config_key)
            .unwrap_or_else(|| panic!("escrow_not_configured"));
        let previous_admin = config.admin;
        config.admin = proposed_admin.clone();
        env.storage().persistent().set(&config_key, &config);
        env.storage()
            .persistent()
            .extend_ttl(&config_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().persistent().remove(&pending_key);
        env.events().publish(
            (
                Symbol::new(&env, "lineproof_escrow"),
                Symbol::new(&env, "OwnershipTransferred"),
                queue_id,
            ),
            (previous_admin, proposed_admin),
        );
    }

    fn get_pending_admin(env: Env, queue_id: Symbol) -> Option<Address> {
        let key = Self::pending_admin_key(&env, &queue_id);
        env.storage().persistent().get(&key)
    }

    fn get_total_held(env: Env, queue_id: Symbol) -> i128 {
        let total_key = Self::total_key(&env, &queue_id);
        env.storage().persistent().get(&total_key).unwrap_or(0)
    }
}

impl EscrowImpl {
    fn load_record(env: &Env, identity: &Address, queue_id: &Symbol) -> EscrowRecord {
        let key = Self::record_key(env, identity, queue_id);
        let record = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic!("escrow record not found"));
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        record
    }

    fn record_key(env: &Env, identity: &Address, queue_id: &Symbol) -> (Symbol, Symbol, Address) {
        (Symbol::new(env, "escrow"), queue_id.clone(), identity.clone())
    }

    fn config_key(env: &Env, queue_id: &Symbol) -> (Symbol, Symbol) {
        (Symbol::new(env, "escrow_config"), queue_id.clone())
    }

    fn total_key(env: &Env, queue_id: &Symbol) -> (Symbol, Symbol) {
        (Symbol::new(env, "escrow_total"), queue_id.clone())
    }

    fn pending_admin_key(env: &Env, queue_id: &Symbol) -> (Symbol, Symbol) {
        (Symbol::new(env, "pending_admin"), queue_id.clone())
    }

    fn require_queue_admin(env: &Env, admin: &Address, queue_id: &Symbol) {
        admin.require_auth();
        let config_key = Self::config_key(env, queue_id);
        let config: EscrowConfig = env
            .storage()
            .persistent()
            .get(&config_key)
            .unwrap_or_else(|| panic!("escrow_not_configured"));
        if config.admin != *admin {
            panic!("unauthorized");
        }
    }

    fn decrement_total(env: &Env, queue_id: &Symbol, amount: i128) {
        let total_key = Self::total_key(env, queue_id);
        let current: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
        env.storage().persistent().set(&total_key, &(current - amount));
        env.storage()
            .persistent()
            .extend_ttl(&total_key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn emit(env: &Env, kind: Symbol, queue_id: Symbol, identity: &Address, amount: i128) {
    // #83: publish the depositor and amount as the event payload so auditors can
    // rebuild escrow history from events alone, instead of an empty `()` body.
    env.events().publish(
        (Symbol::new(env, "lineproof_escrow"), kind, queue_id),
        (identity.clone(), amount),
    );
}

#[cfg(test)]
mod test;
