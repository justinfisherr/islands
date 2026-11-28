// My Korean service worker. iOS only delivers a push to a site added to the
// Home Screen, and requires showNotification to be called from this event.

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { title: 'My Korean', body: event.data ? event.data.text() : '' }
  }
  const title = data.title || 'My Korean'
  const options = {
    body: data.body || '',
    icon: data.icon || '/favicon-192.png',
    badge: data.badge || '/favicon-32.png',
    tag: data.tag || undefined,
    data: { url: data.url || '/' },
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = (event.notification.data && event.notification.data.url) || '/'
  const url = new URL(target, self.location.origin)
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) {
      const here = new URL(client.url)
      if (here.origin === url.origin) {
        if (here.pathname !== url.pathname) {
          try { await client.navigate(url.href) } catch { /* older iOS */ }
        }
        return client.focus()
      }
    }
    return self.clients.openWindow(url.href)
  })())
})
