# Poker banker architecture

Binding implementation contract for [the approved product](APPROVED-SPEC.md). Change a decision here before changing its behavior.

## Stack

- Client: Vite, React 19, TypeScript, plain CSS with custom properties. Built as a static SPA in `dist/`.
- API: one Hono app (`src/server/app.ts`) mounted as a Vercel Node function (`api/[...route].ts`, `maxDuration: 30`) at `/api/*`, plus a dedicated Vercel streaming function (`api/chat/stream.ts`, `maxDuration: 300`) at `/api/chat/stream`. The same routes also run in a local Node server that serves `dist/` for development, tests and benchmarks.
- Database: Postgres. Production is a dedicated Neon project reached through `pg` and Neon's pooled connection string (`DATABASE_URL`). Migrations use the direct, unpooled string (`DATABASE_URL_UNPOOLED`). Tests and benchmarks use a throwaway local Postgres from the `embedded-postgres` dev dependency, so they need no secrets and run locally.
- Validation: `zod` at every HTTP boundary. Internal code trusts parsed types.
- Passwords: Argon2id through `@node-rs/argon2`.
- Tests: Vitest for domain and API, Playwright for browser journeys (WebKit iPhone-sized, WebKit standalone emulation, desktop WebKit as the Safari engine, Chromium desktop).
- Node 22 everywhere.

A static SPA and hand-written worker keep update timing under application control.

## Data model

All money is `bigint` minor units with an ISO 4217 currency code on the session. Amount parsing is string-based (`"20.50"` to `2050` for USD, `"500"` to `500` for JPY). No floats touch money.

```
bankers(id uuid pk, username text unique  -- stored lowercased, 3-32 chars [a-z0-9_.-]
        password_hash text, created_at, password_changed_at)
auth_sessions(id uuid pk, banker_id fk, token_hash bytea unique, created_at, last_seen_at, expires_at)
recovery_codes(id uuid pk, banker_id fk, code_hash bytea, created_at, used_at null)
login_throttle(key text pk, failures int, window_started_at, locked_until null)
players(id uuid pk, banker_id fk, display_name text, name_key text, created_at, deleted_at timestamptz null)
        index (banker_id, name_key)  -- not unique: two real people can share a name
game_sessions(id uuid pk, banker_id fk, name text, played_on date, currency char(3),
              status 'open'|'closed', closed_balanced bool null, closed_at null,
              share_token text unique null, revision bigint, created_at, updated_at,
              location text null, game text null, big_blind_minor bigint null check > 0,
              started_at timestamptz null, ended_at timestamptz null, check ended_at >= started_at,
              deleted_at timestamptz null)
session_players(session_id fk, player_id fk, banker_id fk, added_at, removed_at timestamptz null,
                pk(session_id, player_id))
session_player_removals(id uuid pk, session_id fk, player_id fk, banker_id fk,
                        removed_at timestamptz, restored_at timestamptz null,
                        unique active (session_id, player_id) where restored_at is null)
ledger_entries(id uuid pk, banker_id fk, session_id fk, player_id fk,
               kind 'buy_in'|'cash_out'|'payment_in'|'payment_out'|'expense',
               amount_minor bigint check (> 0, or = 0 for cash_out), note text null,
               voids_entry_id uuid null unique fk -> ledger_entries.id,
               restores_entry_id uuid null unique fk -> ledger_entries.id,
               removal_id uuid null fk -> session_player_removals.id,
               method 'cash'|'venmo'|'zelle' null, occurred_at timestamptz null, created_at, revision bigint)
               index ledger_entries_banker_player(banker_id, player_id, session_id)  -- 0003_perf_indexes.sql
session_events(id uuid pk, session_id fk, banker_id fk, kind 'created'|'renamed'|'closed'|'reopened'|'share_enabled'|'share_rotated'|'share_disabled'|'timer_started'|'timing_corrected'|'details_changed',
               detail jsonb, created_at, revision bigint)
idempotency_keys(banker_id fk, key uuid, request_hash bytea, response jsonb, status int, created_at,
                 pk(banker_id, key))
proposals(id uuid pk, banker_id fk, title text, answer text null,
          status 'waiting'|'approved'|'cancelled'|'replaced'|'undone',
          proposal_now timestamptz, steps jsonb, preview jsonb, warnings jsonb,
          fingerprint text check (64-hex), created_by_source 'http'|'cli'|'assistant',
          replaced_by_id uuid null composite fk -> proposals(id, banker_id),
          expires_at timestamptz, created_at, updated_at, approved_at null, approved_op_id uuid null,
          approval_result jsonb null, cancelled_at null, undo_until timestamptz null,
          undone_at timestamptz null, undone_op_id uuid null, undo_result jsonb null,
          unique (id, banker_id), unique partial (banker_id) where status = 'waiting')
proposal_undo_records(proposal_id uuid pk, banker_id fk, expires_at timestamptz,
                      snapshot jsonb, created_at,
                      unique (proposal_id, banker_id),
                      composite fk (proposal_id, banker_id) -> proposals(id, banker_id))
chat_turns(banker_id fk, id uuid, pk(banker_id, id), request_hash bytea,
           status 'running'|'completed'|'error'|'stopped', stop_key text null, stop_requested_at null,
           response jsonb null, created_at, updated_at, finished_at null,
           unique partial (banker_id) where status = 'running')
chat_messages(id uuid pk, banker_id fk, turn_id uuid, composite fk -> chat_turns(banker_id, id),
              role 'user'|'assistant', content text, meta jsonb, created_at, unique (id, banker_id))
chat_daily_usage(banker_id fk, usage_date date, pk(banker_id, usage_date),
                 turn_count int, input_tokens bigint, output_tokens bigint, cached_tokens bigint, updated_at)
schema_migrations(version text pk, applied_at)
```

Payment methods are required only for payment entries and null for other kinds. Every account-owned row carries `banker_id`, and every query filters by the signed-in banker. Composite foreign keys (`(session_id, banker_id)`, `(player_id, banker_id)`) make cross-account references impossible at the database level.

