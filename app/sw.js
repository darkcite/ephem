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
//   The build id covers it. Language files (lang/*.js, §17.7) likewise, each on its own: a device
//   keeps the languages it has shown.
// VERSION, FILES, TOR_FILES and LANG_FILES (path → SHA-384) are written by tools/stamp.py (run by ./build.sh).
const VERSION = 'a12194a5b1cf';
const FILES = {"./": "sha384-9VcrkLFChgOnBn5QpJl1ibnVgcvFJRMiyQeHcp/ydFM3MsfIlBb5Y8oHywMqC1jY", "index.html": "sha384-9VcrkLFChgOnBn5QpJl1ibnVgcvFJRMiyQeHcp/ydFM3MsfIlBb5Y8oHywMqC1jY", "tor.html": "sha384-LHilK+lHf7b6QGzHjWxl3gimFIoOEMh9VIup5xM9V5gi/Zrz6YHDZQCYbVkCNX6k", "channel.html": "sha384-4eIIt/14k80BpB3Xa9sUTt8Gjn9hr56be+Ud7ZnL389BWPt0oUhxexlpYTQnhWPI", "redirect.js": "sha384-/Ld+DkxYcxSomqrNmnh2vEXeJ8W2kjFDd2V2hZS+hkUYde8QXJmoe5E3qeAynCq7", "wipe.html": "sha384-N8dGdRBVa66j8oYa8v6Rzw1vMJezRVPXBUuQueaxuPHciO9DK2tjWZnlqf4gVcRr", "wipe.js": "sha384-k95AkfpvYu7qo9uQIrjwmlr/JyTLhdT0Ff2xu5HuCuZkIy6O6aPo5Fkz7BUBJHL+", "app.css": "sha384-JBALptz10wAxEeJoV0C5TFICX1ylt7CvPGqGzf43QRIp1J88sZjm8DrLHKlZreCb", "app.js": "sha384-tCFbhTnRJSpORBBVMuV2ZBGMGZgidxzGKcYXncvebZ6zxKvndbyWD5ZHMbdqh6hP", "slots.js": "sha384-IlHgZ/G7YQmb6j7JCXNAbe997AcQ0jgf9kFcPNaROP0AcYmGBAzZ9Okdm4ch/5yC", "bridges.js": "sha384-YJ61GNTEHvDVi3zAilVmMwa2o5DGk0bxmmd2aiNYZykyMCbkb4lUgVmkoqUijVwW", "channels.js": "sha384-iGkLb75gayqTlWIAb/CsvPgVvoLRzNVrX6NHA+hSVwvODRHv5J+Tv0pLn3gtY1cF", "boards.js": "sha384-x8iLwi+/sW0cc+7b+0z2l2X0rJXTSwo+7XV9ESXhIcScniDqr3Phx4Tx9jvpFZN1", "tunnel.js": "sha384-TqfFT4FIwfHZIBwd29f5s4npZMJcEeuR5GxkwMK1cyVRCRaaCRgfqK50FN7g32YG", "files.js": "sha384-hQ/UfQCqmNpEZvslnkFqxlEaCQGsXRcPQdVOQ8ZeQZGultRKLderBngOFcWtTXbL", "voice.js": "sha384-r3hQruWk98wDI2DgLlZpe84H3YNpxQfpgiSCvb7indTi4xnjT2pQ23V0bNKjBiIy", "device.js": "sha384-X58mB6EYiucITdXZ3XO6zYQzmSiFu5cNjIMuTTcChHvITR6pDgl56tOCxl1tctwi", "links.js": "sha384-x2jzIFA4nxqvGHtPH+RLcGzHhy3wQtCvCIGLhCVvGAFQLkBlHn4zGVOOlssC3Skm", "i18n.js": "sha384-FVBSGfyzNWdYyQuNkpRsd69s6BZe7SOtU8s9ylLZ6iWktoGqP5pRVJHLvmhO/Lvn", "pow-worker.js": "sha384-FwSiug8k+WhW3ZFx5bBnedS4+8hEKwZogDUb2pnh5kVsW2/PjBaf141QRvEC8rqK", "store-worker.js": "sha384-sNvKznk0OgWzW47jiP+gjeJ0U8rl4m76Zfm+VPap+DZCChUPJhAgPHStov1f6qjt", "ui.js": "sha384-FMNXkKfE1Cc9lGGW9he8ZSGaYFWrShBvGqeWnHHdplFLfQbiKBnMnZK/xMgRXj0k", "perf.js": "sha384-8vTb0AwhrirT4IDn8Lq3QMF/66pmkfH5AsfpRexdbeKuzDfEX3DqdcQfeS50lxE/", "pkg/ephem.js": "sha384-LfkkuVO/USeYlp0TZ/PK1SgWmDAQYSHSwdN+CIPrFK6lWIQuWkYR9VVWlR51LDW5", "pkg/ephem_bg.wasm": "sha384-EPqbvOqPyQYkFcb+POWEbdgy4XEvAEfvpYOqmQHUuDIGbl8XJRv8c65uubmikgqg", "manifest.webmanifest": "sha384-3/xWQIH58WrbJNscOhUFSc2IU7vcZRar/IGG03/oivtqmMD4eaflkT4Dt0oQ4fGD", "icons/icon.svg": "sha384-gu/jqfvFvGZ6D4wSBYAHloxjKl4SGqQe+5xqtzzLC2vxxNt71D9duBinSyAR/7eC", "icons/icon-192.png": "sha384-Ycds//qCnYBCcZIBLr4XGnOit2m5c/h6iPbS7rWlOsrvkInaXe5dUzmbnQuBhlKe", "icons/icon-512.png": "sha384-W/cr3VVbz7QvDsvwx3gVTv7+Y8x5OMUfevcNCdU+Q4aT+9vN2w+SDfkfZ9lFheMg", "icons/icon-maskable-512.png": "sha384-3h40zPeSivP7KPfKYcm/ptzjD6hKiVs+UNKSdcGkuQ0VE1rSRPwyoflNKbOiv0mV", "icons/apple-touch-icon.png": "sha384-xbNuJT6UasXWm2gZ/z0P1FgOQh576QUgColVJTWAjDHHzNE35MGWUngCBjEia8Lh"};
const TOR_FILES = {"pkg/ephem_tor.js": "sha384-h1FcKAp6EipC0aJzwkqWEHn8cvhqyGrwDEJfwV5WqvCpeuN4bNslff5sfGnz0los", "pkg/ephem_tor_bg.wasm": "sha384-lzUreMGcF9nc0DG2PL4jptD3DFqLQpewWZgtu+XoP6++v5uDSYx68Wc/zVnlqlGU", "pkg/ephem_pow.wasm": "sha384-rOEbqbE+Ec49j3WjyAqfe5MaU5+MpIBMOj3C3zHtQDRAuGvnrk+cuMHY1n65NOeF"};
const LANG_FILES = {"lang/de.js": "sha384-A2G8jYL2x+NORcwNZ/WKSEo4scjFvyqg2CgBgTIJkDCQr9sqnoOdz6o6z87ppEd3", "lang/es.js": "sha384-/5N3l7h7TM3XjCF8VmO1Gs4L9h+pL/8vEzNqLzpZPS65uQiMPDHE+CpNLYEN00p6", "lang/fr.js": "sha384-yfwAHGhRiUblqfWrj3+3sSsovDnd7LolRUgmEH5FwIvAs3h0OQkBG9TFsqfAxmyx", "lang/ru.js": "sha384-FbpmLNHpt52WpHmGgbi6GFvPY/k232ZqrLmQBCVU+SA5tfKNCdkQH+U6kygGkt8e"};
const CACHE = `ephem-${VERSION}`;
const LAZY_PATHS = new Set(Object.keys({ ...TOR_FILES, ...LANG_FILES }).map((f) => new URL(f, self.location).pathname));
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
// Tor build, or a language, gets this version's too. Throws when a file is not to be had.
async function fill() {
  const was = await accepted();
  const old = was && await caches.open(was);
  const files = { ...FILES };
  if (old && await old.match(Object.keys(TOR_FILES)[0])) Object.assign(files, TOR_FILES);
  for (const [f, sum] of Object.entries(LANG_FILES)) if (old && await old.match(f)) files[f] = sum;
  const cache = await caches.open(CACHE);
  await Promise.all(Object.entries(files).map(async ([f, integrity]) => {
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
      if (LAZY_PATHS.has(new URL(f, self.location).pathname)) continue; // fetched on first use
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
    // Only the lazily cached Tor build and languages, never a page (W-3).
    if (res.ok && LAZY_PATHS.has(new URL(req.url).pathname) && !(res.headers.get('content-type') || '').includes('text/html')) await cache.put(req, res.clone());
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
