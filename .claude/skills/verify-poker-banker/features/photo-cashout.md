# Photo cash-out

The banker can count chip stacks from a photo inside a selected player's Cash out sheet without leaving the device or disturbing manual cash-out.

## Sub-features

- `photo-cashout-entry` opens from a selected player's Cash out sheet while preserving the manual Amount and Save entry path.
- `photo-cashout-capture-upload` offers both camera capture (`capture="environment"`) and existing photo upload, with clean handling for unsupported files and no-chip images, including an `Add stacks by hand` path that keeps the photo preview.
- `photo-cashout-review-actions` keeps a dedicated `Retake photo` rear-camera input (`capture="environment"`) and a separate `Choose another photo` upload input alongside a reachable `Manual cash-out` action on the review screen, and selecting either replacement immediately clears the previous preview, stacks, counts, values and completeness while superseded decodes are ignored.
- `photo-cashout-draft-conflict` keeps lightweight cash-out metadata in the shared player draft and submits its `op_id`, so a second tab editing or confirming the same photo cash-out is blocked with a `This cash-out changed in another tab` notice, a disabled `Confirm cash-out`, and an explicit `Continue with this draft` acknowledgement instead of recording a second payout; opening the sheet while still on the capture step never writes over another tab's active draft, and a cash-out that appears for the player in the ledger while the sheet is open also raises the same notice even when the shared draft was already deleted, until the banker acknowledges it.
- `photo-cashout-annotate-edit` renders stable numbered SVG stack boxes over the photo, anchors every 44px badge above its stack box and keeps 0% overlap with the boxes when there is headroom, draws leader lines to nudged badges, falls back on dense, tightly cropped or short stages to a 44px stack-jump pill bar outside the photo plus small 22px non-interactive tags with leader lines, explains `Numbered boxes mark detected stacks. Tap a badge to jump to its row.`, flags uncertain or occluded stacks, separates touching same-color stacks at rim shading or a height step, starts detected stacks with an explicit unset denomination, supports `By stack` and `By color` denomination assignment and quick chips, lets the banker edit counts/values, and supports adding missed stacks.
- `photo-cashout-single-stack` treats repeated periodic dark columns inside one stack as layer texture rather than a stack boundary, so a single white stack with aligned edge spots stays one detection with a single cash-out line, while genuine touching stacks at a visible rim gap or a height step still separate and unresolved adjacent twins are flagged `touching another stack` with non-`high` confidence.
- `photo-cashout-inspect-photo` offers an `Inspect photo` button and image tap that open a raw-photo dialog over the sheet whenever an image is present, including successful, missed and hand-added review plus the no-detection capture preview; `Hide markers` removes every box and tag from the raw image, `Show markers` restores off-chip annotations, `Zoom 2×` enlarges the photo in a scrollable pane, and `Escape` or `Close` closes only the inspector, returns focus to the trigger and keeps every unsaved count, value, mode, note, payment and scroll position.
- `photo-cashout-badge-provenance` announces unconfirmed photo estimates with the original detector count, verified and edited stacks with the current count plus raw estimate, invalid counts as `count needs fix`, and removed stacks as `removed from this cash-out` while keeping removed badges `aria-disabled` with `tabIndex={-1}`, consistently across the photo overlay and the compact jump bar.
- `photo-cashout-row-guidance` distinguishes `Photo estimate · confirm the count`, `Count verified (photo estimate: n chips)`, `Edited to n chips (photo estimate: n)`, `Check chip count (photo estimate: n)` and `Added by hand`, and appends edited or verified state to flagged rows instead of repeating the photo-estimate prompt.
- `photo-cashout-partial-total` labels incomplete aggregates as `Subtotal (n of m stacks)` with `Subtotal (n of 1 stack)` when one row remains, withholds the dollar amount as `—` when no row is complete, shows `Unconfirmed total` once every row is valid but checks are pending, `Confirmed total` only when Review is ready, `No stacks —` when none remain, and a muted `—` with `total incomplete` instead of `$0.00` on incomplete or invalid rows.
- `photo-cashout-focus-flow` moves focus to the first stack count input when a photo decode or `Add stacks by hand` opens the review despite not scrolling, keeps keyboard focus inside the sheet when `Review cash-out` or `Back to stacks` is activated, moving to `Back to stacks` on confirm and to `Review cash-out` (or the next actionable review control) on return, moves focus to the next or previous row's count input after a row is removed, focuses `Add missed stack` when the last row is removed, and preserves scroll position at 320px portrait and landscape.
- `photo-cashout-overflow-total` shows `Total too large` with `—` and the `The cash-out total is too large.` blocker instead of clamping a total above the ledger maximum, keeping `Review cash-out` and `Confirm cash-out` disabled.
- `photo-cashout-warning-text` renders the user-facing `FLAG_LABELS` wording for stack flags (`partly hidden`, `glare or reflection`, `tilted view`, `cut off by the frame`, and so on) in both the row status and the flagged-stack summary.
- `photo-cashout-mode-keyboard` exposes `By stack` and `By color` as a proper radiogroup with `aria-checked` and roving `tabIndex`, moves focus and selection with `ArrowRight`, `ArrowDown`, `ArrowLeft`, `ArrowUp`, `Home` and `End`, and keeps an unobstructed focus ring separate from the active segment styling.
- `photo-cashout-blocker-copy` keeps the review footer to one readable, wrapping blocker line that names the actual next action: add a stack, fix chip counts, enter chip values, confirm counts, confirm values, or check completeness.
- `photo-cashout-abstention` reads dark stacks on contrasting backgrounds and abstains with framing/retake guidance instead of warning estimates when localization is unreliable from reflections, steep top-down angles, ambiguous layer pitch, or sparse/unseparated blobs; visibly hidden or cut-off lower layers and glare across a stack are flagged `partly hidden` or `glare or reflection` with low confidence rather than reported as a clean count, and the preview and `Add stacks by hand` stay available.
- `photo-cashout-downscale-confidence` downgrades any downscaled estimate whose pitch disagrees with its seam peaks or whose periodic signal is too weak to resolve, so a small-pitch high-resolution stack is flagged `uneven layer spacing` with medium confidence instead of reporting a harmonic count as a clean `high` result.
- `photo-cashout-review-focus` opens the review step with `.photo-fields` scrolled to the top and focus on the first stack badge (or `By stack` / `Add missed stack` when nothing was detected), so the annotated photo and badge hint stay in view; activating a badge jumps to and focuses that row's count input, and `Tab` keeps focus inside the sheet.
- `photo-cashout-confirm-visibility` keeps `Cash-out total` and `Paid to player` (`Unpaid` default plus `Cash`, `Venmo`, `Zelle`) above the stack list and clear of the pinned confirm footer at 320×568, 393×659, landscape and desktop, with the confirm footer side-by-side on short viewports; the `This cash-out changed in another tab` notice and `Continue with this draft` always render inside the pinned footer above the blocked button; an invalid count shows its concrete `whole number` error directly under the count stepper and in the review blocker; an out-of-range row total reads `Too large` on one line; and capture buttons, note and time inputs use the canonical 16px/48px tokens.
- `photo-cashout-by-color-independence` keeps hand-added and unknown-color stacks on their own denominations in `By color` mode, never rewrites one when another changes, and shows the `· by color` hint only on detected known-color rows.
- `photo-cashout-value-validation` treats empty, invalid, too-precise, zero, negative and out-of-range denominations as unset, excludes stale values from line and cash-out totals, and blocks review and save until every stack has a valid value in both assignment modes and after Back.
- `photo-cashout-count-validation` accepts only whole positive chip counts from 1 to the stack limit, rejects malformed, fractional, zero and above-limit input without coercion, zeroes the payable count, blocks count confirmation, review and save, and keeps the raw invalid input visible across modes and Back.
- `photo-cashout-count-confirmation` starts every photo-proposed stack, including high-confidence unflagged stacks, with an unconfirmed count, shows it as a `Photo estimate`, and requires an explicit per-stack count confirmation or count edit before Review, Freeze or Save.
- `photo-cashout-completeness` requires an explicit banker confirmation that every physical stack is accounted for, resets the check when a new photo is loaded or a stack is added or removed, and keeps retake, add missed stack and manual cash-out actions at the review decision point.
- `photo-cashout-replacement-invalidation` clears the previous photo's preview, annotations, counts, values and completeness the moment a replacement is selected, keeps review, confirm and hand entry unavailable while it decodes, ignores late or out-of-order results from superseded decodes, and starts a successful replacement with a fresh unconfirmed review.
- `photo-cashout-cancel-readonly` guarantees cancelling or closing at any step writes nothing to the ledger or outbox.
- `photo-cashout-confirm-idempotent` names the selected player, shows every `count × denomination = line total` plus exact session-currency sum, and states that the counted chips are for the `$` cash-out payout with `Nothing has been saved yet.` before explicit confirm, binding the player/session/op_id so rapid double-tap or retry records one cash-out only.
- `photo-cashout-correction` preserves post-confirm auditable adjustments through the existing void-and-replacement Correction sheet.