### Ledger semantics

- The ledger is append-only. Nothing is updated or deleted.
- Every amount is positive except a `cash_out`, which may be zero when a player lost everything. A zero cash-out never creates a payment.
- A correction is a void: a new row of the same kind with `voids_entry_id` pointing at the original, written with the same amount. The unique index on `voids_entry_id` stops a double void under concurrency. Editing an amount is a void plus a new entry in one transaction, and the API returns both.
- A restore is a new row that copies the voided original's player, kind, amount, method, note and occurrence time and points `restores_entry_id` at that original. The unique index stops a double restore, and a trigger rejects restoring a row that is not voided. A void that wrote a replacement cannot be restored; correct the replacement instead.
- Live (effective) entries are the rows that are not voids and are not voided.
- Removing a player writes a `session_player_removals` row, sets `session_players.removed_at`, and voids every effective entry for that player in the same transaction with `removal_id` set. Restoring re-seats the player and appends restores for exactly the entries that removal voided. Removed players leave `players` and the viewer but their voided rows stay in `entries` and activity.
- Session and roster deletion are soft: `game_sessions.deleted_at` and `players.deleted_at` are timestamps, and no ledger, session or player row is physically removed. Deleted sessions leave lists, suggestions, reports, roster aggregates and the viewer; deleted players leave the roster, search and suggestions. Restoring a session keeps its entries, players and events and leaves sharing disabled. A roster player can be deleted only while not seated in a non-deleted session.
- Chips: `buy_in` gives a player chips, `cash_out` records chips returned. Money: `payment_in` is cash the player handed the banker, `payment_out` is cash the banker handed the player. The app records these and never moves money.
- New buy-ins default unpaid unless the player's last buy-in had a matching payment and they owe nothing, in which case that method is preselected and disclosed; when paid, the server writes `buy_in` and `payment_in` in one transaction. Cash-outs default unpaid; a positive paid cash-out pairs `payment_out`.

### Derived values

Per player in a session:

- `bought_in = sum(buy_in)`, `cashed_out = sum(cash_out)`.
- State: `playing` when the latest live chip entry is a `buy_in`; `cashed_out` when it is a `cash_out`; `seated` when there is none. Early cash-out followed by a rebuy returns the player to `playing`.
- `result = cashed_out - bought_in`, shown only when the state is `cashed_out`. While a player is playing the app shows money in, never a guessed result.
- `balance = bought_in - cashed_out - payment_in + payment_out`. Positive means the player owes the banker, negative means the banker owes the player, zero is settled.

Per session: `total_in`, `total_out`, `on_table = total_in - total_out` while anyone is playing, `discrepancy = total_out - total_in` once everyone has cashed out, outstanding owed to the banker and owed by the banker, all exact.

Cumulative, per player and per currency: sum of `result` over closed sessions only. Values are derived from the ledger on read, never stored, so reopening and re-closing cannot double count.

## Session lifecycle

- `open` accepts ledger writes. `closed` rejects them with `409 session_closed`.
- Close requires every seated player with entries to be `cashed_out` and the request's `expected_revision` to match the current revision. When totals match it closes as balanced. When they do not, the request must carry `accept_discrepancy_minor` equal to the current discrepancy, and the session closes with `closed_balanced = false`. The UI shows the discrepancy in words.
- Reopen requires a reason, writes a `reopened` event, and removes the session from cumulative results until it is closed again.

## Concurrency and idempotency

- Every business mutation carries an `op_id` (UUID v4) chosen by the client when the draft is created. Once submitted, the request body is frozen with that `op_id`. If the reply is lost, the client replays the same request: a stored success completes the draft; a validation rejection returns the draft to editing with a fresh `op_id`; an uncertain write can be discarded only after the server shows it was never applied or the banker accepts that it may exist. The server stores `(banker_id, op_id)` with a hash of the canonical request body and the response, in the same transaction as the write. A replay with the same body returns the stored response. The same key with a different body returns `409 idempotency_mismatch`.
- The client records each submitted operation's immutable method, path and body in the same IndexedDB transaction as freezing or enqueueing it, and keeps that binding after acknowledgement. Recovered editable work whose operation was already submitted receives a fresh `op_id` and a review notice before delivery. A verified `idempotency_mismatch` returns only the different body to fresh editable work; it cannot prove that the earlier request was not applied. Known original requests remain frozen and uncertain until confirmed, and replacements never send automatically.
- An edit from another tab is stored beside the frozen request as a later draft. Confirmation or a proven rejection promotes that edit with a fresh `op_id` in the same local transaction. The form explains that it was submitted in another tab; the original request stays unchanged. A successful draft write always represents a committed local write.
- Each open form keeps its own observation of the saved draft's editable value and any later edit. Draft writes, retries, discards, freezing, enqueueing, replay claims and success or rejection settlement compare that value fingerprint in the same IndexedDB transaction as the mutation. A newer value makes the operation leave storage unchanged, refresh the form and ask the banker to review it before submitting again. Background reads cannot advance an open form's observation. Frozen-request and replay-claim metadata have separate identity checks; freezing unchanged values does not prevent a later edit from being retained beside that request. Sign-out uses its existing atomic fingerprint of all local work.
- A fingerprint conflict is a terminal local rejection with a review notice. It clears only that attempt's matching dirty intent, including after frozen-form recovery, and never leaves a storage retry pending. Its non-pending warning remains available if the form closes before it is shown; acknowledging that warning never changes a freshly read fingerprint. Real storage failures retain their unsaved values and the device-saving warning. Late discard and readback callbacks cannot replace newer typing; adopting another tab's saved value requires a visible review notice.
- Confirmed mutation rejections include business conflicts such as `already_seated`, not just input validation. An explicit application error after the stored-operation lookup releases the submitted draft, preserves its values, removes its unconfirmed marker and gives the next submission a fresh `op_id`. The same proof makes an outbox item safely discardable after an earlier uncertain attempt. Network failures, timeouts, 5xx, missing application codes, authentication/origin/content-type checks, throttling and `idempotency_mismatch` cannot settle that earlier attempt and preserve uncertainty.
- Every signed-in request uses an immutable client bound to its banker, sends that expected banker and verifies the authenticated response banker before accepting data, including reads, polls and logout. Signup, login, recovery and public viewer requests stay neutral; only startup and explicit account reload use neutral identity discovery. An active owner mismatch blocks that banker's work and shows Account changed with Reload account state, preserving local work until verified identity discovery adopts the cookie account. Outbox and submitted-form settlement also requires the account, sync claim or form lifecycle to remain current; a stopped or superseded attempt preserves uncertainty and cannot acknowledge or release another attempt's work.
- Vercel can strip custom response headers from `304`. An unchanged GET poll that sent its expected banker and a nonempty `since` may accept that empty response without an owner header, because authentication checks the expected banker before the route returns it. An explicit foreign owner still blocks. This exception supplies no data and cannot acknowledge a write.
- Other private responses without owner proof are unverified failures, including platform errors such as `413`, `431`, `502` and `504`. Their bodies are not parsed and they cannot release drafts or settle outbox work. `HEAD`, `204`, `205` and unexpected `304` responses also cannot acknowledge work. A headerless `401` retains the generic HTTP authentication challenge without trusting its body; it never proves that an operation was not applied.
- Every write to a session first locks its row with `SELECT ... FOR UPDATE`, checks status, writes, and increments `revision`. Writes to one session serialize; different sessions do not contend.
- Close carries `expected_revision`. Ledger writes do not, because appends do not lose updates.

