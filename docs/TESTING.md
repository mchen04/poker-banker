# Verification

## Commands and ownership

Run scoped files while iterating. Run the complete gate once before release:

The mini runner prepares and transfers SHA-verified archives of the pinned previous and legacy clients from this local Git history. Its Git-less mirror receives the release inputs automatically; no extra environment variables are required.

```sh
scripts/mini.sh pnpm typecheck
scripts/mini.sh pnpm build
scripts/mini.sh pnpm test
scripts/mini.sh pnpm e2e
```

The runner checks shared-host capacity, installs the frozen lockfile under Node 22 and copies ignored `test-results/` and `evidence/` back. Vitest reports to `test-results/vitest.json`; Playwright retains its JSON/HTML report, failed traces and screenshots. No test uses a remote database. Keep builds, browser suites, update proofs and benchmarks serial because they share `dist/`.

Database/API tests use real disposable embedded Postgres. Every browser application test owns a fresh database, HTTPS loopback server, cookies and storage. The input-only probe needs no database. All processes start through the owned-process registry; shutdown waits for registered groups, escalates with bounded waits, ends pools before Postgres, and removes only that run's PG/TLS/scratch directories. Browser launches keep Playwright's first-run Linux dependency probes owned while allowing only Playwright's expected non-dynamic `ldd` exit 1 and non-zero `/sbin/ldconfig -p` exits inside the launched browser directory. Pool error listeners consume idle-connection errors without leaking connection strings. Cleanup failures remain nonzero; evidence survives.

Four projects use Playwright-owned browsers: `iphone-webkit`, `iphone-standalone`, `desktop-webkit` and `desktop-chromium`, with one worker and retries zero. Standalone emulates iPhone 15 touch/display-mode and `navigator.standalone`. Test contexts trust only their generated loopback certificate; Chromium's owned process also needs its local certificate-error flag for service workers. No system trust store or user browser is changed.

The disposable server strips non-cache headers from `304`, including banker identity, to reproduce Vercel. Ordinary `200` retains identity. This wrapper is absent from the function and disabled in an ordinary local launch unless `PB_TEST_EDGE_HEADERS=1` is explicit. The real Vercel entry is imported by its HTTP regression test to verify Web Request JSON bodies reach Hono.

## Coverage and browser input

The permanent suites cover exact money and rational reports; append-only corrections/Undo; zero cash-outs; partial/late settlements; timers and unknown times; closed/reopened cumulative results; account/viewer isolation; idempotency/concurrency; request ownership and stripped `304`; persistent drafts, cross-tab conflicts and frozen-request recovery; quota failures, atomic sign-out consent, offline replay and recovery-code backup.

All typed fields use `e2e/input.ts`: select/delete/type through physical keyboard events, with native retention checked immediately. Date/datetime entry uses explicit `en-US` segments; unsupported locales fail. WebKit bulk fill previously reported success with an empty React input, so retries or longer timeouts are not substitutes for this input path.

Fault-injection tests block workers only when direct network observation is required. They hold genuine responses after database commit, then verify ownership, retained uncertainty and exactly-once replay. Offline/update proofs retain workers. API fixture setup is identified separately from UI actions; saved-state checks use read-only public endpoints.

## Update proof

Follow [offline and app updates](../.claude/skills/verify-poker-banker/features/offline-and-app-updates.md) for pinned tracked-source archives and launch variables. `drive updates` and the browser suite share `scripts/verify-update-journey.ts` and `scripts/verify-update-review.ts`. Run it last, then clean up; it changes the shared static build.

Real builds, HTTPS, workers, Cache Storage, UI writes and Postgres prove:

- Idle A discovers/adopts B automatically; an editing sheet, offline outbox, active request or held committed Undo blocks unsafe reload. Drafts and authentication survive; replay writes once.
- Previous `dc2082b` v2 drafts/outbox replay unchanged against the current API, and the actual archived reader accepts current records.
- Overlapping lifecycle signals during a stalled HTML response initiate one navigation and open immediately from the active release's cached shell; bootstrap recovery (`__pb_boot`) retains the 3-second header/body network deadline with cached-shell fallback, and precached icons and manifest succeed offline.
- Server-deleted lazy modules remain reachable from retained release caches. Normal app builds have one static entry; proof-only modules are emitted by the same build/precache path.
- Real HTML/bundle skew recovers before the entry executes, with at most two recovery navigations. A healthy real module held 18 seconds completes without a timeout reload.
- Seven deployments, including a failed B installation whose document stays open, retain complete manifests and finite per-cache URL/body-byte inventories. Unknown-client fallback pins clear after identification. Original live assets/drafts remain; closing documents collects unreferenced metadata/assets.
- Exact legacy `30209c1` cannot acquire request guards retroactively. Its waiting worker receives ACTIVATE but no old-controller fetch events during a held POST, so quiet time cannot establish safety. Activation remains deferred until legacy documents close or navigate; cold adoption preserves drafts and queued bodies. This is deliberately not a claim of hot adoption after legacy resume.

