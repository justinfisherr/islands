// Which ten words? Pure: no network, no clock of its own.
const ROUND = 10;
const DAY = 24 * 60 * 60 * 1000;
const SEVEN_DAYS = 7 * DAY;
// "Recently lapsed" straddles a month: long enough that a rough week still
// shows up, short enough that it is not the whole review deck.
export const LAPSED_DAYS = 30;
// Snapshots taken before generate.py wrote last_lapse only carry a count and a
// short interval, so a card still on a short leash stands in for a fresh lapse.
const LAPSED_PROXY_INTERVAL = 14;

export function flattenWords(data) {
  const out = [];
  const seen = new Set();
  for (const dom of data?.domains || []) {
    for (const isl of dom.islands || []) {
      for (const w of isl.words || []) {
        if (!w.term || seen.has(w.term)) continue;
        seen.add(w.term);
        out.push({
          term: w.term,
          meaning: w.meaning || '',
          example: w.example || '',
          example_en: w.example_en || '',
          health: typeof w.health === 'number' ? w.health : 0,
          lapses: w.lapses || 0,
          last_lapse: w.last_lapse || null,
          interval_days: typeof w.interval_days === 'number' ? w.interval_days : 0,
          suspended: !!w.suspended,
          status: w.status || '',
          leech: !!w.leech,
          islandId: isl.id,
          islandName: isl.name,
          domainName: dom.name,
        });
      }
    }
  }
  return out;
}

// For the <optgroup> select. Only islands that can actually fill a round.
export function islandsOf(words) {
  const byId = new Map();
  for (const w of words) {
    if (!w.example) continue;
    if (!byId.has(w.islandId)) {
      byId.set(w.islandId, { id: w.islandId, name: w.islandName, domainName: w.domainName, n: 0 });
    }
    byId.get(w.islandId).n += 1;
  }
  const groups = new Map();
  for (const isl of byId.values()) {
    if (!groups.has(isl.domainName)) groups.set(isl.domainName, []);
    groups.get(isl.domainName).push(isl);
  }
  return [...groups.entries()].map(([domainName, islands]) => ({
    domainName,
    islands: islands.sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)),
  }));
}

// Terms with a passing attempt in the last week, so "New round" cannot hand
// back the same ten words forever.
export function recentlyPassed(history, now = Date.now()) {
  const s = new Set();
  for (const r of history || []) {
    for (const a of r.attempts || []) {
      if (!a.passed) continue;
      const t = Date.parse(a.created_at);
      if (Number.isFinite(t) && now - t < SEVEN_DAYS) s.add(a.term);
    }
  }
  return s;
}

const weakest = (a, b) =>
  a.health - b.health || b.lapses - a.lapses || a.term.localeCompare(b.term);

// A card that slipped is the one to say out loud, and the fresher the slip the
// more it is worth a round. Suspended cards are left alone: he parked them.
export function isRecentlyLapsed(w, now = Date.now(), days = LAPSED_DAYS) {
  if (!w || !w.example || w.suspended || !w.lapses) return false;
  if (w.last_lapse) {
    const t = Date.parse(w.last_lapse);
    if (Number.isFinite(t)) return now - t <= days * DAY;
  }
  return w.interval_days > 0 && w.interval_days <= LAPSED_PROXY_INTERVAL;
}

export function recentlyLapsedWords(words, now = Date.now(), days = LAPSED_DAYS) {
  return (words || []).filter((w) => isRecentlyLapsed(w, now, days));
}

const freshest = (a, b) => {
  const at = a.last_lapse ? Date.parse(a.last_lapse) : 0;
  const bt = b.last_lapse ? Date.parse(b.last_lapse) : 0;
  return bt - at || b.lapses - a.lapses || a.term.localeCompare(b.term);
};

export function pickRound(words, history, { source = 'weakest', island = null, exclude = [], now = Date.now() } = {}) {
  const skip = recentlyPassed(history, now);
  for (const t of exclude) skip.add(t);

  const pool = [];
  const seen = new Set();
  for (const w of words || []) {
    if (!w.example || seen.has(w.term)) continue;
    if (source === 'island' && island && w.islandId !== island) continue;
    if (source === 'lapsed' && !isRecentlyLapsed(w, now)) continue;
    seen.add(w.term);
    pool.push(w);
  }

  const fresh = pool.filter((w) => !skip.has(w.term)).sort(source === 'lapsed' ? freshest : weakest);
  const out = fresh.slice(0, ROUND);
  if (out.length < ROUND) {
    // Short round: fill from the words skipped for being recently passed.
    for (const w of pool.filter((x) => skip.has(x.term)).sort(source === 'lapsed' ? freshest : weakest)) {
      if (out.length >= ROUND) break;
      out.push(w);
    }
  }
  return out;
}