## Auth and recovery

- Sign-up takes username and password (minimum 10 characters, checked against a short list of common passwords). It returns 10 one-time recovery codes, shown once, stored as SHA-256 hashes.
- Recovery codes appear immediately when the server returns them and stay visible until the banker confirms saving them. The local backup and restore marker can fail independently without hiding the codes. Startup checks the authenticated banker's recovery-code draft even if the marker is missing; a failed read requires retry before opening the workspace. Update reload waits for authentication requests and recovery-code backup or acknowledgement to finish.
- Sessions are 32 random bytes in an `HttpOnly; Secure; SameSite=Lax; Path=/` cookie named `pb_session`, stored as SHA-256. Only responses that create a session set this cookie: sign-up, sign-in, and recovery if it creates a session. Each sets it once with `Max-Age=15552000`, a fixed 180-day browser lifetime from creation. Startup, authenticated requests, logout, password changes and code regeneration never set, renew or clear it. Server-side expiry remains enforced and may slide on authenticated activity; it cannot extend the browser cookie lifetime. The banker signs in again at least every 180 days. The installed iOS app keeps its own cookie jar.
- Logout revokes the presented session in the database and the client enters its signed-out state without relying on cookie deletion. Recovery currently revokes every session without creating a new one. A revoked token remaining in the browser is harmless: the server rejects it with 401 and the next sign-in overwrites it. A delayed session-creating response represents explicit user intent; subsequent requests on behalf of a displayed banker still require expected-banker binding and return `409 account_changed` on a mismatch. Other delayed responses cannot replace or clear a newer login.
- Sign-in throttling: failures are counted per normalized username and per client IP. After 5 failures in 15 minutes the key locks for 15 minutes, doubling up to 24 hours. Errors never reveal whether a username exists, and unknown usernames still run a password hash for equal timing.
- Recovery: username plus one unused recovery code plus a new password. Success marks the code used, replaces the password, and revokes every session. A signed-in banker can regenerate codes after re-entering the password, which invalidates the old set.
- CSRF: mutating requests must send `Content-Type: application/json` and an `Origin` equal to the app origin.
- No email. The recovery codes are the recovery path, and the sign-up screen makes saving them an explicit step.

## Sharing

- A banker enables sharing per session. The token is 128 random bits, base64url. The viewer URL is `/v/<token>`. Rotating replaces the token, disabling clears it.
- `GET /api/view/<token>` returns only that session's players, entries and totals, with player display names and no banker, account or other-session data.
- The token is stored in plain text because it grants read access to data that already sits in the same database. Hashing it would only stop the banker from copying the link again.

## API

All JSON. Errors are `{ "error": { "code": "...", "message": "..." } }`, with an optional `details` object when an endpoint returns structured conflict metadata (such as proposal step failures or refreshed proposals).

