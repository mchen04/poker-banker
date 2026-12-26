# Security

How Poker Banker protects secrets, per-banker isolation, viewer boundaries, and untrusted text. Authentication, cookie lifetime, CSRF, and offline draft guarantees are detailed in [ARCHITECTURE](ARCHITECTURE.md) and [proposals](proposals.md).

## Secrets

| Secret | Where it lives | Never in |
| --- | --- | --- |
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED` | Vercel encrypted project env; calling shell for migrations | Git, logs, client bundles, error bodies |
| `MROUTER_PASSWORD` (`MROUTER_PASSWORD_FILE` locally) | Vercel encrypted server env; locally an absolute `chmod 600` file | Git, command arguments, logs, database, client bundles, error messages |

- Poker Banker holds no Anthropic, OpenAI, or Morph API key—only the Michael Router password.
- `loadRouterConfig` (`src/server/chat/router.ts`) enforces HTTPS for `MROUTER_URL` (plain HTTP on loopback only), rejects URL credentials/queries/fragments, refuses group/world-readable password files (`chmod 600` required), and fails closed on conflicting canonical/alias env names.
- Outbound router requests use `redirect: "manual"`, never following redirects so `Authorization` cannot leak to another host.
- A `401` from Michael Router trips an in-process circuit breaker for that config hash so a bad password cannot exhaust the router's 8/hour lockout.
- Upstream error bodies are never shown to users, stored in Postgres, or logged; logs keep only the safe failure reason, HTTP status, known router code, and request ID.
- When `MROUTER_URL` or `MROUTER_PASSWORD` is unset, Ask remains hidden (`enabled: false, allowed: false, reason: "not_configured"`) and chat endpoints return `503 not_configured`.

## Account, viewer, and storage boundaries

- **Multi-banker isolation:** `proposals`, `proposal_undo_records`, `chat_turns`, `chat_messages`, and `chat_daily_usage` carry `banker_id` with composite foreign keys. Every authenticated route enforces the `pb_session` cookie, `X-PB-Expected-Banker-ID` binding, same-origin `Origin`, and `application/json` on writes.
- **Open-signup spend guard:** `ASK_ALLOWED_BANKERS` limits Ask to named banker accounts, and `ASK_DAILY_CAP` (default `50`) bounds daily turns per banker in Postgres.
- **Read-only viewers (`/v/:token`):** viewers never mount Ask or banker navigation and receive `401 unauthorized` on all `/api/chat/*` and `/api/ops/*` routes. Live `share_token` values are stripped from assistant reads and proposal previews (`sharing_enabled: boolean` only).
- **Zero local Ask trace:** Ask messages and proposals are never persisted in browser `IndexedDB` or `localStorage`, keeping `poker-banker` IndexedDB v2 unchanged and leaving zero trace after sign-out (chat history is held only transiently in active page memory per banker epoch and cleared on sign-out, `401`, or account change; `localStorage` keeps only a per-banker boolean `pb-ask-<bankerId>` navigation hint that clears with other banker keys on sign-out and `401`, while the server stays the sole authority on Ask access). Chip-stack photo counting stays strictly on-device inside Cash out; no photo bytes ever leave the browser.

## Untrusted text and prompt injection

- **Escaping (`src/server/chat/outside.ts`):** all user-entered free text (`display_name`, session `name`, `location`, `game`, entry `note`, reopen `reason`, proposal `title`, `summary`, `answer`, and suggestion lists) reaches the model wrapped in `<outside>...</outside>` using private-use sentinels with `<` and `>` escaped as `\u003c` / `\u003e`.
- **No external link fetcher:** Poker Banker never fetches URLs from notes or player text, removing URL-based data exfiltration paths.
- **Binding server guard:** prompt rules alone cannot stop every misleading model reply. The binding boundary is server-side: `source: 'assistant'` is blocked from every direct write, every preview figure and poker warning is computed from Postgres, and saving requires a signed-in banker to approve the exact 64-hex SHA-256 fingerprint (with stale-record rejection and 7-day append-only whole-job Undo).
- **CLI transport (`src/cli/transport.ts`):** remote HTTP mode stores session cookies in a mode-`0600` file, sends `X-PB-Expected-Banker-ID` and same-origin headers, and uses `redirect: "manual"`.
