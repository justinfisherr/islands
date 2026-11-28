import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PushCta from "./components/PushCta.jsx";

const SYNC_API = "https://home-lilac-five.vercel.app/api/sync";
const SYNC_TOKEN = import.meta.env.VITE_SYNC_TOKEN || "";
const LEVEL_TOKEN = import.meta.env.VITE_LEVEL_TOKEN || "";

const POS_META = {
  verb: ["동사", "Verbs"],
  adjective: ["형용사", "Adjectives"],
  noun: ["명사", "Nouns"],
  adverb: ["부사", "Adverbs"],
  pronoun: ["대명사", "Pronouns"],
  determiner: ["관형사", "Determiners"],
  numeral: ["수사", "Numerals"],
  particle: ["조사", "Particles"],
  interjection: ["감탄사", "Interjections"],
  affix: ["접사", "Affixes"],
  other: ["기타", "Other"],
};
const POS_ORDER = Object.keys(POS_META);

function mint(health) {
  const a = 0.4 + 0.6 * Math.min(1, Math.max(0, health));
  return `rgba(79,195,161,${a.toFixed(2)})`;
}

// --- Korean fuzzy matching -------------------------------------------------
// Compare a reference headword to the words actually in the deck, accepting
// real conjugation contractions (흐리다↔흐려요, 끼다↔껴요, 배우다↔배워요) while
// refusing lookalikes (개 vs 가, 오르다 vs 오전).
const VOWEL_PAIRS = new Set([
  '19,6', '6,19', // ㅣ ↔ ㅕ
  '13,14', '14,13', // ㅜ ↔ ㅝ
  '8,9', '9,8', // ㅗ ↔ ㅘ
  '17,0', '0,17', // ㅡ ↔ ㅏ
]);

function normKo(raw) {
  let s = String(raw || '').replace(/\d+$/, '');
  s = s.replace(/[\s.,!?…'"“”·]/g, '');
  s = s.replace(/(습니다|니다)$/, '');
  s = s.replace(/(어요|아요|해요|예요|이에요)$/, '');
  s = s.replace(/요$/, '');
  s = s.replace(/하다$/, '');
  s = s.replace(/다$/, '');
  return s;
}

function sylParts(ch) {
  const c = ch.charCodeAt(0) - 0xac00;
  if (c < 0 || c > 11171) return null;
  return [Math.floor(c / 588), Math.floor((c % 588) / 28), c % 28];
}

function stemCompatible(a, b) {
  if (!a || !b || a.length !== b.length || a.slice(0, -1) !== b.slice(0, -1)) return false;
  const sa = sylParts(a[a.length - 1]);
  const sb = sylParts(b[b.length - 1]);
  if (!sa || !sb) return a === b;
  if (sa[0] !== sb[0] || sa[2] !== sb[2]) return false;
  return sa[1] === sb[1] || VOWEL_PAIRS.has(`${sa[1]},${sb[1]}`);
}

function isPredicate(w) {
  return /[다요]$/.test(w.term || '') || /[다요]$/.test(w.base_form || '');
}

function buildMatcher(words) {
  const buckets = new Map();
  const exact = new Map();
  for (const w of words.values()) {
    for (const src of [w.term, w.base_form]) {
      const k = normKo(src);
      if (!k) continue;
      if (!exact.has(k)) exact.set(k, w);
      const bk = `${k.length}:${k[0]}`;
      if (!buckets.has(bk)) buckets.set(bk, []);
      buckets.get(bk).push({ k, w });
    }
  }
  const posOk = (w, pos) => (pos === 'verb' || pos === 'adjective' ? isPredicate(w) : true);
  return function find(refTerm, pos) {
    const rk = normKo(refTerm);
    if (!rk) return null;
    const ex = exact.get(rk);
    if (ex && posOk(ex, pos)) return ex;
    const bucket = buckets.get(`${rk.length}:${rk[0]}`) || [];
    for (const { k, w } of bucket) {
      if (stemCompatible(rk, k) && posOk(w, pos)) return w;
    }
    return null;
  };
}

const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function buildWeeks(byDay, days = 133) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - (days - 1));
  const cells = [];
  for (let i = 0; i < start.getDay(); i += 1) cells.push(null);
  for (let i = 0; i < days; i += 1) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const key = ymd(d);
    cells.push({ key, count: byDay[key] || 0 });
  }
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

function heatClass(n) {
  return n === 0 ? "" : n < 5 ? "l1" : n < 10 ? "l2" : n < 20 ? "l3" : "l4";
}

function computeStreak(byDay) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  let i = byDay[ymd(d)] ? 0 : 1;
  let streak = 0;
  for (; i < 800; i += 1) {
    const t = new Date(d);
    t.setDate(d.getDate() - i);
    if ((byDay[ymd(t)] || 0) > 0) streak += 1;
    else break;
  }
  return streak;
}

const fmtDate = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

// ---- sync panel: one vocabulary, two maps. Nothing else names a stage. ----
const SYNC_ORDER = ["pull", "fetch", "gen", "add", "push", "build", "deploy"];
const SYNC_LABELS = {
  pull: "pull review progress from AnkiWeb",
  fetch: "fetch tagged words from LingQ",
  gen: "write the cards (AI)",
  add: "add to Anki + fetch audio/images",
  push: "push new cards to AnkiWeb",
  build: "rebuild the dashboard data",
  deploy: "deploy to Vercel",
};
const SYNC_HEAD = {
  pull: "Pulling review progress from AnkiWeb",
  fetch: "Fetching tagged words from LingQ",
  gen: "Writing the cards",
  add: "Adding to Anki, fetching audio and images",
  push: "Pushing new cards to AnkiWeb",
  build: "Rebuilding the dashboard data",
  deploy: "Deploying to Vercel",
};
const STATE_CLASS = { pending: "waiting", running: "running", done: "done", skipped: "skipped", error: "failed" };
const STATE_WORD = { pending: "waiting", running: "running", done: "done", skipped: "skipped", error: "failed" };

