import { publicKey, pushReady, saveSubscription, removeSubscription, subscriptionCount } from '../lib/push.js'

// GET    -> the VAPID public key and how many devices are on
// POST   -> { subscription, lang } saves this device
// DELETE -> { endpoint } forgets this device
// No password gate: the page is public and read-only, and a subscription is
// only useful to the device that made it.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')

  if (req.method === 'GET') {
    let count = 0
    try {
      count = await subscriptionCount()
    } catch {
      count = 0
    }
    return res.status(200).json({ key: publicKey, ready: pushReady(), count })
  }

  try {
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})
      const result = await saveSubscription({
        subscription: body.subscription,
        lang: body.lang,
        userAgent: req.headers['user-agent'],
      })
      if (!result.ok) return res.status(400).json({ error: result.error })
      return res.status(200).json(result)
    }

    if (req.method === 'DELETE') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})
      const endpoint = body.endpoint || req.query?.endpoint
      return res.status(200).json(await removeSubscription(endpoint))
    }

    return res.status(405).json({ error: 'method not allowed' })
  } catch (e) {
    return res.status(500).json({ error: String(e && e.message ? e.message : e) })
  }
}
