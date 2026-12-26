use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, Address, Env, Symbol};

use crate::{EscrowConfig, EscrowImpl, EscrowImplClient, EscrowStatus};

fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(EscrowImpl, ());
    env.mock_all_auths();
    (env, admin, contract_id)
}

fn make_config(env: &Env, admin: &Address) -> EscrowConfig {
    EscrowConfig {
        queue_id: Symbol::new(env, "sneaker_drop"),
        min_deposit: 100i128,
        max_deposit: 1000i128,
        hold_period_days: 30,
        admin: admin.clone(),
    }
}

#[test]
fn test_set_and_get_config() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let config = make_config(&env, &admin);
    client.set_config(&admin, &config);
    let loaded = client.get_config(&Symbol::new(&env, "sneaker_drop"));
    assert_eq!(loaded.min_deposit, 100i128);
    assert_eq!(loaded.max_deposit, 1000i128);
    assert_eq!(loaded.hold_period_days, 30);
}

#[test]
#[should_panic(expected = "min_deposit_exceeds_max")]
fn test_set_config_rejects_min_exceeding_max() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let mut config = make_config(&env, &admin);
    config.min_deposit = 2000i128;
    config.max_deposit = 1000i128;
    client.set_config(&admin, &config);
}

#[test]
#[should_panic(expected = "hold_period_must_be_positive")]
fn test_set_config_rejects_zero_hold_period() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let mut config = make_config(&env, &admin);
    config.hold_period_days = 0;
    client.set_config(&admin, &config);
}

#[test]
#[should_panic(expected = "escrow_not_configured")]
fn test_deposit_rejects_unconfigured_queue() {
    let (env, _admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &Symbol::new(&env, "unconfigured_queue"), &500i128, &asset);
}

#[test]
fn test_deposit_creates_record() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &Symbol::new(&env, "sneaker_drop"), &500i128, &asset);
    let record = client.get_record(&user, &Symbol::new(&env, "sneaker_drop")).unwrap();
    assert_eq!(record.amount, 500i128);
    assert!(matches!(record.status, EscrowStatus::Active));
}

#[test]
fn test_get_total_held_accumulates() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user1 = Address::generate(&env);
    let user2 = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user1, &queue_id, &500i128, &asset);
    client.deposit(&user2, &queue_id, &300i128, &asset);
    let total = client.get_total_held(&queue_id);
    assert_eq!(total, 800i128);
}

#[test]
fn test_release_changes_status() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &500i128, &asset);
    client.release(&admin, &user, &queue_id);
    let record = client.get_record(&user, &queue_id).unwrap();
    assert!(matches!(record.status, EscrowStatus::Released));
}

#[test]
fn test_refund_changes_status() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &500i128, &asset);
    client.refund(&admin, &user, &queue_id);
    let record = client.get_record(&user, &queue_id).unwrap();
    assert!(matches!(record.status, EscrowStatus::Refunded));
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn test_deposit_rejects_non_positive_amount() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &Symbol::new(&env, "sneaker_drop"), &0i128, &asset);
}

#[test]
#[should_panic(expected = "amount outside configured bounds")]
fn test_deposit_rejects_above_max() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &Symbol::new(&env, "sneaker_drop"), &5000i128, &asset);
}

#[test]
#[should_panic(expected = "existing escrow record")]
fn test_deposit_rejects_duplicate_for_same_user_and_queue() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &250i128, &asset);
    client.deposit(&user, &queue_id, &300i128, &asset);
}

#[test]
fn test_expire_updates_status() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let mut config = make_config(&env, &admin);
    config.hold_period_days = 1;
    client.set_config(&admin, &config);
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &200i128, &asset);

    env.ledger().with_mut(|li| {
        li.timestamp += 86400 * 2;
    });

    client.expire(&user, &queue_id);
    let record = client.get_record(&user, &queue_id).unwrap();
    assert!(matches!(record.status, EscrowStatus::Expired));
}

#[test]
#[should_panic(expected = "escrow not active")]
fn test_release_already_released_panics() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &500i128, &asset);
    client.release(&admin, &user, &queue_id);
    client.release(&admin, &user, &queue_id);
}

#[test]
fn test_total_held_decrements_on_release() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user1 = Address::generate(&env);
    let user2 = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user1, &queue_id, &500i128, &asset);
    client.deposit(&user2, &queue_id, &300i128, &asset);
    assert_eq!(client.get_total_held(&queue_id), 800i128);

    client.release(&admin, &user1, &queue_id);
    assert_eq!(client.get_total_held(&queue_id), 300i128);
}

#[test]
fn test_total_held_decrements_on_refund() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user1 = Address::generate(&env);
    let user2 = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user1, &queue_id, &500i128, &asset);
    client.deposit(&user2, &queue_id, &300i128, &asset);
    assert_eq!(client.get_total_held(&queue_id), 800i128);

    client.refund(&admin, &user2, &queue_id);
    assert_eq!(client.get_total_held(&queue_id), 500i128);
}

