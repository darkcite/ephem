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
const VERSION = '3a41a33a02a0';
const FILES = {"./": "sha384-aDm4FfODz2HLoQk6lwjiuMpnYILT9agymDDkB0OwOpNRspmLVVsG3ymlmAUjscP4", "index.html": "sha384-aDm4FfODz2HLoQk6lwjiuMpnYILT9agymDDkB0OwOpNRspmLVVsG3ymlmAUjscP4", "tor.html": "sha384-SCxjcQFHl5FwdkXyyUWAHB5E7IZceKdNc37hY6D9WaPemDQc6sPS9Eg2ywTSlp7a", "channel.html": "sha384-4eIIt/14k80BpB3Xa9sUTt8Gjn9hr56be+Ud7ZnL389BWPt0oUhxexlpYTQnhWPI", "redirect.js": "sha384-/Ld+DkxYcxSomqrNmnh2vEXeJ8W2kjFDd2V2hZS+hkUYde8QXJmoe5E3qeAynCq7", "wipe.html": "sha384-whs6//lL1C3phBg1ePv6kRZIcQtQmGyQ3dCmlRpi5H1UveW35WOHWvAj85hTTRMp", "wipe.js": "sha384-5SqqQLtw0W7q2ko7yRMqi2NhS7PZh7nKqIwGNwm7Le9Ja9pQ2sC6GbRhZ+hZetTk", "app.css": "sha384-JBALptz10wAxEeJoV0C5TFICX1ylt7CvPGqGzf43QRIp1J88sZjm8DrLHKlZreCb", "app.js": "sha384-FMP+dHEpI7f1fmN3ckk4RTaX7lU15UsJCvaeZqU/RvTq0TiHNoP8gOHf0BHnkYpG", "slots.js": "sha384-IlHgZ/G7YQmb6j7JCXNAbe997AcQ0jgf9kFcPNaROP0AcYmGBAzZ9Okdm4ch/5yC", "bridges.js": "sha384-YJ61GNTEHvDVi3zAilVmMwa2o5DGk0bxmmd2aiNYZykyMCbkb4lUgVmkoqUijVwW", "channels.js": "sha384-iGkLb75gayqTlWIAb/CsvPgVvoLRzNVrX6NHA+hSVwvODRHv5J+Tv0pLn3gtY1cF", "boards.js": "sha384-x8iLwi+/sW0cc+7b+0z2l2X0rJXTSwo+7XV9ESXhIcScniDqr3Phx4Tx9jvpFZN1", "tunnel.js": "sha384-TqfFT4FIwfHZIBwd29f5s4npZMJcEeuR5GxkwMK1cyVRCRaaCRgfqK50FN7g32YG", "files.js": "sha384-hQ/UfQCqmNpEZvslnkFqxlEaCQGsXRcPQdVOQ8ZeQZGultRKLderBngOFcWtTXbL", "voice.js": "sha384-r3hQruWk98wDI2DgLlZpe84H3YNpxQfpgiSCvb7indTi4xnjT2pQ23V0bNKjBiIy", "device.js": "sha384-Kq5NUuh3ZaX0vNB/Jo2Gp7avR5AwjB06G765+udiFRh7CD+YCjgysyaPztfHyI06", "wake.js": "sha384-UP683aeCwl2Ks3gXJhgPq0f1Bxb3TeCZlOcCJpEjQkEomSxczOfw4aQTiVsk3BvY", "links.js": "sha384-x2jzIFA4nxqvGHtPH+RLcGzHhy3wQtCvCIGLhCVvGAFQLkBlHn4zGVOOlssC3Skm", "i18n.js": "sha384-FVBSGfyzNWdYyQuNkpRsd69s6BZe7SOtU8s9ylLZ6iWktoGqP5pRVJHLvmhO/Lvn", "pow-worker.js": "sha384-FwSiug8k+WhW3ZFx5bBnedS4+8hEKwZogDUb2pnh5kVsW2/PjBaf141QRvEC8rqK", "store-worker.js": "sha384-sNvKznk0OgWzW47jiP+gjeJ0U8rl4m76Zfm+VPap+DZCChUPJhAgPHStov1f6qjt", "ui.js": "sha384-FMNXkKfE1Cc9lGGW9he8ZSGaYFWrShBvGqeWnHHdplFLfQbiKBnMnZK/xMgRXj0k", "perf.js": "sha384-8vTb0AwhrirT4IDn8Lq3QMF/66pmkfH5AsfpRexdbeKuzDfEX3DqdcQfeS50lxE/", "pkg/ephem.js": "sha384-Icrn35Iuz8eRBotuzQRRSvTHC8dDGLcsP5nFwrefqj3Ehr4XG3uYtjpZTB0ASxw9", "pkg/ephem_bg.wasm": "sha384-tI8sjJPON3DSQDFEycQD2UdndK6EHCmYtZxZ0gDHbpzSGA7zR6UPoVwX3lViI7PN", "manifest.webmanifest": "sha384-3/xWQIH58WrbJNscOhUFSc2IU7vcZRar/IGG03/oivtqmMD4eaflkT4Dt0oQ4fGD", "icons/icon.svg": "sha384-gu/jqfvFvGZ6D4wSBYAHloxjKl4SGqQe+5xqtzzLC2vxxNt71D9duBinSyAR/7eC", "icons/icon-192.png": "sha384-Ycds//qCnYBCcZIBLr4XGnOit2m5c/h6iPbS7rWlOsrvkInaXe5dUzmbnQuBhlKe", "icons/icon-512.png": "sha384-W/cr3VVbz7QvDsvwx3gVTv7+Y8x5OMUfevcNCdU+Q4aT+9vN2w+SDfkfZ9lFheMg", "icons/icon-maskable-512.png": "sha384-3h40zPeSivP7KPfKYcm/ptzjD6hKiVs+UNKSdcGkuQ0VE1rSRPwyoflNKbOiv0mV", "icons/apple-touch-icon.png": "sha384-xbNuJT6UasXWm2gZ/z0P1FgOQh576QUgColVJTWAjDHHzNE35MGWUngCBjEia8Lh"};
const TOR_FILES = {"pkg/ephem_tor.js": "sha384-Cb8JCFCyrTsTpzCphC/snuB+aclJA2E8FpiXZqp34Uh1RvA4QkW551gjBmQond9S", "pkg/ephem_tor_bg.wasm": "sha384-+LylyWsPR7y2s6M/ecG0qs0jCbG6tX9pzSfxqRX2ErNqCKJGYFZFn5nMB9vCJGdJ", "pkg/ephem_pow.wasm": "sha384-rOEbqbE+Ec49j3WjyAqfe5MaU5+MpIBMOj3C3zHtQDRAuGvnrk+cuMHY1n65NOeF"};
const LANG_FILES = {"lang/de.js": "sha384-LWZZfB/HLxst38NWxfZxzO11ekbFSrn2Yu/0QrSumJIbtdKxDgcK09eKN4FI4cvn", "lang/es.js": "sha384-DOLBAkk3g0ntF8ogZwg4VD1uxXUjceU3sLyW8m303V8DvjKA5Umet6AK4Wuys+fj", "lang/fr.js": "sha384-8YdrWJLtCMR2nzPtUJQT1Vosoask81lvlZHSUgGEQqXwFRMyp5vd1VCqK9NmHc0P", "lang/ru.js": "sha384-orRYo4xGGLmWvR11aH0/tEO5eWzBgah9OuDeAR6Prg6NpOH9gHn0Kzjz1n9SYLWA"};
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