The owned TLS proof forwarder delays genuine upstream responses or modules; it does not manufacture response bodies. Normal builds reject the diagnostic observer. Cache byte counts are decoded response sizes, not physical disk allocation. Named opt-in review cases are documented in the feature file; never run them alongside the shared full update journey.

## Shared style checks

`pnpm test tests/style-tokens.test.ts` compares the client style inventory with `tests/style-exceptions.txt`. Each line pins the existing raw values for a rule in its own media context or an inline style in its file. A duplicate, a replacement value or moving a literal to another selector fails even if the overall count is unchanged. Run `pnpm exec tsx scripts/style-inventory.ts` to inspect the current list. When migrating a component, remove just its retired declarations or lines. Do not refresh the list to bless new values. Keep shared roles in `src/client/tokens.css`.

The guard inspects CSS, JSX styles, DOM style writes and icon presentation, including the search and select SVGs. Keep chip-family data, paths, view boxes and runtime measurements separate. It checks literals, not arbitrary JavaScript evaluation or rendered geometry. Use `pnpm e2e e2e/startup-colors.spec.ts` for the inline canvas, both theme colours, app canvas and installed manifest fallback. Run the mobile and screen-tour recipes below for rendered sizes, contrast and reduced motion.

`pnpm e2e e2e/reading.spec.ts` mounts the opt-in reading components in an isolated page with the production CSS and PB icon. The example is not an application route or a saved game. The checks resize the same page, including a text-size change without a width change, and capture both themes, signed limits, action alignment and focus. The keyboard check activates the name and both actions independently, then types a search and tabs to the amount. These checks do not replace a screen journey and a stored-result check when a screen adopts the components.

`pnpm e2e e2e/sheets.spec.ts` exercises the settings and money sheets with a 380px visual viewport, including invalid input, keyboard traversal, safe areas, failed local draft storage and recovery. `pnpm e2e e2e/session-form.spec.ts` verifies the reusable `SessionFormBody` in both sheet and isolated inline mounts: creation with and without a roster, `Show all`/`Select all`/`Clear`, same-name ID suffixes, NFKC duplicate review with `Add as a different person`, partial seating retry without a second session, frozen create reconciliation with queued players, setup draft restoration, currency precision, immutable currency and closed settings. For scroll restoration, run `e2e/notice-scroll.spec.ts` and the photo cash-out cases for immediate correction, rapid reopen, delayed keyboard shift and sheet-to-sheet return together. Check that a subsequent scroll to Activity wins over any pending sheet restoration.

## UX and evidence

`pnpm e2e e2e/session-overview.spec.ts` exercises the saved balances, partial payment, chip difference, re-entry, manual start, timing history and direct sharing review. A separate logged-out viewer checks the closed table without header buttons. `e2e/unknown-start.spec.ts` covers an offline first buy-in without a trustworthy time. `e2e/table-experience.spec.ts` keeps the menu path, compact row counts and the retained timer after Undo. `e2e/close-and-timing.spec.ts` exercises the flattened menu, ready row, two-action balanced close with and without debt, both signs of mismatch, revision-change acceptance revocation, pending and named blockers, partial-payment settlement rows, client and server invalid timing bounds, timing history, closed-session timing lock, reasoned reopen and single recount on reclose.

`pnpm e2e e2e/navigation.spec.ts e2e/shell.spec.ts e2e/sessions.spec.ts` checks the isolated bar with neither, either and both optional callbacks, including the wordmark gap at 768px and 200% text, then real games, explicit player choice, tab positions, search and report retention, and the reusable Sessions destination (two-tap switching from Table and Players, same-day names, paging, open games outside page one, deletion/restore, zero matches with Clear search, offline choices, failure with Retry and rapid out-of-order search reads). The isolated bar is not an app route or an assistant. The real end-of-list checks use the bottom edge of the table (before the first entry, while empty Activity is hidden), Activity and the account row, including an enlarged notice, overridden safe areas and a 380px visual viewport. `pnpm e2e e2e/activity-history.spec.ts` checks long newest-first histories, hidden empty Activity beside recovery controls, latest Undo restore, payment direction styling, preserved correction timing, flattened player detail and keyboard-height edit sheets, focus retention on delete, closed/viewer restrictions and narrow 200% zoom fit.

