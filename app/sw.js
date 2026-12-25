// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Ephem service worker (docs/P2P-CHAT.md §17.1).
// - Caches only the static app files below; never sees codes (URL fragments are not sent) or messages.
// - Pins the version the user accepted: a new sw.js precaches its files into its own cache, but
//   every request is answered from the ACCEPTED cache until the user taps Update (message
//   'activate'). Closing and reopening the app no longer switches versions (security audit W-1).
//   What a service worker cannot stop: the host serving a hostile sw.js that does something else
//   (§5, §17.1, §21 say so).
// - The Tor build's pages (tor.html, channel.html) are precached with the app (W-3); the Tor build
//   itself (pkg/ephem_tor*, §28.2, integrity-pinned by the pages) is cached on first use, so direct
//   users never download it, and precached with every later version once a device has used it.
//   The build id covers it.
// VERSION, FILES and TOR_FILES (path → SHA-384) are written by tools/stamp.py (run by ./build.sh).
const VERSION = 'ca413739f253';
const FILES = {"./": "sha384-wRBlxZ0VnMWmuzIvUEZX49QD8D2YjHJNwxYcBGXjnnpI1d/gnTqaV/EGnyh8czJB", "index.html": "sha384-wRBlxZ0VnMWmuzIvUEZX49QD8D2YjHJNwxYcBGXjnnpI1d/gnTqaV/EGnyh8czJB", "tor.html": "sha384-nMHrp7jA8sf55zuEGo4u5gawiJjykZlcjZTagjb/c8G7xsRUnJ+tb1f1nYaXWcOF", "channel.html": "sha384-4eIIt/14k80BpB3Xa9sUTt8Gjn9hr56be+Ud7ZnL389BWPt0oUhxexlpYTQnhWPI", "redirect.js": "sha384-/Ld+DkxYcxSomqrNmnh2vEXeJ8W2kjFDd2V2hZS+hkUYde8QXJmoe5E3qeAynCq7", "wipe.html": "sha384-nXJLAVXQB11Zo0ZxpW5N5tHkAYhq9QmcpIV5XdZG8hdHfQngpudUabbUphq7xddx", "wipe.js": "sha384-k95AkfpvYu7qo9uQIrjwmlr/JyTLhdT0Ff2xu5HuCuZkIy6O6aPo5Fkz7BUBJHL+", "app.css": "sha384-5TRvPZsodfBfs8wqq4ceLk45TiNzLJ+3hCQ2+uo7jG1oyuWXhqqVlRvm7kkG9r7C", "app.js": "sha384-ObpdiAEENigOHKTYn9ocuaV9k0AsxVCScz5+ny2dtTvilgSamt0AgB1yecAq1MFr", "slots.js": "sha384-IlHgZ/G7YQmb6j7JCXNAbe997AcQ0jgf9kFcPNaROP0AcYmGBAzZ9Okdm4ch/5yC", "bridges.js": "sha384-YJ61GNTEHvDVi3zAilVmMwa2o5DGk0bxmmd2aiNYZykyMCbkb4lUgVmkoqUijVwW", "channels.js": "sha384-TEudEJue6YzZvlc2DG4BkFnXP0gcAVn/NZA7nJ2773cvhkwwsYfL0GM/lAcdQe0i", "boards.js": "sha384-O7XselshiNP0Qh9k7XjEgSshbcIPFsjJSBBbKyjT0+MGTijEuSH35aoOcyzBzFJt", "tunnel.js": "sha384-TqfFT4FIwfHZIBwd29f5s4npZMJcEeuR5GxkwMK1cyVRCRaaCRgfqK50FN7g32YG", "files.js": "sha384-yx1DXQPAh3Y511i+hdGgrNLvclWqweDwswylXMWBdoKzfe7xQJih/5PT/n/WiiUb", "voice.js": "sha384-n7vTu8+oJYeTtDxGi6iOJGyyPq4qVqs3ajwoOF5Qw5JQDjBhj8y7mAbWmnG/ZKz/", "device.js": "sha384-s04ekf8ZGeClSRT+BpvgpM1GyvlQPRzavwWkDPDEhZMh77l/KBR4L2esMdWv95ft", "pow-worker.js": "sha384-FwSiug8k+WhW3ZFx5bBnedS4+8hEKwZogDUb2pnh5kVsW2/PjBaf141QRvEC8rqK", "store-worker.js": "sha384-sNvKznk0OgWzW47jiP+gjeJ0U8rl4m76Zfm+VPap+DZCChUPJhAgPHStov1f6qjt", "ui.js": "sha384-FMNXkKfE1Cc9lGGW9he8ZSGaYFWrShBvGqeWnHHdplFLfQbiKBnMnZK/xMgRXj0k", "perf.js": "sha384-8vTb0AwhrirT4IDn8Lq3QMF/66pmkfH5AsfpRexdbeKuzDfEX3DqdcQfeS50lxE/", "pkg/ephem.js": "sha384-LfkkuVO/USeYlp0TZ/PK1SgWmDAQYSHSwdN+CIPrFK6lWIQuWkYR9VVWlR51LDW5", "pkg/ephem_bg.wasm": "sha384-ODzwncNbego33ip1Arq6AwVL6sdRFGf2LvIIn4aK1x58/77Ak2sy5NZwLw+8e2nc", "manifest.webmanifest": "sha384-3/xWQIH58WrbJNscOhUFSc2IU7vcZRar/IGG03/oivtqmMD4eaflkT4Dt0oQ4fGD", "icons/icon.svg": "sha384-gu/jqfvFvGZ6D4wSBYAHloxjKl4SGqQe+5xqtzzLC2vxxNt71D9duBinSyAR/7eC", "icons/icon-192.png": "sha384-Ycds//qCnYBCcZIBLr4XGnOit2m5c/h6iPbS7rWlOsrvkInaXe5dUzmbnQuBhlKe", "icons/icon-512.png": "sha384-W/cr3VVbz7QvDsvwx3gVTv7+Y8x5OMUfevcNCdU+Q4aT+9vN2w+SDfkfZ9lFheMg", "icons/icon-maskable-512.png": "sha384-3h40zPeSivP7KPfKYcm/ptzjD6hKiVs+UNKSdcGkuQ0VE1rSRPwyoflNKbOiv0mV", "icons/apple-touch-icon.png": "sha384-xbNuJT6UasXWm2gZ/z0P1FgOQh576QUgColVJTWAjDHHzNE35MGWUngCBjEia8Lh"};
const TOR_FILES = {"pkg/ephem_tor.js": "sha384-XxB3ZZkYACwUkpztktNNvDXW744TP2nPRVDZLIIAky7buG8E598Zm+8shBI49f9e", "pkg/ephem_tor_bg.wasm": "sha384-VzvFJlF9u15bltWbGEMlLGELmDdmlSoCIqJlYs9NyfuTQQWpmzoVi7qKkRaswTEA", "pkg/ephem_pow.wasm": "sha384-1VRChTBmnTISWKVW+sg0nmDZe/E98y8VcyWLLs0Tg/IKsbtXwIJLL4YKK2I4qJVa"};
const CACHE = `ephem-${VERSION}`;
const TOR_PATHS = new Set(Object.keys(TOR_FILES).map((f) => new URL(f, self.location).pathname));
// The accepted version: one entry in its own cache (survives worker updates, unlike globals).
const META = 'ephem-meta';
const ACCEPTED = new URL('__accepted', self.registration.scope).href;

