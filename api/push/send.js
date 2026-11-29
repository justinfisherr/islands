import { allWords, lapsedWords, pickLapsedWord } from '../../lib/words.js'
import { pushWord, recentTerms, recordSend, subscriptionCount } from '../../lib/push.js'

// The 30-minute sender. Kairi's timer calls this with the shared secret.
//
//   POST /api/push/send?secret=…    (or Authorization: Bearer …)
//
// It refuses outside the waking window, picks a weighted word, pushes it once,
// and records the send so the same word does not come back soon.

const SITE = 'https://islands-green.vercel.app'

function authorized(req) {
  const secret = process.env.PUSH_SECRET || ''
  if (!secret) return false
  const header = String(req.headers.authorization || '')
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
  const query = (req.query && req.query.secret) || ''
  return bearer === secret || query === secret
}

// Local time in San Diego, because the phone is there.
function localHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    hour12: false,
  }).format(now))
}

export function withinWindow(hour, start, end) {
  if (start === end) return true
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' })
  if (!authorized(req)) return res.status(401).json({ error: 'unauthorized' })

  const start = Number(process.env.WORD_PUSH_START ?? 8)
  const end = Number(process.env.WORD_PUSH_END ?? 23)
  const hour = localHour()
  if (!withinWindow(hour, start, end)) {
    return res.status(200).json({ skipped: 'quiet hours', hour, window: [start, end] })
  }

  try {
    const devices = await subscriptionCount()
    if (!devices) return res.status(200).json({ skipped: 'no devices' })

    const words = allWords()
    const recent = await recentTerms(30)
    // Only cards that have slipped and are still on a short interval. Sending
    // nothing is better than sending a word he already holds.
    const pool = lapsedWords(words)
    if (!pool.length) return res.status(200).json({ skipped: 'no lapsed words' })
    const word = pickLapsedWord(words, recent)
    if (!word) return res.status(200).json({ skipped: 'no lapsed words' })

    const url = `${SITE}/w/${encodeURIComponent(word.term)}`
    const result = await pushWord(word, { url, tag: `word-${word.term}` })
    if (!result.sent) {
      return res.status(200).json({ skipped: 'nothing delivered', devices: result.devices, failures: result.failures })
    }

    await recordSend(word.term)
    return res.status(200).json({ ok: true, term: word.term, meaning: word.meaning, lapses: word.lapses, interval_days: word.interval_days, pool: pool.length, url, ...result })
  } catch (e) {
    return res.status(500).json({ error: String(e && e.message ? e.message : e) })
  }
}