```
POST /api/auth/signup            {username, password} -> {banker, recovery_codes}
POST /api/auth/login             {username, password} -> {banker}
POST /api/auth/logout
GET  /api/auth/me                -> {banker} | 401
POST /api/auth/recover           {username, recovery_code, new_password} -> {banker}
POST /api/auth/recovery-codes    {password} -> {recovery_codes}
POST /api/auth/password          {current_password, new_password}

GET  /api/sessions               ?before=<played_on,id cursor>&q=&status=<open|closed optional> -> {sessions[], next}
GET  /api/sessions/deleted       ?before=<deleted_at,id cursor> -> {sessions[] with deleted_at, next}
POST /api/sessions               {op_id, name, played_on, currency, location?, game?, big_blind_minor?, player_ids?, new_player_names?} -> SessionState
GET  /api/sessions/:id           ?since=<revision> -> SessionState | 304
PATCH /api/sessions/:id          {op_id, name?, played_on?, location?, game?, big_blind_minor?} -> SessionState
POST /api/sessions/:id/delete    {op_id} -> SessionState with deleted_at
POST /api/sessions/:id/restore   {op_id} -> SessionState
POST /api/sessions/:id/start     {op_id} -> SessionState
PATCH /api/sessions/:id/timing   {op_id, started_at, ended_at|null} -> SessionState
POST /api/sessions/:id/players   {op_id, player_id} | {op_id, new_player_name} -> SessionState
POST /api/sessions/:id/players/:player_id/remove   {op_id} -> SessionState
POST /api/sessions/:id/players/:player_id/restore  {op_id} -> SessionState
POST /api/sessions/:id/entries   {op_id, player_id, kind, amount_minor, note?, paid_now?, method?, occurred_at?} -> SessionState
POST /api/sessions/:id/entries/:entry_id/void  {op_id, replacement_amount_minor?, replacement_method?, replacement_occurred_at?} -> SessionState
POST /api/sessions/:id/entries/:entry_id/restore  {op_id} -> SessionState
POST /api/sessions/:id/entries/:entry_id/undo  {op_id, expected_revision} -> SessionState
POST /api/sessions/:id/close     {op_id, expected_revision, accept_discrepancy_minor?} -> SessionState
POST /api/sessions/:id/reopen    {op_id, reason} -> SessionState
POST /api/sessions/:id/share     {op_id, action: 'enable'|'rotate'|'disable'} -> SessionState

GET  /api/players                ?q= -> {players[] with per-currency cumulative and outstanding}
GET  /api/players/deleted        ?before=<deleted_at,id cursor> -> {players[] with deleted_at, next}
POST /api/players                {op_id, display_name}
PATCH /api/players/:id           {op_id, display_name}
POST /api/players/:id/delete     {op_id} -> {player} | 409 player_seated
POST /api/players/:id/restore    {op_id} -> {player}
GET  /api/players/:id            -> {player, cumulative[], outstanding[], sessions[]}
GET  /api/players/:id/report     ?group=&location=&game=&weekday=&month=&from=&to= -> {groups[]}
GET  /api/suggestions            -> {locations[], games[]}

POST /api/ops/:op                {op_id?, ...input} -> op result (shared banker domain registry: sessions, seats, entries, players, suggestions, proposals; keyset paging via limit/page_token with total, has_more, next_page_token; source='assistant' refuses mutations except proposals.create, runs reads in REPEATABLE READ READ ONLY, and replaces share_token with sharing_enabled; see docs/proposals.md for multi-step approval semantics)

POST /api/chat/stream            {message, turn_id?} -> SSE stream (dedicated 300 s handler; on by default when MROUTER_URL + MROUTER_PASSWORD are set, hidden and 503 not_configured when unset; gated by ASK_ALLOWED_BANKERS allowlist and ASK_DAILY_CAP; see docs/chat.md and docs/security.md)
POST /api/chat/stop              {turn_id} -> {turn_id, status, stop_requested} (durable per-banker chat-stop:<turn_id> marker)
GET  /api/chat/history           ?limit=&page_token= -> {messages[], total, has_more, next_page_token, note}
POST /api/chat/clear             {} -> {deleted_messages} (refuses 409 while a turn is running)
GET  /api/chat/status            -> {enabled, allowed, online, provider, model, detail, daily_usage, note}

GET  /api/view/:token            ?since=<revision> -> ViewerState | 304 | 404
```

`SessionState` is the whole session: settings, seated players with derived values, removed players with their removal time, entries newest first, totals, events and `revision`. Mutations return it so the client never merges partial updates. The viewer receives `removed_players` as `{id, display_name}` pairs only, without the removal time, and no `share_token`.

## Live updates

Polling, not sockets. Neon's pooled connections cannot `LISTEN`, and Vercel functions are short-lived. Visible pages poll `?since=<revision>` every 2 seconds, which costs one indexed lookup and returns `304` when nothing changed. Polling stops while the page is hidden or while the banker is on another tab (such as Players, Sessions or Ask) and runs immediately on returning to Table, foreground return, reconnection (`visibilitychange`, `pageshow`, `focus`, `online`) and `pb-session-stale`, coalescing rapid visible/online lifecycle bursts with a 2-second cooldown that resets on hide or offline. Target: a viewer sees a banker's saved entry within 3 seconds at p95.

## Client state, drafts and offline

