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

Open http://127.0.0.1:3000. `pnpm db:local` starts embedded Postgres on loopback port 55432, migrates ignored `.local-db/`, and stops its owned processes on exit (`PG_LOCAL_PORT` overrides the database port; `PORT` overrides HTTP). Running `pnpm db:local` alone keeps Postgres up until Ctrl-C. Without it, `pnpm start:local` requires `DATABASE_URL` and serves `dist/` alongside the same Hono app used by Vercel.

## Verify

Run the full gate directly when Node 22 and Playwright browsers are installed locally:

```sh
pnpm typecheck
pnpm check:coverage
pnpm docs:generate --check
pnpm build
pnpm test
pnpm e2e
```

To delegate to a remote host instead, prefix each command with `scripts/mini.sh` (for example `scripts/mini.sh pnpm test`). The mini runner checks capacity, transfers SHA-verified archives of the pinned previous and legacy update clients from Git history into its Git-less mirror, installs the frozen lockfile under Node 22, and copies `test-results/` and `evidence/` back. Tests use owned disposable embedded Postgres and Playwright browsers; see [TESTING](docs/TESTING.md) and the [verification skill](.claude/skills/verify-poker-banker/SKILL.md) for scoped commands, evidence, and cleanup. Real iOS installation, suspension, and software-keyboard behavior remain device acceptance checks.

## Core contracts

- **Exact money:** bigint minor units in one currency per session. Only cash-out may be zero; zero never creates a payment. Results appear only after cash-out, and cumulative results include closed sessions only.
- **Append-only ledger:** corrections append a void and optional replacement. Undo atomically voids the latest receipt and its generated payment while preserving recorded timing.
- **Idempotent writes and offline durability:** each mutation freezes a UUID `op_id`, method, path, and body in IndexedDB (`poker-banker`). Lost replies replay that exact request; proven rejections release editable work with a fresh ID; uncertain writes stay frozen until checked or explicitly discarded. Pending writes never enter confirmed totals.
- **Account and viewer isolation:** signed-in requests bind to the displayed banker; account changes block acceptance and preserve local work. Viewer links (`/v/:token`) expose one session read-only with no account or assistant access.
- **Auth and recovery:** session creation sets a fixed 180-day `HttpOnly; Secure; SameSite=Lax` cookie; other responses never renew or clear it. Logout and recovery revoke server sessions; recovery codes are shown once and require explicit acknowledgement.
- **Timing and reports:** timer bounds apply to known-time chip entries, never late payments or expenses; unknown times stay unknown. Reports use per-player participation intervals, exact rational arithmetic, and display-only half-even rounding.
- **Guarded PWA updates:** clients check for updates on launch, foreground/online, and visible idle intervals, waiting for safe input, request, storage, and outbox state before reloading. Legacy unguarded clients must close or navigate before adoption.
- **CLI and Ask assistant:** the `poker` CLI (`bin/poker.mjs`, `pnpm poker`) covers every banker operation in local Postgres (`--db`) and remote HTTP (`--api-url`) modes, enforced by `pnpm check:coverage`. Ask prepares 1–100 step proposals for explicit one-tap approval and 7-day append-only whole-job Undo, with zero direct assistant writes and zero local browser cache.

## Documentation

| Document | Contents |
| --- | --- |
| [APPROVED-SPEC](docs/APPROVED-SPEC.md) | Product requirements, banking rules, payment methods, timing, and player reports |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Data model, ledger semantics, API, concurrency, auth, caches, and PWA update protocol |
| [UX](docs/UX.md) | Design tokens, screen/sheet inventory, journeys, money input grammar, and measured controls |
| [TESTING](docs/TESTING.md) | Test suites, update proofs, style guards, mobile-UX checks, and emulation limits |
| [PERFORMANCE](docs/PERFORMANCE.md) | Speed architecture, local/live benchmark harnesses, and comparison rules |
| [proposals](docs/proposals.md) | Multi-step proposal rehearsal, atomic approval, stale refresh, and 7-day Undo |
| [chat](docs/chat.md) | Ask assistant tools, streaming events, limits, and eval harness |
| [security](docs/security.md) | Secret handling, banker/viewer boundaries, and untrusted-text defenses |
| [cli](docs/cli.md) | Generated `poker` CLI command reference (`pnpm docs:generate`) |
| [capabilities](docs/capabilities.md) | Generated server-to-CLI/op coverage map (`pnpm docs:generate`) |

## Migrations and deployment

```sh
pnpm db:migrate
```

Supply `DATABASE_URL_UNPOOLED` in the calling environment (falling back to `DATABASE_URL`). Each numbered SQL file runs in its own transaction under an advisory lock and is recorded in `schema_migrations`. Never amend an applied migration; deploy backward-compatible schema before code that needs it.

Vercel serves the static SPA and Web Request handlers at `/api/*` (`maxDuration: 30`) plus dedicated `/api/chat/stream` (`maxDuration: 300`) in `cle1`, using the Neon pooled `DATABASE_URL`. `APP_ORIGIN` sets the canonical HTTPS origin when needed. To enable Ask for named bankers, set `MROUTER_URL`, encrypted `MROUTER_PASSWORD`, `ASK_ALLOWED_BANKERS`, and optional `ASK_DAILY_CAP` (default `50`); while `MROUTER_URL` or `MROUTER_PASSWORD` is unset, Ask stays hidden and returns `503 not_configured`. Authenticated mutations require matching `Origin` and `application/json`. For local HTTPS, supply both `LOCAL_TLS_KEY` and `LOCAL_TLS_CERT` (tests create and remove their own certificates). None of these commands provisions, pushes, or deploys infrastructure.
