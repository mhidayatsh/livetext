const CACHE_NAME = 'shareli-cache-v64';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/styles.css?v=64',
  '/app.js?v=64',
  '/styles.css',
  '/app.js',
  '/manifest.json',
  '/logo.jpg',
  '/badge-mono.png',
  '/faq.html',
  '/privacy.html',
  '/terms.html',
  '/about.html',
  '/contact.html',
  '/blog.html'
];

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

// Activate Event: Clean up all old caches
self.addEventListener('activate', (event) => {
  const cacheWhitelist = [CACHE_NAME];
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (!cacheWhitelist.includes(cacheName)) {
            console.log('Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    })
  );
  // Ensure that the new service worker takes control immediately across all tabs.
  self.clients.claim();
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

  // ON LOCALHOST / DEV: Always fetch fresh from network to prevent dev caching issues
  if (self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1') {
    event.respondWith(
      fetch(event.request).catch(async () => {
        return (await caches.match(event.request)) || new Response('', { status: 408, statusText: 'Offline' });
      })
    );
    return;
  }

  const isHtml = event.request.mode === 'navigate' || (event.request.headers.get('accept') && event.request.headers.get('accept').includes('text/html'));
  const isCoreAsset = parsedUrl.pathname.endsWith('styles.css') || parsedUrl.pathname.endsWith('app.js');

  // Network-First strategy for HTML and core application bundles (CSS, JS)
  // Ensures fresh code is always delivered when connected, falling back to cache if offline
  if (isHtml || isCoreAsset) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const responseToCache = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache).catch(() => {});
          });
        }
        return response;
      }).catch(async () => {
        const cachedResponse = await caches.match(event.request);
        if (cachedResponse) return cachedResponse;
        if (isHtml) {
          return (await caches.match('/index.html')) || (await caches.match('/')) || new Response('Offline', { status: 503, statusText: 'Offline' });
        }
        return new Response('', { status: 408, statusText: 'Offline' });
      })
    );
    return;
  }

  // Cache-First with background revalidation for immutable static assets (images, fonts)
  event.respondWith(
    caches.match(event.request).then((response) => {
      if (response) {
        fetch(event.request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, networkResponse.clone()).catch(() => {});
            });
          }
        }).catch(() => {});
        return response;
      }

      return fetch(event.request).then((networkResponse) => {
        if (!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic') {
          return networkResponse;
        }
        const responseToCache = networkResponse.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, responseToCache).catch(() => {});
        });
        return networkResponse;
      }).catch(() => {
        return caches.match(event.request).then((cached) => {
          return cached || new Response('', { status: 408, statusText: 'Offline or network error' });
        });
      });
    }).catch(() => {
      return new Response('', { status: 408, statusText: 'Offline or network error' });
    })
  );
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

