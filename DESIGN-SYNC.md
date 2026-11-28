---
name: Sync panel — progress and liveness
status: approved direction, ready to build
---

# Design plan — the sync panel

Read with `PLAN.md` (the why) and `ENGINEERING-SYNC.md` (the data and the API).
Where the two disagree on a field name, **engineering wins**; where they disagree on
what a state looks like, this file wins.

## 1. Concept

**A departure board, not a progress bar.** Seven fixed stages, each with a name and a
real clock, and a line that admits when kairi has stopped answering. The panel's whole
job is to make "still working" and "nobody is home" look different at a glance — which
is what a five-day outage proved it didn't.

## 2. Scope

**In:** the `.syncpanel` contents, the state of the Sync button itself (three new
labels), the polling rules that make the panel honest, one appended `DESIGN.md` section
(status language + motion — the file has no vocabulary for either; frontmatter
untouched).

**Out:** the worker, the API, the queue semantics, the rest of the page, live streaming,
any redesign of the top bar.

**Assumptions (marked, not asked):**
- `steps` arrives in the fixed order from PLAN §2, each `{key,label,state,detail,at}`;
  `detail` is short free text and may be absent. Per-stage durations are **derived** from
  consecutive `at` values, not a new field.
- `finished_at` exists on the row; the head's total clock is seeded from the API's
  `elapsed_seconds`.
- `worker.alive` from the API is authoritative. The page never decides liveness from its
  own clock — it only humanizes `last_seen`.
- The API drops `queued` rows on cancel and refuses cancel on `running`. So does the UI.

## 3. Flow map

Top bar `Sync` pill ⇄ panel (same control, `aria-expanded`) → `Run sync` → POST →
`?id=N` polls every 3s → terminal state renders in place. Exit: the pill again, Escape,
or tapping any nav anchor (`#overview`, `/shadow`, …) which closes the panel so the
header returns to 48px and `scroll-margin-top: 84px` stops lying. No route, no deep
link, no modal.

Reopening the panel fetches `GET` with no id — the newest request — so a finished run
renders its ticks and outcome immediately from `steps`. That is the "where did the last
run land" requirement, with no extra endpoint.

## 4. Screen spec

One screen. Panel internals, top to bottom, inside `.syncpanel` (12px radius, `#14283a`,
hairline border, padding `12px 14px`):

**Row 1 — `.synchead`**: flex, `align-items: baseline`, gap 10. Left `.syncstate`
(13px/600, ink, `flex: 1 1 auto; min-width: 0; line-height: 1.35`) — the current
sentence. Right `.syncelapsed` (13px/700, muted, `font-variant-numeric: tabular-nums`,
`flex: none`) — the total clock, **only while queued or running**. Never both: finished
runs say their duration in words, so the number is not printed twice.

**Row 2 — `.syncacts`**: flex, gap 8, wrap, `margin-top: 10`. `Run sync` (`.spill.go`,
mint filled, 44px). `Cancel` (`.spill.danger`, 44px) only when `status === "queued"`.
**No disabled ghost button** — while running there is nothing to press and no button is
rendered.

**Row 3 — `.syncsteps`** (`<ol style="list-style:none">`, `margin-top: 12`, gap 2px):
one `<li class="syncstep {state}">` per stage, grid `16px minmax(0,1fr) auto`, gap 8,
`min-height: 26px`, no per-row borders (no nested cards). Columns: `.mark` (16×16 SVG,
`currentColor`), `.t` (13px label, verbatim from PLAN §2's table), `.d` (12px, muted,
tabular, right — per-stage clock or duration), optional `.sub` (`grid-column: 2 / -1`,
12px, muted, wraps, `overflow-wrap: anywhere`). The row is **read-only**, so 44px does
not apply; only the buttons get 44.

**Rendered only when the run has actually started** — `status === "running"` or any step
is beyond `waiting`. A queued run shows no list: seven empty rings is 190px of nothing.

