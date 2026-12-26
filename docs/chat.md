# The assistant (`Ask`)

Signed-in allowlisted bankers can use **Ask** in the app (`/ask`) or `poker ask send` to inspect games, players, balances, entries, and Cash Game Reports, and prepare multi-step changes for one-tap approval. Read-only viewers (`/v/:token`) never see Ask. Poker Banker records poker amounts only; cash, Venmo, and Zelle remain payment labels and never transfer funds.

Every turn routes through Michael Router using `model: "automatic"` (Claude Opus 5.6 primary with Kimi K3.1 Pro backup). The assistant cannot save anything directly.

## Configuration and access

| Variable | Compatibility alias | Purpose |
| --- | --- | --- |
| `MROUTER_URL` | `MICHAEL_ROUTER_URL` | HTTPS Michael Router address (`http` allowed on loopback only) |
| `MROUTER_PASSWORD` | `MICHAEL_ROUTER_PASSWORD` | Router bearer password in server environment |
| `MROUTER_PASSWORD_FILE` | `MICHAEL_ROUTER_PASSWORD_FILE` | Local absolute path to a `chmod 600` password file |
| `ASK_ALLOWED_BANKERS` | none | Comma-separated banker usernames permitted to use Ask |
| `ASK_DAILY_CAP` | none | Per-banker daily turn limit (`1`–`10000`, default `50`) |

There is no `ASK_ENABLED` switch: Ask is on by default whenever `MROUTER_URL` and a valid router password are configured, and restricted to usernames listed in `ASK_ALLOWED_BANKERS`. When `MROUTER_URL` or `MROUTER_PASSWORD` is unset (or invalid), `GET /api/chat/status` returns `enabled: false, allowed: false, reason: "not_configured"`, Ask stays hidden in navigation, and `/api/chat/*` returns `503 not_configured` with zero upstream calls.

## Three tools and zero direct writes

The assistant engine (`src/server/chat/engine.ts`, `commands.ts`, `outside.ts`, `service.ts`) invokes `src/server/ops/` in-process with `source: 'assistant'`—never a shell. `runOp` refuses every domain write and `proposals.approve` / `cancel` / `undo` from `source: 'assistant'`.

| Tool | Purpose |
| --- | --- |
| `help` | Arguments, types, descriptions, and an example for one command or a whole group |
| `read` | Up to 8 read-only look-ups (max 4 concurrent, `REPEATABLE READ READ ONLY`, 100-row keyset paging, 240,000-character per-turn cap) |
| `propose` | Rehearses 1–100 ordered mutations in a rolled-back savepoint and saves one waiting [proposal](proposals.md) with server-computed preview, warnings, and 64-hex SHA-256 fingerprint |

- **Answer beside review:** when a message asks a question and requests changes, `propose.answer` holds the pre-change answer and renders above the review labeled *Assistant's answer, not part of the changes* across reloads, Approve, Cancel, and Undo.
- **Limits and durability:** 12 tool rounds, 3 self-correction rounds, and a 240-second turn budget (45 seconds reserved for wrap-up with `tool_choice: "none"` and Continue) served through dedicated Vercel function `api/chat/stream.ts` (`maxDuration: 300`).
- **Stop and history:** `POST /api/chat/stop` records a per-banker `chat-stop:<turn_id>` marker polled every 350 ms. Recent chat sends the last 10 messages whole plus 4 older user prompts trimmed to 160 characters with links and numbers stripped (no model call for compaction).
- **Whole-job approval and Undo:** approving, cancelling, and 7-day append-only whole-job Undo (`proposals.undo`) require no model call and keep working even when Michael Router is down.

## Streaming events (`/api/chat/stream`)

| Event | Contents |
| --- | --- |
| `start` | `turn_id`, `user_message_id`, `message_id`, `replayed` |
| `delta` | `step`, text chunk (with `**` bold markers stripped), `model` |
| `status` | Live progress label (such as checking games or preparing changes) |
| `proposal` | Waiting proposal `id`, `title`, `fingerprint`, and optional `answer` |
| `error` | Sanitized `code`, `message`, `retry_after`, and `partial` reply |
| `done` | Final persisted `reply`, `model`, `requested_model`, `meta`, and saved messages |

Reusing a finished `turn_id` replays its saved turn without billing another model call. One running turn per banker is enforced in Postgres (`chat_turns`).

## Verification and evals

`scripts/assistant-jobs.ts` defines all 12 multi-step poker jobs (start Friday night; rebuy, edit & pizza; zero bust, re-entry & partial pay; settle all & close balanced; close with chip shortfall; reopen, fix & re-close; ask + act together; duplicate player name; remove, delete & whole append-only Undo; changed underneath; hostile text; lost signal + viewer wall). Every job asserts directly against Postgres minor units, balances, session statuses, events, and reports—never model prose—and confirms zero writes before approval.

- **On every PR ($0, <2 s):** `pnpm vitest run tests/integration/assistant-jobs.test.ts` replays compact recorded model fixtures (`tests/fixtures/assistant-jobs.json`, using plain `{{...}}` placeholders and `{{page:N}}` page tokens so secret scanners never false-alarm) against real disposable embedded Postgres.
- **Against real models before changing assistant behavior:**
  ```sh
  node --import tsx scripts/eval-chat.ts --set jobs --repeat 3 --max-usd 10 --usd-per-mtok 4,0.2,20 --url https://router.example
  ```
  `eval-chat.ts` prices tokens locally from `--usd-per-mtok` (`<input>,<cached>,<output>`) and fails closed if `--max-usd` is set without pricing. Pass `--model kimi-k3.1-pro --usd-per-mtok 0,0,0` to smoke-check the Kimi backup model.