function fmtClock(sec) {
  const total = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function fmtDur(sec) {
  const total = Math.max(0, Math.floor(sec || 0));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m}m ${String(s).padStart(2, "0")}s` : `${m}m`;
}

function relAgo(iso) {
  if (!iso) return null;
  const delta = (Date.now() - Date.parse(iso)) / 1000;
  if (delta < 45) return "just now";
  if (delta < 3600) return `${Math.max(1, Math.round(delta / 60))} minutes ago`;
  if (delta < 86400) {
    const h = Math.round(delta / 3600);
    return h === 1 ? "1 hour ago" : `${h} hours ago`;
  }
  const days = Math.round(delta / 86400);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

// Own interval so the 1-second tick never re-renders the 2000-cell grid.
// Seeded from the server's elapsed_seconds + `now`; frozen whenever the data
// stops, because a clock that keeps counting on no data is the lie being removed.
function Elapsed({ seconds, since, frozen, className, prefix, format }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    if (frozen || seconds == null) return undefined;
    const iv = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [frozen, seconds, since]);
  if (seconds == null) return null;
  const secs = seconds + (frozen ? 0 : Math.max(0, (nowMs - since) / 1000));
  const shown = format === "dur" ? fmtDur(secs) : fmtClock(secs);
  return (
    <span className={className} role="timer" aria-label={`${Math.round(secs)} seconds elapsed`}>
      {prefix ? `${prefix}${shown}` : shown}
    </span>
  );
}

function StepMark({ state }) {
  const cls = STATE_CLASS[state] || "waiting";
  return (
    <svg className={`mark ${cls}`} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none">
      {cls === "done" && (
        <path d="M3 8.5 L6.5 12 L13 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {cls === "running" && <circle cx="8" cy="8" r="5" fill="currentColor" />}
      {cls === "waiting" && <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />}
      {cls === "skipped" && <path d="M3 8 H13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />}
      {cls === "failed" && <path d="M5 5 L11 11 M11 5 L5 11" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />}
    </svg>
  );
}

function StageRow({ step, live, duration, showDetail }) {
  const state = step.state || "pending";
  const cls = STATE_CLASS[state] || "waiting";
  return (
    <li className={`syncstep ${cls}`}>
      <StepMark state={state} />
      <span className="t">{SYNC_LABELS[step.key]}</span>
      <span className="d">
        {cls === "running" && live && step.at ? (
          <Elapsed seconds={0} since={Date.parse(step.at)} className="dclock" format="dur" />
        ) : cls === "done" && duration != null ? (
          fmtDur(duration)
        ) : null}
      </span>
      {showDetail && step.detail && <span className="sub">{step.detail}</span>}
      <span className="slive2">
        {cls === "skipped" ? `skipped: ${step.detail || "not used"}` : STATE_WORD[state] || "waiting"}
      </span>
    </li>
  );
}

function LeechMark({ className = "" }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      width="18"
      height="18"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 5c3.6 0 5.2 2.2 5.2 5.6 0 3.5 2.3 5.9 5.8 5.9 2.7 0 4-1.6 4-3.4 0-1.6-1.2-2.6-2.6-2.6S14 11.4 14 12.8" />
      <path d="M4 5v3.2" />
    </svg>
  );
}

export default function App() {
  const [data, setData] = useState(null);
  const [vocab, setVocab] = useState(null);
  const [loadErr, setLoadErr] = useState(false);
  const [reloading, setReloading] = useState(false);

  const [syncOpen, setSyncOpen] = useState(false);
  const [syncTrackId, setSyncTrackId] = useState(null);
  const [sync, setSync] = useState({
    req: null,
    worker: null,
    last: null,
    now: null,
    posting: false,
    cancelling: false,
    lost: false,
    error: "",
    note: "",
    noteErr: false,
  });
  const pillRef = useRef(null);

  const [levelState, setLevelState] = useState("idle"); // idle | loading | done | error
  const [levelResult, setLevelResult] = useState(null);
  const [levelError, setLevelError] = useState("");
  const [openSentences, setOpenSentences] = useState(() => new Set());
  const pendingRef = useRef(false);

  const toggleSentence = useCallback((i) => {
    setOpenSentences((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }, []);

  const [review, setReview] = useState(null);
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  const [posFilter, setPosFilter] = useState("all");
  const [expanded, setExpanded] = useState(null);
  const [rate, setRate] = useState(10);
  const [leechEdits, setLeechEdits] = useState({});
  const [leechBusy, setLeechBusy] = useState("");
  const [leechStatus, setLeechStatus] = useState("");
  const [leechError, setLeechError] = useState("");

  const load = useCallback(() => {
    setLoadErr(false);
    setReloading(true);
    Promise.all([fetch("data.json"), fetch("vocab.json"), fetch("review.json")])
      .then(async ([a, b, c]) => {
        if (!a.ok || !b.ok || !c.ok) throw new Error("load failed");
        return [await a.json(), await b.json(), await c.json()];
      })
      .then(([d, v, r]) => {
        setData(d);
        setVocab(v);
        setReview(r);
      })
      .catch(() => setLoadErr(true))
      .finally(() => setReloading(false));
  }, []);

  useEffect(load, [load]);

  // /w/<term> is what a word notification opens. Narrow the browser to that
  // word and expand it, so the tap lands straight on the meaning.
  useEffect(() => {
    const match = window.location.pathname.match(/^\/w\/(.+)$/);
    if (!match) return;
    let term = match[1];
    try {
      term = decodeURIComponent(term);
    } catch {
      /* keep the raw value */
    }
    setQuery(term);
    setExpanded(term);
    const id = setTimeout(() => {
      const el = document.getElementById("words");
      if (el) el.scrollIntoView({ block: "start" });
    }, 400);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim().toLowerCase()), 180);
    return () => clearTimeout(t);
  }, [query]);

  const words = useMemo(() => {
    if (!data) return new Map();
    const m = new Map();
    for (const dom of data.domains || []) {
      for (const isl of dom.islands || []) {
        for (const w of isl.words || []) {
          if (w.term && !m.has(w.term)) m.set(w.term, w);
        }
      }
    }
    return m;
  }, [data]);

  const deck = useMemo(() => {
    const terms = Array.from(words.keys());
    let fresh = 0,
      longest = 0;
    for (const w of words.values()) {
      if (w.status === "new") fresh += 1;
      if (w.status === "review" && (w.interval_days || 0) > longest) {
        longest = w.interval_days || 0;
      }
    }
    const struggling = Array.from(words.values())
      .filter(
        (w) =>
          !w.leech &&
          (w.status === "learning" ||
            (w.status === "review" && (w.interval_days || 0) <= 1)),
      )
      .sort((a, b) => (a.interval_days || 0) - (b.interval_days || 0));
    return { terms, fresh, longest, struggling };
  }, [words]);

  const leeches = useMemo(() => {
    if (Array.isArray(data?.leeches)) return data.leeches;
    return Array.from(words.values())
      .filter((w) => w.leech)
      .sort((a, b) => (b.lapses || 0) - (a.lapses || 0));
  }, [data, words]);

  const refMatches = useMemo(() => {
    if (!vocab || !words.size) return new Map();
    const find = buildMatcher(words);
    const m = new Map();
    for (const e of vocab) {
      const w = find(e.t, e.p);
      if (w) m.set(e.t, w);
    }
    return m;
  }, [vocab, words]);

  const coverage = useMemo(() => {
    if (!vocab || !words.size) return { known: 0, total: 0, extra: 0 };
    const matchedDeck = new Set();
    for (const w of refMatches.values()) matchedDeck.add(w.term);
    const extra = deck.terms.filter((t) => !matchedDeck.has(t)).length;
    return { known: refMatches.size, total: vocab.length, extra };
  }, [vocab, words, deck, refMatches]);

  const groups = useMemo(() => {
    if (!vocab) return [];
    const buckets = new Map();
    for (const e of vocab) {
      if (!buckets.has(e.p)) buckets.set(e.p, []);
      buckets.get(e.p).push(e);
    }
    return POS_ORDER.filter((p) => buckets.has(p)).map((p) => {
      const items = buckets.get(p);
      const known = items.filter((e) => refMatches.has(e.t)).length;
      return { p, ko: POS_META[p][0], en: POS_META[p][1], items, known };
    });
  }, [vocab, refMatches]);

  // ---- habits ----
  const weeks = useMemo(() => (review ? buildWeeks(review.by_day) : []), [review]);
  const streak = useMemo(() => (review ? computeStreak(review.by_day) : 0), [review]);
  const buckets = useMemo(() => {
    const defs = [
      ["new", 0, 0],
      ["1–3d", 1, 3],
      ["4–7d", 4, 7],
      ["8–14d", 8, 14],
      ["15–30d", 15, 30],
      ["30d+", 31, 1e9],
    ];
    const counts = defs.map(([l]) => ({ l, n: 0 }));
    for (const w of words.values()) {
      const iv = w.interval_days || 0;
      if (w.status !== "review" || iv <= 0) counts[0].n += 1;
      else {
        const idx = defs.findIndex(([, lo, hi], i) => i > 0 && iv >= lo && iv <= hi);
        counts[idx < 0 ? 5 : idx].n += 1;
      }
    }
    return counts;
  }, [words]);
  const bucketMax = Math.max(1, ...buckets.map((b) => b.n));

  // ---- word browser ----
  const allWords = useMemo(() => {
    if (!vocab) return [];
    const list = vocab.map((e) => ({
      t: e.t,
      pos: e.p,
      expl: e.e,
      rank: e.r,
      known: refMatches.has(e.t),
      word: refMatches.get(e.t) || null,
      leech: !!refMatches.get(e.t)?.leech,
    }));
    const covered = new Set([...refMatches.values()].map((w) => w.term));
    for (const w of words.values()) {
      if (!covered.has(w.term)) {
        list.push({ t: w.term, pos: "", expl: w.meaning || "", rank: null, known: true, word: w, leech: !!w.leech });
      }
    }
    return list;
  }, [vocab, refMatches, words]);

  const results = useMemo(() => {
    const rs = allWords.filter((e) => {
      if (filter === "known" && !e.known) return false;
      if (filter === "unknown" && e.known) return false;
      if (filter === "leech" && !e.leech) return false;
      if (posFilter !== "all" && e.pos !== posFilter) return false;
      if (q) {
        const hay = `${e.t} ${e.known ? e.word?.meaning || "" : ""} ${e.expl || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return rs.slice(0, 80);
  }, [allWords, filter, posFilter, q]);

  // ---- pace ----
  const paceTargets = useMemo(
    () =>
      [250, 500, 1000, 2000].map((target) => {
        const weeks = Math.max(0, Math.ceil((target - coverage.known) / rate));
        const d = new Date();
        d.setDate(d.getDate() + weeks * 7);
        return { target, weeks, date: fmtDate(d) };
      }),
    [coverage.known, rate],
  );

  // Shadow lives on its own page now; the old #shadow deep links still land.
  useEffect(() => {
    const h = window.location.hash || "";
    if (!h.startsWith("#shadow")) return;
    const m = /^#shadow\/round\/(\d+)$/.exec(h);
    window.location.replace(m ? `/shadow?round=${m[1]}` : "/shadow");
  }, []);

  // /?word=<term> from the shadow board: open that word in the browser. The row
  // is keyed by the reference term, and the list is cut at 80, so seed the search
  // with the row's own term or the expansion would have nothing to sit in.
  useEffect(() => {
    const term = new URLSearchParams(window.location.search).get("word");
    if (!term || !words.has(term)) return;
    const row = allWords.find((e) => e.t === term || e.word?.term === term);
    if (!row) return;
    setQuery(row.t);
    setExpanded(row.t);
    document.getElementById("words")?.scrollIntoView();
  }, [words, allWords]);

  // ---- sync ----
  const getSync = useCallback(
    (id) =>
      fetch(`${SYNC_API}${id != null ? `?id=${id}` : ""}`, {
        cache: "no-store",
        headers: { "x-sync-token": SYNC_TOKEN },
      }).then((r) => (r.ok ? r.json() : Promise.reject(new Error("http " + r.status)))),
    [],
  );

  const applySnapshot = useCallback((d) => {
    setSync((s) => ({
      ...s,
      req: d.request || null,
      worker: d.worker || null,
      last: d.last_finished || null,
      now: d.now || null,
      lost: false,
    }));
  }, []);

  // Follow one request by id, every 3 s, until it is terminal. `?poll=1` is
  // gone: the page always asks about the same run the button started.
  useEffect(() => {
    if (syncTrackId == null) return undefined;
    let stopped = false;
    let fails = 0;
    let timer;
    const tick = () => {
      getSync(syncTrackId)
        .then((d) => {
          if (stopped) return;
          fails = 0;
          applySnapshot(d);
          const st = d.request && d.request.status;
          if (!d.request || (st !== "queued" && st !== "running")) {
            if (st === "done") load();
            setSyncTrackId(null);
            return;
          }
          timer = setTimeout(tick, 3000);
        })
        .catch(() => {
          if (stopped) return;
          fails += 1;
          if (fails >= 2) setSync((s) => ({ ...s, lost: true }));
          timer = setTimeout(tick, 3000);
        });
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [syncTrackId, getSync, applySnapshot, load]);

  // Opening the disclosure shows where the last run landed, and picks up an
  // active one without a second tap.
  useEffect(() => {
    if (!syncOpen) return undefined;
    let stopped = false;
    getSync()
      .then((d) => {
        if (stopped) return;
        applySnapshot(d);
        if (d.request && (d.request.status === "queued" || d.request.status === "running")) {
          setSyncTrackId(d.request.id);
        }
      })
      .catch(() => {});
    return () => {
      stopped = true;
    };
  }, [syncOpen, getSync, applySnapshot]);

  const runSync = useCallback(() => {
    setSync((s) => ({ ...s, posting: true, error: "", note: "", noteErr: false, lost: false }));
    fetch(SYNC_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sync-token": SYNC_TOKEN },
      body: "{}",
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("http " + r.status))))
      .then((d) => {
        if (!d.ok) throw new Error(d.error || "could not start the sync");
        setSync((s) => ({
          ...s,
          posting: false,
          req: d.request || s.req,
          note: d.deduped ? "a sync is already in progress — waiting for it" : "",
          noteErr: false,
        }));
        setSyncTrackId(d.request_id);
      })
      .catch((err) =>
        setSync((s) => ({
          ...s,
          posting: false,
          error: String(err && err.message ? err.message : err),
        })),
      );
  }, []);

  const cancelSync = useCallback(() => {
    const id = sync.req && sync.req.id;
    if (!id) return;
    setSync((s) => ({ ...s, cancelling: true, error: "", note: "", noteErr: false }));
    fetch(SYNC_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sync-token": SYNC_TOKEN },
      body: JSON.stringify({ kind: "cancel", id }),
    })
      .then((r) => r.json().then((b) => ({ status: r.status, b })))
      .then(({ status, b }) => {
        if (b.cancelled) {
          setSync((s) => ({ ...s, cancelling: false }));
          return getSync(id).then(applySnapshot);
        }
        if (status === 409) {
          setSync((s) => ({
            ...s,
            cancelling: false,
            note: "Too late — kairi already started it.",
            noteErr: false,
          }));
          setSyncTrackId(id);
          return null;
        }
        setSync((s) => ({ ...s, cancelling: false, note: b.error || "already finished", noteErr: false }));
        return null;
      })
      .catch((err) =>
        setSync((s) => ({
          ...s,
          cancelling: false,
          error: String(err && err.message ? err.message : err),
        })),
      );
  }, [sync.req, getSync, applySnapshot]);

  // Kept for the leech clear: same call site, now polled by id.
  const pollSync = useCallback(
    (id) =>
      new Promise((resolve, reject) => {
        let tries = 0;
        const tick = () => {
          getSync(id)
            .then((d) => {
              const st = d.request && d.request.status;
              if (!d.request || (st !== "queued" && st !== "running")) {
                resolve({ status: st || null, summary: (d.request && d.request.summary) || "" });
                return;
              }
              tries += 1;
              if (tries > 240) {
                resolve({ status: "pending", summary: "still running on kairi" });
                return;
              }
              setTimeout(tick, 3000);
            })
            .catch(reject);
        };
        tick();
      }),
    [getSync],
  );

  // ---- derived sync view ----
  const syncReq = sync.req;
  const syncStatus = syncReq ? syncReq.status : null;
  const isQueued = syncStatus === "queued";
  const isRunning = syncStatus === "running";
  const active = isQueued || isRunning;
  const worker = sync.worker;
  const offline = active && !!worker && worker.alive === false;
  const steps = Array.isArray(syncReq && syncReq.steps) ? syncReq.steps : null;
  const stepByKey = {};
  if (steps) for (const st of steps) stepByKey[st.key] = st;
  const runningStep = steps ? steps.find((st) => st.state === "running") : null;
  const failedStep = steps ? steps.find((st) => st.state === "error") : null;
  const elapsed = syncReq ? syncReq.elapsed_seconds : null;
  const clockSeconds = syncReq ? (isQueued ? syncReq.queued_seconds : elapsed) : null;
  const since = sync.now ? Date.parse(sync.now) : Date.now();
  const frozen = sync.lost || (isRunning && offline);
  const showSteps = steps != null && (isRunning || steps.some((st) => st.state !== "pending"));
  const legacy = syncReq && !isQueued && steps == null;

  let head = "";
  let headErr = false;
  if (sync.posting) {
    head = "Asking kairi to start";
  } else if (offline && isQueued) {
    head = worker.last_seen
      ? `kairi hasn't checked in for ${relAgo(worker.last_seen)} — this sync is queued, not running.`
      : "kairi has never checked in — this sync is queued, not running.";
    headErr = true;
  } else if (offline && isRunning) {
    head = `kairi stopped checking in for ${relAgo(worker.last_seen)} — the run is stuck at ${
      runningStep ? SYNC_LABELS[runningStep.key] : "a stage"
    }.`;
    headErr = true;
  } else if (isQueued) {
    head = "Waiting for kairi to pick this up";
  } else if (isRunning) {
    head = runningStep ? SYNC_HEAD[runningStep.key] : "kairi picked this up";
  } else if (syncStatus === "done") {
    head = `Finished in ${fmtClock(elapsed)}`;
  } else if (syncStatus === "error") {
    head = `Failed: ${failedStep ? SYNC_LABELS[failedStep.key] : "the sync"}`;
    headErr = true;
  } else if (syncStatus === "cancelled") {
    head = "Cancelled";
  } else if (!syncReq) {
    head = "No sync yet";
  }

  const showClock = active && !(isQueued && offline);

  let note = "";
  let noteErr = false;
  if (sync.error) {
    note = sync.error;
    noteErr = true;
  } else if (sync.note) {
    note = sync.note;
    noteErr = sync.noteErr;
  } else if (sync.lost) {
    note = "Lost contact with the server. Times are from the last update.";
  } else if (offline) {
    note = "Restart hub-sync on kairi. The watchdog tries this on its own every two minutes.";
  } else if (isQueued && syncReq.queued_seconds > 120) {
    note = "kairi is up but busy with something else first.";
  } else if (isRunning && runningStep && runningStep.key === "add" && elapsed > 600) {
    note = "the slow stage — a real batch takes 10 minutes.";
  } else if (legacy) {
    note = "This run predates progress reporting — no stage detail.";
  } else if (syncStatus === "done") {
    note = syncReq.summary || "";
  } else if (syncStatus === "error") {
    note = syncReq.summary || "The worker did not say why.";
    noteErr = true;
  } else if (syncStatus === "cancelled") {
    note = "Nothing was changed.";
  }

  const showRun = !sync.posting && !isQueued && !isRunning;
  const showCancel = isQueued && !sync.posting;

  const pillBusy = sync.posting || isRunning;
  const pillCls = offline ? "err" : pillBusy ? "busy" : isQueued ? "queued" : "";

  const liveText = sync.posting
    ? "Asking kairi to start"
    : offline
      ? head
    : isRunning && runningStep
      ? `Stage ${SYNC_ORDER.indexOf(runningStep.key) + 1} of 7: ${SYNC_LABELS[runningStep.key]}`
      : syncStatus === "done"
        ? `Sync finished in ${fmtClock(elapsed)}`
        : syncStatus === "error"
          ? `Sync failed at ${failedStep ? SYNC_LABELS[failedStep.key] : "a stage"}`
          : syncStatus === "cancelled"
            ? "Cancelled. Nothing was changed."
            : "";

  const stepDuration = (key) => {
    if (!steps) return null;
    const i = steps.findIndex((st) => st.key === key);
    if (i < 0) return null;
    const st = steps[i];
    if (!st.at || st.state !== "done") return null;
    const next = steps.slice(i + 1).find((x) => x.at);
    const endIso = next ? next.at : syncReq.finished_at;
    if (!endIso) return null;
    return Math.max(0, (Date.parse(endIso) - Date.parse(st.at)) / 1000);
  };

  const clearLeech = useCallback(
    (term) => {
      const w = leeches.find((x) => x.term === term);
      const mnemonic = (leechEdits[term] ?? "").trim();
      if (!w || !mnemonic || mnemonic === (w.mnemonic || "")) return;
      setLeechBusy(term);
      setLeechStatus("");
      setLeechError("");
      fetch(SYNC_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-sync-token": SYNC_TOKEN },
        body: JSON.stringify({ kind: "leech", updates: [{ term, mnemonic }] }),
      })
        .then((r) => (r.ok ? r.json() : r.json().then((b) => Promise.reject(new Error(b.error || "http " + r.status)))))
        .then(async (d) => {
          if (d.ok && !d.queued) setLeechStatus("another job is running — waiting for it");
          const res = await pollSync(d.request_id);
          if (res.status === "done") {
            setLeechStatus(res.summary || "leech cleared");
            setLeechEdits((m) => {
              const next = { ...m };
              delete next[term];
              return next;
            });
            load();
          } else if (res.status === "error") {
            setLeechError(res.summary || "clear failed");
          } else {
            setLeechStatus("finished");
          }
        })
        .catch((err) => setLeechError(String(err && err.message ? err.message : err)))
        .finally(() => setLeechBusy(""));
    },
    [leeches, leechEdits, pollSync, load],
  );

  // ---- level ----
  // Load the saved assessment on mount so it does not need to be re-run.
  useEffect(() => {
    fetch("/api/level")
      .then((r) => (r.ok ? r.json() : null))
      .then((p) => {
        if (p && p.level) {
          setLevelResult(p);
          setOpenSentences(new Set());
          setLevelState("done");
        }
      })
      .catch(() => {});
  }, []);

  const assess = useCallback(
    (force) => {
      if (!data || pendingRef.current) return;
      setLevelState("loading");
      setLevelError("");
      pendingRef.current = true;
      const digest = {
        total_words: deck.terms.length,
        known_common: coverage.known,
        common_total: coverage.total,
        new_words: deck.fresh,
        struggling: deck.struggling.length,
        longest_interval_days: deck.longest,
        known_terms: deck.terms.slice(0, 400).join(", "),
      };
      fetch("/api/level", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-level-token": LEVEL_TOKEN },
        body: JSON.stringify({ force: !!force, ...digest }),
      })
        .then((r) => (r.ok ? r.json() : r.json().then((b) => Promise.reject(new Error(b.error || "http " + r.status)))))
        .then((res) => {
          if (!res.level) throw new Error("no assessment returned");
          setLevelResult(res);
          setOpenSentences(new Set());
          setLevelState("done");
        })
        .catch((err) => {
          setLevelError(String(err && err.message ? err.message : err));
          setLevelState("error");
        })
        .finally(() => {
          pendingRef.current = false;
        });
    },
    [data, deck, coverage],
  );

  if (loadErr && !data) {
    return (
      <div className="wrap">
        <h1>My Korean</h1>
        <div className="levelcard" style={{ marginTop: 20 }}>
          <div style={{ color: "#ff6b9d", fontWeight: 700, marginBottom: 8 }}>
            Could not load the deck data.
          </div>
          <button className="mini" onClick={load}>
            Reload
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="page">
      <header className="topbar">
        <div className="brand">
          My <em>Korean</em>
        </div>
        <nav className="nav" aria-label="Sections" onClick={() => setSyncOpen(false)}>
          <a href="#overview">Overview</a>
          <a className="navlink" href="/shadow">Shadow</a>
          <a href="#grid">Grid</a>
          <a href="#habits">Habits</a>
          <a href="#leeches">Leeches</a>
          <a href="#words">Words</a>
          <a href="#level">Level</a>
          <a href="#pace">Pace</a>
        </nav>
        <div className="syncwrap">
          <button
            type="button"
            ref={pillRef}
            className={`syncbtn ${pillCls}`}
            onClick={() => setSyncOpen((v) => !v)}
            aria-haspopup="true"
            aria-expanded={syncOpen}
            aria-controls="syncpanel"
          >
            <span className="syncdot" aria-hidden="true" />
            {offline ? (
              "kairi offline"
            ) : sync.posting ? (
              "Syncing…"
            ) : pillBusy ? (
              <Elapsed seconds={clockSeconds} since={since} frozen={frozen} prefix="Syncing " />
            ) : isQueued ? (
              "Queued"
            ) : (
              "Sync"
            )}
          </button>
        </div>
        {syncOpen && (
          <div
            className="syncpanel"
            id="syncpanel"
            role="region"
            aria-label="Sync"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSyncOpen(false);
                pillRef.current?.focus();
              }
            }}
          >
            {!syncReq && !sync.posting && (
              <p className="synchelp">
                Run one to pull new words from your LingQ tagged list into Anki.
              </p>
            )}

            <div className="synchead">
              <div className={`syncstate${headErr ? " err" : ""}`}>{head}</div>
              {showClock && (
                <Elapsed className="syncelapsed" seconds={clockSeconds} since={since} frozen={frozen} />
              )}
            </div>

            {(showRun || showCancel) && (
              <div className="syncacts">
                {showRun && (
                  <button className="spill go" type="button" onClick={runSync}>
                    Run sync
                  </button>
                )}
                {showCancel && (
                  <button
                    className="spill danger"
                    type="button"
                    onClick={cancelSync}
                    disabled={sync.cancelling}
                  >
                    {sync.cancelling ? "Cancelling…" : "Cancel"}
                  </button>
                )}
              </div>
            )}

            {showSteps && (
              <ol className="syncsteps" aria-label="Sync stages">
                {SYNC_ORDER.map((key) => {
                  const step = stepByKey[key] || { key, state: "pending", detail: null, at: null };
                  const cls = STATE_CLASS[step.state] || "waiting";
                  const showDetail =
                    !!step.detail &&
                    (cls === "skipped" ||
                      cls === "failed" ||
                      (cls === "running" && (key === "gen" || key === "add")));
                  return (
                    <StageRow
                      key={key}
                      step={step}
                      live={!frozen}
                      duration={stepDuration(key)}
                      showDetail={showDetail}
                    />
                  );
                })}
              </ol>
            )}

            {note && <div className={`syncnote${noteErr ? " err" : ""}`}>{note}</div>}

            {active && sync.last && (
              <div className="syncfoot">
                <div className="sblockhead">
                  {sync.last.status === "done" ? "Last sync" : "Last sync failed"}
                </div>
                <div className="syncfootval">{sync.last.summary || "—"}</div>
              </div>
            )}

            <div className="slive2" aria-live="polite">
              {liveText}
            </div>
          </div>
        )}
      </header>

      <main className="wrap">
        <section id="overview">
          <h1>
            My <span style={{ color: "#4fc3a1" }}>Korean</span>
          </h1>
          {data ? (
            <p className="subtitle">
              A street-level read on your vocabulary ·{" "}
              {coverage.known} of the {coverage.total.toLocaleString()} most common words known ·
              deck refreshed at {new Date(data.generated_at).toLocaleString()}
            </p>
          ) : (
            <p className="subtitle">Loading your deck…</p>
          )}

          {data ? (
            <div className="stats">
              <div className="stat">
                <div className="num">{deck.terms.length}</div>
                <div className="lbl">words in your deck</div>
              </div>
              <div className="stat">
                <div className="num">{coverage.known}</div>
                <div className="lbl">of {coverage.total.toLocaleString()} common words known</div>
              </div>
              <div className="stat">
                <div className="num">
                  {coverage.total ? Math.round((coverage.known / coverage.total) * 100) : 0}%
                </div>
                <div className="lbl">of the most common vocabulary</div>
              </div>
              <div className="stat">
                <div className="num warn">{deck.fresh}</div>
                <div className="lbl">brand new, not yet studied</div>
              </div>
              <div className="stat">
                <div className="num warn">{leeches.length}</div>
                <div className="lbl">leeches to retire</div>
              </div>
              <div className="stat">
                <div className="num good">{deck.longest ? `${deck.longest}d` : "—"}</div>
                <div className="lbl">longest retention interval</div>
              </div>
            </div>
          ) : (
            <div className="empty" style={{ marginTop: 20 }}>
              {reloading ? "Refreshing your deck…" : "No deck data yet."}
            </div>
          )}

          <div className="shadowcta">
            <a href="/shadow">Practice shadowing</a>
            <span className="note">Say ten sentences back and get scored.</span>
          </div>

          <PushCta />
        </section>

        <section id="grid">
          <h2>Vocabulary grid</h2>
          <p className="sectionnote">
            The 2,000 most frequent Korean words from the TOPIK + National Institute list, bucketed
            by word type. Green means a card in your deck — conjugated forms count too (흐려요 counts
            as 흐리다). Empty squares are common words you have not met yet. Where you know one word
            near its neighbours, clusters show up naturally.
          </p>
          <div className="legend">
            <span className="item">
              <span className="sq known" />
              in your deck
            </span>
            <span className="item">
              <span className="sq unknown" />
              common word, not learned yet
            </span>
            {coverage.extra > 0 && (
              <span className="item">+ {coverage.extra} of your words reach beyond this list</span>
            )}
          </div>

          {(data ? groups : []).map((g) => (
            <div className="posblock" key={g.p}>
              <div className="poshead">
                <span className="t">
                  <span className="ko">{g.ko}</span>
                  {g.en}
                </span>
                <span className="m">
                  {g.known} of {g.items.length.toLocaleString()} known
                </span>
              </div>
              <div className="grid" role="img" aria-label={`${g.en}: ${g.known} of ${g.items.length} known`}>
                {g.items.map((e) => {
                  const w = refMatches.get(e.t);
                  return w ? (
                    <span
                      key={e.t}
                      className="cell known"
                      style={{ background: mint(w.health) }}
                      title={`${e.t} — ${e.p}${e.e ? " · " + e.e : ""} · in your deck`}
                    />
                  ) : (
                    <span
                      key={e.t}
                      className="cell"
                      title={`${e.t} — ${e.p}${e.e ? " · " + e.e : ""} · not learned yet`}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </section>

        <section id="habits">
          <h2>Habits</h2>
          <p className="sectionnote">
            Real review history from Anki: when you actually studied, the current streak, and what
            is queued up. This refreshes every time you sync.
          </p>
          <div className="habitgrid">
            <div className="panel">
              <div className="heathead">
                <b>Reviews · last ~19 weeks</b>
                <span className={streak > 0 ? "streak on" : "streak"}>
                  {streak > 0 ? `${streak}-day streak` : "no streak"}
                </span>
              </div>
              <div className="heat" role="img" aria-label="Review activity heatmap">
                {weeks.map((wk, wi) =>
                  wk.map((c, di) =>
                    c ? (
                      <span key={`${wi}-${di}`} className={heatClass(c.count)} title={`${c.count} reviews · ${c.key}`} />
                    ) : (
                      <span key={`${wi}-${di}`} className="blank" />
                    ),
                  ),
                )}
              </div>
              <div className="heatlegend">
                <span>less</span>
                <span className="sw" style={{ background: "#1b2c3b" }} />
                <span className="sw" style={{ background: "rgba(79,195,161,.28)" }} />
                <span className="sw" style={{ background: "rgba(79,195,161,.5)" }} />
                <span className="sw" style={{ background: "rgba(79,195,161,.72)" }} />
                <span className="sw" style={{ background: "#4fc3a1" }} />
                <span>more</span>
              </div>
            </div>
            <div>
              <div className="minis">
                <div className="mini"><div className="n hot">{review?.due_now ?? "–"}</div><div className="l">due now</div></div>
                <div className="mini"><div className="n">{review?.due_tomorrow ?? "–"}</div><div className="l">due tomorrow</div></div>
                <div className="mini"><div className="n">{review?.due_7d ?? "–"}</div><div className="l">due in 7 days</div></div>
              </div>
              <div className="panel" style={{ marginTop: 10 }}>
                <b className="retention-title">Retention · current intervals</b>
                <div className="retention">
                  {buckets.map((b) => (
                    <div className="b" key={b.l}>
                      <b>{b.n}</b>
                      <i style={{ height: `${(b.n / bucketMax) * 84}px` }} />
                      <span>{b.l}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>

        <section id="leeches">
          <h2>
            <LeechMark className="h2mark" />
            Leeches
            {leeches.length ? <span className="leechcount">{leeches.length}</span> : null}
          </h2>
          <p className="sectionnote">
            A leech is a card that keeps slipping — Anki tags it after enough lapses. Write a hook
            that actually catches, then clear it: the tag comes off, the card goes back in rotation,
            and it is due now so you can test the new mnemonic.
          </p>
          {!data ? (
            <div className="empty">Reading the deck for leeches…</div>
          ) : leeches.length === 0 ? (
            <div className="empty leechempty">
              <LeechMark className="emptymark" />
              <span>No leeches right now. Nothing is stuck hard enough to need a new hook.</span>
            </div>
          ) : (
            <div className="leechlist">
              {leeches.map((w) => {
                const draft = leechEdits[w.term] ?? "";
                const trimmed = draft.trim();
                const sameHook = !!trimmed && trimmed === (w.mnemonic || "");
                const canClear = !!trimmed && !sameHook && leechBusy !== w.term;
                return (
                  <article className="leech" key={w.term}>
                    <div className="leechtop">
                      <div>
                        <div className="leechterm">{w.term}</div>
                        {w.base_form && w.base_form !== w.term ? (
                          <div className="leechbase">base · {w.base_form}</div>
                        ) : null}
                      </div>
                      <div className="leechbadges">
                        <span className="lapses">{w.lapses} lapses</span>
                        {w.suspended ? <span className="susp">suspended</span> : null}
                      </div>
                    </div>
                    <div className="meaning">{w.meaning}</div>
                    {w.example ? (
                      <div className="example">
                        “{w.example}”
                        {w.example_en ? <span className="exen"> · {w.example_en}</span> : null}
                      </div>
                    ) : null}
                    {w.similar ? <div className="similar">Similar · {w.similar}</div> : null}
                    {w.mnemonic ? (
                      <div className="currenthook">
                        <span>Current hook</span>
                        {w.mnemonic}
                      </div>
                    ) : null}
                    <label className="hooklabel" htmlFor={`hook-${w.term}`}>
                      New mnemonic
                    </label>
                    <input
                      id={`hook-${w.term}`}
                      className="mninput"
                      value={draft}
                      onChange={(e) => setLeechEdits((m) => ({ ...m, [w.term]: e.target.value }))}
                      placeholder="A hook you will actually remember…"
                      aria-label={`New mnemonic for ${w.term}`}
                    />
                    {sameHook ? (
                      <div className="hookhint">That is the old hook. Write a new one to clear the leech.</div>
                    ) : null}
                    <div className="leechactions">
                      <button
                        className="savebtn"
                        type="button"
                        disabled={!canClear}
                        onClick={() => clearLeech(w.term)}
                      >
                        {leechBusy === w.term ? "Clearing…" : "Clear leech & make it due"}
                      </button>
                      <span className="clearhint">tag off · unsuspended · due now</span>
                    </div>
                  </article>
                );
              })}
              {leechStatus ? <div className="mnstatus">{leechStatus}</div> : null}
              {leechError ? <div className="mnstatus bad">{leechError}</div> : null}
            </div>
          )}
        </section>

        <section id="words">
          <h2>Word browser</h2>
          <p className="sectionnote">
            Search all {coverage.total.toLocaleString()} reference words or your deck. Filter by
            known/unknown and type; tap a word for its detail.
          </p>
          <div className="controls">
            <input
              className="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search words or meanings…"
              aria-label="Search words"
            />
            <div className="chips">
              {["all", "known", "unknown", "leech"].map((f) => (
                <button key={f} type="button" className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                  {f === "all" ? "All" : f === "known" ? "Known" : f === "unknown" ? "Unknown" : `Leeches (${leeches.length})`}
                </button>
              ))}
            </div>
            <div className="chips">
              {[["all", "All types"], ["verb", "Verbs"], ["adjective", "Adjectives"], ["noun", "Nouns"], ["adverb", "Adverbs"]].map(([k, l]) => (
                <button key={k} type="button" className="chip" aria-pressed={posFilter === k} onClick={() => setPosFilter(k)}>
                  {l}
                </button>
              ))}
            </div>
          </div>
          <div className="wordlist">
            {results.map((e) => (
              <div key={e.t}>
                <button className="wrow" type="button" onClick={() => setExpanded(expanded === e.t ? null : e.t)}>
                  <span className="wt">{e.t}</span>
                  <span className="wm">
                    {e.known ? e.word?.meaning || e.expl : e.expl ? `not learned · ${e.expl}` : "not learned"}
                  </span>
                  {e.leech ? <span className="wbadge l">leech</span> : null}
                  <span className={`wbadge ${e.known ? "k" : "u"}`}>{e.known ? "known" : "unknown"}</span>
                </button>
                {expanded === e.t && (
                  <div className="wdetail">
                    <div className="big">{e.t}</div>
                    <div className="mean">{e.known ? e.word?.meaning || "—" : `Not in your deck yet${e.expl ? ` · ${e.expl}` : ""}`}</div>
                    {e.known && e.word?.example ? <div className="ex">“{e.word.example}”</div> : null}
                    {e.known && e.word?.example_en ? <div className="exen">{e.word.example_en}</div> : null}
                    {e.known && e.word?.mnemonic ? <div className="wmn">{e.word.mnemonic}</div> : null}
                    <div className="meta2">
                      <span>type <b>{POS_META[e.pos]?.[1] || "—"}</b></span>
                      {e.rank ? <span>frequency <b>#{e.rank}</b></span> : <span>beyond the common list</span>}
                      {e.known ? <span>status <b>{e.word?.status || "—"}</b></span> : null}
                      {e.known && e.word?.lapses ? <span>lapses <b>{e.word.lapses}</b></span> : null}
                      {e.known && e.word?.leech ? <span>leech <b>tagged</b></span> : null}
                      {e.known && e.word?.interval_days ? <span>interval <b>{e.word.interval_days}d</b></span> : null}
                    </div>
                  </div>
                )}
              </div>
            ))}
            {!results.length && <div className="eof">Nothing matches that.</div>}
            {results.length >= 80 && <div className="eof">Showing the first 80. Narrow the search to see more.</div>}
          </div>
        </section>

        <section id="level">
          <h2>Level check</h2>
          <p className="sectionnote">
            An AI teacher grades where you actually stand — funny but honest — and writes sentences
            you can genuinely read today.
          </p>
          <div className="levelcard">
            {levelState === "idle" && (
              <>
                <button className="cta" type="button" onClick={() => assess(false)}>
                  Grade me
                </button>
                <div className="statusline">Takes a few seconds. Based only on your real deck.</div>
              </>
            )}
            {levelState === "loading" && (
              <div className="statusline">Your teacher is grading…</div>
            )}
            {levelState === "done" && levelResult && (
              <>
                <div className="stage">{levelResult.level.label}</div>
                <div className="stagemeta">
                  {levelResult.level.stage ? (
                    <span>
                      stage {levelResult.level.stage} of {levelResult.level.stages_total}
                    </span>
                  ) : null}
                  <span>· generated {new Date(levelResult.requested_at).toLocaleString()}</span>
                </div>
                <p className="blurb">{levelResult.level.blurb}</p>
                <ol className="sentences">
                  {levelResult.sentences.map((s, i) => {
                    const open = openSentences.has(i);
                    return (
                      <li key={i}>
                        <button
                          type="button"
                          className="sentbtn"
                          aria-expanded={open}
                          onClick={() => toggleSentence(i)}
                        >
                          <span className="ko">{s.ko}</span>
                          {open ? (
                            <span className="en">{s.en}</span>
                          ) : (
                            <span className="reveal">tap to translate</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ol>
                <button className="mini" type="button" onClick={() => assess(true)}>
                  Regrade me
                </button>
              </>
            )}
            {levelState === "error" && (
              <>
                <div className="statusline bad">The grades came back marked up: {levelError}</div>
                <button className="mini" type="button" onClick={() => assess(true)} style={{ marginTop: 10 }}>
                  Try again
                </button>
              </>
            )}
          </div>
        </section>

        <section id="pace">
          <h2>Pace</h2>
          <p className="sectionnote">
            Set a weekly pace and see when each coverage milestone lands, starting from your current{" "}
            {coverage.known} common words.
          </p>
          <div className="panel pacegrid">
            <div>
              <div className="rate">
                {rate} <span>new words / week</span>
              </div>
              <div className="ratelabel">Drag to change the pace.</div>
              <input
                type="range"
                min="2"
                max="30"
                step="1"
                value={rate}
                onChange={(e) => setRate(Number(e.target.value))}
                aria-label="New words per week"
              />
            </div>
            <div>
              <table className="pace">
                <thead>
                  <tr>
                    <th>Milestone</th>
                    <th>Weeks</th>
                    <th>Around</th>
                  </tr>
                </thead>
                <tbody>
                  {paceTargets.map((r) => (
                    <tr key={r.target}>
                      <td className="n">{r.target.toLocaleString()} words</td>
                      <td>{r.weeks === 0 ? "done" : r.weeks}</td>
                      <td>{r.weeks === 0 ? "—" : r.date}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <footer>
          <span>deck: Anki · Korean-lingq</span>
          <span>list: TOPIK + National Institute of Korean Language (MIT)</span>
          <span>assessment: AI</span>
          <a href="https://home-lilac-five.vercel.app">← back to the index</a>
        </footer>
      </main>
      </div>
    </div>
  );
}