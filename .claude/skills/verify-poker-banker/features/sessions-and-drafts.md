# Sessions, picker and drafts

Each game has its own settings and drafts. A banker can create multiple games on one day, switch through searchable, month-grouped history, reuse players and reopen exactly the unfinished amount for the selected session.

## Sub-features

- `sessions-welcome-create` creates in one activation through the confirmed-empty Table's inline `Start a game` form (`SessionFormBody` in `src/client/views/SessionForm.tsx`) with center `Create session`, while `New session` on other tabs or after deletions opens the form without submitting a hidden draft; `New session` / `Session settings` sheets reuse the same form body, roster and recovery logic.
- `sessions-header-create` creates through the visible header + New; `sessions-picker-create` creates through Switch session → New session (on Sessions).
- `sessions-settings` saves location, game and big blind with past-value suggestions, keeps currency immutable after creation, validates currency precision and guards closed sessions.
- `sessions-setup-roster` selects optional saved players (`Select all`/`Clear`, `Show all` past 12, same-name ID suffixes), adds new names with NFKC duplicate review (`Add as a different person`), retries remaining seats with the same per-seat `op_id` without creating a second session, opens partially seated, seats queued players after frozen create reconciliation and records zero money or timer start on creation (`e2e/session-form.spec.ts`).
- `sessions-picker-history` switches through searchable month history and player history.
- `sessions-pagination` loads another history page when more than 30 sessions exist.
- `sessions-reuse-player` searches before adding, warns on exact matches and allows explicitly different people.
- `sessions-draft-scope` restores separate drafts after reload; Cancel can keep or discard one.

## How to get to it (user POV)

- On a confirmed empty account, type the session details right on Table under `Start a game` and choose the center `Create session` button; when sessions (or deleted sessions) exist, choose the footer `New session` or the visible `+ New` button (accessible name `New session`) next to the current title.
- Choose `Switch session` on Table or the direct `Sessions` link on Players, then search Sessions and choose a dated game; use `Clear search` on zero matches, `Retry` on load failure and `Load more sessions` for older games. Back returns to Table or Players.
- Choose `Session menu` → `Session settings` to edit settings.
- On an empty open table choose `Add` beside a saved name, or choose `Add player` for the full search. Check that suggestions skip removed and ambiguous names and never exceed four. Confirm the saved ID, empty entries and unchanged timer through `checkState()`.
- In search, `Clear search` recovers from no matches. Select a named player or choose `Add 'Name' as new`. An exact match requires `This is a different person` before creating another. Seated and removed matches cannot be added. `e2e/seats.spec.ts` covers these states and the explicit buy-in choice.
- Open a player through `Players` and choose one of their Past sessions.
- In a money sheet, choose `Cancel`, then `Keep draft and close`, `Discard draft` or `Keep editing`.

## Driving it with Playwright

Preconditions:

- Doctor succeeds. The recipe returns to Table and creates its own uniquely named sessions; earlier recipes may already have sessions.
- This recipe intentionally creates 31 additional empty sessions through the public API as history-pagination setup. That setup does not prove the Create session UI.

- **Create, reuse, switch and restore.** Run `.claude/skills/verify-poker-banker/scripts/verify.sh recipe .claude/skills/verify-poker-banker/scripts/sessions.ts --run RUN_ID --context iphone-webkit`. The two named games share one date, while their typed amounts remain different after reload.
- **Check the sheet at keyboard height.** In Session settings for a USD game, enter `1.005` for Big blind and press Save settings. At 380px visual height, check that focus returns to the unchanged input, its explanation follows the field and Save stays above the keyboard. Escape should return focus to Session menu. Use `e2e/sheets.spec.ts` for the quota failure: Shift+Tab from Amount reaches Retry saving draft in the same scroll area. After retry, verify the typed draft in local storage and that the ledger is still empty.
- **Open from player history.** The report recipe exercises Players → player detail → Past sessions, then proves the session heading and selected session ID. That entry point is not counted by the picker/history proof above.

## Gotchas

- Table can briefly show the welcome before its history arrives. The recipe reads this banker's public session list and waits for the matching loaded UI before choosing the entry.
- The recipe records the actual creation entry point. Its isolated fresh run proves the welcome path; a shared run with prior sessions proves the header path. The second creation explicitly proves the picker path. None is reported as another entry point.
- Save settings and Add player must close their sheets before saved-state reads. A completed click alone does not mean the request has committed.
- Search must retain the actual typed text while results load. Wait for the warning or matching result, not a fixed sleep or a retry.
- Exact duplicate names represent separate IDs only after `This is a different person` is checked. Never merge them by text alone.
- Drafts are scoped to banker, session, form and player. Test two different partial values; identical values cannot detect mixing.
- History pagination searches this invocation's unique prefix before loading its 33 matching sessions. Earlier recipes' sessions do not change that fixture.
