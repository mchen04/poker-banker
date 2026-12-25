# Multi-step proposals and all-or-nothing approval

Poker Banker lets a signed-in banker (or the assistant on their behalf) stage 1 to 100 ordered poker mutations as a single **proposal**, inspect exact server-computed amounts, balances, and poker warnings before anything commits, and commit all steps atomically with one explicit approval.

Poker Banker records poker amounts only; cash, Venmo, and Zelle remain payment labels and never move real money.

## Schema (`migrations/0004_proposals.sql`)

Migration `0004_proposals.sql` is strictly additive: it adds the `proposals` table and its indexes without modifying any existing table. All existing `/api/*` and `/api/ops/*` endpoints continue working identically both before and after migration `0004` runs.

Key database invariants on `proposals`:

- **Account isolation:** every row belongs to one `banker_id` (`REFERENCES bankers(id)`), declares `UNIQUE (id, banker_id)`, and scopes `replaced_by_id` through a composite foreign key `(replaced_by_id, banker_id) REFERENCES proposals(id, banker_id)`.
- **One waiting proposal per banker:** `proposals_one_waiting_per_banker` is a unique partial index on `(banker_id) WHERE status = 'waiting'`. Creating a new proposal atomically marks any prior waiting proposal `replaced` and links `replaced_by_id`.
- **Lifecycle states:** `status IN ('waiting', 'approved', 'cancelled', 'replaced', 'undone')`. Approval metadata (`approved_at`, `approved_op_id`, `approval_result`) is required only in `approved` and `undone`; cancellation metadata (`cancelled_at`) is required only in `cancelled`.
- **24-hour expiry:** `expires_at` is set to `proposal_now + 24 hours` (`CHECK (expires_at > proposal_now)`).
- **Fingerprint:** `fingerprint` is a 64-character lowercase hex SHA-256 digest (`CHECK (fingerprint ~ '^[0-9a-f]{64}$')`).
- **Step bounds:** `steps` is a JSON array of 1 to 100 steps.

## Operations (`POST /api/ops/proposals.*`)

All five operations sit behind standard cookie authentication, `X-PB-Expected-Banker-ID` binding, same-origin CSRF checks, and `application/json` enforcement. Unauthenticated callers and read-only viewers (`/v/:token`) receive `401 unauthorized`.

| Operation | Kind | Assistant policy | Purpose |
| --- | --- | --- | --- |
| `proposals.create` | mutation | `create_proposal` | Rehearse 1–100 steps in a rolled-back savepoint and store a waiting proposal |
| `proposals.list` | read | `read` (`REPEATABLE READ READ ONLY`) | List the banker's proposals newest-first with keyset paging (`limit`, `page_token`, optional `status`) |
| `proposals.show` | read | `read` (`REPEATABLE READ READ ONLY`) | Inspect one proposal with full `steps`, `preview`, `warnings`, `answer`, and `fingerprint` |
| `proposals.cancel` | mutation | `deny` | Cancel a waiting proposal without modifying domain tables |
| `proposals.approve` | mutation | `deny` | Re-run and commit a waiting proposal atomically via `(id, fingerprint, op_id)` |

`runOp` blocks `source = 'assistant'` from running `proposals.approve`, `proposals.cancel`, and every domain write; assistant callers may only read (`proposals.list`, `proposals.show`) or stage an unapproved proposal (`proposals.create`). Cross-banker access returns `404 not_found` without revealing whether an ID exists.

## Step references and rehearsal (`proposals.create`)

Each step has `{ name?, op, input }`, where `op` must be one of the 20 proposable domain mutations (reads, `entries.undo`, and `proposals.*` are rejected). Optional unique `name` identifiers allow later steps to reference IDs created by earlier steps:

- `{"step": "game"}` resolves to the primary entity ID created by step `"game"`:
  - `sessions.create` -> created `session_id`
  - `players.create` -> created `player_id`
  - `seats.add` -> seated `player_id` (newly created when using `new_player_name`, or existing `player_id`)
  - `entries.add` -> created primary `entry_id`
  - `entries.edit` / `entries.restore` -> replacement / restored `entry_id`
- Optional `field` selects a specific exported ID: `"session_id"`, `"player_id"`, `"entry_id"`, or `"payment_entry_id"` (the paired `payment_in` / `payment_out` entry created alongside a paid `buy_in` or `cash_out`).
- Forward references, self-references, unknown step names, non-ID field references, and entity-kind mismatches fail validation with `400 invalid_step_ref`.

