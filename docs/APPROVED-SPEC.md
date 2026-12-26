# Product specification

A phone-first poker banking PWA with saved accounts, reusable players, separate game sessions, player analytics, login-free read-only viewers, a full CLI, and an approval-gated assistant. The banker records money received and paid; the app never transfers funds.

## Accounts, players, and history

- **Simple roles:** bankers sign up with a username and password to manage games, a reusable player roster, and history. Anyone can create a banker account; read-only viewers open shared session links without signing in.
- **Account protection and isolation:** store passwords securely, throttle sign-in attempts, support one-time recovery codes without email, and isolate every record per banker. Viewing a shared session never exposes other sessions or account history.
- **Reusable player roster:** saved players have stable IDs rather than name-only identity. Adding a player to a session offers searching existing names first (to discourage accidental duplicates) or creating a new player in the same compact flow. Renaming a player preserves all history.
- **Running totals:** show each player's past sessions and running profit/loss within the banker's records. Sum finalized (closed) sessions only, keep currencies separate, and show unpaid obligations separately from profit/loss.

## Compact workspace and navigation

- **Consistent single workspace:** keep frequent controls within phone thumb reach at the bottom bar, with a searchable Sessions view labeled by date and name supporting multiple games on the same day. Switching sessions never loses drafts or mixes transactions.
- **Shared game view:** display compact game settings, shared totals, the player ledger, and newest-first activity. Viewers read the same buy-ins, rebuys, cash-outs, payment states, timer, and results without any editing controls.
- **Real flow order:** choose or create a session, seat existing or new players, record money, confirm saved entries, cash out, settle payments, and close. Use readable vertical scrolling—never horizontal tables or tiny text.

## Visual design and iOS PWA

- Use consistent typography, spacing, warm neutral surfaces, and restrained semantic color in both light and dark themes. Status and money direction must always be readable without color alone.
- Support desktop browsers, iPhone Safari, and installed iOS PWA standalone mode. Live records update across viewers, and application updates preserve authentication, drafts, active sessions, and saved data across backgrounding and relaunch.

## Banking rules

- **Exact accounting:** track money in exact bigint minor units with one currency per session, duplicate prevention, and append-only traceable corrections. Never infer live winnings from buy-ins alone.
- **Play, cash-out, and close:** support early cash-out, zero cash-out (when a player busts out with no chips left; never creates a payment), and re-entry. Final results equal confirmed cash-outs minus confirmed buy-ins. Close as balanced only when every seated player with entries has cashed out and chip totals match; otherwise require explicit consent to the exact discrepancy. Reopening a game requires a reason and updates cumulative results on re-close without double-counting.

## Payment methods, timer, and result display

- **Payment methods:** marking a buy-in, rebuy, cash-out, or settlement paid includes a compact payment-method choice (`Cash`, `Venmo`, or `Zelle`). Persist and show the chosen method on the payment entry, and preserve changes in correction history. An unpaid buy-in has no payment entry and is never conflated with received cash.
- **Session timer:** persist session start and end times across refreshes, suspension, reconnection, and device changes. Closing stops elapsed time. Bankers can correct recorded timing with a visible history rather than silently resetting it.
- **Result display toggles:** let the banker toggle between total money, money per hour, and big-blind equivalent without changing underlying ledger amounts. Keep net profit/loss distinct from gross cash-out and outstanding payments. Require valid elapsed duration for hourly rates and a positive session big blind for big-blind results; show unavailable states explicitly rather than zero or guessed figures.

## Player reports

Provide a per-player Cash Game Report across the banker's finalized (closed) sessions with five groupings (**Overall**, **Location**, **Game**, **Weekday**, **Month**) and filters (**Location**, **Game**, **Weekday**, **Month**, **From date**, **To date**), keeping currencies separate and never summing all table players into a table-wide profit figure:

- **Profit/loss:** exact sum of finalized results in the group and currency.
- **Money per hour:** total net result divided by total valid playing time (duration-weighted, not an unweighted average of session rates).
- **Average per session:** total net result divided by session count.
- **Playing duration:** sum of each player's tracked participation intervals (handling late arrival, early cash-out, and re-entry); never silently substitute total table duration.
- **Winning sessions:** count and percentage of strictly positive net finalized sessions over all finalized sessions (breakeven counts in the denominator).
- **Tips and meals:** optional expenses tracked separately from chip cash-outs and bank reconciliation, shown alongside net after expenses while rates use pre-expense chip results.
- **Big blinds per hour:** sum over valid sessions of `result / session_big_blind` divided by total valid hours, using each session's own recorded blind size.
- **Hourly variation (`$/hour` and `BB/hour`):** sample standard deviation across valid finalized session-level hourly rates, clearly labeled as descriptive variation across session rates and shown as unavailable for fewer than two valid sessions.

This specification covers cash games only; tournament management is out of scope.

## Quality and verification scope

Verification covers authentication, account and viewer isolation, reusable players, session switching, exact arithmetic and reports, payment-method persistence and corrections, timer resume/bounds/finalization, all display modes and unavailable denominators, concurrent writes and idempotency, offline durability, recovery, forward-only migrations, installed-PWA updates, and repeatable performance benchmarks.
