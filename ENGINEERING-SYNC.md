<subagent sessionID="ses_def00b294ffdaw61YOqKAcL64X" state="completed">
# Engineering plan — LingQ→Anki sync: reliable and observable

Read: `islands/PLAN.md`, `lingq-anki/sync_watchdog.py`, `home/api/sync.js`, `home/lib/db.js`, `islands/src/App.jsx` (386–470), `hub-sync.service`, plus every other reader of `hub.sync_requests` (below). Live DB inspected read-only: schema is `hub.sync_requests{id,kind,status,created_at,started_at,finished_at,summary,log,payload}`; rows 37/38 finished at 04:36/04:37Z on Nov 25; nothing is running right now.

---

## 1. Recommendation

Move all hub-queue I/O into one small module (`lingq_anki/hub.py`) that owns: per-cycle connect, claim, step writes, heartbeat thread, `finish()` with its own retrying connection plus a local outbox, and reaping. The API becomes a pure reader/writer of the same rows, doing dedupe inside one advisory-locked transaction and computing `worker` from `hub.worker_state` with a 90 s staleness rule.

Alternatives considered and rejected:
- **Keep the persistent connection, reconnect on error.** It's the smaller diff but keeps the exact shape of the bug (one object whose liveness is unknowable until you query it), and it makes the "is the worker alive" signal ambiguous. Per-cycle connect costs one TLS handshake per 12 s; correctness is worth more.
- **Push progress over SSE/WebSocket from kairi.** No public ingress to kairi's LAN, and a phone locking the screen kills the stream. Durable rows + 3 s polling is the only shape that survives a locked phone. (Already decided in PLAN.md; I agree.)
- **Unique partial index to enforce one active request per class.** Stronger, but it would make the *vault's* existing INSERT into `hub.sync_requests` throw on duplicates and 500 a live surface. Rejected; advisory lock in home's POST instead.
- **A separate `hub.sync_steps` table.** More joins, more rows, no benefit at seven steps.

---

## 2. Data

### What is touched

| object | change | readers |
|---|---|---|
| `hub.sync_requests.steps` | new `jsonb` | islands (new), home API (new) |
| `hub.sync_requests.heartbeat_at` | new `timestamptz` | home API, worker reaper, watchdog (indirect) |
| `hub.worker_state` | new table, one row | home API, watchdog script |

Existing columns are untouched. No renames, no drops, no type changes.

### Consumers of `hub.sync_requests` — all six, checked

1. `home/api/sync.js` — GET newest (31–41), POST dedupe+insert (63–82).
2. `islands/src/App.jsx` — poll (387–426), `finishText` (464–468).
3. `vault/lib/handlers/anki.js` — GET by kind (10–18), POST dedupe+insert (25–41). Selects **named columns only**; unaffected by new columns. Its insert path is unchanged and is *not* covered by home's new dedupe — it can still create a duplicate `anki-status` row. Harmless (the second run is a no-op); see §5.
4. `vault/lib/state.js:663-668` — `SELECT id,kind,status,created_at,finished_at,summary ... ORDER BY id DESC LIMIT 1`. Named columns; unaffected.
5. `lingq_anki/publish_state.py:203-225` — `SELECT 1 FROM hub.sync_requests WHERE status='running'`. Unaffected by new columns; **it must not start seeing `cancelled` as work** — it doesn't, it only tests `'running'`.
6. `lingq-anki/sync_watchdog.py` — rewritten.

The vault is a separate deploy (`~/Projects/vault`) that **must not be touched** in this plan. It keeps working because every query names its columns.

### DDL — idempotent, additive

```sql
-- hub.sync_requests: progress + liveness
ALTER TABLE hub.sync_requests ADD COLUMN IF NOT EXISTS steps jsonb;
ALTER TABLE hub.sync_requests ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;

-- hub.worker_state: exactly one row. id is pinned to 1 so a bad write cannot
-- create a second "worker"; the CHECK only exists on first creation, the pin
-- is enforced by every writer always using id = 1.
CREATE TABLE IF NOT EXISTS hub.worker_state (
  id              smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  heartbeat_at    timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz NOT NULL DEFAULT now(),  -- this process's boot
  pid             integer,
  host            text,
  current_request bigint,
  current_stage   text,
  current_detail  text,
  last_error      text,
  last_error_at   timestamptz
);
```

No index. `hub_sync_requests_status (status, created_at)` already serves the claim (`WHERE status='queued' ORDER BY created_at LIMIT 1`) and the active lookup. `hub.worker_state` is one row. `last_finished` is a seq scan on a table with <100 rows/year — do not add an index.

**No backfill.** `steps IS NULL` is meaningful and stays meaningful: *this row predates progress reporting; show status and summary only*. Nothing reaps on `heartbeat_at` for terminal rows.

### Where the DDL lives (three places, two of them executable)

1. **`home/lib/db.js` → `ensureSchema()`** (append to the existing chain, after the payload ALTER at line 57). Canonical: runs on the first request after every cold start, so a home deploy applies it without anyone touching psql.
2. **`lingq_anki/hub.py::ensure_schema()`** — same statements, plus an executable entry point: `~/anki-venv/bin/python3 <worker dir>/sync_watchdog.py --migrate`. That is the "direct psql run" path; it means the worker never depends on the API having been hit first, and it means nobody hand-pastes SQL at 2am.
3. **`home/sql/001_sync_progress.sql`** (new) — the same statements as a committed artifact, for `psql -f` and for review. It is documentation-plus-escape-hatch; if it ever drifts from (1) and (2), (1) wins.

Drift is the real hazard here. Mitigation is in the verification matrix: `\d+` both tables after both paths have run, and the worker refuses to start if `steps`/`heartbeat_at` are missing (it calls `ensure_schema` at boot, so this is belt-and-braces).

### `steps` shape — one object

```json
{
  "key": "add",
  "label": "add to Anki + fetch audio/images",
  "state": "running",
  "detail": "15 words",
  "at": "2026-11-25T04:47:03+00:00"
}
```

- `key` — one of `pull|fetch|gen|add|push|build|deploy`, unique, in that fixed order.
- `label` — ≤60 chars. Defaults from the fixed table; the worker may override per kind (see below).
- `state` — `pending | running | done | skipped | error`.
- `detail` — ≤200 chars or `null`; on `skipped` it is the reason (`"0 new words from LingQ"`, `"not used by a status refresh"`).
- `at` — ISO-8601 UTC with offset, written by the worker from `datetime.now(timezone.utc)`, set on every transition, `null` while `pending`.

Invariants the client may rely on:
- The array always contains all seven keys, in order, for any row the new worker touched.
- At most one step is `running`. Everything before it is `done` or `skipped`; everything after is `pending`.
- `steps IS NULL` **or** `steps = '[]'` ⇒ no detail available (old row, or worker on old code). Render status + summary only. Do not synthesize a ladder.
- A `queued` row has `steps = NULL` **by design** — it hasn't started, so there is no ladder to show. The panel shows the queue line and Cancel. This avoids duplicating the label table in JS.

Per-kind label overrides (keys fixed, labels honest):