**Row 4 — `.syncnote`**: `margin-top: 10`, 13px. Muted for a summary, pink (`.err`) for
an error. This is where the old `.status` blob's prose lands.

**Row 5 — `.syncfoot`**: `margin-top: 12; padding-top: 10; border-top: 1px solid
#2a4356`. Micro-label reuses `.sblockhead` (`Last sync`), value 12px muted, wraps.
**Only rendered while a live request occupies rows 1–3**, so the previous landing stays
visible during a new run and never duplicates the head.

**Stage marker vocabulary** (shape first, colour second — survives greyscale):

| state | mark | colour | `.t` |
|---|---|---|---|
| done | check `M3 8.5 L6.5 12 L13 4.5`, stroke 2 | mint | ink |
| running | filled circle r=5 | sand, pulsing | ink/700 |
| waiting | ring, stroke 1.5 | muted | muted |
| skipped | dash `M3 8 H13`, stroke 2 | muted | muted |
| failed | cross `M5 5 L11 11 M11 5 L5 11` | pink | pink/700 |

Waiting is a muted ring, not hairline — hairline is 1.4:1 on this panel and cannot carry
meaning.

**Desktop:** identical structure, no breakpoint work. The panel spans the 980 column;
times stay in a right-hand column that lines up down the list. Row height 28.

**390px:** `.syncpanel { max-height: min(60dvh, 420px); overflow-y: auto;
overscroll-behavior: contain; }`. Natural height idle/finished ≈ 300px, running ≈ 400px,
so the header grows from 48 to at most ~420 — under half of an 844px viewport, and it
scrolls inside rather than pushing further. Labels are 40+ chars max (`add to Anki +
fetch audio/images` = 33) and fit one line at 268px of label column; `minmax(0,1fr)`
guarantees no overflow if they don't. Both buttons fit side by side (~100 + 84 + 8).

## 5. Component list

New: `.synchead`, `.syncstate` (+`.err`), `.syncelapsed`, `.syncacts`, `.syncsteps`,
`.syncstep` + `waiting|running|done|skipped|failed`, `.mark`, `.t`, `.d`, `.sub`,
`.syncnote` (+`.err`), `.syncfoot`, `.spill.go`.

Reused unchanged: `.syncpanel`, `.syncwrap`, `.syncbtn` + `.busy`/`.err`, `.syncdot`,
`@keyframes pulse`, `.spill`, `.spill.danger`, `.sblockhead`, `.slive2` (the file's
existing visually-hidden recipe — no new one), global `:focus-visible`.

Two leaf components, not page state:
- `<Elapsed from={ms} frozen={bool} />` — own interval, returns a formatted string. Used
  twice (head clock, button label). **Do not hold a 1s tick in `App`**: the header lives
  in the same component as the 2000-cell grid, and its re-render every second would
  re-render all of it.
- `<StageRow step state live />` — mark, label, detail.

Two maps keyed by the same seven stage keys: `LABELS` (verbatim, for `.t`) and `HEAD`
(the sentence, for `.syncstate`). Nothing else may name a stage.

## 6. States

`.syncelapsed` hidden unless queued/running. Buttons render only when pressable.

