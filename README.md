# Justin's poker banker

A phone-first banking PWA for home cash games: reusable players, exact buy-ins/cash-outs and payments, traceable corrections, reports, login-free viewers, durable offline work, a full `poker` CLI, and an approval-gated Ask assistant. It records money; it does not transfer funds.

## Local development

Use Node 22 and the pinned pnpm through Corepack:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm db:local pnpm start:local
```

Open http://127.0.0.1:3000. The helper starts embedded Postgres on loopback port 55432, migrates ignored `.local-db/` and stops its owned processes on exit. `PG_LOCAL_PORT` changes the database port; `PORT` changes the HTTP port. `pnpm db:local` alone keeps the database running until Ctrl-C. Without this helper, `pnpm start:local` requires `DATABASE_URL` and serves `dist/` plus the same Hono app used by Vercel.

## Verify

The mini runner prepares and transfers SHA-verified archives of the pinned previous and legacy clients from this local Git history. Its Git-less mirror receives the release inputs automatically; no extra environment variables are required.

```sh
scripts/mini.sh pnpm typecheck
scripts/mini.sh pnpm build
scripts/mini.sh pnpm test
scripts/mini.sh pnpm e2e
```

The runner checks capacity, syncs source without credentials/local data, installs the lockfile under checksum-verified Node 22 and copies results back. Tests use owned disposable embedded Postgres and Playwright browsers. See [TESTING](docs/TESTING.md) and the [verification skill](.claude/skills/verify-poker-banker/SKILL.md) for scoped commands, evidence and cleanup. Real iOS installation, suspension and keyboard behavior require device acceptance.

## Contracts

- Money is exact bigint minor units in one currency per session. Only cash-out may be zero; zero never generates a payment. Results appear only after cash-out, and cumulative results include closed sessions only.
- The ledger is append-only. Corrections append a void and optional replacement. Undo atomically voids the latest receipt and its generated payment; it preserves recorded timing.
- Each financial operation freezes a UUID `op_id`, path, method and body. Lost replies replay that exact request. Proven rejections release editable work with a fresh ID; uncertain work remains frozen until checked or explicitly discarded with its duplicate-risk warning.
- Drafts, queued writes and confirmed snapshots use IndexedDB. Cross-tab changes require review; failed local saving remains dirty and blocks app reload/clearing. Pending writes never contribute to totals.
- Signed-in requests bind to the displayed banker. Account changes block acceptance and preserve local work. Viewer links expose one session only.
- Session creation sets a fixed 180-day HttpOnly/Secure/SameSite cookie. Other responses never renew or clear it. Logout/recovery revoke server sessions; recovery codes are shown immediately and require acknowledgement.
- Timer bounds apply to known-time chip entries, not late payments or expenses. Unknown times stay unknown. Reports use each player's participation intervals, exact rational inputs and display-only half-even rounding.
- Guarded clients discover updates on launch, foreground/online and visible idle checks. Activation/reload waits for safe input/request/storage/outbox state. Legacy clients without request guards must close or navigate before adoption; they cannot be upgraded safely in place.

- The `poker` CLI (`bin/poker.mjs`, `pnpm poker`) covers every banker operation in direct local Postgres (`--db`) and remote HTTP (`--api-url`) modes, guarded by `pnpm check:coverage`. Ask prepares 1–100 step proposals for explicit one-tap approval and 7-day append-only whole-job Undo, with zero direct assistant writes and zero local browser cache.

[APPROVED-SPEC](docs/APPROVED-SPEC.md) defines the product; [ARCHITECTURE](docs/ARCHITECTURE.md) defines schema, API and safety contracts; [PROPOSALS](docs/proposals.md) defines multi-step approval and append-only Undo; [CHAT](docs/chat.md) and [SECURITY](docs/security.md) cover the Ask assistant, Michael Router integration, and eval harness; [CLI](docs/cli.md) and [CAPABILITIES](docs/capabilities.md) document every command; [UX](docs/UX.md) contains the screen inventory and measured taps; [PERFORMANCE](docs/PERFORMANCE.md) documents the benchmark harness and baselines.

## Migrations and deployment

```sh
pnpm db:migrate
```

Supply `DATABASE_URL_UNPOOLED` in the calling environment, with `DATABASE_URL` as fallback. Each numbered SQL file runs in its own transaction and is recorded in `schema_migrations`; an advisory lock serializes runners. Never amend an applied migration. Deploy compatible schema before code that needs it.

Vercel serves the static build and Web Request handlers at `/api/*` (`maxDuration: 30`) plus dedicated `/api/chat/stream` (`maxDuration: 300`) in `cle1`; production uses the dedicated Neon pooled URL. `APP_ORIGIN` can set the canonical HTTPS origin. To turn Ask on for named bankers, set `MROUTER_URL`, encrypted `MROUTER_PASSWORD`, `ASK_ALLOWED_BANKERS`, and optional `ASK_DAILY_CAP` (default `50`) in Vercel project env; while `MROUTER_URL` or `MROUTER_PASSWORD` is unset, Ask stays hidden and returns `503 not_configured`. Authenticated mutations require equal Origin and JSON content type. For local HTTPS, explicitly supply both `LOCAL_TLS_KEY` and `LOCAL_TLS_CERT`; tests create and remove their own certificates. These commands do not provision, push or deploy anything.
