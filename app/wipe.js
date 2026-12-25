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

const worker = () => navigator.serviceWorker?.getRegistration('./');

/** Contacts' notifications (§30) end: the push service forgets this device. */
async function dropPush() {
  await (await (await worker())?.pushManager?.getSubscription())?.unsubscribe().catch(() => {});
}

async function dropApp() {
  await (await worker())?.unregister();
  if (!globalThis.caches) return;
  for (const k of await caches.keys()) if (k.startsWith('ephem-')) await caches.delete(k);
}

const DATA = [
  ['settings', async () => clear(localStorage)],
  ['identities, contacts, channels and boards', () => Promise.all(DATABASES.map(dropDatabase))],
  ['posts and mirrors', dropFolders],
  ['notifications', dropPush],
];
const STEPS = [...DATA, ['drafts', async () => eraseTab()], ['the installed app files', dropApp]];

/** Runs `steps`; what could not be erased. */
async function run(steps) {
  const left = [];
  for (const [what, step] of steps) await step().catch(() => left.push(what));
  return left;
}

/** Everything of the user's; the app itself stays installed (lock.js, §39). */
export const eraseData = () => run(DATA);
/** What only this tab keeps: unsent posts, boards it showed. */
export const eraseTab = () => clear(sessionStorage);

async function erase() {
  $('ask').hidden = true;
  $('state').textContent = 'Erasing…';
  // Other tabs leave the app, also when this page was not opened from it.
  if (globalThis.BroadcastChannel) new BroadcastChannel(MARK).postMessage('all');
  await new Promise((ok) => setTimeout(ok, 500));
  const left = await run(STEPS);
  $('state').textContent = left.length
    ? `Could not erase: ${left.join('; ')}. Close every other Ephem tab, then try again.`
    : 'Erased. Ephem keeps nothing on this device any more.';
  $('state').className = left.length ? 'warn' : 'lead';
  $('b-erase').textContent = 'Try again';
  $('ask').hidden = !left.length;
  $('after').hidden = !!left.length;
}

function start() {
  $('b-erase').onclick = erase;
  let mark = null;
  try { mark = sessionStorage.getItem(MARK); } catch { /* storage blocked: then nothing is stored either */ }
  if (mark === 'all') erase();
  else if (mark === 'tab') {
    // Another tab erases the rest; this one had only its own drafts.
    eraseTab();
    $('state').textContent = 'Ephem was erased on this device from another tab.';
    $('after').hidden = false;
  } else $('ask').hidden = false;
}

// lock.js takes only `eraseData` and `eraseTab` from here.
if (document.body.classList.contains('wipe')) start();
