/* 绂荤嚎缂撳瓨锛氳涓婁富灞忓箷鍚庢柇缃戜篃鑳界帺
 * 浠ｇ爜绫昏祫婧愯�?缃戠粶浼樺厛"锛屼繚璇佹洿鏂板悗绔嬪埢鐢熸晥锛涘ぇ鏂囦欢锛圧OM/鍐呮牳锛夎蛋缂撳瓨浼樺厛�? */
const VER = 'fe6-v64';
const CORE = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './manifest.webmanifest',
  './fe6.gba',
  './demo.state',
  './data/loader.js',
  './data/emulator.min.js',
  './data/emulator.min.css',
  './data/version.json',
  './data/localization/zh-CN.json',
  './data/compression/extract7z.js',
  './data/cores/mgba-wasm.data',
  './data/cores/mgba-legacy-wasm.data',
  './data/cores/reports/mgba.json',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VER).then((c) => Promise.all(CORE.map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VER).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(VER).then((c) => c.put('./index.html', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  const isCode = /\.(?:html|js|css|webmanifest|json)$/i.test(url.pathname);
  if (isCode) {
    e.respondWith(
      fetch(req).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(VER).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(VER).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => hit);
    })
  );
});
