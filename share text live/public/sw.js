const CACHE_NAME = 'shareli-cache-v75';
const OFFLINE_PAGES = ['/faq.html', '/privacy.html', '/terms.html', '/about.html', '/contact.html', '/blog.html'];
const ASSETS_TO_CACHE = ['/', '/styles.css?v=75', '/app.js?v=75', '/attachment-tools.js?v=75', '/manifest.json', '/logo.jpg', '/badge-mono.png', ...OFFLINE_PAGES];

// Install Event: Cache static assets resiliently (one failed URL won't break SW install)
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      console.log('Opened cache', CACHE_NAME);
      return Promise.allSettled(ASSETS_TO_CACHE.map((url) => cache.add(url)));
    })
  );
  // Force the waiting service worker to become the active service worker immediately.
  self.skipWaiting();
});

// Activate Event: Clean up all old caches and claim open tabs immediately
self.addEventListener('activate', (event) => {
  const cacheWhitelist = [CACHE_NAME];
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName.startsWith('shareli-cache-') && !cacheWhitelist.includes(cacheName)) {
            console.log('Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Fetch Event: Smart routing
self.addEventListener('fetch', (event) => {
  // Web Share Target API: Intercept POST from native OS share sheet (files, text, links)
  if (event.request.method === 'POST' && event.request.url.includes('/share-target')) {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const title = formData.get('title') || '';
          const text = formData.get('text') || '';
          const url = formData.get('url') || '';
          const files = formData.getAll('files') || [];

          await saveSharedTargetToDb({
            title: typeof title === 'string' ? title : '',
            text: typeof text === 'string' ? text : '',
            url: typeof url === 'string' ? url : '',
            files: files.filter(f => f && f.name && f.size > 0),
            timestamp: Date.now()
          });
        } catch (err) {
          console.error('Share Target error in SW:', err);
        }
        return Response.redirect('/?shared_target=1', 303);
      })()
    );
    return;
  }

  // We only want to handle GET requests for other assets
  if (event.request.method !== 'GET') {
    return;
  }

  // Security & Stability: ONLY intercept HTTP and HTTPS requests.
  if (!event.request.url.startsWith('http://') && !event.request.url.startsWith('https://')) {
    return;
  }
  
  // Skip WebSocket connections or API endpoints
  if (event.request.url.includes('/socket.io') || event.request.url.includes('ws://') || event.request.url.includes('wss://')) {
    return;
  }

  // Skip cross-origin requests (CDNs, fonts, browser extensions) so SW never blocks them under page CSP
  let parsedUrl;
  try {
    parsedUrl = new URL(event.request.url);
  } catch {
    return;
  }
  if (parsedUrl.origin !== self.location.origin) {
    return;
  }

  // Admin responses, metrics and connection probes must never enter offline storage.
  if (/^\/(admin(?:\/|$)|api(?:\/|$)|health$|ping$|ws$)/.test(parsedUrl.pathname)) return;

  const shell = parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html';
  const offlinePage = OFFLINE_PAGES.includes(parsedUrl.pathname);
  const key = shell ? '/' : offlinePage ? parsedUrl.pathname : event.request;
  const versionedCore = ['/app.js', '/styles.css', '/attachment-tools.js'].includes(parsedUrl.pathname) && parsedUrl.searchParams.get('v') === '75';
  const immutableAsset = versionedCore || ['/logo.jpg', '/badge-mono.png'].includes(parsedUrl.pathname);
  const isDev = ['localhost', '127.0.0.1'].includes(self.location.hostname);

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(key);
    if (cached && immutableAsset && !isDev) return cached;
    try {
      const response = await fetch(event.request, isDev ? { cache: 'no-store' } : undefined);
      const noStore = /no-store/i.test(response.headers.get('cache-control') || '');
      // The offline app shell is shared across rooms; room URLs are never cache keys.
      if (response.ok && response.type === 'basic' && (shell || offlinePage || (!noStore && immutableAsset))) {
        event.waitUntil(cache.put(key, response.clone()));
      }
      return response;
    } catch {
      return cached || new Response('Offline. Reconnect to share messages.', { status: 503 });
    }
  })());
});

// Notification click handler — brings the app tab into focus
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // If a Shareli tab is already open, focus it
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      // Otherwise open a new tab
      if (clients.openWindow) {
        return clients.openWindow('/');
      }
    })
  );
});

// Helper: Save shared target payload into IndexedDB for client retrieval
function saveSharedTargetToDb(data) {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve();
    try {
      const req = indexedDB.open('shareli_share_target', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('shared_data')) {
          db.createObjectStore('shared_data', { keyPath: 'id' });
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        const tx = db.transaction('shared_data', 'readwrite');
        const store = tx.objectStore('shared_data');
        store.put({ id: 'latest_share', ...data });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      };
      req.onerror = () => resolve();
    } catch (e) {
      resolve();
    }
  });
}