`pnpm e2e e2e/players.spec.ts` exercises the flat Players roster, confirmed empty state vs zero-match `Clear search`, load/search failure with `Retry`, immediate local filtering and aborted stale search replies, same-name ID disambiguation, neutral multi-currency finalized net separate from both debt directions (`Owes bank` and `Bank owes`), `Rename player` inline validation and focus recovery at 380px keyboard height, the account row and deleted-player paging.

`pnpm e2e e2e/work-status.spec.ts` checks the shared status pattern: offline snapshot versus explicit No saved copy on this device (distinct from No active sessions, with Retry and Open sessions), zero idle status gap, other-session rejections reaching Sessions directly alongside Retry and Discard, storage failure errors kept beside Retry saving draft inside sheets and on the workspace, and press stability so arriving offline, storage-failure and delayed save notices do not shift a held button.

The [verification skill](../.claude/skills/verify-poker-banker/SKILL.md) owns launch, doctor, ledger/feature driving, evidence and cleanup. Its feature map supplies current selectors and reusable layout captures. Require saved-state proof alongside a Saved toast. Keep passwords, cookies and recovery codes out of artifacts: the mobile recipe masks every recovery-code element in its captures, records only counts, and refuses to capture that screen unmasked.

Layout captures check light/dark phone at 393×659 and 393×852, desktop 1440×1000, at least four/six complete player rows, long names and maximum money, debt contrast, all money sheets and invalid fields, session picker/settings, and live/revoked viewers. Keyboard emulation uses a 380px visual viewport. The ready card restores two-control close; the centre action keeps its New session, Add player or Buy-in meaning on either tab. Undo has eight unpaused seconds and retains recorded timer history. Reports keep hand-computed values and grouped variation formatting.

The [mobile-UX recipe](../.claude/skills/verify-poker-banker/scripts/mobile.ts) walks the route and state inventory at 393×852 and 320×568 in light and dark. It records 44px targets, horizontal overflow, text and non-text contrast from rendered colours, input font size, focused-field and pinned-primary visibility with a 380px visual viewport, primary-action reach, safe-area clearance with the tokens overridden to 59px/34px, 200% text and WCAG 1.4.12 spacing, tabular money, reduced-motion durations, a back or close control on every non-root view and the offline line. It writes `mobile-ux.json` and one screenshot per state, viewport and scheme, and fails on a violation. The screen tour adds the layout contract: no word-level text overlap between painted runs (each clipped to its scroll area and the viewport), no word broken mid-word, no wrapped button label, and no money clipped by its box, at phone, mid and narrow in light and dark. It also captures one 1440 desktop state and one 393 state with the notch and home-indicator insets applied. It runs 108 states and fails on any issue. The mobile-UX recipe additionally switches colour scheme on a live table and re-measures button contrast, checks that no content starts inside the top safe-area inset (applying the 59px/34px override itself), and fails on any clipped `code` or `pre` element. It settles every viewport change by nudging the height until `innerHeight` and `visualViewport.height` agree, because WebKit emulation can leave a fixed bar at the previous height after a single post-load resize (a control page with no app code reproduces it); it measures the bar on the captured frame and again after a second. On every state with a visible toast it fails when the strip is not flush above the bar or does not span the viewport, and its `toast-dock` scenario fails when the just-changed row is not fully visible after a save, when the last row's money or buttons do not clear the chrome at max scroll, or when `scrollY` changes during the two seconds after the one permitted adjustment. `e2e/player-rows.spec.ts` asserts the same scroll stability in the browser suite. The recipe uses the real UI only.

Basic accessibility checks require named buttons, visible text of at least 11px, 44px control targets and no horizontal overflow at 375px. They do not replace a full accessibility audit.

## Limits

Browser emulation proves engine, viewport and controlled application behavior. It does not prove real Home Screen installation, iOS suspension/termination or worker lifetime, OS storage eviction, actual software-keyboard panning, physical home-indicator clearance or public HTTPS trust. Automated contrast samples rendered solid colours; gradients, images and pseudo-elements are not sampled, and safe-area/keyboard checks use overridden tokens and a visual viewport rather than a device. Those remain real-device acceptance items. Local benchmarks also do not establish deployed latency; see [PERFORMANCE](PERFORMANCE.md).

The earlier clean-copy `vercel build --prod` proof used only supplied project-link metadata, no downloaded/read environment files, and resides in `evidence/vercel/r5-final/`. Re-run it explicitly when deployment configuration changes; it is not part of local browser acceptance.
