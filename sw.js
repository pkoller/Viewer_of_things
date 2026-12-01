// Bump this when any cached file changes so installed copies update.
const VERSION = 'v7';
const APP_CACHE = `app-${VERSION}`;
const SHARE_CACHE = 'share-target';

const ASSETS = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'vendor/three/build/three.module.js',
  'vendor/three/examples/jsm/controls/OrbitControls.js',
  'vendor/three/examples/jsm/loaders/STLLoader.js',
  'threemf.js',
  'models.js',
  'thumbs.js',
  'files.js',
  'vendor/three/examples/jsm/libs/fflate.module.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(APP_CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('app-') && k !== APP_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Files shared from another app (Android share sheet) arrive here as a POST.
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(handleShare(event.request));
    return;
  }

  if (event.request.method !== 'GET' || url.origin !== location.origin) return;

  // Cache first, falling back to the network (and to the app shell for navigations).
  event.respondWith(
    caches.match(event.request, { ignoreSearch: event.request.mode === 'navigate' }).then(
      (hit) => hit || fetch(event.request).catch(() =>
        event.request.mode === 'navigate' ? caches.match('./') : Response.error()
      )
    )
  );
});

async function handleShare(request) {
  const appUrl = new URL('./', self.registration.scope);
  try {
    const form = await request.formData();
    const file = form.getAll('file').find((f) => f && typeof f !== 'string');
    if (!file) throw new Error('no file');
    const cache = await caches.open(SHARE_CACHE);
    await cache.put('shared-file', new Response(file, {
      headers: { 'X-File-Name': encodeURIComponent(file.name || 'shared-file') },
    }));
    appUrl.searchParams.set('shared', '1');
  } catch (err) {
    appUrl.searchParams.set('shared', 'error');
  }
  return Response.redirect(appUrl.href, 303);
}
