// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// wipe.html: erases what Ephem keeps on this device (docs/P2P-CHAT.md §17.6). A page of its own,
// so that nothing of the app runs any more, holds a database open or writes again. The app sends
// its tab here with a mark in sessionStorage, which no link from outside can set: without it the
// page asks first.
//
// Only Ephem's own entries go, by name: other sites may share this origin (github.io).
const $ = (id) => document.getElementById(id);
const MARK = 'ephem-wipe';
const DATABASES = ['ephem', 'ephem-tor', 'ephem-channels', 'ephem-wake'];
const FOLDERS = ['channels', 'mirrors', 'boards', 'bmirrors'];
const BLOCKED_MS = 10_000;

function clear(storage) {
  for (const k of Object.keys(storage)) if (k.startsWith('ephem-')) storage.removeItem(k);
}

const dropDatabase = (name) => new Promise((ok, fail) => {
  const req = indexedDB.deleteDatabase(name);
  req.onsuccess = ok;
  req.onerror = () => fail(req.error);
  setTimeout(() => fail(new Error('in use')), BLOCKED_MS); // another tab has it open
});

async function dropFolders() {
  if (!navigator.storage?.getDirectory) return;
  const root = await navigator.storage.getDirectory();
  for (const f of FOLDERS) {
    await root.removeEntry(f, { recursive: true }).catch((e) => { if (e.name !== 'NotFoundError') throw e; });
  }
}

async function dropApp() {
  const reg = await navigator.serviceWorker?.getRegistration('./');
  // Contacts' notifications (§30) end with it: the push service forgets this device.
  await (await reg?.pushManager?.getSubscription())?.unsubscribe().catch(() => {});
  await reg?.unregister();
  if (!globalThis.caches) return;
  for (const k of await caches.keys()) if (k.startsWith('ephem-')) await caches.delete(k);
}

const STEPS = [
  ['settings', async () => clear(localStorage)],
  ['drafts', async () => clear(sessionStorage)],
  ['identities, contacts, channels and boards', () => Promise.all(DATABASES.map(dropDatabase))],
  ['posts and mirrors', dropFolders],
  ['the installed app files', dropApp],
];

async function erase() {
  $('ask').hidden = true;
  $('state').textContent = 'Erasing…';
  // Other tabs leave the app, also when this page was not opened from it.
  if (globalThis.BroadcastChannel) new BroadcastChannel(MARK).postMessage('all');
  await new Promise((ok) => setTimeout(ok, 500));
  const left = [];
  for (const [what, step] of STEPS) await step().catch(() => left.push(what));
  $('state').textContent = left.length
    ? `Could not erase: ${left.join('; ')}. Close every other Ephem tab, then try again.`
    : 'Erased. Ephem keeps nothing on this device any more.';
  $('state').className = left.length ? 'warn' : 'lead';
  $('b-erase').textContent = 'Try again';
  $('ask').hidden = !left.length;
  $('after').hidden = !!left.length;
}

$('b-erase').onclick = erase;
let mark = null;
try { mark = sessionStorage.getItem(MARK); } catch { /* storage blocked: then nothing is stored either */ }
if (mark === 'all') erase();
else if (mark === 'tab') {
  // Another tab erases the rest; this one had only its own drafts.
  clear(sessionStorage);
  $('state').textContent = 'Ephem was erased on this device from another tab.';
  $('after').hidden = false;
} else $('ask').hidden = false;