| state | `.syncstate` | clock | acts | steps | `.syncnote` | `.syncfoot` |
|---|---|---|---|---|---|---|
| never synced | No sync yet | — | Run sync | — | *helper, above button* | — |
| POST in flight | Asking kairi to start | — | — | — | — | prev |
| queued, alive | Waiting for kairi to pick this up | ticking | Cancel | — | — | prev |
| queued, alive >120s | same | ticking | Cancel | — | kairi is up but busy with something else first. | prev |
| running, no step yet | kairi picked this up | ticking | — | 7 waiting | — | prev |
| running `pull` | Pulling review progress from AnkiWeb | ticking | — | pull running | — | prev |
| running `fetch` | Fetching tagged words from LingQ | ticking | — | fetch running | — | prev |
| running `gen` | Writing the cards | ticking | — | gen running + `.sub` detail | — | prev |
| running `add` | Adding to Anki, fetching audio and images | ticking | — | add running | after 600s: the slow stage — a real batch takes 10 minutes. | prev |
| running `push` | Pushing new cards to AnkiWeb | ticking | — | push running | — | prev |
| running `build` | Rebuilding the dashboard data | ticking | — | build running | — | prev |
| running `deploy` | Deploying to Vercel | ticking | — | deploy running | — | prev |
| skipped stage | — | — | — | dash + label muted + `.sub` reason | — | prev |
| done | Finished in 4:51 | hidden | Run sync | all done/skipped | summary prose | — |
| failed | Failed: add to Anki + fetch audio/images | hidden | Run sync | done…, failed, rest waiting | error prose, pink | — |
| cancelled | Cancelled | hidden | Run sync | — | Nothing was changed. | prev |
| **queued + worker offline** | kairi hasn't checked in for 3 days — this sync is queued, not running. (pink) | hidden | Cancel | — | Restart hub-sync on kairi. The watchdog tries this on its own every two minutes. | prev |
| **running + worker offline** | kairi stopped checking in for 4 minutes — the run is stuck at add to Anki + fetch audio/images. (pink) | frozen | — | frozen, no pulse | same restart line | prev |
| offline, never seen | kairi has never checked in — this sync is queued, not running. | — | Cancel | — | same | prev |
| legacy row, `steps` null | from status | hidden | Run sync | — | This run predates progress reporting — no stage detail. | prev |
| poll failing ≥2× | unchanged | **frozen** | unchanged | unchanged | Lost contact with the server. Times are from the last update. | prev |
| cancel too late | flips to running within 3s | — | — | — | Too late — kairi already started it. | prev |
| POST fails | Asking kairi to start | — | Run sync | — | HTTP error text, pink | prev |

Long error: `.syncnote` wraps with `overflow-wrap: anywhere`, no clamp, panel scrolls.
Offline uses pink, not sand — nothing here will fix itself, and pink is the page's only
"needs you" signal (`DESIGN.md` now says so).

**Sync button (closed state, where the outage actually bit):** `Sync` + mint dot ·
`Syncing 4:12` + sand pulsing dot · `Queued` + sand dot · `kairi offline` + pink dot,
still.

## 7. Copy deck

**Timer** — element `.syncelapsed`, the *elapsed clock*. Visible string `4:12` (`m:ss`;
`h:mm:ss` past an hour: `1:04:12`). Never labelled on screen; its accessible name is
`4 minutes 12 seconds elapsed`. Stage durations: `12s`, `1m 04s`, `6m 41s`. Relative:
`just now`, `2 minutes ago`, `3 days ago`.

**Failed stage** — the *failure line*: `Failed: add to Anki + fetch audio/images`, `.t`
pink/700, the clock gone, the error prose in `.syncnote.err`. Its accessible name is
`Failed at add to Anki + fetch audio/images`. Fallback prose when the worker said
nothing: `The worker did not say why.`

Head sentences per stage — the seven above, keyed by `pull/fetch/gen/add/push/build/
deploy`. Labels in `.t` stay verbatim from PLAN §2 (`write the cards (AI)`, with the
parenthetical).

Buttons: `Run sync` · `Cancel` · `Cancelling…` (disabled during POST) · `Sync` /
`Syncing 4:12` / `Queued` / `kairi offline`.
Empty: `No sync yet` + `Run one to pull new words from your LingQ tagged list into Anki.`
Cancel confirmed: `Cancelled` / `Nothing was changed.`
Footer label: `Last sync` / `Last sync failed`; value = that run's `summary`.

## 8. Tokens

**No new colours, no new radii, no new sizes.** All text is 12–13px on `#14283a`:

