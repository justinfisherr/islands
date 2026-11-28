

// Web Push, client side. iOS only grants this inside a web app added to the
// Home Screen, so every path here has to survive the API simply not existing.

export function pushSupported() {
  return typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
    && typeof window !== 'undefined'
    && 'PushManager' in window
    && 'Notification' in window
}

export function isStandalone() {
  if (typeof window === 'undefined') return false
  if (window.navigator.standalone === true) return true
  try {
    return window.matchMedia('(display-mode: standalone)').matches
  } catch {
    return false
  }
}

export function isIOS() {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
}

// iOS will show the prompt but silently refuse outside the Home Screen app, so
// callers check this first and show the install hint instead.
export function canAsk() {
  return pushSupported() && (!isIOS() || isStandalone())
}

export function permission() {
  try {
    return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
  } catch {
    return 'unsupported'
  }
}

function keyToBytes(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

async function serverKey() {
  const res = await fetch('/api/push')
  if (!res.ok) throw new Error('push unavailable')
  const body = await res.json()
  if (!body || !body.key) throw new Error('push not configured')
  return body.key
}

async function registration() {
  if (!('serviceWorker' in navigator)) throw new Error('no service worker')
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
  await navigator.serviceWorker.ready
  return reg
}

export async function currentSubscription() {
  if (!pushSupported()) return null
  try {
    const reg = await navigator.serviceWorker.getRegistration('/')
    if (!reg) return null
    return await reg.pushManager.getSubscription()
  } catch {
    return null
  }
}

// Must be called from a real tap: iOS rejects a permission request that is not
// tied to a user gesture, and the subscription needs the same gesture.
export async function enablePush({ person, lang, app }) {
  if (!canAsk()) {
    return { ok: false, reason: isIOS() && !isStandalone() ? 'install' : 'unsupported' }
  }
  let reg
  try {
    reg = await registration()
  } catch {
    return { ok: false, reason: 'unsupported' }
  }

  let sub = await reg.pushManager.getSubscription().catch(() => null)
  if (!sub) {
    let key
    try {
      key = await serverKey()
    } catch {
      return { ok: false, reason: 'server' }
    }
    const result = await Notification.requestPermission()
    if (result !== 'granted') return { ok: false, reason: result === 'denied' ? 'denied' : 'dismissed' }
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(key) })
    } catch {
      return { ok: false, reason: 'denied' }
    }
  }

  try {
    const res = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), person, lang, app }),
    })
    if (!res.ok) return { ok: false, reason: 'server' }
  } catch {
    return { ok: false, reason: 'server' }
  }
  return { ok: true }
}

export async function disablePush() {
  const sub = await currentSubscription()
  if (!sub) return { ok: true }
  try {
    await fetch('/api/push', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    })
  } catch { /* ignore */ }
  try {
    await sub.unsubscribe()
  } catch { /* ignore */ }
  return { ok: true }
}

// iOS does not reliably fire pushsubscriptionchange, and the browser can drop a
// subscription while the app is closed. Re-assert it on every launch so a dead
// endpoint never lingers on the server.
export async function syncPush({ person, lang, app }) {
  if (!pushSupported() || permission() !== 'granted') return false
  if (!isStandalone() && isIOS()) return false
  const sub = await currentSubscription()
  if (!sub) return false
  try {
    const res = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), person, lang, app }),
    })
    return res.ok
  } catch {
    return false
  }
}
