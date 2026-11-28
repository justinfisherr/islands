# PLAN — make the LingQ sync trustworthy, and show what it's doing

Status: awaiting approval. No code changed yet (one service restart done, see §1).

## The one thing

The worker on kairi hasn't been listening since **Nov 19, 01:23**. It holds one Neon
connection forever; Neon closed it once; the loop then caught the error 41,758 times
in a row without ever reconnecting. Every sync he tapped since Nov 19 was written to
the queue and never picked up. It looked like "still running", forever.

`Restart=always` was already set on `hub-sync.service`. It never fired, because the
process never died — it kept happily logging the same exception in a circle.

## What actually happens when he taps Sync

islands → POST `home-lilac-five.vercel.app/api/sync` → row in `hub.sync_requests`
(parked in Neon, which is what makes the queue durable) → kairi worker polls every
12s, claims the row, runs 5–7 stages, writes the result back → islands polls and
shows `summary`.

Three separate defects, not one:

1. **Worker goes permanently deaf** (`lingq-anki/sync_watchdog.py:365-376`). One
   connection, created at boot, reused forever; the `except` block rolls back the
   dead connection and moves on. Mid-pipeline, `finish()` (line 85) hits the same
   dead connection, so even a successful run can lose its result.
2. **The queue lies** (`home/api/sync.js`). POST dedupes only against requests
   created in the last 2 hours, so a dead worker lets identical requests pile up
   (37 and 38 did exactly this). GET `?poll=1` ignores the id it was given and
   returns whatever row is newest, so the UI can report someone else's result.
3. **No progress, no liveness.** The worker writes nothing until the very end. The
   page shows "Syncing from LingQ…" and then nothing for 20 minutes, and it has no
   way to tell "slow" from "the worker is dead". That's the ask: he wants to watch
   it work.

Historical timing, for the record: 0-new-word sync ≈ 20s; the 21-word sync took
12 min (audio + images, then AnkiWeb media upload). 10–12 min is normal, not broken.

## What changes

### 1. Worker: survive a dropped connection (`lingq-anki/sync_watchdog.py`)
- Connect per cycle, not per process. `with db_connect() as conn:` around `cycle()`,
  so an idle-connection kill costs one cycle instead of the whole worker.
- `finish()` opens its own connection with one retry. A 12-minute pipeline must not
  lose its result because the connection aged out during it.
- On exception: log the exception **type and text once**, close, reconnect after a
  short backoff. Escalate to exit(1) after 5 consecutive failures so systemd's
  `Restart=always` does what it says on the tin.
- Reap stale `running` rows by heartbeat, not by a flat 2-hour window.

### 2. Worker: report progress as it goes (`sync_watchdog.py`, `lingq-anki/lingq_anki/*`)
- New column `hub.sync_requests.steps jsonb` — an ordered list of
  `{key, label, state, detail, at}`. Stages, named as they are, no invented ones:

  | key | label | what it waits on |
  |---|---|---|
  | `pull` | pull review progress from AnkiWeb | ~10s |
  | `fetch` | fetch tagged words from LingQ | ~5s |
  | `gen` | write the cards (AI) | ~20s/word |
  | `add` | add to Anki + fetch audio/images | the long one |
  | `push` | push new cards to AnkiWeb | ~10s + media |
  | `build` | rebuild the dashboard data | ~5s |
  | `deploy` | deploy to Vercel | ~20s |

  Steps that won't run (no new words) are marked `skipped` with the reason, not
  hidden. Stage order per pipeline is already written down in the file.
- New `hub.worker_state` single row: `heartbeat_at`, `pid`, `current_request`,
  `last_error`, `log_line`. A daemon thread updates `heartbeat_at` every 10s while
  a pipeline runs, so a stall inside `add` is visible within a minute.