async function accepted() {
  const r = await (await caches.open(META)).match(ACCEPTED);
  return r ? r.text() : null;
}

// This version's cache, complete: every file it lacks, checked against the hash stamped above (a
// deploy or a CDN edge in between must not mix two versions: the pages' own integrity checks would
// then refuse the app for good). `reload` bypasses the HTTP cache. A device that already uses the
// Tor build gets this version's Tor build too. Throws when a file is not to be had.
async function fill() {
  const was = await accepted();
  const tor = was && (await (await caches.open(was)).match(Object.keys(TOR_FILES)[0]));
  const cache = await caches.open(CACHE);
  await Promise.all(Object.entries(tor ? { ...FILES, ...TOR_FILES } : FILES).map(async ([f, integrity]) => {
    if (await cache.match(f)) return; // only checked files are ever put here
    const res = await fetch(new Request(f, { cache: 'reload', integrity }));
    if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
    await cache.put(f, res);
  }));
}

/** Switches to this version. Only the version it replaces is deleted: another one may be
 *  installing right now. */
async function accept() {
  const was = await accepted();
  await fill();
  await (await caches.open(META)).put(ACCEPTED, new Response(CACHE));
  if (was && was !== CACHE) await caches.delete(was);
}

/** Can the accepted version still start? Its page pins its modules' hashes; versions before
 *  2026-12-24 were stored unchecked, and one mixed from two deploys never starts, nor shows the
 *  Update bar. */
async function starts(name) {
  const cache = await caches.open(name);
  const page = await (await cache.match('index.html'))?.text();
  const map = /<script type="importmap">(.*?)<\/script>/.exec(page || '')?.[1];
  if (!map) return false;
  for (const [f, want] of Object.entries(JSON.parse(map).integrity || {})) {
    const res = await cache.match(f);
    if (!res) {
      if (TOR_PATHS.has(new URL(f, self.location).pathname)) continue; // fetched on first use
      return false;
    }
    const sum = new Uint8Array(await crypto.subtle.digest('SHA-384', await res.arrayBuffer()));
    if (want !== `sha384-${btoa(String.fromCharCode(...sum))}`) return false;
  }
  return true;
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    await fill();
    // Normally the tabs open now keep their worker. A version that cannot start has none to keep.
    const was = await accepted();
    if (was && !(await starts(was).catch(() => true))) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const was = await accepted();
    // First install (or a worker from before this scheme): nothing else was ever accepted. And a
    // version that cannot start has no page left to ask on.
    if (!was || !(await caches.has(was)) || !(await starts(was).catch(() => true))) await accept();
    else for (const k of await caches.keys()) if (k !== was && k !== CACHE && k !== META) await caches.delete(k);
    await self.clients.claim();
  })());
});

// A notification (app.js notify()) was tapped: back to the open tab.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const [tab] = await self.clients.matchAll({ type: 'window' });
    await (tab ? tab.focus() : self.clients.openWindow('./'));
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open((await accepted()) || CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    const res = await fetch(req);
    // Only the lazily cached Tor build, never a page (W-3).
    if (res.ok && TOR_PATHS.has(new URL(req.url).pathname) && !(res.headers.get('content-type') || '').includes('text/html')) await cache.put(req, res.clone());
    return res;
  })());
});

self.addEventListener('message', (e) => {
  e.waitUntil((async () => {
    if (e.data === 'version') {
      const a = await accepted();
      e.source.postMessage({ version: VERSION, accepted: a ? a.slice('ephem-'.length) : VERSION });
    } else if (e.data === 'activate') {
      try {
        await accept();
      } catch {
        return e.source.postMessage({ failed: VERSION }); // nothing changed: the old version stays
      }
      await self.skipWaiting();
      e.source.postMessage({ accepted: VERSION });
    }
  })());
});