## How to get to it (user POV)

- Open a playing player's Cash out sheet from the row `Cash out` button or from the player sheet.
- Choose `Count chips from photo` (or stay in the manual sheet and type an amount directly).
- Take a photo or attach an existing photo. Review numbered stack boxes and any uncertainty banners.
- Switch between `By stack` and `By color` by tap or arrow keys, adjust counts or denominations, or add a missed stack.
- Choose `Inspect photo` (or tap the photo) to view the raw source, hide/show detection markers, zoom, and close with `Escape` or `Close` without losing edits.
- Choose `Retake photo` (rear camera), `Choose another photo` (attachment), or `Manual cash-out` at the review decision point.
- Watch the footer shift from `Subtotal (… stacks)` to `Unconfirmed total` and then `Confirmed total` as rows become valid and checked, and confirm an over-limit value shows `Total too large —` instead of a clamped amount. Verify the review opens with focus on the first stack count input, `Review cash-out` and `Back to stacks` leave focus on a control inside the sheet, and a competing tab gets the draft changed in another tab notice instead of a second save, then choose `Review cash-out`, verify the selected player name, line totals, exact currency total and payment choice, and choose `Confirm cash-out`.

## Driving it with Playwright

Preconditions:

- Doctor succeeds for this run. The banker is owned by this run and online.
- A real chip-stack image path is supplied via `PB_PHOTO_CLEAR` (and optionally `PB_PHOTO_HARD`, `PB_PHOTO_NOCHIPS`, `PB_PHOTO_INVALID`) or falls back to the dev fixtures if present.