- IndexedDB database `poker-banker`, versioned, with stores `drafts`, `outbox` and `snapshots`. Upgrades migrate old records forward and never drop drafts. An active-banker in-memory mirror of `drafts`, `outbox` and `snapshots` hydrates on startup/sign-in, syncs across tabs via `BroadcastChannel` deltas, and clears immediately on sign-out, account change, and `401` revocation so sheets, sign-out and switching to already-opened sessions open usable on frame 0 without extra IndexedDB reads or `TableSkeleton` flashes. Draft and outbox notifications use separate `pb-draft` and `pb-outbox` events, empty-outbox sync skips `claim()` transactions, and rapid in-flight draft writes coalesce into one trailing transaction without reporting uncommitted values as saved.
- Read-only banker caches live in a separate IndexedDB database `poker-banker-cache` version 1 (store `entries`, indexed by `banker_id`) so `poker-banker` stays at version 2. Shared keys store each banker's `sessions` page, `open-sessions`, minimal `roster-minimal`, full `players-roster`, `player-report:<id>`, and `suggestions`. Monotonic per-resource watermarks prevent stale or out-of-order fetches, older IndexedDB hydration, or older cross-tab broadcasts from overwriting newer data while allowing background single-session reads not to reject concurrent list refreshes; unchanged payloads skip IndexedDB `readwrite` transactions. An idle post-Table prefetch warms sessions, open sessions, minimal roster, full players roster and suggestions. `Sessions`, `Add player`, `New session`, `Players` and `PlayerReport` paint cached rows immediately on open (including offline, with local search and explicit no-copy fallbacks when uncached), filter rosters locally per keystroke, and refresh in the background on mount, `pb-sessions`/`pb-roster` and `focus`/`visibilitychange`/`pageshow`/`online`. Player renames patch `roster-minimal`, `players-roster`, `player-report:<id>`, the active Table state and every cached session snapshot immediately across tabs without faking session revisions, while deletions remove cached reports and all entries for a banker clear on sign-out and `401` revocation.
- A draft key is `banker_id / session_id / form / player_id`. Switching sessions shows only that session's drafts. Drafts survive reloads, updates and app kills.
- If operation recovery meets a newer saved draft, both editable versions remain local. Review recovered edit offers Use recovered edit or Keep saved edit. Either choice first flushes pending local writes and compares the saved and recovered fingerprints in one transaction; a concurrent change requires fresh review. Choosing a version never queues a request.
- Needs review enumerates recovered entries and commands independently of their ordinary form keys. Recovery retains the exact request template and current editable values, preserves payment direction, and offers guarded save, resubmit and discard. The editor uses ordinary draft autosave, pending-write tracking, account ownership and fingerprints. A conflict pauses further keystrokes and actions until explicit review, without advancing the observed cursor. Frozen request metadata is checked separately from the editable fingerprint. Legacy fields without an exact request remain visible; an earlier operation is never treated as proof of the missing request.
- A failed local draft write retains the latest value in memory across sheet closure and account changes, shows "Not saved on this device" and offers retry. Application reloads wait until every retained value persists or is explicitly discarded. Unsaved memory cannot survive a browser or device process being killed.
- Submitting moves the draft into the outbox with its `op_id`. The outbox sends in order per session and retries with backoff when online. Entries the server has not acknowledged are excluded from totals and show as "Not saved yet" immediately when offline (or on retries, rejections, uncertainty, and reload) and after a 150 ms grace window online so fast online saves do not flash a transient warning. While a sheet's own form submission is actively in flight, the background "Unconfirmed forms" panel stays hidden until the attempt finishes or fails. A server rejection keeps the item, shows the reason, and offers retry or discard (plus Open sessions when the entry belongs to another or deleted session). The lazy `PhotoCashout` chunk preloads on the first animation frame after Table renders (while no app update is pending).
- `snapshots` holds the last `SessionState` per banker session (`<banker_id>/<session_id>`) and per shared viewer link (`viewer/<token>`, `banker_id: 'viewer'`) in `poker-banker` version 2 so both banker and viewer views open offline read-only and paint immediately on cold launch. Before main JS finishes parsing, a second inline script in `index.html` starts a single `GET /api/auth/me?bootstrap=1&session=<url-or-saved>` (preferring URL `?session=`, then remembered `pb-session-<banker_id>`) or `GET /api/view/<token>` when online; `data.ts` consumes that in-flight response once (discarding results older than 5 seconds so clock calibration stays accurate) and tracks it through `hasInFlightRequests()`. Bootstrap also returns `ask_allowed` (and bounded recent `ask_history` strictly in RAM, never persisted to IndexedDB or `localStorage`) so Ask-enabled bankers keep all five bottom slots from frame 1 and open Ask without loading-row flashes, backed by a per-banker `pb-ask-<banker_id>` `localStorage` hint for returning online and offline launches that `/api/auth/me?bootstrap=1` and `/api/chat/status` authoritatively reconcile. Before first paint, `main.tsx` runs bounded pre-mount IndexedDB hydration (`prepareColdBoot()`) so returning bankers (after confirming no pending or unreadable recovery-code backup) and returning viewers draw their saved table on frame 1 with zero `TableSkeleton` frames while checking the server in parallel. Reconciling a matching banker bootstrap updates in place without resetting open sheets or scroll and skips a duplicate initial session poll; outbox claiming stays paused until bootstrap confirms the session is not `401`. If the server is stalled past 1.5 seconds or unreachable while online, saved numbers carry an explicit not-yet-refreshed notice (`.sync-banner` for bankers, `.viewer-sync-error` and `saved … not yet refreshed` for viewers) that clears once the server confirms. When offline with no local copy of the requested session or any saved session, the workspace shows an explicit No saved copy on this device status with Retry and Open sessions rather than the confirmed empty-history view. A `404` on `/api/view/:token` immediately deletes `viewer/<token>` from IndexedDB and broadcasts revocation across tabs so a disabled or rotated viewer link cannot reopen offline.
- `navigator.storage.persist()` is requested after sign-in.
- Signing out clears that banker's drafts, outbox and snapshots after confirming nothing unsent remains, or after explicit discard of the current work. The sheet tracks changes, and the clearing transaction compares the accepted work again before deleting anything. New work invalidates earlier discard consent. If work arrives while logout is in flight, it remains local and the banker can sign in again to review it. When the server rejects authentication with `401` (at cold start or during a session), the client clears that banker's saved identity, remembered session, display setting, Ask navigation hint and offline snapshots so the table cannot reopen offline, while preserving unsent drafts and outbox entries under that banker's ID for when they sign back in.

## Service worker and updates

The hand-written `public/sw.js` is stamped with a release and complete precache list. Guarded clients track discovery, requests and local work. The worker requires update protocol 1 before replacing a worker with open documents.