Rehearsal freezes `proposal_now` to the server timestamp, runs all steps inside a Postgres `SAVEPOINT`, captures server-computed outputs, and executes `ROLLBACK TO SAVEPOINT` so zero domain rows are written before approval. If any step fails during rehearsal, zero domain rows and zero proposal rows are saved, and the error identifies the failing step (`details.failed_step`).

## Server-computed preview, warnings, and fingerprint

`preview` and `warnings` are computed strictly by the server from Postgres state, never from caller or model text:

- **Preview:** records `note` ("Records poker amounts only; never moves real money."), `destructive_count`, `display_order` (putting `sessions.delete`, `seats.remove`, `entries.delete`, and `players.delete` first), per-step amounts, money/chip directions, player balance deltas, pre-state snapshots (`pre_state`), and normalized post-state (`sessions_after`, `players_after`). Live `share_token` strings are never placed in `preview` or `warnings` (only boolean `sharing_enabled`).
- **Optional `answer`:** stored alongside the proposal ("not part of the changes") so a question answer stays visible above the review; excluded from the approval fingerprint.
- **Poker warnings:**
  - `chip_discrepancy` (`danger`): closing a session with non-zero chip shortfall or surplus.
  - `unsettled_debt_close` (`warn`), `unsettled_debt_delete` (`danger`), `unsettled_debt_remove` (`danger`): closing or deleting a session or removing a player while non-zero balances remain.
  - `duplicate_roster_name` (`warn`): creating, seating-new, or renaming a player to a normalized name already used by another active player.
  - `timer_auto_start` (`warn`): a first buy-in with a timestamp that automatically starts the session timer.
  - `share_link_change` (`warn`): enabling, rotating, or disabling a read-only viewer link (including disabling via session deletion).
- **Fingerprint:** `SHA-256` over canonical JSON of `{ version: 1, banker_id, proposal_now, title, steps, preview, warnings }`. Freshly created UUIDs are normalized by step index (`new:session:<index>`, `new:player:<index>`) and wall-clock metadata timestamps (`created_at`, `updated_at`, `closed_at`, `deleted_at`, `removed_at`, `server_now`) are excluded so identical state produces an identical preview at approval time.

## Atomic approval, stale refresh, and idempotency (`proposals.approve`)

`proposals.approve` requires `{ id, fingerprint, op_id }` from a signed-in banker (never `source = 'assistant'`). It executes inside one Postgres transaction using a fixed lock hierarchy (idempotency key -> banker proposals -> sorted players -> sorted sessions) to prevent deadlocks:

1. **Idempotency:** if `(banker_id, op_id)` already succeeded with the same `(id, fingerprint)`, it returns the stored `ProposalApprovalResult` without re-writing. Reusing `op_id` with a different proposal or fingerprint returns `409 idempotency_mismatch`. A concurrent or repeat approve with a different `op_id` on an already-approved proposal returns `409 proposal_already_approved` and saves nothing.
2. **Validation:** rejects non-waiting proposals (`proposal_cancelled`, `proposal_replaced`, `proposal_not_waiting`), mismatched fingerprints via constant-time comparison (`409 fingerprint_mismatch`), and proposals at or past their 24-hour `expires_at` (`409 proposal_expired`).
3. **Locked re-execution and match check:** re-runs every step inside `SAVEPOINT proposal_apply` using the frozen `proposal_now`, then compares the resulting normalized `(preview, warnings)` against the stored `(preview, warnings)`.
4. **All-or-nothing commit:** when every step succeeds and the normalized snapshot matches, `proposals.approve` marks the proposal `approved`, stores `approval_result` and `idempotency_keys`, and commits all changes together.
5. **Failure or stale record:** if any step fails or any touched session revision, player, balance, total, or warning changed since creation, `ROLLBACK TO SAVEPOINT proposal_apply` discards 100% of domain writes. The server then attempts to rehearse a refreshed proposal on the latest database state (updating `sessions.close` `expected_revision` and current discrepancy so prior discrepancy-close consent is invalidated and re-presented for review):
   - If the refreshed rehearsal succeeds, the stale proposal is marked `replaced`, the new waiting proposal with a new `id` and new `fingerprint` is saved, and `409 proposal_stale` returns `details.refreshed_proposal` (zero domain rows saved).
   - If a step still fails on the latest state, the entire transaction rolls back and `409 proposal_step_failed` names the failing step with `details.refreshed_proposal = null` (zero domain rows saved).
