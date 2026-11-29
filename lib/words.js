import data from '../public/data.json' with { type: 'json' }

// The deck as published by generate.py — the same data.json the page reads,
// bundled at build time so the sender never has to fetch itself.
export function allWords() {
  const out = []
  for (const domain of data.domains || []) {
    for (const island of domain.islands || []) {
      for (const word of island.words || []) {
        if (!word || !word.term) continue
        out.push({
          term: word.term,
          meaning: word.meaning || '',
          example: word.example || '',
          example_en: word.example_en || '',
          mnemonic: word.mnemonic || '',
          status: word.status || '',
          interval_days: Number(word.interval_days ?? 0),
          lapses: Number(word.lapses ?? 0),
          health: Number(word.health ?? 0.5),
          leech: Boolean(word.leech),
          suspended: Boolean(word.suspended),
          island: island.name || '',
          domain: domain.name || '',
        })
      }
    }
  }
  return out
}

// Weighted, not uniform: a word you keep losing is worth seeing more often than
// one you already hold. Leeches and low health rise; healthy cards sink.
export function weightOf(word) {
  const shaky = 1 + 3 * Math.max(0, 1 - word.health)
  const leech = word.leech ? 2 : 0
  const suspended = word.suspended ? 1 : 0
  return shaky + leech + suspended
}

// `recent` is a list of terms sent lately. They stay eligible but heavily
// discounted, so a small deck still moves and a large one does not repeat.
export function pickWord(words, recent = []) {
  const pool = words.filter((w) => w.meaning)
  if (!pool.length) return null
  const seen = new Set(recent)
  let total = 0
  const weighted = pool.map((word) => {
    const weight = weightOf(word) * (seen.has(word.term) ? 0.05 : 1)
    total += weight
    return { word, weight }
  })
  let roll = Math.random() * total
  for (const entry of weighted) {
    roll -= entry.weight
    if (roll <= 0) return entry.word
  }
  return weighted[weighted.length - 1].word
}

// A lapse reaches us only as a count plus a short interval — Anki does not hand
// over the date. So "recently lapsed" means: has slipped, and is still on a
// short leash. A card that lapsed but now sits at 30+ days is one he has since
// recovered, and a card he does well on never lapsed at all.
export const LAPSED_MAX_INTERVAL = 14

export function lapsedWords(words) {
  return words.filter(
    (word) => word.meaning && word.lapses > 0 && !word.suspended && word.interval_days <= LAPSED_MAX_INTERVAL,
  )
}

// Weighted by how often it slipped, not by health: a card that lapsed three
// times is the one worth seeing again, whatever its interval says.
export function pickLapsedWord(words, recent = []) {
  const pool = lapsedWords(words)
  if (!pool.length) return null
  const seen = new Set(recent)
  let total = 0
  const weighted = pool.map((word) => {
    const weight = (1 + 2 * (word.lapses - 1)) * (seen.has(word.term) ? 0.05 : 1)
    total += weight
    return { word, weight }
  })
  let roll = Math.random() * total
  for (const entry of weighted) {
    roll -= entry.weight
    if (roll <= 0) return entry.word
  }
  return weighted[weighted.length - 1].word
}
