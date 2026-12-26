# Admin Key Management

All LineProof contracts gate privileged entrypoints on an admin `Address`.
Admin keys are high-value assets. This document describes the two-step admin
rotation mechanism and how to put an admin under Stellar multi-signature
control.

## Contract entrypoints

| Contract | Propose | Accept | Getters |
|----------|---------|--------|---------|
| `lineproof-queue` | `propose_admin(current_admin, proposed_admin)` | `accept_admin(proposed_admin)` | `get_config().admin` |
| `lineproof-queue-factory` | `propose_admin(current_admin, proposed_admin)` | `accept_admin(proposed_admin)` | `get_admin()`, `get_pending_admin()` |
| `lineproof-identity` | `propose_admin(current_admin, proposed_admin)` | `accept_admin(proposed_admin)` | `get_admin()`, `get_pending_admin()` |
| `lineproof-escrow` (per queue) | `propose_admin(current_admin, queue_id, proposed_admin)` | `accept_admin(queue_id, proposed_admin)` | `get_config(queue_id).admin`, `get_pending_admin(queue_id)` |

## Rotation procedure

1. Current admin calls `propose_admin` with the new admin `Address`.
   The contract stores the address under a `pending_admin` key.
2. New admin calls `accept_admin`. The contract checks that the caller is the
   pending admin, writes the new admin, removes the pending key, and publishes
   an `OwnershipTransferred` event with `(previous_admin, new_admin)`.

Rules:

- Only the current stored admin can propose. Other callers panic with
  `"unauthorized"`.
- Only the proposed address can accept. Any other caller panics with
  `"not_pending_admin"`.
- Proposing again overwrites the pending address. Use this to cancel a wrong
  proposal (propose the intended address again), or to withdraw a proposal by
  proposing the current admin.
- After accept, the old admin loses all privileged access at once.

## Why two steps instead of one-step `set_admin`

A one-step `set_admin(new_admin)` takes effect immediately. A typo, a wrong
network address, or a compromised admin key can lock out the operator or hand
control to an attacker with no way back. The two-step pattern requires proof
that the new admin controls the private key (or multisig signers) before the
old admin loses power. The old admin stays active until the new admin accepts,
so a bad proposal is harmless.

## Multi-signature admin setup on Stellar

Contracts see the admin only as an `Address`. Multi-signature control comes
from the Stellar account's signer set and thresholds, not from contract code.
Set the admin to a Stellar account configured for M-of-N approval:

```bash
# 1. Create a dedicated admin account (or use an existing one)
stellar keys generate lp-admin --network mainnet

# 2. Add M signer keys with weight 1 each (example: 2-of-3)
stellar keys generate lp-signer1 --network mainnet
stellar keys generate lp-signer2 --network mainnet
stellar keys generate lp-signer3 --network mainnet
stellar tx new set-options \
  --source-account lp-admin \
  --signer-key $(stellar keys address lp-signer1) --signer-weight 1 --signer-type ed25519 \
  --network mainnet
stellar tx new set-options \
  --source-account lp-admin \
  --signer-key $(stellar keys address lp-signer2) --signer-weight 1 --signer-type ed25519 \
  --network mainnet
stellar tx new set-options \
  --source-account lp-admin \
  --signer-key $(stellar keys address lp-signer3) --signer-weight 1 --signer-type ed25519 \
  --network mainnet

# 3. Require at least 2 signers for medium and high threshold operations
stellar tx new set-options \
  --source-account lp-admin \
  --master-weight 0 \
  --low-threshold 2 --med-threshold 2 --high-threshold 2 \
  --network mainnet
```

Then rotate the contract admin to this account's address with
`propose_admin` + `accept_admin`. Every admin call now needs M signatures from
the signer set, and signing can be done with `stellar tx` or any wallet that
supports multi-signature envelopes. The contract code needs no changes, and
the same procedure applies to every LineProof contract and every escrow queue.

Recommended baseline for production:

- 2-of-3 or 3-of-5 signers held by separate people or devices
- master key weight 0 so no single key can act alone
- store the contract address list and signer owners in the deployment runbook

## Time-locked pending admin

A pending admin currently does not expire. This is intentional for a first
iteration: operators may need days to collect multisig signatures or move
signers to new hardware. If an expiry window is needed later, store
`(proposed_admin, expires_at_ledger)` under `pending_admin`, reject accept
after `expires_at_ledger`, and expose the expiry in `get_pending_admin`. This
can be added without changing the propose/accept flow. Until then, the current
admin can cancel any stale proposal by calling `propose_admin` again.
