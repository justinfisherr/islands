import { pushPayload } from '../../lib/push.js'

// The recall reminder. Kairi reads his Anki collection, spots cards that came
// back due and were left waiting in a learning step, and posts them here; this
// route only delivers.
//
//   POST /api/push/recall?secret=…   (or Authorization: Bearer …)
//   { title, body, url, tag }
//
// Same secret as the word sender. A URL is forced to a path on this site so a
// stray caller cannot turn the notification into a redirect somewhere else.

function authorized(req) {
  const secret = process.env.PUSH_SECRET || ''
  if (!secret) return false
  const header = String(req.headers.authorization || '')
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
  const query = (req.query && req.query.secret) || ''
  return bearer === secret || query === secret
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function sameSitePath(value, fallback = '/') {
  const raw = text(value, 200)
  return raw.startsWith('/') && !raw.startsWith('//') ? raw : fallback
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' })
  if (!authorized(req)) return res.status(401).json({ error: 'unauthorized' })

  const body = typeof req.body === 'string' ? safeParse(req.body) : req.body || {}
  const title = text(body.title, 80) || 'My Korean'
  const line = text(body.body, 300)
  const url = sameSitePath(body.url, '/')
  const tag = text(body.tag, 60) || 'recall'

  try {
    const result = await pushPayload(
      { title, body: line, url, tag, icon: '/favicon-192.png', badge: '/favicon-32.png' },
      { ttl: 900, urgency: 'high' },
    )
    if (!result.sent) {
      return res.status(200).json({ skipped: 'nothing delivered', devices: result.devices, failures: result.failures })
    }
    return res.status(200).json({ ok: true, ...result })
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) })
  }
}

function safeParse(raw) {
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return {}
  }
}