| key | anki-lingq | anki-status | mnemonics / leech |
|---|---|---|---|
| `pull` | pull review progress from AnkiWeb | same | same |
| `fetch` | fetch tagged words from LingQ | same | skipped — "not used by a mnemonic write" |
| `gen` | write the cards (AI) | skipped — "not used by a status refresh" | skipped — "not used by a mnemonic write" |
| `add` | add to Anki + fetch audio/images | skipped — "status refresh never writes to Anki" | write the mnemonic into Anki / clear the leech |
| `push` | push new cards to AnkiWeb | skipped — same as `add` | push the collection back to AnkiWeb |
| `build` | rebuild the dashboard data | same | same |
| `deploy` | deploy to Vercel | same | same |

Storage cost: ~1 KB per row, rewritten ~15 times per sync. Neon writes go 3 → ~20 per sync plus 6 heartbeats/min. Irrelevant.

---

## 3. API contract

File: `home/api/sync.js`. Unchanged: `allowedOrigin`, `cors`, `tokenOk`, the 403/401/405 behaviour, `ensureSchema()` before dispatch, and the `try/catch → 500 {error}` wrapper.

New module-scope constants:

```js
const WORKER_STALE_SECONDS = 90     // 9 missed beats at 10 s
const REAP_AFTER = '3 minutes'      // 18 missed beats
const STALE_QUEUE_MINUTES = 10      // a queued row nobody picked up
```

### 3.1 `GET /api/sync?id=N`

Auth: `x-sync-token` must equal `SYNC_TOKEN` (unchanged). CORS unchanged. No rate limit (token-gated, read-only, one indexed query plus one row).

Validation: if `id` is present and is not a positive integer ≤ 2^53, → `400 {"error":"bad id"}`.

`200`:

```json
{
  "ok": true,
  "now": "2026-11-25T04:47:12.004Z",
  "request": {
    "id": 43,
    "kind": "anki-lingq",
    "status": "running",
    "created_at": "2026-11-25T04:45:01.120Z",
    "started_at": "2026-11-25T04:45:02.881Z",
    "finished_at": null,
    "heartbeat_at": "2026-11-25T04:47:08.220Z",
    "summary": null,
    "log": null,
    "steps": [
      {"key":"pull","label":"pull review progress from AnkiWeb","state":"done","detail":"collection sync ok","at":"2026-11-25T04:45:09+00:00"},
      {"key":"fetch","label":"fetch tagged words from LingQ","state":"done","detail":"15 new","at":"2026-11-25T04:45:17+00:00"},
      {"key":"gen","label":"write the cards (AI)","state":"running","detail":"15 words","at":"2026-11-25T04:45:18+00:00"},
      {"key":"add","label":"add to Anki + fetch audio/images","state":"pending","detail":null,"at":null},
      {"key":"push","label":"push new cards to AnkiWeb","state":"pending","detail":null,"at":null},
      {"key":"build","label":"rebuild the dashboard data","state":"pending","detail":null,"at":null},
      {"key":"deploy","label":"deploy to Vercel","state":"pending","detail":null,"at":null}
    ],
    "elapsed_seconds": 129,
    "queued_seconds": 1,
    "age_seconds": 4
  },
  "worker": {
    "alive": true,
    "last_seen": "2026-11-25T04:47:08.220Z",
    "last_error": null,
    "last_error_at": null,
    "pid": 1140078,
    "current_request": 43,
    "current_stage": "gen"
  },
  "last_finished": { "...same request shape..." },
  "missing": false
}
```

- `elapsed_seconds` = `EXTRACT(EPOCH FROM (COALESCE(finished_at, now()) - started_at))::int`, `null` if `started_at IS NULL`.
- `queued_seconds` = `EXTRACT(EPOCH FROM (COALESCE(started_at, now()) - created_at))::int`.
- `age_seconds` = `EXTRACT(EPOCH FROM (now() - COALESCE(heartbeat_at, started_at, created_at)))::int`.
- `log` = `left(log, 4000)` as today.
- `now` is the server clock. **The UI must compute elapsed as `elapsed_seconds + (Date.now() - Date.parse(now))/1000`**, never `Date.now() - started_at`: kairi and Neon clocks differ, and step `at` values come from kairi.
- Step durations come from `at`: `now - at` for the `running` step.

`worker` computation — one query, one clock, no JS arithmetic:

```sql
SELECT heartbeat_at, pid, current_request, current_stage, current_detail,
       last_error, last_error_at,
       (now() - heartbeat_at) < interval '90 seconds' AS alive
  FROM hub.worker_state WHERE id = 1
```

Missing row → `{"alive":false,"last_seen":null,"last_error":null,"last_error_at":null,"pid":null,"current_request":null,"current_stage":null}`. Wrap this query in its own try/catch: if it fails, return the request anyway with `worker: null` rather than 500ing a row the user came to read.

**A request that no longer exists** → `200`,
```json
{"ok":true,"now":"...","request":null,"missing":true,"worker":{...},"last_finished":{...}}
```
**Never 404.** The deployed islands bundle does `if (!d.request) return {finished:true}`, so a null request ends its poll cleanly instead of rejecting. Keeping that shape is why this must be 200.

`last_finished` = newest row with `status IN ('done','error','cancelled')` by id desc; `null` if none. This is the "where did the last run land" line under the button. Costs one extra cheap query; only computed when `id` is absent (page load) or when the requested row is terminal — do it always, the table is tiny.

### 3.2 `GET /api/sync` (no id) and `GET /api/sync?poll=1`

Returns exactly the same body as 3.1 with `request` = newest row by id (`missing:false` if any rows exist), plus `last_finished`.

`poll=1` is **accepted and ignored**. Reason: the islands bundle currently in production sends `${SYNC_API}?poll=1` with no id and ignores its argument (`App.jsx:389`). Home must deploy before islands; this keeps the old bundle honest in the gap. `?poll=1&id=43` is treated as `?id=43`. Remove the compatibility shim only after the islands deploy is verified (it is two lines; leave it for a few weeks).

Note this also fixes PLAN.md defect 2: `?poll=1` no longer returns "whatever is newest".

### 3.3 `POST /api/sync` — enqueue

Body: `{}` or `{"kind":"anki-lingq"}` | `{"kind":"anki-status"}` | `{"kind":"mnemonics","updates":[...]}` | `{"kind":"leech","updates":[...]}` | `{"kind":"cancel","id":N}`.

`anki-status` stays *rejected* by home (`400 unknown sync kind`) — the vault is its only producer today; adding it here would let two surfaces race on a kind that dedupes differently. If he ever wants it from islands, that's a separate decision.

Mnemonic/leech validation is unchanged (≤80 updates, term ≤100, mnemonic ≤500). Everything else: unchanged. Rate limit: none new — the endpoint is token-gated and a single human taps it.

**Dedupe is scoped by job class**, not global:

```sql
-- class expression used in both the lookup and the rewrite
CASE WHEN kind IN ('mnemonics','leech') THEN 'mnemonic' ELSE kind END
```

Rationale: today a 12-minute sync blocks a leech clear, and a leech clear blocks a sync — the panel then says "a sync is already running" and the user polls someone else's row. Classes fix that without letting two Anki writers exist (the worker is serial and the flock is untouched).

The whole POST body runs in one transaction on a checked-out client:

```js
const client = await db.connect()
try {
  await client.query('BEGIN')
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('hub.sync_requests.post'))`)
  // 1  stale-queued replacement (see below), scoped to the same class
  // 2  active lookup: status IN ('queued','running') AND class matches, LIMIT 1
  // 3  insert, or return the active row
  await client.query('COMMIT')
} catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
finally { client.release() }
```

Step 1, stale-queued replacement:

```sql
UPDATE hub.sync_requests
   SET status = 'error',
       summary = 'worker was offline — re-queued',
       finished_at = now()
 WHERE id IN (
   SELECT id FROM hub.sync_requests
    WHERE status = 'queued'
      AND created_at < now() - interval '10 minutes'
      AND (CASE WHEN kind IN ('mnemonics','leech') THEN 'mnemonic' ELSE kind END) = $1
      AND NOT COALESCE((SELECT (now() - heartbeat_at) < interval '90 seconds'
                          FROM hub.worker_state WHERE id = 1), false)
 )
RETURNING id
```

Responses:

```json
{"ok":true,"queued":true,"kind":"anki-lingq","request_id":43}
```
```json
{"ok":true,"queued":false,"deduped":true,"kind":"anki-lingq","request_id":42,
 "message":"a sync is already in progress","request":{...}}
```
```json
{"ok":true,"queued":true,"kind":"anki-lingq","request_id":44,"replaced":[41],
 "message":"replaced a queue entry the worker never picked up"}
```

`queued`, `message`, `request_id` are preserved verbatim from today's shape — `App.jsx:439` and `App.jsx:485` branch on `!d.queued`, so this is a hard compatibility requirement. `request` is new and only helps.

Errors: `400 {"error":"unknown sync kind"}` / `400 {"error":"no mnemonic updates"}` / `400 {"error":"bad id"}` / `401` / `403` / `500 {"error":...}`.

### 3.4 `POST /api/sync` — cancel

```json
{"kind":"cancel","id":43}
```

Answer honestly about what cancel can do: it removes a *queued* request. It cannot stop a Vercel deploy or an Anki media upload mid-flight.

| case | status | body |
|---|---|---|
| was `queued` | 200 | `{"ok":true,"cancelled":true,"id":43}` |
| `running` | 409 | `{"ok":false,"error":"already running — it will finish","id":43,"request":{...}}` |
| terminal (`done`/`error`/`cancelled`) | 200 | `{"ok":true,"cancelled":false,"id":43,"status":"done","error":"already finished"}` |
| no such id | 404 | `{"ok":false,"error":"no such request"}` |
| bad id | 400 | `{"error":"bad id"}` |

Implementation is one atomic statement, no read-then-write:

```sql
UPDATE hub.sync_requests
   SET status = 'cancelled', finished_at = now(), summary = 'cancelled before it ran'
 WHERE id = $1 AND status = 'queued'
RETURNING id
```

If `rowCount` is 0, one follow-up `SELECT status FROM ... WHERE id=$1` decides 404 vs 409 vs already-finished.

`cancelled` is a new terminal status. **Every consumer must treat it as terminal**: islands' `finishText` (designer's file) and any `status !== 'queued' && status !== 'running'` check already do. `publish_state.py` only looks for `'running'`. The worker only claims `'queued'`. No DB constraint exists on status, so there is no DDL for it.

---

## 4. Worker changes

New module `lingq-anki/lingq_anki/hub.py` holds everything below; `sync_watchdog.py` keeps the pipelines and gains a `run` argument. Signatures, concretely:

```python
# lingq_anki/hub.py
DB_URL_PATH = Path.home() / ".home_db_url"

STAGE_ORDER = ("pull","fetch","gen","add","push","build","deploy")
STAGE_LABELS = {...}                    # the default column of the table in §2
MAX_FAILURES = 5
HEARTBEAT_SECONDS = 10
REAP_AFTER = "3 minutes"

def db_connect(tag: str) -> psycopg2.extensions.connection      # connect_timeout=10, application_name=tag
def ensure_schema(conn=None) -> None
def reap_stale(conn, older_than: str = REAP_AFTER) -> list[int]
def claim_next(conn) -> dict | None      # {'id','kind','payload'} or None
def initial_steps(kind: str) -> list[dict]
def update_steps(rid: int, steps: list[dict]) -> bool
def finish(rid, status, summary, log_lines, steps) -> bool
def outbox_write(rid, status, summary, log_lines, steps) -> None
def outbox_flush() -> None
def redact(text: str) -> str             # strips ://user:pass@, caps at 500 chars

class WorkerState:                        # dataclass + threading.Lock
    request_id: int | None
    stage: str | None
    detail: str | None
    last_error: str | None
    last_error_at: str | None

class Run:                                # one claimed request
    def __init__(self, rid: int, kind: str, state: WorkerState)
    def begin(self, key, detail=None)     # state=running, at=now, report()
    def end(self, key, detail=None)       # state=done, report()
    def skip(self, key, reason)           # state=skipped, detail=reason, report()
    def fail(self, key, detail)           # state=error, report()
    def close(self)                       # clears state.request_id
    def report(self)                      # update_steps(self.rid, self.steps) — own short connection

class Heartbeat(threading.Thread):        # daemon; own connection
    interval = HEARTBEAT_SECONDS
    def __init__(self, state: WorkerState)
    def beat(self) -> None
