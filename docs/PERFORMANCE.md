# Performance

## Architecture

Poker Banker optimizes cold launch, interactive updates, long tables, and player reports without altering ledger, auth, or IndexedDB v2 durability guarantees:

- **Snapshot-first cold launch:** an inline script in `index.html` starts a single `GET /api/auth/me?bootstrap=1&session=<url-or-saved>` (or `GET /api/view/<token>`) before main JS finishes parsing. `prepareColdBoot()` in `src/client/main.tsx` hydrates IndexedDB snapshots before first paint so returning bankers and viewers draw their saved table on frame 1 with zero `TableSkeleton` frames. `public/sw.js` serves the precached app shell, manifest, and icons cache-first with a background `/sw.js` update check and 2-second `ASSET_ACCESSED` debounce.
- **Read cache and in-memory mirrors:** read-only banker views (`sessions`, `open-sessions`, `roster-minimal`, `players-roster`, `player-report:<id>`, `suggestions`) live in a separate IndexedDB database `poker-banker-cache` v1 warmed via post-Table idle prefetch, with monotonic watermarks, unchanged-payload write skipping, immediate cross-tab rename patching, and paused Table polling while on other tabs. An active-banker in-memory mirror of `poker-banker` (`drafts`, `outbox`, `snapshots`) lets sheets and cached sessions open usable on frame 0 without extra IndexedDB reads, coalesces rapid draft writes, skips redundant same-revision snapshot writes on warm reload, and preloads the lazy `PhotoCashout` chunk on the first frame after Table renders. `AskScreen` is bundled statically without a Suspense fallback, and `/api/auth/me?bootstrap=1` returns `ask_allowed` plus bounded RAM-only recent chat history alongside a per-banker `pb-ask-<bankerId>` `localStorage` hint (wiped on sign-out and `401`) so Ask-enabled bankers see all five bottom tabs from frame 1 online or offline and open Ask on first tap with zero loading-row frames.
- **Long-table and report rendering:** split client contexts (`ClientActionsContext`, `ClientOnlineContext`, `ClientPendingVoidsContext`) and memoized `PlayerCard`, `ActivityRow`, `SessionOverview`, `RemovedPlayers`, `PlayersScreen`, and `PlayerReport` subtrees prevent saves from redrawing untouched rows. `entryMarks` is `WeakMap`-cached, `Intl.NumberFormat` (up to 64 currency/locale entries) and `Intl.DateTimeFormat` instances are cached/hoisted, `FitText` resolves `metric-value` capacity statically without DOM layout reads, and report math uses exact BigInt pair reduction and Sakamoto weekday calculation. CSS applies `content-visibility: auto` to Activity rows (`.entry-list > li`) and subsequent report buckets (`.report-bucket ~ .report-bucket`) while keeping the first bucket eager with `contain: layout style`, paired with `sessionStorage` reload scroll persistence (`pb-scroll:<scope>`).
- **Database indexing and SQL aggregation:** `migrations/0003_perf_indexes.sql` adds `ledger_entries_banker_player(banker_id, player_id, session_id)`. `playerRosterSummaries` in `src/server/store.ts` aggregates per-player/currency closed results and obligations directly in Postgres using selective `flagged`, `special_chip`, and `ancestry_min` CTEs, a single-pass `per_seat` `HashAggregate` with native `bigint` sums, and a `tied_winner` tie-breaker—eliminating full ledger row transfer and temporary-block spills. Application-level HTTP compression stays absent because Vercel CDN already negotiates Brotli/gzip automatically.

## Local benchmark harness

Run heavy benchmarks serially against production builds, owned disposable embedded Postgres, and Playwright engines. Never benchmark a real account. Each run cleans only its owned processes, database, and TLS scratch; evidence stays under ignored `evidence/bench/`.

```sh
pnpm bench --journeys --workload long --runs 5 --samples 1 --memory-cycles 0 --output evidence/bench/current-long
pnpm exec tsx scripts/bench/players-profile.ts --samples 5 --output evidence/bench/players-profile
```

Prefix commands with `scripts/mini.sh` when delegating to a remote host. Use fresh output directories for every run.