#[test]
fn test_total_held_decrements_on_expire() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let mut config = make_config(&env, &admin);
    config.hold_period_days = 1;
    client.set_config(&admin, &config);
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &200i128, &asset);
    assert_eq!(client.get_total_held(&queue_id), 200i128);

    env.ledger().with_mut(|li| {
        li.timestamp += 86400 * 2;
    });

    client.expire(&user, &queue_id);
    assert_eq!(client.get_total_held(&queue_id), 0i128);
}

#[test]
#[should_panic(expected = "amount outside configured bounds")]
fn test_deposit_below_min_panics() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &Symbol::new(&env, "sneaker_drop"), &50i128, &asset);
}

#[test]
#[should_panic(expected = "escrow not active")]
fn test_expire_double_panics_with_specific_message() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let mut config = make_config(&env, &admin);
    config.hold_period_days = 1;
    client.set_config(&admin, &config);
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &200i128, &asset);

    env.ledger().with_mut(|li| {
        li.timestamp += 86400 * 2;
    });

    client.expire(&user, &queue_id);
    client.expire(&user, &queue_id);
}

// issue #49: two-step per-queue admin rotation (propose + accept).

#[test]
fn test_admin_transfer_propose_and_accept() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let new_admin = Address::generate(&env);

    client.propose_admin(&admin, &queue_id, &new_admin);
    assert_eq!(client.get_pending_admin(&queue_id), Some(new_admin.clone()));
    assert_eq!(client.get_config(&queue_id).admin, admin);

    client.accept_admin(&queue_id, &new_admin);
    assert_eq!(client.get_config(&queue_id).admin, new_admin);
    assert_eq!(client.get_pending_admin(&queue_id), None);

    // New admin can release funds held for this queue.
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &500i128, &asset);
    client.release(&new_admin, &user, &queue_id);
    let record = client.get_record(&user, &queue_id).unwrap();
    assert!(matches!(record.status, EscrowStatus::Released));
}

#[test]
#[should_panic(expected = "unauthorized")]
fn test_old_admin_cannot_act_after_rotation() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let new_admin = Address::generate(&env);
    client.propose_admin(&admin, &queue_id, &new_admin);
    client.accept_admin(&queue_id, &new_admin);
    let user = Address::generate(&env);
    let asset = Address::generate(&env);
    client.deposit(&user, &queue_id, &500i128, &asset);
    client.release(&admin, &user, &queue_id);
}

#[test]
#[should_panic(expected = "not_pending_admin")]
fn test_accept_admin_wrong_caller_panics() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let proposed = Address::generate(&env);
    let wrong = Address::generate(&env);
    client.propose_admin(&admin, &queue_id, &proposed);
    client.accept_admin(&queue_id, &wrong);
}

#[test]
#[should_panic(expected = "not_pending_admin")]
fn test_accept_admin_without_proposal_panics() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let not_pending = Address::generate(&env);
    client.accept_admin(&queue_id, &not_pending);
}

#[test]
#[should_panic(expected = "unauthorized")]
fn test_propose_admin_non_admin_panics() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let not_admin = Address::generate(&env);
    let proposed = Address::generate(&env);
    client.propose_admin(&not_admin, &queue_id, &proposed);
}

#[test]
fn test_double_propose_overwrites_pending() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let first = Address::generate(&env);
    let second = Address::generate(&env);

    client.propose_admin(&admin, &queue_id, &first);
    client.propose_admin(&admin, &queue_id, &second);
    assert_eq!(client.get_pending_admin(&queue_id), Some(second.clone()));

    client.accept_admin(&queue_id, &second);
    assert_eq!(client.get_config(&queue_id).admin, second);
}

#[test]
fn test_admin_rotation_is_per_queue() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    let queue_a = Symbol::new(&env, "queue_a");
    let queue_b = Symbol::new(&env, "queue_b");
    let mut config_a = make_config(&env, &admin);
    config_a.queue_id = queue_a.clone();
    let mut config_b = make_config(&env, &admin);
    config_b.queue_id = queue_b.clone();
    client.set_config(&admin, &config_a);
    client.set_config(&admin, &config_b);

    let new_admin = Address::generate(&env);
    client.propose_admin(&admin, &queue_a, &new_admin);
    client.accept_admin(&queue_a, &new_admin);

    assert_eq!(client.get_config(&queue_a).admin, new_admin);
    assert_eq!(client.get_config(&queue_b).admin, admin);
    assert_eq!(client.get_pending_admin(&queue_b), None);
}

#[test]
fn test_rotate_admin_to_multisig_account() {
    let (env, admin, contract_id) = setup();
    let client = EscrowImplClient::new(&env, &contract_id);
    client.set_config(&admin, &make_config(&env, &admin));
    let queue_id = Symbol::new(&env, "sneaker_drop");
    let multisig = Address::generate(&env);

    client.propose_admin(&admin, &queue_id, &multisig);
    client.accept_admin(&queue_id, &multisig);
    assert_eq!(client.get_config(&queue_id).admin, multisig);
}