```

### 4.1 Connect per cycle, and the flock

There is **no interaction between the flock and the DB connection.** `fcntl.flock` is on the file descriptor from `open(LOCK_PATH, "w")`, which lives in `main()`'s local `lock` for the process lifetime. The connection's lifecycle is irrelevant to it, and closing a DB connection cannot release the lock. The brief's "without breaking the flock" is a non-issue — the only requirement is that `lock` stays in scope (it does) and that nothing `os.unlink`s `LOCK_PATH`.

New loop:

```python
def main() -> int:
    ...
    lock = open(LOCK_PATH, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another hub-sync worker already holds the lock; exiting", file=sys.stderr)
        return 0

    ensure_schema()                     # idempotent; makes the worker order-independent
    state = WorkerState()
    hb = Heartbeat(state); hb.start()   # beats immediately, then every 10 s
    log(f"watchdog started pid={os.getpid()}")

    failures = 0
    while True:
        try:
            outbox_flush()              # re-deliver any result a dead DB stole
            conn = db_connect("hub-sync:claim")
            try:
                cycle(conn, state)
            finally:
                conn.close()
            failures = 0
        except KeyboardInterrupt:
            return 0
        except Exception as exc:
            failures += 1
            msg = f"{type(exc).__name__}: {redact(str(exc))}"
            log(f"cycle error #{failures}: {msg}")
            with state.lock:
                state.last_error, state.last_error_at = msg, utcnow_iso()
            if failures >= MAX_FAILURES:
                log(f"{failures} consecutive failures — exiting so systemd restarts us")
                return 1
            time.sleep(min(60, 5 * 2 ** (failures - 1)))    # 5,10,20,40,60
            continue
        if args.once:
            break
        time.sleep(POLL_SECONDS)
    return 0
```

Three deliberate properties:
- **A pipeline that returns `"error"` is not a failure.** The row is finished and the connection works; `failures` resets. Only exceptions count.
- **Exit after 5 in a row** (≈2 minutes of backoff) so `Restart=always` finally does something. Distinguishing "the DB is gone" from "the process is deaf" is the whole point: the deaf process never raises, this one exits.
- `log()` once per failure with type+text, never in a bare `except: pass` loop. That alone was 41,785 lines.

The per-cycle connection is also why reaping can't be starved by a dead connection: every 12 s a fresh one either works or the counter moves.

Optional, not doing now: idle backoff (poll 12 s, then 30 s after 5 idle minutes) to cut ~7,200 connects/day to ~1,700. Correctness-neutral; a two-line change if Neon's connection churn ever shows up in metrics.

### 4.2 `finish()` survives a dead connection

```python
def finish(rid, status, summary, log_lines, steps) -> bool:
    body = "\n".join(log_lines)[-4000:]
    sql = """UPDATE hub.sync_requests
                SET status=%s, summary=%s, log=%s, steps=%s::jsonb,
                    finished_at=now(), heartbeat_at=now()
              WHERE id=%s"""
    for attempt in (1, 2, 3):
        try:
            conn = db_connect("hub-sync:report")
            try:
                with conn, conn.cursor() as cur:
                    cur.execute(sql, (status, redact(summary)[:2000], body,
                                      json.dumps(steps, ensure_ascii=False), rid))
                return True
            finally:
                conn.close()
        except Exception as exc:
            log(f"finish({rid}) attempt {attempt} failed: {type(exc).__name__}: {redact(str(exc))}")
            time.sleep(2 * attempt)          # 2s, 4s
    outbox_write(rid, status, summary, log_lines, steps)
    log(f"finish({rid}) gave up — result parked in ~/.hub-sync-outbox/{rid}.json and will be retried")
    return False
```

- **Its own connection**, never the cycle's: a 12-minute pipeline must not depend on a connection opened at claim time.
- **Outbox is the actual guarantee.** `outbox_write` writes `~/.hub-sync-outbox/<rid>.json` (`mode 600`, dir 700) atomically (`tmp` + `os.replace`). `outbox_flush()` at the top of every cycle replays each file through `finish()` and `os.unlink`s it on success. Worst case a result lands one poll late; it never silently vanishes. This is a genuine addition to PLAN.md, which only says "one retry".
- `finish()` also writes `steps`, so the final transition (last step `done` or `error`) is atomic with the status.

### 4.3 The heartbeat thread

`Heartbeat.beat()`, one transaction on its own connection, in this order:

```sql
UPDATE hub.sync_requests SET heartbeat_at = now()
 WHERE id = %(request_id)s AND status = 'running';        -- skipped when idle

INSERT INTO hub.worker_state
  (id, heartbeat_at, started_at, pid, host, current_request, current_stage, current_detail)
VALUES (1, now(), %(boot)s, %(pid)s, %(host)s, %(rid)s, %(stage)s, %(detail)s)
ON CONFLICT (id) DO UPDATE SET
  heartbeat_at    = EXCLUDED.heartbeat_at,
  started_at      = EXCLUDED.started_at,
  pid             = EXCLUDED.pid,
  host            = EXCLUDED.host,
  current_request = EXCLUDED.current_request,
  current_stage   = EXCLUDED.current_stage,
  current_detail  = EXCLUDED.current_detail;
```

plus, when `last_error` is set, `last_error`/`last_error_at` in the same upsert (COALESCE so a good beat doesn't erase the last error; clearing it is explicit). `boot` is a module constant (`utcnow_iso()` at import), so `started_at` is always *this* process's boot.

Properties:
- **10 s cadence**, first beat immediately at start, so `alive` flips true within a second of a restart.
- **Its own connection.** psycopg2 connections are not thread-safe; the main thread must never touch it.
- **It beats while a pipeline blocks.** `subprocess.run` releases the GIL for the whole wait, so a 10-minute `add` still beats every 10 s. The UI can honestly say "in `add`, 6m 12s".
- **It cannot stop the worker.** Every failure is caught; the connection is closed and reopened next beat; at most one log line per minute while the DB is unreachable.
- **`current_request` returns to `null`** via `Run.close()` when the pipeline ends, so "alive but idle" is distinguishable from "alive and on request 43".
- **It runs with `--once` too.** A `--once` run of a real batch can exceed 3 minutes; without the thread the API's reaper would kill the row from under it.
- `daemon=True`; nothing joins it. A blocked beat at process exit is fine.

Cost: one row updated 6×/min = 8,640 updates/day, plus the same on `sync_requests` only while running. Neon autovacuum handles it; note it and move on.

### 4.4 Recording a stage transition (readable within ~3 s)

```python
def update_steps(rid, steps) -> bool:
    sql = "UPDATE hub.sync_requests SET steps=%s::jsonb WHERE id=%s"
    # one attempt, then one retry after a fresh connect; returns False, never raises
```

- The authoritative list lives in `Run.steps` in memory; **every transition writes the whole array**. No `jsonb_set`, no read-modify-write, no lost updates, and the row is always a single consistent picture. ~1 KB, ~15 writes per sync.
- Each write is its own short transaction, committed immediately, on `Run`'s own connection (lazily opened, reconnected on failure). So the poller sees `gen: done`, `add: running` on its very next 3 s tick.
- A failed step write **never aborts the pipeline**: it logs, sets `state.last_error`, and continues. The heartbeat still proves liveness; the UI shows the last successfully written step.
- Order inside a pipeline is fixed: `run.begin(key)` → subprocess → `run.end(key)`; on failure `run.fail(key, detail)` then return `("error", ...)`. `begin()` happens *before* the subprocess starts, which is why "running for 9m" is true rather than "pending".

The pipelines gain one argument and lose nothing:

```python
def run_pipeline(run: Run) -> tuple[str, str, list[str]]
def run_status_pipeline(run: Run) -> tuple[str, str, list[str]]
def run_mnemonic_pipeline(run: Run, payload: dict, unleash: bool = False) -> tuple[str, str, list[str]]
```

and `cycle(conn, state)` builds `Run(rid, kind, state)`, dispatches, then `finish(...)` + `run.close()`.

Two real defects fixed while in there:
- **`subprocess.TimeoutExpired`** currently propagates out of `run()` and out of `cycle()` — the row stays `running` and the result is lost. Wrap each stage: `except subprocess.TimeoutExpired: run.fail(key, "timed out"); return "error", f"{KEY} timed out after {n}s", log_lines`. Same for `OSError` on a missing `vercel` binary.
- **`run_pipeline`'s `gen` stage shadows the module-level `gen` name** (`sync_watchdog.py:207` vs `:175`) — harmless today, confusing the moment someone adds error handling around it. Rename while editing.

### 4.5 Reaping by heartbeat

```python
def reap_stale(conn, older_than=REAP_AFTER) -> list[int]:
    with conn.cursor() as cur:
        cur.execute("""
            UPDATE hub.sync_requests
               SET status='error',
                   summary='stalled — the worker stopped reporting',
                   finished_at=now()
             WHERE status='running'
               AND COALESCE(heartbeat_at, started_at) < now() - interval %s
         RETURNING id""", (older_than,))
        ids = [r[0] for r in cur.fetchall()]
    conn.commit()
    return ids
```

- 3 minutes = 18 missed beats, vs the old flat 2 hours. It is called in `claim_next` (same transaction as the claim) **and** from the API's `GET`.
- `COALESCE(heartbeat_at, started_at)` covers the crash-between-commit-and-first-beat case; the claim also sets `heartbeat_at = now()` so a *fresh* claim can never be reaped.
- The API must reap too: **a dead worker cannot reap its own rows**, which is exactly the state the UI needs corrected on page load. That is a hole in PLAN.md §1 as written.
- Only the request-level heartbeat is used, never the global one, so a live worker's row is never yanked. If the heartbeat thread dies while the process lives, the row *is* reaped after 3 min — and that is the correct call: the process is unobservable.
- Steps are left as-is on a reap. The UI renders "failed while at `<last running step>`" from `status:'error'` + the running step. Rewriting the array in SQL would be ugly for no gain.
- If the pipeline later returns normally, `finish()` writes the truth over the reap. Last writer wins, and it is the one that actually knows.

---

## 5. Queue correctness

### The dedupe rule change

| | today (`sync.js:63-68`) | new |
|---|---|---|
| window | `created_at > now() - 2 hours` | none — status is the only rule |
| scope | any kind blocks any kind | per job class |
| a stuck `queued` row | blocks everything for 2 h, silently | replaced after 10 min with no live worker, and the caller is told (`replaced:[41]`) |
| a stuck `running` row | blocks for 2 h | reaped at 3 min by heartbeat, then it's not active any more |
| the caller learns which id | `request_id` of *someone else's* row | same, but now `deduped:true` and the full row are returned too |

Why status-based and not age-based: age is a proxy for "is it still real", and it was wrong in both directions — it blocked a genuinely dead row for two hours and then let 37 and 38 pile up anyway once the window expired.

### What `FOR UPDATE SKIP LOCKED` protects

The claim today:

```sql
SELECT id, kind, payload FROM hub.sync_requests
 WHERE status='queued' ORDER BY created_at LIMIT 1
 FOR UPDATE SKIP LOCKED;
UPDATE hub.sync_requests SET status='running', started_at=now(), heartbeat_at=now(), steps=%s
 WHERE id=%s;
```

- **Protects against two claimers.** Two workers (the service plus someone's `--once`, or a second machine) never see the same row: the first holds the row lock, the second skips it. Claim + mark-running are one transaction, so there is no window where a row is "seen but not owned".
- **Does not protect against two enqueuers.** `FOR UPDATE` locks rows that exist; a POST and a claim can interleave: the API sees no active row, the worker claims the previous one, the API inserts a second → two queued rows for the same class. This is why the POST body holds `pg_advisory_xact_lock(hashtext('hub.sync_requests.post'))`. The worker never inserts, so it can't fight that lock.
- **Does not protect against the vault.** `vault/lib/handlers/anki.js:36` inserts directly into `hub.sync_requests` and dedupes with its own 10-minute window. It can still create a duplicate `anki-status` row when a queued one exists. Consequence: the worker runs the second one as a no-op refresh. Accepted (a unique index would 500 that surface — see §1).
- **Does not protect a claim from a cancel**, but row locks do: cancel's `UPDATE ... WHERE id=N AND status='queued'` waits for the claim transaction and then finds `status='running'` → 0 rows → 409. In the other order, the claim's `SELECT ... WHERE status='queued'` never sees a `cancelled` row. Correct by construction.
- **Does not protect the gap between claim-commit and the first heartbeat.** Covered by `heartbeat_at=now()` in the claim and `COALESCE(heartbeat_at, started_at)` in the reaper.

One hardening: add `AND status='queued'` to the claim's `UPDATE` and treat `rowCount == 0` as "lost the race, return None". Belt and braces; costs nothing.

---

## 6. Watchdog timer

New file `lingq-anki/scripts/check_worker.py` (so it lives with the worker) — run by `hub-sync-watchdog.timer` every 2 minutes.

```python
STALE_SECONDS  = 180      # 3x the API's 90 s, so a blip never restarts a live worker
GRACE_SECONDS  = 600      # never restart twice inside 10 min
STATE_FILE     = Path.home() / ".hub-sync-watchdog.state"   # {"last_restart": epoch}
DB_FILE        = Path(os.environ.get("HUB_DB_URL_FILE") or (Path.home() / ".home_db_url"))
LOG_FILE       = Path.home() / "hub-sync.log"                # same log as the worker
```

Logic, in order:

1. **Read grace state.** If `now - last_restart < GRACE_SECONDS`, log one line and exit 0 *before* touching the DB. This is the anti-restart-storm guard: a worker that crashes at boot must not be restarted forever at 2-minute intervals.
2. **Connect** (`connect_timeout=10`, `application_name='hub-sync-watchdog'`), single attempt. On failure: `log("watchdog: db unreachable — not restarting")`, exit 0. **A Neon blip must never restart the worker.** The worker's own 5-failure exit already covers a long outage, and it does so with backoff rather than a blind `systemctl restart`. Two independent mechanisms, neither of which loops.
3. `SELECT EXTRACT(EPOCH FROM now() - heartbeat_at)::int AS age FROM hub.worker_state WHERE id = 1`
   - **No row** (the worker has never run with the new code): `systemctl is-active --quiet hub-sync`.
     - inactive → restart (subject to grace), log why.
     - active → `log("watchdog: no heartbeat row yet; worker is running on old code — leaving it alone")`, exit 0. Do not restart what you cannot judge; the next home deploy fixes the row.
   - **Row with a future timestamp** (clock skew): treat as alive, exit 0.
4. `age < 180` → exit 0, silent. No log lines on the happy path; this runs 720×/day.
5. `age >= 180` → `sudo -n systemctl restart hub-sync.service`; on success write `{"last_restart": epoch}` and `log(f"watchdog: restarted hub-sync — heartbeat was {age}s stale")`; exit 0.
6. Restart command fails → log + **exit 1** so systemd records the failure. Grace state is *not* written, so the next tick tries again — unless it succeeded and the heartbeat stays stale, in which case grace makes us wait 10 minutes and log "restarted 4 min ago, still stale".

Failure modes, named:
- **DB unreachable** → no restart (step 2). Bounded by the worker's own exit rule.
- **Heartbeat row never written** → judged off `systemctl is-active`, never a blind restart (step 3).
- **The worker is alive but its heartbeat thread is broken** → restarted after 3 min, killing a possibly-running pipeline. That's the intended trade (an unobservable worker is a broken worker), and re-running `sync add` skips already-added cards. Say it in the unit comment.
- **A 12-minute legitimate run** → never restarted, because the thread beats through it (10 s cadence, 3-minute threshold gives 18× margin).

Units. Install from `lingq-anki/deploy/` so they are versioned (a small, deliberate departure from PLAN.md §5 "outside the repos" — otherwise the files exist only on one laptop):

```ini
# lingq-anki/deploy/hub-sync-watchdog.service
[Unit]
Description=Restart hub-sync when its heartbeat goes stale
Documentation=file:///home/poproxxx/Projects/lingq-anki/scripts/check_worker.py
After=network-online.target

[Service]
Type=oneshot
User=poproxxx
Group=poproxxx
Environment=HOME=/home/poproxxx
Environment=TZ=America/Los_Angeles
ExecStart=/home/poproxxx/anki-venv/bin/python3 /home/poproxxx/Projects/lingq-anki/scripts/check_worker.py
```

```ini
# lingq-anki/deploy/hub-sync-watchdog.timer
[Unit]
Description=Check the hub-sync heartbeat every 2 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=120s
AccuracySec=10s
Persistent=true

[Install]
WantedBy=timers.target
```

```ini
# /etc/sudoers.d/hub-sync-watchdog   (chmod 440, visudo -c to verify)
poproxxx ALL=(root) NOPASSWD: /usr/bin/systemctl restart hub-sync.service, /usr/bin/systemctl start hub-sync.service
```

The checker runs as `poproxxx` (it must read a `600` file it owns) and gets exactly two sudo verbs. Do **not** set `NoNewPrivileges=yes` on that unit — it would break sudo.

Also add a header comment to `/etc/systemd/system/hub-sync.service`:

```
# Restart=always only restarts a process that EXITS. The Nov 19 outage was a
# loop that swallowed every exception and never exited, so Restart=always did
# nothing. hub-sync-watchdog.timer is what covers that case; the worker's own
# 5-failure exit is what covers it from the inside.
```

And stop the 2.4 MB log from growing unbounded again: `/etc/logrotate.d/hub-sync` (`size 5M`, `rotate 3`, `compress`, `copytruncate`).

---

## 7. File-by-file

| path | change | new |
|---|---|---|
| `home/lib/db.js` | append the three DDL statements to `ensureSchema()` after line 57 | |
| `home/api/sync.js` | rewrite `handleGet`/`handlePost`; add `cancel`, `worker` query, `last_finished`, advisory-locked POST, stale-queue rewrite, `reapStale` call on GET | |
| `home/sql/001_sync_progress.sql` | the DDL verbatim, with a header saying db.js is canonical | ✅ |
| `lingq-anki/lingq_anki/hub.py` | `db_connect`, `ensure_schema`, `reap_stale`, `claim_next`, `initial_steps`, `update_steps`, `finish`, outbox, `redact`, `WorkerState`, `Run`, `Heartbeat` | ✅ |
| `lingq-anki/sync_watchdog.py` | main loop (per-cycle connect, failure counter, exit 1), `--migrate`, pipelines take `run`, stage transitions, `TimeoutExpired` handling, rename the shadowed `gen` | |
| `lingq-anki/scripts/check_worker.py` | the watchdog check | ✅ |
| `lingq-anki/deploy/hub-sync-watchdog.service` / `.timer` | units, versioned | ✅ |
| `/etc/systemd/system/hub-sync-watchdog.{service,timer}` | installed copies | ✅ |
| `/etc/sudoers.d/hub-sync-watchdog`, `/etc/logrotate.d/hub-sync` | install | ✅ |
| `/etc/systemd/system/hub-sync.service` | comment only; no behaviour change | |
| `islands/src/App.jsx` | **designer owns the markup.** Required by THIS contract: poll `?id=${id}`; handle `request === null` as finished; treat `cancelled` as terminal; render `steps` from `request.steps`; render `worker.alive === false` as the offline line; Cancel posts `{kind:'cancel',id}`. No other file needs the API. | |
| `islands/src/app.css` | designer | |

No changes to: `vault/**`, `lingq_anki/sync.py`, `card_gen.py`, `media.py`, `generate.py`, `publish_state.py`, `home/api/clicks.js`. No new env vars.

---

## 8. Order of work

Every step leaves both surfaces working.

1. **Schema only.** `home/lib/db.js` + `home/sql/001_sync_progress.sql`. Deploy home (`git push origin main` → `.github/workflows/deploy.yml`; verified last run 2026-11-11 success). Hit the endpoint once to run `ensureSchema`. Verify with `\d+`.
2. **API.** `home/api/sync.js`. Deploy home. Old islands bundle keeps working (`?poll=1` → newest; POST shape unchanged). Verify all four GET/POST/cancel shapes with curl.
3. **Worker module + loop, no steps yet.** `hub.py` (connect/claim/heartbeat/reap/finish/outbox), `sync_watchdog.py` main loop and `--migrate`. Stop the service, run `--once` on an empty queue, confirm clean exit and a heartbeat row, restart.
4. **Worker steps.** All three pipelines take `run`; every stage transition writes; `TimeoutExpired` handled. Stop the service, `--once`, restart. One real sync end to end.
5. **API dedupe/cancel refinement** — folded into step 2 if it is one commit; otherwise ship together. Do not ship dedupe before the worker can write `heartbeat_at`, or the "no live worker" check is permanently false and every queued row gets replaced on every tap. → **dedupe and cancel go in step 2, after step 1's schema. The worker order is independent.**
6. **Islands.** Designer's panel + `pollSync(id)`. Deploy islands. Immediately re-deploy with fresh data (§12) so the dashboard isn't stale.
7. **Watchdog timer.** Install script, units, sudoers, logrotate. `daemon-reload`, `enable --now`.
8. **Kill tests** (§11).

Steps 1–2 and 3–4 are independent once step 1's schema is live; if two people work in parallel, 1 → (2 ∥ 4).

---

## 9. Risk register

| risk | likelihood | impact | mitigation | detection |
|---|---|---|---|---|
| Worker deploys before the `steps` column exists → every step write fails | med | low (pipeline still runs) | worker calls `ensure_schema()` at boot; step writes never raise | `journalctl -u hub-sync \| grep "column .* does not exist"` |
| `finish()` fails three times → a 12-min run's result is lost | low | high | own connection + 2 retries + **outbox file replayed next cycle** | `ls ~/.hub-sync-outbox/`; log line "parked in" |
| Auth leakage / widened access | low | high | `x-sync-token` still required on every method; CORS list untouched; cancel cannot touch a running row; no secret is ever returned — `last_error` passes through `redact()` and is capped at 500 chars | curl without the token → 401; grep responses for `://` |
| Shared-surface breakage (vault, publish_state) | low | high | every existing query names its columns; new status `cancelled` is invisible to `publish_state.py` (queries `'running'`) and to `vault/state.js` | load the vault Anki page; `grep -rn "cancelled" ~/Projects/vault` → no hits |
| Vault creates a duplicate `anki-status` row | med | low | accepted: second run is a no-op; no unique index, by design | `select kind,count(*) from hub.sync_requests where status in ('queued','running') group by 1` |
| Two POSTs double-insert | low | med | `pg_advisory_xact_lock` around the whole POST body | insert a 200 ms sleep, fire two curls, expect one row |
| Heartbeat thread dies silently → row reaped mid-run, then finished anyway | low | low | 18× margin; `finish()` overwrites the reap | alerts on `status='error' AND summary like 'stalled%'` for a run that later shows `done` |
| Watchdog restarts a healthy worker (heartbeat thread broken) | low | med (kills the run) | 180 s threshold; 10-min grace; verified beats through a real 12-min run | `grep watchdog ~/hub-sync.log` |
| Watchdog restart loop during a Neon outage | low | med | DB-unreachable → exit 0, never restart; worker's own bounded 5-failure exit | watchdog log lines |
| Islands git-push deploy ships stale `public/data.json` | **high** | low (visible) | after pushing islands, re-deploy from kairi with fresh generated data (§12) | dashboard numbers vs `review.json` mtime |
| Neon connection churn (3 connections/cycle) | med | low | `application_name` per connection makes it visible; optional idle backoff | Neon dashboard connections graph; `pg_stat_activity` |
| `hub-sync.log` grows unbounded again | med | low | logrotate; one line per failure, not per loop | `ls -l ~/hub-sync.log` |
| Deploy failure (Actions) | low | med | fall back to `cd ~/Projects/home && VERCEL_TOKEN=$(cat ~/.vercel_token) npx vercel --prod --yes`; kairi has no global git identity — set per repo before any commit | `curl .../api/sync` after deploy |

---

## 10. Rollback

| step | rollback | data |
|---|---|---|
| 1 schema | `git revert` the db.js commit and redeploy; or simply leave the columns — they are additive and unread by old code | none lost. No drops |
| 2 API | `git revert`; old handler reads the same columns and ignores `steps`/`heartbeat_at` | rows inserted by the new POST remain valid (`status='queued'`, `steps` NULL) |
| 3–4 worker | `git checkout` the two files in `~/Projects/lingq-anki` and `sudo systemctl restart hub-sync` | a row left `running` by a rollback mid-run is reaped by the old 2-hour rule, or manually: `UPDATE hub.sync_requests SET status='error', finished_at=now(), summary='rolled back' WHERE status='running'` |
| 5 islands | `git revert` + redeploy | none |
| 6 watchdog | `sudo systemctl disable --now hub-sync-watchdog.timer`; units and sudoers can stay inert | none |
| outbox | delete `~/.hub-sync-outbox/*.json` only after pasting the contents into the row by hand | the file *is* the data — never delete before delivery |

Hard rule: **no `DROP COLUMN`, no `DROP TABLE` in this release.** If `hub.worker_state` must go, that is a later, separate change.

---

## 11. Verification matrix

```bash
# --- syntax gates
cd ~/Projects/home && npx -y esbuild api/sync.js lib/db.js --bundle --platform=node --outfile=/dev/null
cd ~/Projects/lingq-anki && ~/anki-venv/bin/python3 -m py_compile sync_watchdog.py lingq_anki/hub.py scripts/check_worker.py

# --- schema, after the home deploy + one request
psql "$(cat ~/.home_db_url)" -c '\d+ hub.sync_requests' -c '\d+ hub.worker_state'
#   expect: steps jsonb, heartbeat_at timestamptz; worker_state with 10 columns, PK id
~/anki-venv/bin/python3 ~/Projects/lingq-anki/sync_watchdog.py --migrate   # must be a no-op, exit 0
psql "$(cat ~/.home_db_url)" -c '\d+ hub.worker_state'                      # unchanged after --migrate

# --- API
H=https://home-lilac-five.vercel.app
T=$(grep '^SYNC_TOKEN=' ~/Projects/home/.env.local | cut -d= -f2-)
curl -sS "$H/api/sync" -H "x-sync-token: $T" | jq '{missing, request: .request.id, worker}'
curl -sS "$H/api/sync?poll=1" -H "x-sync-token: $T" | jq .request.id          # === no-id result
curl -sS "$H/api/sync?id=999999" -H "x-sync-token: $T" | jq .                # 200, request:null, missing:true
curl -sS "$H/api/sync?id=abc" -H "x-sync-token: $T" | jq .                    # 400 bad id
curl -sS "$H/api/sync" | jq .                                                 # 401
curl -sS -X POST "$H/api/sync" -H "x-sync-token: $T" -H 'content-type: application/json' -d '{}' | jq .
curl -sS -X POST "$H/api/sync" -H "x-sync-token: $T" -H 'content-type: application/json' -d '{}' | jq .
#   second call: queued:false, deduped:true, same request_id
curl -sS -X POST "$H/api/sync" -H "x-sync-token: $T" -H 'content-type: application/json' \
     -d '{"kind":"leech","updates":[{"term":"x","mnemonic":"y"}]}' | jq .     # queued:true — different class

# --- worker, one real run (expect 4-5 min for a 0-new-word sync, 10-12 for a batch)
curl -sS -X POST "$H/api/sync" -H "x-sync-token: $T" -H 'content-type: application/json' -d '{}' | jq -r .request_id
ID=<that id>
watch -n3 "curl -sS '$H/api/sync?id=$ID' -H 'x-sync-token: $T' | jq -c '{s:.request.status, el:.request.elapsed_seconds, w:.worker.alive, step:(.request.steps[]?|select(.state==\"running\")|.key)}'"
psql "$(cat ~/.home_db_url)" -c "select id,status,heartbeat_at,now()-heartbeat_at as beat_age from hub.sync_requests order by id desc limit 1"
psql "$(cat ~/.home_db_url)" -c "select id,status,finished_at from hub.sync_requests where id=$ID"
#   steps must advance with no gap > ~30s inside a stage; heartbeat_at never older than ~15s while running

# --- cancel a queued row
curl -sS -X POST "$H/api/sync" -H "x-sync-token: $T" -H 'content-type: application/json' -d '{"kind":"cancel","id":<queued id>}' | jq .
#   and against a running id: 409

# --- KILL TEST 1: offline is visible in 90 s, and the queue drains by itself
sudo systemctl stop hub-sync
curl -sS -X POST "$H/api/sync" -H "x-sync-token: $T" -H 'content-type: application/json' -d '{}' | jq -r .request_id
#   within 90 s: GET ?id=<id> -> worker.alive=false, request.status="queued", steps=null
#   the panel shows the offline line and a Cancel button
sudo systemctl start hub-sync
#   within ~12 s: status -> running, steps appear; within 12 min: done

# --- KILL TEST 2: a dead connection mid-run must not need a restart
#   (run this during a real word batch, i.e. inside `add`)
psql "$(cat ~/.home_db_url)" -c "select application_name,pid,state from pg_stat_activity where application_name like 'hub-sync/%' or application_name='hub-sync'"
psql "$(cat ~/.home_db_url)" -c "select pg_terminate_backend(pid) from pg_stat_activity where application_name like 'hub-sync/%'"
journalctl -u hub-sync -f     # expect a "finish/report reconnect" line at most; NO 'connection already closed' loop
tail -f ~/hub-sync.log
#   expectation: heartbeat resumes within 10 s (beat_age back under 15 s), the run finishes 'done',
#   and `systemctl status hub-sync` still shows the SAME Main PID (no restart happened)

# --- KILL TEST 3: the outbox (optional, direct)
HUB_DB_URL_FILE=/nonexistent ~/anki-venv/bin/python3 - <<'PY'
import sys; sys.path.insert(0,'/home/poproxxx/Projects/lingq-anki')
from lingq_anki import hub
hub.finish(999999, 'done', 'outbox test', ['x'], [])
PY
ls -l ~/.hub-sync-outbox/            # 999999.json exists
#   then remove DB_URL override and let one cycle pass -> file is replayed and deleted

# --- watchdog
sudo systemctl list-timers hub-sync-watchdog.timer
sudo systemctl stop hub-sync
sudo systemctl start hub-sync-watchdog.service     # manual tick
sudo journalctl -u hub-sync-watchdog -n 20
#   first tick: nothing ("no stale heartbeat" / grace). After an edit that forces staleness:
#   expect ONE restart line, a fresh heartbeat, and no second restart within 10 min
HUB_DB_URL_FILE=/nonexistent ~/anki-venv/bin/python3 ~/Projects/lingq-anki/scripts/check_worker.py; echo "exit=$?"
#   expect "db unreachable — not restarting", exit 0, worker untouched

# --- both surfaces + mobile
#   islands: #/ review panel at 390px, cancel button >= 44px, steps stack, offline line renders
#   vault: open the Anki page -> still shows the newest hub request; no 500
psql "$(cat ~/.home_db_url)" -c "select kind,status,count(*) from hub.sync_requests where kind in ('anki-status','anki-lingq') group by 1,2 order by 1,2"
```

---

## 12. Deploy & env

- **No new env vars.** `DATABASE_URL` and `SYNC_TOKEN` already exist in home's Vercel env; `VITE_SYNC_TOKEN` in islands'. Confirm before step 2: `cd ~/Projects/home && VERCEL_TOKEN=$(cat ~/.vercel_token) npx vercel env ls production`.
- **home** deploys two ways today and both work: `git push origin main` triggers `.github/workflows/deploy.yml` (last run 2026-11-11, success); fallback `npx vercel --prod --yes` from `~/Projects/home`. kairi has no global git identity — `git -C ~/Projects/home config user.email/user.name` before committing.
- **islands** also has a working Actions deploy (last run 2026-11-17), **but** the live data comes from `generate.py` writing `public/data.json` + `public/review.json` into a dirty tree, which the *worker* ships with `vercel --prod`. A plain `git push` publishes whatever is committed — older data. So after pushing the islands UI: `cd ~/Projects/islands && ~/anki-venv/bin/python3 generate.py && VERCEL_TOKEN=$(cat ~/.vercel_token) npx vercel --prod --yes`. Do **not** commit the generated JSON.
- Order: home (1) → verify `\d` → worker (2) → islands (3) → watchdog (4). Home first is mandatory: the worker's step writes need the column, and the old islands bundle needs the `?poll=1` shim.
- Post-deploy checks: the four curls in §11, `systemctl status hub-sync` shows a restart with a new PID and a `watchdog started pid=` line, `psql ... -c "select * from hub.worker_state"` shows a beat within 10 s.
- No Vercel project settings change, no build flags, no `vercel.json` change.

---

## 13. Definition of done

1. `hub.sync_requests` has `steps`, `heartbeat_at`; `hub.worker_state` has exactly one row, updated every 10 s ±1.
2. Tapping Sync on islands advances a seven-step ladder in the panel, each transition visible within 3 s, skipped stages carrying a reason.
3. `GET ?id=N` returns the row you asked for. `?poll=1` still works. A missing id returns `200 request:null missing:true`.
4. With the worker stopped, the panel says kairi is offline within 90 s and offers Cancel; starting the worker drains the queued row with no tap.
5. Killing every `hub-sync/*` backend mid-run does not change the Main PID, the heartbeat resumes within 10 s, and the run still ends `done` with its summary.
6. Five consecutive cycle failures exit the process and systemd restarts it — observable as ≥2 PIDs in `journalctl -u hub-sync` without a manual `systemctl restart`.
7. A `running` row with no heartbeat for 3 minutes reads `error`/`stalled`, not "running" for two hours.
8. Two identical POSTs produce one row; a POST with a >10-minute queued row and a dead worker replaces it and says so.
9. The watchdog timer is enabled, has restarted the worker exactly once in a forced test, and does nothing when the DB is unreachable.
10. Vault Anki page and `publish_state.py` still work; no query in either needed editing.

---

## 14. Open questions

1. **Per-word progress inside `add`** (the 10-minute stage). Default: **no** — heartbeat + `current_stage` is enough, and it needs a change inside `sync.py`. If he wants "11 of 15 words", the hook is `sync.py:108-133` (the per-card loop): write `~/.hub-sync-progress` every card, and have `Heartbeat` read it into `current_detail`. ~8 lines, isolated. Say the word and it's step 9.
2. **Class-scoped dedupe** (a leech no longer blocked by a sync). Default: **yes** — it's the behaviour he actually wants and the worker is serial either way.
3. **Per-kind label overrides** so a mnemonic run doesn't say "write the cards (AI)". Default: **yes**; keys stay fixed.
4. **Cancel while running** → 409, no kill. Default: **yes**; killing a mid-`add` run risks a half-written collection for no gain.
5. **Idle poll backoff** (12 s → 30 s after 5 idle minutes) to cut Neon connects 4×. Default: **no, not now**.

---

## 15. What I think is wrong in the plan as written

1. **`hub.worker_state.log_line` cannot be populated.** `run()` captures subprocess output with `capture_output=True` and it only reaches the variable when the process exits — the heartbeat thread has nothing to read during the 10-minute `add`. Writing `log_line` would guarantee a permanently empty field. Replace it with `current_stage` + `current_detail` (from the step list). This plan does.
2. **"Reap stale running rows" inside the worker is insufficient.** A dead worker cannot reap its own rows — the exact Nov 19 state. The reap must also run on the API's `GET`; otherwise the panel shows a 3-minute-old "running" row as running until someone restarts the worker. Fixed in §3.
3. **"POST dedupe … replaced" as written double-inserts under concurrency.** Three Postgres round-trips (select, update, insert) with no lock means two taps 50 ms apart both see "nothing active". The advisory lock is not optional. Fixed in §3.3.
4. **The dedupe is described as global.** Global dedupe is what makes the panel say "a sync is already running" when the thing running is a leech clear — and then poll the wrong row. Class-scoped is both simpler to reason about and fixes a real complaint.
5. **`?poll=1` is not mentioned.** It is in production right now and ignores its id. If home ships `?id` only, the live islands bundle keeps returning the newest row and the "37 vs 38" lie persists until the islands deploy. Keep no-id = newest. Verified in `App.jsx:389`.
6. **"No percentage bar" is right, but `elapsed` needs a server clock.** kairi and Neon disagree by seconds at best; the UI must base the ticking clock on the returned `elapsed_seconds` + `now`, not on `started_at`. Otherwise the timer jumps backwards on every poll.
7. **Minor but real:** `finish()` "with one retry" is not enough for a 12-minute run. One retry plus an on-disk outbox is the difference between "lost" and "late". §4.2.
8. **`subprocess.TimeoutExpired` is unhandled today** and produces exactly the symptom this whole plan exists to kill: a row stuck `running` with no result. It must be caught per stage, not left to the outer loop.
9. **"Watchdog every 2 minutes, restart if heartbeat older than 180 s"** needs the two guards (DB unreachable → do nothing; 10-minute restart grace) or it becomes a second outage source: a Neon blip would restart-loop the worker, and a worker that crashes at boot would be restarted every 2 minutes forever.
10. **"Unit file comment saying why Restart=always is not enough"** — agree, but the reason is worth stating precisely: systemd restarts an *exit*, and the old loop provably never exited. The fix is not a stronger `Restart=`; it is making the worker either exit or be observable. Both halves are in this plan.
</subagent>