| Workload | Primary closed sessions | Open players / ledger rows | Reusable players | Overall database |
| --- | ---: | ---: | ---: | --- |
| `small` | 10 | 6 / 20 | 6 | One banker, 11 sessions |
| `large` | 300 | 9 / 60 | 40 | 22 bankers, 320 players, 1,602 sessions, 63,402 ledger rows |
| `long` | 1,000 | 25 / 400 | 40 | Same database scale as `large`; different primary banker |

- `--metrics` narrows the journey/API runner; `--memory-cycles 50 --metrics memory.cycles` runs the supplementary unshaped Chromium heap/DOM resource diagnostic separately from shaped WebKit timings.
- `players-profile.ts` measures 30/100/300-session SQL rows, Postgres wire framing bytes, driver/JS residual time, and `EXPLAIN (ANALYZE, BUFFERS)` plans.
- The local shaping proxy requests identity upstream and negotiates Brotli (quality 4) or gzip (level 6) before applying its byte budget (60 ms latency, 2 Mbps down, 512 Kbps up) alongside a 25 ms runnable / 75 ms stopped CPU budget on owned WebKit standalone processes. These synthetic conditions do not represent physical iPhone hardware or deployed edge/database latency.
- **Paired A/B comparison rule:** use `pnpm exec tsx scripts/bench-compare.ts ID BEFORE_DIR AFTER_DIR METRICS --journeys --workload long --samples 2 --output evidence/bench/compare-ID` for five interleaved A/B then B/A legs with identical harness, lockfile, release stamp, and seed. A target must win all 5 pairs and exceed both sides' MAD; guard median increases must not exceed the larger MAD; any error or financial mismatch vetoes the result. Never claim p95 from fewer than 20 observations or combine percentages across separate campaigns.

See [performance verification](../.claude/skills/verify-poker-banker/features/performance.md) for full dataset details, baseline commands, and matched A/B replay instructions.

## Live measurement commands

Live mode requires an explicitly authorized HTTPS `PB_BASE_URL`. It creates a uniquely named synthetic banker through public APIs only, never touches existing accounts, and never deletes remote data. Default seed: 300 closed sessions, 40 players, and one 9-player/60-entry open session.

```sh
pnpm bench:live --seed-only --state .cache/players-live-seed.json --base "$PB_BASELINE_URL" --label players-seed
pnpm bench:live --reuse .cache/players-live-seed.json --base "$PB_CANDIDATE_URL" --metrics api.players --label players-candidate --runs 5 --samples 3
pnpm bench:live:compare --baseline-url "$PB_BASELINE_URL" --candidate-url "$PB_CANDIDATE_URL" --reuse .cache/players-live-seed.json --metrics api.players --samples 3 --order alternating --output evidence/bench/live/players-ab
```

- Reuse state lives in a new mode-`0600` regular file under `.cache/` (never in `evidence/`); symlinks, redirects, mismatched bankers, and wrong databases are rejected. Reuse reads never seed or mutate.
- Optional `PB_VERCEL_BYPASS` is sent only to the selected origin as `x-vercel-protection-bypass` (only its presence is logged). Protected WebKit browser routes add proxy overhead and must not be compared with unprotected browser baselines; API comparisons bypass that route. Cookies, passwords, viewer tokens, error bodies, and bypass values never enter diagnostics.

## Verified live roster benchmark

The earlier deployed California-to-`cle1` paired comparison (`api.players`, 5 interleaved pairs × 3 reads per leg = 30 observations, shared reused seed, identical response body hashes, zero errors) established the SQL aggregation gain over transferring full ledger history:

| Roster comparison (`api.players`, deployed) | Before ms | After ms | Result |
| --- | ---: | ---: | --- |
| Median of pair medians | 447.38 | 139.76 | -68.8% |
| Pair-median range | 405.61–507.89 | 135.59–158.41 | 5/5 pairs improved |
| MAD | 41.78 | 4.18 | 307.62 ms gap exceeds both |

Fresh matched comparisons against the current build should be captured whenever evaluating end-to-end before/after changes across the full app.