| token | ratio on panel | use |
|---|---|---|
| ink `#eaf2f7` | 12.9:1 | head sentence, labels, error prose |
| muted `#8fa6b8` | 5.79:1 | clocks, waiting/skipped labels, `.sub`, footer |
| mint `#4fc3a1` | 6.72:1 | done mark, primary button |
| sand `#ffd54f` | 10.4:1 | running mark, button dot while live |
| failure `#ff6b9d` | 5.46:1 | failed mark, offline line |
| hairline `#2a4356` | 1.42:1 | dividers only — **never** a marker |

New *usages* only: `font-variant-numeric: tabular-nums` on every clock and duration, and
`@keyframes pulse` (1.1s, ease-in-out, infinite, opacity 0.3→1) reused from
`.syncbtn.busy`.

## 9. Responsive & accessibility

One breakpoint, the existing 640px. At 390px: panel cap `min(60dvh, 420px)` + inner
scroll, `overscroll-behavior: contain`, side padding unchanged, `.synchead` gap 10,
nav-anchor click closes the panel.

Focus order: `Sync` pill → `Run sync` → `Cancel` → out. No focus move on open (a
disclosure, not a dialog). Escape while focus is inside the panel closes it and returns
focus to the pill. `aria-controls="syncpanel"`, panel `role="region" aria-label="Sync"`.
Stage list `<ol aria-label="Sync stages">`, each `li` carrying a visually-hidden state
word (`done`, `running`, `waiting`, `skipped: no new words`, `failed`) via `.slive2`, and
`aria-hidden` on the mark — shape and colour are never the only signal.

**A single polite live region** (`.slive2`, `aria-live="polite"`) announces changes only:
`Sync started` · `Stage 2 of 7: fetch tagged words from LingQ` · `Sync finished in 4
minutes 51 seconds` · `Sync failed at add to Anki + fetch audio/images` · `kairi has not
checked in for 3 days. This sync is queued, not running.` · `Cancelled. Nothing was
changed.` The clock is **outside** the live region (`role="timer"`) or a screen reader
reads numbers every second.

Motion: the pulse and nothing else. No height transitions, no number rolling, no
slide-in — a panel that grows moves the page under his thumb.
`prefers-reduced-motion: reduce` → `.syncstep.running .mark { animation: none }`; the
filled sand dot still distinguishes running.

## 10. Cut list

Percentage bar (no honest denominator; banned twice). Per-stage ETAs (fabricated).
`worker_state.log_line` — a raw log line changes faster than 3s polling and duplicates
the stage name; engineering noise. Retry-from-failed-stage (the pipeline restarts whole).
Expandable per-stage logs. Notifications/toasts when it finishes. History of past runs
and a duration chart. WebSocket streaming. A modal — this is a disclosure in a sticky
header and stays one.

## 11. Handoff checklist

1. **`?id=N` is not optional.** Without the API's id fix the panel can narrate someone
   else's request. Every honesty claim here rests on that one query param.
2. **The clock must not re-render the page.** `<Elapsed/>` as a leaf with its own
   interval; a 1s tick in `App` re-renders 2000 grid cells.
3. **Freeze the clock when data stops.** Seed from server `elapsed_seconds`, re-seed
   every poll, and stop ticking after two failed polls with the "lost contact" line. A
   clock that keeps counting on no data is the exact lie being removed. Delete
   `pollSync`'s 20-minute fallback string (`still running on kairi`) — there is no state
   left that could truthfully print it.
4. **Render order from the fixed seven, not the array.** `steps.map` in arrival order
   will scramble history after a retry; iterate `LABELS` and look each key up. Missing
   key = `waiting`. Unknown key = ignore. `steps === null` = the legacy note, never an
   empty list.
5. **`.syncpanel p` is a catch-all** (`color: #8fa6b8; margin: 0 0 10px`). The new prose
   classes must out-specify it (`.syncpanel .syncnote`), or every note goes muted with a
   stray 10px margin. And `Cancel` appears only on a `queued` row — a stale `running` row
   has no cancel path in the API; do not draw a button that cannot work.
