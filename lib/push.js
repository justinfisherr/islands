import * as webpush from 'web-push'
import pg from 'pg'

// Web Push for the islands home-screen app. Subscriptions live in the hub
// schema next to the shadow-round tables, in the same database the app already
// writes to.
const PUBLIC = process.env.VAPID_PUBLIC_KEY || ''
const PRIVATE = process.env.VAPID_PRIVATE_KEY || ''
const SITE = 'https://islands-green.vercel.app'
// Apple rejects a VAPID contact it cannot believe — mailto:you@host.local is a
// fake TLD and comes back 403 BadJwtToken. Only an https URL is safe here.
const RAW_SUBJECT = String(process.env.VAPID_SUBJECT || '').trim()
const SUBJECT = /^https:\/\/\S+$/i.test(RAW_SUBJECT) ? RAW_SUBJECT : SITE

export const publicKey = PUBLIC

let pool = null
let schemaPromise = null

function db() {
  if (!process.env.DATABASE_URL) return null
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 2,
    })
  }
  return pool
}

export async function ensureSchema() {
  const p = db()
  if (!p) return false
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await p.query('CREATE SCHEMA IF NOT EXISTS hub')
      await p.query(`
        CREATE TABLE IF NOT EXISTS hub.push_subscriptions (
          endpoint   text PRIMARY KEY,
          p256dh     text NOT NULL,
          auth       text NOT NULL,
          lang       text,
          user_agent text,
          created_at timestamptz NOT NULL DEFAULT now(),
          last_seen  timestamptz NOT NULL DEFAULT now()
        )
      `)
      await p.query(`
        CREATE TABLE IF NOT EXISTS hub.word_sends (
          id     bigserial PRIMARY KEY,
          term   text NOT NULL,
          sent_at timestamptz NOT NULL DEFAULT now()
        )
      `)
      await p.query('CREATE INDEX IF NOT EXISTS word_sends_sent_at ON hub.word_sends (sent_at DESC)')
    })().catch((error) => {
      schemaPromise = null
      throw error
    })
  }
  await schemaPromise
  return true
}

let configured = false

function ready() {
  if (configured) return true
  if (!PUBLIC || !PRIVATE) return false
  try {
    webpush.setVapidDetails(SUBJECT, PUBLIC, PRIVATE)
    configured = true
    return true
  } catch {
    return false
  }
}

export function pushReady() {
  return ready()
}

function shape(subscription) {
  if (!subscription || typeof subscription !== 'object') return null
  const endpoint = String(subscription.endpoint || '').trim()
  const keys = subscription.keys || {}
  const p256dh = String(keys.p256dh || '').trim()
  const auth = String(keys.auth || '').trim()
  if (!endpoint.startsWith('https://') || !p256dh || !auth) return null
  return { endpoint, p256dh, auth }
}

export async function saveSubscription({ subscription, lang, userAgent }) {
  const shaped = shape(subscription)
  if (!shaped) return { ok: false, error: 'bad subscription' }
  await ensureSchema()
  await db().query(
    `INSERT INTO hub.push_subscriptions (endpoint, p256dh, auth, lang, user_agent, last_seen)
     VALUES ($1,$2,$3,$4,$5,now())
     ON CONFLICT (endpoint) DO UPDATE SET
       p256dh = EXCLUDED.p256dh,
       auth = EXCLUDED.auth,
       lang = COALESCE(EXCLUDED.lang, hub.push_subscriptions.lang),
       user_agent = COALESCE(EXCLUDED.user_agent, hub.push_subscriptions.user_agent),
       last_seen = now()`,
    [
      shaped.endpoint,
      shaped.p256dh,
      shaped.auth,
      ['en', 'ko'].includes(String(lang)) ? String(lang) : null,
      String(userAgent || '').slice(0, 300) || null,
    ],
  )
  return { ok: true }
}

export async function removeSubscription(endpoint) {
  const value = String(endpoint || '').trim()
  if (!value) return { ok: false }
  await ensureSchema()
  await db().query('DELETE FROM hub.push_subscriptions WHERE endpoint=$1', [value])
  return { ok: true }
}

export async function subscriptionCount() {
  await ensureSchema()
  const { rows } = await db().query('SELECT count(*)::int AS n FROM hub.push_subscriptions')
  return rows[0]?.n || 0
}

export async function recentTerms(limit = 30) {
  await ensureSchema()
  const { rows } = await db().query('SELECT term FROM hub.word_sends ORDER BY sent_at DESC LIMIT $1', [limit])
  return rows.map((row) => row.term)
}

export async function recordSend(term) {
  await ensureSchema()
  await db().query('INSERT INTO hub.word_sends (term) VALUES ($1)', [term])
}

// Expired endpoints are dropped as we go; anything else is skipped so one dead
// device cannot stop the rest.
export async function pushPayload(payload, { ttl = 1800, urgency = 'normal' } = {}) {
  if (!ready()) return { sent: 0, devices: 0 }
  await ensureSchema()
  const { rows } = await db().query('SELECT endpoint, p256dh, auth, lang FROM hub.push_subscriptions')
  if (!rows.length) return { sent: 0, devices: 0 }

  const body = JSON.stringify(payload)

  const failures = []
  const results = await Promise.all(rows.map(async (row) => {
    const subscription = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }
    try {
      await webpush.sendNotification(subscription, body, { TTL: ttl, urgency })
      return true
    } catch (error) {
      const status = error && error.statusCode
      failures.push({ status, reason: String((error && error.body) || (error && error.message) || '').slice(0, 160) })
      if (status === 404 || status === 410) {
        await db().query('DELETE FROM hub.push_subscriptions WHERE endpoint=$1', [row.endpoint]).catch(() => {})
      }
      return false
    }
  }))
  return { sent: results.filter(Boolean).length, devices: rows.length, failures }
}

export async function pushWord(word, { url, tag }) {
  return pushPayload({
    title: word.term,
    body: [word.meaning, word.example].filter(Boolean).join('\n'),
    url,
    tag: tag || `word-${word.term}`,
    icon: '/favicon-192.png',
    badge: '/favicon-32.png',
  })
}