### 3. API: honest answers (`home/api/sync.js`, `home/lib/db.js`)
- `ensureSchema` gains `steps jsonb`, `heartbeat_at timestamptz`, and
  `hub.worker_state` — idempotent `ADD COLUMN IF NOT EXISTS` / `CREATE TABLE IF NOT
  EXISTS`, matching the existing pattern (db.js:42-58).
- `GET ?id=N` returns that request: status, steps, elapsed, and
  `worker: {alive: heartbeat < 90s, last_seen, last_error}`.
- `GET` with no id still returns the newest — that's the page-load case.
- POST dedupe: against `status IN ('queued','running')` regardless of age, but a
  queued row with no live worker and >10 min old gets marked
  `error: 'worker was offline — re-queued'` and replaced. He should never end up
  with three identical syncs waiting to deploy three times.
- New `POST {kind:'cancel', id}` to drop a queued request he no longer wants.

### 4. UI: a real progress readout (`islands/src/App.jsx`, `islands/src/app.css`)
- The existing panel grows a step list. Current step gets the mint pulse that
  `.syncdot` already uses; done steps get a mint tick; skipped steps go muted with
  the reason inline; failure gets `#ff6b9d` and the actual stage name.
- A real elapsed clock, ticking from `started_at`. No percentage bar — DESIGN.md
  bans fake progress and there is no honest per-cent here.
- **No worker heartbeat → say so, in one line:** "kairi hasn't checked in for 3
  days — this sync is queued, not running." Plus a Cancel button. That single line
  is what turns a 5-day silent outage into a 90-second fact.
- The `.status` blob becomes the last finished sync's summary under the button, so
  reopening the panel shows where the last run landed.
- Everything inside the existing 12px panel, navy/hairline tokens, mint for done,
  sand for waiting, pink for failure. Mobile: steps stack, taps stay ≥44px. Copy is
  plain: "kairi is fetching 7 new words from LingQ", not "Processing".

### 5. Never be deaf again (kairi, outside the repos)
- `hub-sync-watchdog.timer`, every 2 min: read `hub.worker_state.heartbeat_at`; if
  it's older than 180s, `systemctl restart hub-sync` and log a line to
  `~/hub-sync.log`. Small script next to the worker, `~/Projects/lingq-anki/scripts/`.
- Unit file comment saying why `Restart=always` is not sufficient by itself.

## Out of scope
- Making sync faster. 10–12 min for a real word batch is the work, not a bug; the
  plan makes it visible rather than pretend it's quick.
- Watching it inline without Vercel: real-time streaming needs a different
  transport. 3-second polling against durable rows survives his phone locking the
  screen; a websocket would not.
- AnkiWeb login automation, the AI card generator, the islands data itself.
- Any redesign of the page outside the sync panel.

## Order of work
1. Schema + heartbeat plumbing (`home/lib/db.js`, `home/api/sync.js`) — deploy home.
2. Worker reconnect + heartbeat thread + steps, verify with `--once`.
3. Restart `hub-sync`, clear the two queued rows, do one real sync end-to-end.
4. UI step list + liveness line + cancel — deploy islands.
5. Watchdog timer on kairi.
6. **Kill test, the point of the whole thing:** stop the worker, tap sync, confirm
   the page says so within 90s; start the worker, confirm the queued row drains by
   itself. Then kill Neon's connection mid-run and confirm the worker recovers
   without a restart.

## Cost
No new services, no new keys. Neon writes go from ~3 per sync to ~20 (one per stage,
plus heartbeats) — irrelevant. Vercel: home plus islands. Vercel deploys slower by
one extra step, ~20s.

## Risks
- `steps jsonb` is additive; old rows render as "no detail" — no migration of
  history, no backfill.
- The heartbeat thread and the main thread both touch the DB. Thread gets its own
  connection, only ever writes one row.
- Two workers can't fight over the Anki collection — the flock stays exactly as is.
- Dedupe tightening means a stuck queued row no longer blocks new syncs silently;
  it is replaced instead. That's the intended behaviour, but it is the one change
  that can drop a request he thought was waiting.
