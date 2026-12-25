// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Photos and files (§11.8) between two direct clients and in a room: choosing, pasting, dropping,
// what is removed from a photo, who sees it without a tap, download, cancel, reconnect, delete,
// self-destruct, and content that pretends to be a photo.
//
// Usage: node checks/e2e_ui_direct_files.mjs   (build first with ./build.sh)
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { connect, finish, toChats } from './e2e_lib.mjs';
import { act, chatUp, clean, errText, holds, menu, msg, row, say, setup, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const SECRET = 'GPS-51.5007N-0.1246W';
const random = (n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i += 65536) crypto.randomFillSync(b, i, Math.min(65536, n - i)); return b; };

/** A JPEG of w × h with an EXIF block (rotated 90°, and the secret in it). */
async function jpeg(p, w, h) {
  const b64 = await p.evaluate(([x, y]) => {
    const cv = Object.assign(document.createElement('canvas'), { width: x, height: y });
    const g = cv.getContext('2d');
    for (let i = 0; i < 40; i++) { g.fillStyle = `hsl(${i * 9} 80% 50%)`; g.fillRect((i * x) / 40, 0, x / 40, y); }
    return cv.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, [w, h]);
  const raw = Buffer.from(b64, 'base64');
  // TIFF header, one IFD with Orientation = 6 and ImageDescription = the secret.
  const s = Buffer.from(`${SECRET}\0`);
  const t = Buffer.alloc(8 + 2 + 24 + 4 + s.length);
  t.write('II*\0', 0, 'latin1'); t.writeUInt32LE(8, 4); t.writeUInt16LE(2, 8);
  t.writeUInt16LE(0x010e, 10); t.writeUInt16LE(2, 12); t.writeUInt32LE(s.length, 14); t.writeUInt32LE(38, 18);
  t.writeUInt16LE(0x0112, 22); t.writeUInt16LE(3, 24); t.writeUInt32LE(1, 26); t.writeUInt32LE(6, 30);
  s.copy(t, 38);
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([raw.subarray(0, 2), head, exif, raw.subarray(2)]);
}

const pick = (p, ...files) => p.setInputFiles('#i-files', files.map(([name, mimeType, buffer]) => ({ name, mimeType, buffer })));
const ready = (p, n) => holds(p, (k) => document.querySelectorAll('#tray-items li').length === k && !/Preparing/.test(document.querySelector('#tray-items').textContent), n, 20_000);
const saved = async (p, click) => {
  const [d] = await Promise.all([p.waitForEvent('download', { timeout: 60_000 }), click()]);
  return { name: d.suggestedFilename(), bytes: fs.readFileSync(await d.path()) };
};
const last = (p, cls) => p.locator(`#log li.${cls}`).last();
const lastText = (p, cls) => last(p, cls).textContent();
const lastIs = (p, cls, re, timeout = 15_000) => holds(p, ([c, r]) => new RegExp(r).test([...document.querySelectorAll(`#log li.${c}`)].at(-1)?.textContent || ''), [cls, re.source], timeout);
const imgOk = (p, cls) => holds(p, (c) => { const i = [...document.querySelectorAll(`#log li.${c}`)].at(-1)?.querySelector('.file img'); return i?.complete && i.naturalWidth > 0; }, cls, 20_000);
const dims = (p, cls) => last(p, cls).locator('.file img').evaluate((i) => [i.naturalWidth, i.naturalHeight].join('×'));

try {
  const [a, b, c] = await Promise.all([T.open('alice'), T.open('bob'), T.open('carol')]);
  await connect(a, b);
  await chatUp(a, b);
  const photo = await jpeg(a, 4000, 3000);

  await step('photo', async () => {
    await pick(a, ['IMG_20260704_London.jpg', 'image/jpeg', photo]);
    row('b-attach i-files', 'a photo is chosen', 'it waits in the tray; nothing is sent', await ready(a, 1) && await a.isVisible('#original-row') && await a.locator('#log li.me').count() === 0, await a.textContent('#tray'));
    await a.click('#b-send');
    row('b-send', 'click', 'the photo is in the chat; the tray is empty', await imgOk(a, 'me') && await a.isHidden('#tray'), await dims(a, 'me'));
    row('photo', 'from somebody whose code is not confirmed', 'only a button with the size', await lastIs(b, 'them', /Show photo/) && await b.locator('#log img').count() === 0, '', await lastText(b, 'them'));
    await last(b, 'them').locator('button', { hasText: 'Show photo' }).click();
    row('Show photo', 'click', 'shown upright, at most 2560 pixels long', await imgOk(b, 'them') && (await dims(b, 'them')) === '1920×2560', '', await dims(b, 'them'));
    row('photo', 'arrived', 'the sender sees that it was received', await lastIs(a, 'me', /received/), await lastText(a, 'me'));
    const acts = await (async () => { await last(b, 'them').locator('.file').click({ position: { x: 5, y: 5 } }); return last(b, 'them').locator('.acts button').allTextContents(); })();
    row('menu', 'of a photo', 'View and Save, no Copy', acts.includes('View') && acts.includes('Save') && acts.includes('Reply') && !acts.includes('Copy'), '', acts.join(', '));
    const f = await saved(b, () => last(b, 'them').locator('.acts button', { hasText: 'Save' }).click());
    row('Save', 'the photo', 'no place, no time, no original name', f.name === 'photo.jpg' && !f.bytes.includes(SECRET) && !f.bytes.includes('Exif') && photo.includes(SECRET), '', `${f.name}, ${f.bytes.length} bytes`);
    await last(b, 'them').locator('.file').click({ position: { x: 5, y: 5 } });
    await last(b, 'them').locator('.acts button', { hasText: 'View' }).click();
    const seen = await b.isVisible('#viewer img');
    await b.keyboard.press('Escape');
    const esc = await b.isHidden('#viewer');
    await last(b, 'them').locator('.file').click({ position: { x: 5, y: 5 } });
    await last(b, 'them').locator('.acts button', { hasText: 'View' }).click();
    await b.click('#b-viewer-x');
    row('View b-viewer-x', 'click, then Escape or Close', 'full screen, then closed', seen && esc && await b.isHidden('#viewer'));
    row('chat list', 'after a photo', 'says so', /Photo/.test(await b.textContent('#chats li')), '', await b.textContent('#chats li'));
  });

  await step('photo from somebody known', async () => {
    await b.click('#b-sas-ok');
    await pick(a, ['x.jpg', 'image/jpeg', photo]);
    await ready(a, 1);
    await a.fill('#t-msg', 'Look at this');
    await a.press('#t-msg', 'Enter');
    await msg(b, 'them', 'Look at this').waitFor();
    row('photo + text', 'after the code was confirmed', 'shown without a tap, the text after it', await holds(b, () => document.querySelectorAll('#log .file img').length === 2, null, 20_000));
    await b.evaluate(() => { document.querySelector('#c-photos').click(); });
    await pick(a, ['x.jpg', 'image/jpeg', photo]);
    await ready(a, 1);
    await a.click('#b-send');
    row('c-photos', 'off', 'photos wait for a tap again', await lastIs(b, 'them', /Show photo/));
    await b.evaluate(() => { document.querySelector('#c-photos').click(); });
  });

  await step('original', async () => {
    await pick(a, ['holiday.jpg', 'image/jpeg', photo]);
    await ready(a, 1);
    await a.check('#c-original');
    row('c-original', 'on', 'says what the original may contain', /where and when/.test(await a.textContent('#tray')), await a.textContent('#tray-items'));
    await a.click('#b-send');
    await lastIs(b, 'them', /holiday\.jpg/);
    const f = await saved(b, () => last(b, 'them').locator('button', { hasText: 'Download' }).click());
    row('Download', 'an original', 'the same bytes and name', f.name === 'holiday.jpg' && sha(f.bytes) === sha(photo), '', f.name);
    row('c-original', 'after sending', 'off again', !(await a.isChecked('#c-original')));
  });

  const big = random(24_000_123);
  await step('file', async () => {
    await pick(a, ['data.bin', 'application/octet-stream', big]);
    await ready(a, 1);
    await a.click('#b-send');
    row('file', 'sent', 'name and size, and it waits for a tap', await lastIs(b, 'them', /data\.bin.*24 MB.*Download/) && /keep this tab open/.test(await lastText(a, 'me')), await lastText(a, 'me'), await lastText(b, 'them'));
    const t = Date.now();
    const f = await saved(b, () => last(b, 'them').locator('button', { hasText: 'Download' }).click());
    row('Download', '24 MB', 'the same bytes', sha(f.bytes) === sha(big) && f.name === 'data.bin', '', `${((Date.now() - t) / 1000).toFixed(1)} s`);
    row('file', 'complete', 'received; can be saved again', await lastIs(a, 'me', /received/) && await last(b, 'them').locator('button', { hasText: 'Save' }).count() === 1, await lastText(a, 'me'));
  });

  await step('cancel, disconnect, go on', async () => {
    // Slows the sender's reading down, so that there is time to act.
    await a.evaluate(() => { const f = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = async function () { await new Promise((r) => setTimeout(r, globalThis.__slow || 0)); return f.call(this); }; globalThis.__slow = 60; });
    await pick(a, ['again.bin', 'application/octet-stream', big]);
    await ready(a, 1);
    await a.click('#b-send');
    await lastIs(b, 'them', /again\.bin.*Download/);
    await last(b, 'them').locator('button', { hasText: 'Download' }).click();
    await lastIs(b, 'them', /[1-9][\d.]* MB of 24 MB/);
    await say(a, 'while it loads');
    row('chat', 'during a download', 'messages arrive', await msg(b, 'them', 'while it loads').waitFor({ timeout: 3000 }).then(() => true, () => false));
    const it = b.locator('#log li.them', { hasText: 'again.bin' });
    await it.locator('button', { hasText: 'Cancel' }).click();
    const had = await it.textContent();
    row('Cancel', 'click', 'it stops and can go on', /Continue download/.test(had), '', had);
    await it.locator('button', { hasText: 'Continue' }).click();
    await holds(b, () => /MB of/.test([...document.querySelectorAll('#log li.them')].find((l) => /again/.test(l.textContent)).textContent));
    // The path breaks and comes back with a reconnect code.
    await b.evaluate(() => { document.querySelector('#diag').hidden = false; });
    await b.click('#b-drop');
    await Promise.all([a, b].map((p) => p.waitForSelector('#resume:not([hidden])', { timeout: 40_000 })));
    await a.evaluate(() => { globalThis.__slow = 0; });
    await a.click('#b-resume');
    const link = async (p, k) => { await p.waitForFunction((x) => document.querySelector('#resume .link')?.value.includes(`#${x}=`), k, { timeout: 20_000 }); return p.inputValue('#resume .link'); };
    await b.fill('#t-resume', await link(a, 'r'));
    await b.click('#b-resume-apply');
    await a.fill('#t-resume', await link(b, 'q'));
    const [d] = await Promise.all([b.waitForEvent('download', { timeout: 60_000 }), a.click('#b-resume-apply')]);
    row('Download', 'over a cancel and a lost connection', 'the same bytes', sha(fs.readFileSync(await d.path())) === sha(big));
  });

  await step('refused', async () => {
    await pick(a, ['empty.txt', 'text/plain', Buffer.alloc(0)]);
    row('i-files', 'an empty file', 'refused with a reason', /empty/.test(await textIs(a, '#error', /empty/)) && await a.isHidden('#tray'), await errText(a));
    await a.evaluate(() => {
      const d = new DataTransfer();
      d.items.add(new File([new Uint8Array(100 * 1024 * 1024 + 1)], 'huge.iso'));
      document.querySelector('#log').dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true }));
    });
    row('drop', 'a file over 100 MB', 'refused with the limit', /100 MB/.test(await textIs(a, '#error', /too large/)) && await a.isHidden('#tray'), await errText(a));
    await a.evaluate(() => {
      const d = new DataTransfer();
      d.items.add(new File(['hello'], 'evil\u202Egpj/../x.exe'));
      document.querySelector('#t-msg').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    });
    await ready(a, 1);
    await a.click('#b-send');
    row('paste', 'a file whose name tricks the eye', 'sent under a plain name', await lastIs(b, 'them', /evil_gpj_\.\._x\.exe/), '', await lastText(b, 'them'));
    await pick(a, ['one.txt', 'text/plain', Buffer.from('1')], ['two.txt', 'text/plain', Buffer.from('2')]);
    await ready(a, 2);
    await a.click('#tray-items li:first-child button');
    await a.click('#b-send');
    row('tray ✕', 'on the first of two', 'only the second is sent', await lastIs(b, 'them', /two\.txt/) && !(await b.textContent('#log')).includes('one.txt'));
  });

  await step('not a photo', async () => {
    for (const [what, body] of [['a web page', '<!doctype html><script>top.__pwned=1</script>'], ['an SVG', '<svg xmlns="http://www.w3.org/2000/svg" onload="top.__pwned=1"/>']]) {
      await a.evaluate((t) => { globalThis.__toBlob ||= HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = (cb) => cb(new Blob([t], { type: 'image/jpeg' })); }, body);
      await pick(a, ['x.jpg', 'image/jpeg', photo]);
      await ready(a, 1);
      await a.click('#b-send');
      row('photo', `${what} sent as one`, 'never shown, only saved', await lastIs(b, 'them', /not a photo/) && await last(b, 'them').locator('img').count() === 0 && !(await b.evaluate(() => globalThis.__pwned)), '', await lastText(b, 'them'));
    }
    await a.evaluate(() => { HTMLCanvasElement.prototype.toBlob = globalThis.__toBlob; });
  });

  await step('delete', async () => {
    await pick(a, ['secret.txt', 'text/plain', Buffer.from('secret')]);
    await ready(a, 1);
    await a.click('#b-send');
    await lastIs(b, 'them', /secret\.txt/);
    const labels = await menu(a, 'me', 'secret.txt');
    row('menu', 'of our own file', 'no Edit', !labels.includes('Edit') && labels.includes('Delete for everyone'), labels.join(', '));
    await last(a, 'me').locator('.acts button', { hasText: 'Delete for everyone' }).click();
    row('Delete for everyone', 'a file', 'gone on both sides', await lastIs(b, 'them', /Message deleted/) && !/secret/.test(await lastText(a, 'me')) && await last(b, 'them').locator('button').count() === 0);
  });

  await step('self-destruct', async () => {
    await a.selectOption('#s-chat-ttl', '5');
    await b.evaluate(() => { const p = document.querySelector('#pane'); p.scrollTop = p.scrollHeight; }); // seen = on screen
    await pick(a, ['x.jpg', 'image/jpeg', photo], ['note.txt', 'text/plain', Buffer.from('note')]);
    await ready(a, 2);
    const before = await b.locator('#log li.them').count();
    await a.click('#b-send');
    await holds(b, (n) => document.querySelectorAll('#log li.them').length === n + 2, before);
    const gone = await holds(b, (n) => document.querySelectorAll('#log li.them').length === n + 1, before, 12_000);
    row('timer', 'a photo that was shown', 'disappears', gone && /note\.txt/.test(await lastText(b, 'them')));
    await b.waitForTimeout(3000);
    const f = await saved(b, () => last(b, 'them').locator('button', { hasText: 'Download' }).click());
    row('timer', 'a file not downloaded yet', 'waits for the download, then disappears', f.bytes.toString() === 'note' && await holds(b, (n) => document.querySelectorAll('#log li.them').length === n, before, 12_000));
    await a.selectOption('#s-chat-ttl', '0');
  });

  await step('leave', async () => {
    // Four photos, and the chat ends while the first of them is being prepared.
    await b.evaluate(() => {
      const real = window.createImageBitmap;
      window.prepared = 0;
      window.createImageBitmap = async (...x) => { window.prepared++; await new Promise((r) => setTimeout(r, 500)); return real(...x); };
    });
    await pick(b, ...[1, 2, 3, 4].map((i) => [`${i}.jpg`, 'image/jpeg', photo]));
    await b.waitForFunction(() => window.prepared === 1);
    await b.click('#b-leave');
    await b.waitForSelector('#v-note:not([hidden])');
    await b.waitForTimeout(2000);
    row('i-files', 'four photos, then the chat ends', 'the rest is not prepared', await b.evaluate(() => window.prepared) === 1 && await b.locator('#tray-items li').count() === 0);
    row('b-leave', 'the other side left', 'no picture stays', await a.waitForSelector('#v-note:not([hidden])').then(() => true, () => false) && await a.locator('#log img').count() === 0);
    await a.click('#b-again');
    await b.click('#b-again');
  });

  await step('room', async () => {
    await toChats(a);
    await a.click('#b-room');
    for (const p of [b, c]) {
      const old = await a.inputValue('#room-invite .link').catch(() => '');
      await a.click('#b-room-invite');
      await a.waitForFunction((o) => { const v = document.querySelector('#room-invite .link').value; return v.includes('#i=') && v !== o; }, old, { timeout: 20_000 });
      await toChats(p);
      if (await p.isHidden('#code-sheet')) await p.click('#b-code');
      await p.fill('#t-code', await a.inputValue('#room-invite .link'));
      await p.click('#b-apply');
      await p.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#a='), null, { timeout: 15_000 });
      await a.fill('#t-room-answer', await p.inputValue('#v-code .link'));
      await a.click('#b-room-answer');
      if (p === c) await c.click('#b-room-connect', { timeout: 20_000 });
    }
    const direct = (p) => holds(p, () => { const l = [...document.querySelectorAll('#members li')]; return l.length === 3 && l.every((x) => /\(you\)|direct/.test(x.textContent) && !/connecting|not connected/.test(x.textContent)); }, null, 30_000);
    row('room', 'three people', 'everyone is connected', (await Promise.all([a, b, c].map(direct))).every(Boolean));
    const doc = random(700_001);
    await pick(b, ['plan.pdf', 'application/pdf', doc]);
    await ready(b, 1);
    await b.click('#b-send');
    const got = await Promise.all([a, c].map(async (p) => { await lastIs(p, 'them', /plan\.pdf/); return saved(p, () => last(p, 'them').locator('button', { hasText: 'Download' }).click()); }));
    row('room', 'a member sends a file', 'the others download it from that member', got.every((f) => sha(f.bytes) === sha(doc)) && await lastIs(b, 'me', /received by 2/), await lastText(b, 'me'));
  });
  clean();
} finally {
  await T.close();
}
finish();
