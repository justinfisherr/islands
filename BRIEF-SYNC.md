# Brief — the LingQ sync must work every time, and say what it is doing

Approved by Justin. Build it.

## Problem
On Nov 19 at 01:23 the sync worker on kairi lost its Neon connection, never
reconnected, and logged the same exception 41,758 times over five days. Every sync
tapped since queued up and nothing picked it up. The page said "Syncing from LingQ…"
and then nothing, for as long as he was willing to look. He asked for it to work
100% of the time and to show what it is doing while it runs.

Two live requests were drained by a hand restart on Nov 24 (15 words added and
deployed). That restart is a band-aid; this brief is the fix.

## Who it is for
Justin, on his phone, after tagging words in LingQ. One user, no accounts, no
settings screen. He is annoyed when he reads this panel, so the copy has to be plain
and the failure states have to be honest.

## Surface
- **islands** — https://islands-green.vercel.app — the sync pill and panel. `~/Projects/islands`.
- **home** — https://home-lilac-five.vercel.app — `GET/POST /api/sync`, `lib/db.js`. `~/Projects/home`.
- **lingq-anki** — the worker `hub-sync.service` on kairi. `~/Projects/lingq-anki`.
- **kairi systemd** — one new timer, one sudoers line, one logrotate file.

## Must-haves
1. The worker survives a dropped database connection without a restart, and a
   12-minute run cannot lose its result.
2. The worker reports progress stage by stage while it runs, readable by the page
   within ~3 seconds.
3. The worker reports that it is alive, independently of any single run.
4. The page shows the seven named stages, a real elapsed clock, and — when the
   worker has stopped checking in — one plain line saying so, with a Cancel button.
5. The same run is what both sides are talking about: poll `?id=N`, not "newest".
6. A queued request the worker never picked up gets replaced, not piled on.
7. If the worker goes quiet again, it gets restarted without a human.
8. Nothing else on the hub stops working: the vault's Anki page reads the same
   table and must not break.

## Non-goals
- Making a real batch faster. 10–12 minutes is the work.
- Percentage progress, ETAs, per-stage logs in the UI.
- Streaming/WebSocket. 3-second polling against durable rows is the shape.
- History of past runs, charts, notifications.
- Touching `~/Projects/vault`, `generate.py`, `card_gen.py`, `media.py`,
  `publish_state.py`, `sync.py`.
- Redesigning anything outside the sync panel.

## Success criteria
- Kill the worker → tap sync → the panel says kairi is offline within 90 seconds and
  offers Cancel → start the worker → the queued row drains by itself, no second tap.
- Kill the worker's DB connection mid-run → the run still finishes `done`, and
  `systemctl status hub-sync` shows the same Main PID (no restart).
- A 0-new-word sync completes and shows every stage it skipped, with the reason.
- The watchdog restarts a quiet worker inside ~4 minutes, once, not in a loop.
- Mobile at 390px: the panel scrolls itself, both buttons are 44px, text is readable.

## Product rules that apply
- No emojis. No fake progress. Mint means done, sand means working, pink means it
  needs him. Every marker also carries a shape, so colour is never the only signal.
- Mobile first. Tap targets 44px. `prefers-reduced-motion` respected.
- The design and engineering plans are `DESIGN-SYNC.md` and `ENGINEERING-SYNC.md`
  in this repo, with `PLAN.md` above them. Where they disagree on a field name,
  engineering wins; on what a state looks like, design wins.

## Product-manager cuts and rulings on the two plans
- **Do not create `home/sql/001_sync_progress.sql`.** Two executable paths for the
  same DDL is already one too many. `home/lib/db.js::ensureSchema()` is canonical;
  `sync_watchdog.py --migrate` is the escape hatch. Keep those two identical.
- **Keep the outbox** (`~/.hub-sync-outbox/`). It is the only thing that makes
  "a 12-minute run cannot lose its result" true rather than likely.
- **Keep the per-class dedupe** and the advisory lock. A leech clear should not have
  to wait behind a 12-minute word batch.
- **`anki-status` stays rejected by home's POST.** The vault is its only producer.
- **A queued request has `steps = NULL`** — the panel shows the queue line and
  Cancel, not seven empty rings. The worker writes the ladder when it claims.
- **`cancelled` is a terminal status.** Every consumer already treats anything that
  is not `queued`/`running` as terminal; verify the vault and `publish_state.py`
  do not choke on it.
- Logrotate and the `hub-sync.service` header comment are cheap; keep them.