Run the built-in recipe across all three owned contexts:

```sh
.claude/skills/verify-poker-banker/scripts/verify.sh recipe .claude/skills/verify-poker-banker/scripts/photo-cashout.ts --run RUN_ID --context iphone-webkit
.claude/skills/verify-poker-banker/scripts/verify.sh recipe .claude/skills/verify-poker-banker/scripts/photo-cashout.ts --run RUN_ID --context iphone-standalone
.claude/skills/verify-poker-banker/scripts/verify.sh recipe .claude/skills/verify-poker-banker/scripts/photo-cashout.ts --run RUN_ID --context desktop-webkit
```

## Benchmark

`pnpm exec tsx scripts/photo-benchmark.ts` evaluates `benchmark_ground_truth.json` across native/1400/1000/800/600 px and original/dimmer/brighter/low-contrast lighting, writing `evidence/bench/photo-benchmark.json`. Countable photos report exact-count rate, stack coverage, wrong estimates, MAE and abstentions; unreliable holdouts are reported separately and never enter the countable denominator. Proposals never change money until the banker confirms.

## Gotchas

- Browser emulation (`iphone-webkit`, `iphone-standalone`, `desktop-webkit`) exercises file-input upload and capture attributes, not physical iOS camera hardware.
- Home Screen installation requires a real iOS device or an owned iOS Simulator; label emulated, simulator, and physical evidence separately.