- Discovery runs on registration/launch, every 60 seconds while visible, immediately on visible `visibilitychange`, `pageshow`, focus and online, and in the background on cache-first app navigations. Concurrent checks coalesce. Hashed-asset access also asks the worker and page to check (debounced for 2 seconds after a recent check so page-load asset bursts do not flood `/sw.js`), including an old asset served from cache. Hidden/offline pages keep their cached release; checks resume when visible/online. A schedule tick does not share a second elapsed-time throttle, so asynchronous registration cannot skip the first idle check.
- Installation precaches the shell and hashed assets, then waits. Automatic activation/reload requires a visible page, no sheet or child dialog, no visible editable field with input, no auth/recovery/account-change flow, no busy form/account operation, no unsent outbox item in any account, and no API request still fetching or consuming its body. Both activation and reload flush drafts, then repeat the storage, outbox, request and current-hold checks. Failed local writes keep the existing warning/retry state and block reload. A controller change caused by another guarded tab follows these same guards. Immediately before navigation, a document-lifetime latch is set synchronously; later timers and lifecycle events cannot initiate or cancel a second reload, even if the first navigation stalls.
- The existing non-blocking **Update ready** banner remains while held. The app retries safe activation/reload every 3 seconds and at lifecycle/sheet/outbox and request-idle transitions. It applies at the next safe point or healthy online cold launch; it does not close a sheet, discard work or force a deadline. Explicit Reload retains the prior opt-in behavior: persisted drafts can be restored after reload even with a sheet open, but requests, busy work, outbox entries and failed/pending persistence still block activation/reload. A successfully persisted manual request waits for background requests to finish; a quota-rejected click stores no future reload consent. Frozen submitted requests remain durable and replay unchanged after reload.
- Cache pruning runs during installation as well as activation, so superseded waiting releases are collected. It retains active/waiting/installing workers, every recorded live document release, and at most two immutable first-observed cache pins per unknown client. A suspended known client retains its recorded release; one permanently unresponsive legacy client does not retain every subsequent deployment. Once a document identifies an available release cache, its fallback pins are cleared. Correlated release queries match the responding client ID and time out after 1 second. Dead-client records and unrelated superseded caches are collected. Policy metadata is separate IndexedDB `poker-banker-updates` version 1; an origin Web Lock serializes precache, policy recording and pruning across workers. Storage/lock or worker-identity uncertainty fails closed. Only app-prefixed caches are considered.
- Asset pruning removes entries outside the finite retained release inventories from retained caches too. New releases record complete stamped manifests; older caches get one immutable first-observed URL inventory. Complete legacy precaching preserves original/lazy assets. Initial contamination is kept conservatively; later deployments never expand that inventory, and late legacy writes are removed at the next sweep. New workers cache only exact own stamped URLs. Bounds follow the retained release sizes, not a fixed byte quota.
- A release manifest is recorded before any installation fetch and survives deletion of its failed partial cache. Metadata collection follows live document and registered worker references independently of cache existence. Failed installations also run pruning under the same origin lock; cleanup failure is consumed while the original install error remains visible.
- Missing client metadata uses one immutable first-observed URL fallback from that client's pinned caches. It never expands or disables other pruning, and clears when complete metadata appears or the document closes. Newly observed clients receive one additional bounded release query; further arrivals get the fixed fallback without a query loop.
- Hashed assets are served from the active cache, then retained app caches, then the network. Exact precached non-hashed release files (the manifest and app icons) are served cache-first from the active release cache without scanning retained older caches or caching queried variants. An A document held under a B controller can still load an A lazy asset after that URL is deleted from the server. Real chunk/preload failures also request an update. Missing assets stay uncached `404 no-store`, never SPA HTML.
- App navigations are served cache-first from the active release's precached `/index.html` while checking `/sw.js` in the background when online, so a slow or lost connection never holds up opening the app. Cache-busted bootstrap recovery navigations (`__pb_boot`), cache misses and non-app navigations use the network-first 3-second deadline covering headers and body, returning complete network responses unchanged without caching and falling back to the cached shell on failure or timeout. API paths, non-GET/cross-origin requests and private, `no-store` or `Set-Cookie` responses are never cached. The worker never changes authentication cookies.
- Before the main module executes, a small inline bootstrap guard handles an actual initial-module load error, a same-origin emitted-module evaluation error or a chunk-load rejection. Elapsed download time alone is never a failure: a healthy slow or still-pending entry is left alone. It attempts registration/update for at most 1.5 seconds, then makes a cache-busted navigation preserving the route, query and fragment. The retry incident and two-navigation budget travel in the URL, with sessionStorage as a backup, so blocked storage cannot create a reload loop. A persistent failure stops with a plain load-failure message. Once static imports complete and the entry starts, it removes the guard before React can accept input. Bootstrap release replies use protocol 0 and cannot authorize activation. The guard never sends ACTIVATE or changes banker storage.
- IndexedDB remains `poker-banker` version **2**, with the same stores, indexes, draft/outbox shapes and v1-to-v2 migration. No schema migration or API request-shape change is needed. The previous-source compatibility proof boots tracked `dc2082b`, retains its draft and offline outbox, then cold-loads the new client against the current API and checks unchanged body/op_id, one stored operation and idempotent replay. The archived reader also reads new-client draft/outbox records unchanged.

The local browser proof covers idle adoption, typed/offline work, server-deleted lazy modules, one navigation during overlapping lifecycle signals and stalled responses, seven candidate deployments with per-cache keys/body bytes, a failed-install B document held open through seven later releases, and unknown-to-identified pin cleanup in focused worker tests. A genuine entry download held for 18 seconds must finish without recovery navigation; an actual missing entry recovers within the two-navigation budget. A committed Undo response held with no sheet or outbox still blocks activation, then restores the draft and adopts safely when released. Previous-source version-2 storage/API checks cover both reader directions. The shared recipe and its evidence paths are documented in `docs/TESTING.md`.