// A contact wakes this device (wake.js, docs/P2P-CHAT.md §30). The message is their name, sealed by
// this device for this worker; nothing else is in it. Browsers want a notification for every push,
// so one that does not open shows one without a name.
const WAKE_IV = 12;
const wakeRecord = () => new Promise((ok) => {
  const req = indexedDB.open('ephem-wake', 1);
  req.onupgradeneeded = () => req.transaction.abort(); // never made here: nothing to wake for
  req.onerror = () => ok(null);
  req.onsuccess = () => {
    const get = req.result.transaction('me').objectStore('me').get('me');
    get.onsuccess = () => { req.result.close(); ok(get.result); };
    get.onerror = () => { req.result.close(); ok(null); };
  };
});
async function woken(data) {
  const me = await wakeRecord();
  const t = me?.texts || { title: 'Ephem', body: '' };
  let title = t.title;
  try {
    const box = new Uint8Array(await data.arrayBuffer());
    const name = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.subarray(0, WAKE_IV) }, me.key, box.subarray(WAKE_IV))).replace(/\0+$/, '');
    if (!name) title = t.test;
    else if (me.names) title = t.named.replace('{0}', () => name);
  } catch { /* not sealed by this device, or by its earlier key */ }
  await self.registration.showNotification(title, { body: t.body, tag: 'ephem-wake', renotify: true, icon: 'icons/icon-192.png', data: 'tor.html' });
}
self.addEventListener('push', (e) => e.waitUntil(woken(e.data)));

// A notification (app.js notify(), or a contact's) was tapped: back to the open tab. A contact
// calls through Tor, so theirs leads to Tor mode.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const page = e.notification.data;
    const tabs = await self.clients.matchAll({ type: 'window' });
    const tab = tabs.find((c) => !page || new URL(c.url).pathname.endsWith(`/${page}`));
    await (tab ? tab.focus() : self.clients.openWindow(page || './'));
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