The pinned legacy baseline is tracked `30209c1`; `dc2082b` has the same legacy updater but is not the same UI build. A deployment cannot add a request guard or new discovery timer to an already-running legacy document. Its ACTIVATE message has no protocol marker and is ignored. A real browser observation installs the waiting worker before a genuine Start timer POST, then receives legacy ACTIVATE messages while that response body is held, with zero fetch events in the same waiting-worker instance. An active-worker fetch provides a positive control. A quiet counter in the waiting worker therefore cannot prove safety. Omitting `clients.claim()` does not help existing controlled windows: the [Service Workers Activate algorithm](https://www.w3.org/TR/service-workers/#activation-algorithm) changes their active worker and notifies controllerchange before the activate event. Activation is deferred while any legacy or never-identified window remains, including a hidden/resumed window, a held request or a typed sheet. A quiet timeout cannot safely lift this gate without cooperation from the already-running old worker/client. The legacy Update ready banner cannot be retrofitted with this explanation: all legacy documents must close or be replaced by navigation to guarded HTML. The recipe proves closure followed by cold adoption, not automatic adoption on legacy foreground return. Durable drafts/outbox replay through the unchanged API. Known protocol-1 windows retain their own guarded reload behavior even while suspended. The 60-second discovery guarantee begins after adoption.

The inline guard protects newly delivered HTML even if its initial entry disappears during deployment skew; it cannot repair an already-delivered pre-guard blank page without a new navigation. Forcing navigation of an unidentified legacy page could destroy input or interrupt a transaction and is deliberately forbidden. Fresh HTML under an older controller may finish startup normally. Physical Home Screen worker lifetime and real iOS suspension remain device acceptance items, separate from the browser-engine proof in `docs/TESTING.md`.

## UI

One workspace, phone and installed-iOS first, readable vertical scrolling, no horizontal tables. The phone continuation uses a unified navigation/action bar and a title switcher.

- `TableNavigation` renders labelled destinations and a separate action in the same grid, fixed at the bottom on phones and in the header on desktop. On either tab, use New session without an open game, Add player without seats, and Buy-in (explicit player choice) otherwise, even after everyone cashes out. Reopen stays in the session menu with a reason. Viewers and account screens get no banker controls.
- The title picker stays available. Only supply `sessions` and `ask` callbacks for real destinations. Their slots sit inside Table and Players, either side of the action. A null action leaves its position empty during loading. Create session is reserved for a visible first-game form, not a default when a session is missing.
- React Activity hides inactive tabs, retaining state while disconnecting effects. Re-entering Players refreshes the roster and any open report. Cross-tab scroll positions belong to the signed-in workspace in memory, while the active table's vertical position and nearest visible row anchor persist in `sessionStorage` (`pb-scroll:<scope>`, cleared on sign-out and `401`) with `history.scrollRestoration = 'manual'` when saved so reloads land back on the scrolled row past WebKit's delayed native scroll restore. Table views subscribe to split client contexts (stable actions, online status, and pending entry-void IDs) and memoize `PlayerCard`, `ActivityRow`, `SessionOverview`, `RemovedPlayers`, `PlayersScreen`, and report subtrees while applying `content-visibility: auto` to Activity rows and subsequent report buckets (keeping the first report bucket eager with `contain: layout style` alongside report session rows so WebKit tab-return scroll stays exact) so saves and balance changes skip redrawing untouched rows. The bar, status and notice supply live border-box sizes to document scroll padding (skipping unchanged root variable writes); the desktop bar never counts against bottom space. The notice timer and one-shot reveal do not restart on resize.
- The session title opens Sessions with current and open sessions pinned before searchable, month-grouped closed history. New session is directly beside the title, in the picker and in the empty table. The picker loads open sessions separately with the optional status filter and follows its cursors, so an old unfinished session is pinned even beyond the first history page. Existing session IDs remain the switch targets; changing sessions preserves each form's own draft.
- The session header presents the game name, date, currency, timer and a plain open/closed state. Long names wrap. Only bankers can open sharing from the header or timing history from elapsed time. These shortcuts open the same sheets as the menu.
- Session priorities distinguish playing chips, payments still to collect and money still to pay. Buy-in and cash-out totals remain available at lower visual weight. A discrepancy is explained as the difference between chips bought and chips returned, without treating payments as profit.
- Player rows use plain states such as Not bought in, Playing and Cashed out, and Paid up instead of Seated or Settled. State-aware buy-in, rebuy, cash-out and settlement actions open reviewable money sheets; none writes immediately. Player details retain cash-out, payment, tips/meals and complete correction history.
- Money entry puts the chosen player as fixed text in the sheet title and has an integrated currency label, exact saved-amount feedback, and visible validation. Buy-ins default unpaid unless the player's last buy-in had a matching payment and they owe nothing, disclosing the remembered method when preselected. A single Unpaid/Cash/Venmo/Zelle control makes the choice visible without a separate Paid switch; payment direction and payment method share the same reusable choice controls. Last buy-in repeats are explicit prefills and never replace an existing draft. Cash-out is not guessed from money in; a banker supplies the actual chips returned (or counts chips locally from a photo in a sheet that keeps the player in the title and shares the same payment choice). Payment balances may be suggested explicitly.
- Sheets share a left-aligned heading, a trailing close control and one scrolling body. A form pins its action above the keyboard. The live status and its recovery buttons stay outside the disabled fieldset and submitting form. When present, they scroll with the fields instead of creating a second scroll area. Submit validation focuses the invalid field and links its error beside it; request errors stay above Save. Asynchronous draft warnings announce politely without moving focus or the caret. Keeping a quota-failed draft may close its sheet only while the unchanged value is retained locally; the warning and reload block remain until persistence or explicit discard. Saved money gets a descriptive toast with eight seconds of available time, paused during touch, hover, focus, open sheets and busy Undo. It offers append-only Undo targeting its exact receipt. Undo preserves recorded timing; when the automatic first buy-in is undone and no effective buy-in remains, the toast names the still-running start and offers Correct times with visible history. Undo requires that receipt to remain the latest session revision, appends the primary entry and any generated payment voids atomically under one lock/revision, and uses the normal idempotency transaction. A newer write disables the old Undo; a conflicting request writes nothing. Undo busy state is independent of sheet busy flags. Visual viewport changes keep the editor and save action above the software keyboard. Draft, submission, cancellation, correction, void, close and sign-out safeguards remain in force.
- Close explains playing-player and pending-entry blockers in place. A discrepancy requires consent to its exact amount and revision. Reopen still requires a reason. Share rotation/disabling and financial corrections retain explicit confirmation.
- Players and player detail retain per-currency closed-session results, outstanding balances, rename/history, all report metrics, groupings and filters. Viewer pages retain live, read-only session data and the last-updated label.
- One type and spacing scale, warm neutral surfaces and a restrained accent apply to access, workspace, roster, reports and sheets, in light and dark. Controls have at least 44 px targets, visible focus and textual state. No gradients, glass, emoji, avatar blobs or pills on every value.

Money input is normalized as a string, never a float. Currency-appropriate symbols, correctly grouped commas, leading decimal amounts and outer whitespace may be accepted; excessive fractional digits and malformed grouping are rejected with actionable text. JPY accepts whole units. Zero is valid only where the ledger permits it. The per-entry and blind limit is PostgreSQL signed bigint's 9223372036854775807 minor units, matching the HTTP validation limit; there is no smaller convenience cap.

## Deployment order

`api/[...route].ts` exports `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` and `HEAD` as Hono's `app.fetch`. These [Vercel Node Web Handlers](https://vercel.com/docs/functions/runtimes/node-js) receive a Web `Request` and return a Web `Response`, so JSON bodies reach Hono without a Node request-stream adapter. `vercel.json` routes `/api/chat/stream` to `api/chat/stream.ts` (`maxDuration: 300`) ahead of `/api/*` (`api/[...route].ts`, `maxDuration: 30`) in `cle1`.

1. Create the Neon project and set `DATABASE_URL` and `DATABASE_URL_UNPOOLED` in Vercel's encrypted project env. Sessions are random tokens checked against the database, so no signing secret exists.
2. Run `pnpm db:migrate` against the unpooled URL. Migrations are forward-only, numbered SQL files, each in a transaction, recorded in `schema_migrations`, and safe to rerun.
3. Deploy the build that needs the new schema. Each migration must also work with the previous release, so a migration lands before its code.
4. To enable Ask for allowlisted bankers on Vercel, set `MROUTER_URL`, encrypted `MROUTER_PASSWORD`, `ASK_ALLOWED_BANKERS`, and optional `ASK_DAILY_CAP` (default `50`). While `MROUTER_URL` or `MROUTER_PASSWORD` is unset, Ask stays hidden and returns `503 not_configured`. See [chat](chat.md) and [security](security.md).

## Payments, timing and reports

Location and game are optional free text with suggestions from the banker's past sessions. The optional big blind uses the session currency.

### Payment method

- Buy-in, rebuy, manual cash-out and photo cash-out sheets share `PaymentChoice` (`Unpaid`, `Cash`, `Venmo`, `Zelle`), while payment and correction sheets share `PaymentMethods` (`Cash`, `Venmo`, `Zelle`). Selecting a method marks the entry paid; selecting `Unpaid` omits the payment. A remembered buy-in method defaults only from that player’s own last paid buy-in while they owe nothing, and another player’s payment never selects this method. When paid, the server writes `buy_in` plus `payment_in` (or `cash_out` plus `payment_out`) with the method.
- Recording a later payment (unpaid to paid) is a `payment_in` or `payment_out` with a required method. An unpaid buy-in has no payment row, so it is never shown as received.
- Changing a method is a correction: void the payment and write a replacement with the new method. The void endpoint accepts `replacement_method` alongside `replacement_amount_minor`. Activity shows both rows.
- The method is a label of how money arrived. Nothing initiates a transfer.

### Session timer

- `started_at` is set by Start timer, or automatically by the first buy-in when unset and that buy-in has a known `occurred_at` (it takes that time). A buy-in with an unknown time leaves an unset timer unset, shown as "Start time unknown" until the banker sets it through Correct times. `ended_at` is set by Close when unset. Reopen does not clear `ended_at`; the banker restarts timing explicitly if play resumes.
- Every timer write checks the proposed bounds against all effective, known-time chip entries under the session row lock in the same transaction. If an automatic start would exclude an earlier cash-out, the entire buy-in is rejected with `409 entries_outside_timing`, including its timer, revision, ledger and history changes; the banker can use Correct times to include the earlier entry, then retry the buy-in. Reopen does not write either timer bound.
- `PATCH /api/sessions/:id/timing {op_id, started_at, ended_at|null}` corrects times and writes a `timing_corrected` event with old and new values. The session menu shows that history.
- The client shows `(ended_at ?? server_now) - started_at`. The server returns `server_now` so device clocks do not matter, and the client advances it locally between polls.

### Per-player playing time

- A player's intervals come from live chip entries ordered by `occurred_at`: a `buy_in` while not playing opens an interval, a `cash_out` closes it. Rebuys while playing do not open a new one. Leaving and re-entering produces two intervals.
- The client stamps `occurred_at` when the banker submits, using a clock checked against the last `server_now`. When the device clock disagrees by more than 2 minutes, or no server time has been seen since the app opened, it sends `null` and the time is unknown. The banker may set or correct it later through a correction.
- Chip entries (`buy_in`, `cash_out`) with a known time must fall inside the session's timer bounds when they exist. Payments and expenses may fall after the game ends, so a late settlement after reopening is allowed.
- A player with any chip entry of unknown time has an unavailable duration, never a guessed one.
- A player's duration is the sum of their intervals. The table's duration is never used for a player.

### Result display

- A per-device toggle with Total, Per hour and BB, stored per banker in `localStorage` and cleared on sign-out and `401` revocation (viewers do not share it). It changes display only.
- Per hour is `result_minor * 3_600_000 / duration_ms`, computed with integers and rounded half-even at display. Without a positive duration it shows "No time recorded".
- Big blinds is `result_minor / big_blind_minor` to two decimals. Without a blind it shows "No big blind set".
- Labels keep net result, gross cash-out and outstanding payments distinct.

### Player reports

`GET /api/players/:id/report?group=overall|location|game|weekday|month&location=&game=&weekday=&month=&from=&to=` returns, per group and per currency, over that banker's closed sessions where the player has entries:

- Profit/loss: sum of results.
- Per hour: total result divided by total valid playing time, over sessions with a valid duration (weighted, not an average of rates).
- Per session: total result divided by session count.
- Duration: total valid playing time.
- Winning sessions: count with result above zero over all sessions, with percentage. Break-even counts in the denominator.
- Tips and meals: sum of `expense` entries, shown with net after tips and meals. Rates use the result before tips and meals, and the report labels this.
- Big blinds per hour: sum over sessions of `result / big_blind` divided by their hours, using only sessions with both a blind and a duration.
- Variation: sample standard deviation of session-level hourly rates in money and in big blinds, labeled "Variation across session rates". Unavailable below two valid sessions.
- Each metric reports how many sessions it used, so missing timing or blinds is visible.

Only one player's results are summed, never the whole table. Weekday and month come from `played_on`. Groupings and filters are exact matches on stored values. Reports live on the player detail screen with a segmented control for the five groupings and a Filter sheet, inside the same workspace.
