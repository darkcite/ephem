// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// A stand-in push service for the wake-up tests (docs/P2P-CHAT.md §30). Browsers without Google's
// keys cannot subscribe at a real one, so the page's PushManager is replaced: subscriptions are
// made here, and what is posted to them is checked (RFC 8291, RFC 8292) with Node's own crypto,
// not with the app's code.
import * as crypto from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const hkdf = (salt, ikm, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, n));

export class PushService {
  constructor(host = '127.0.0.1:1') {
    this.host = host;
    this.subs = new Map();         // path → subscription
    this.now = new Map();          // browser context → its subscription
    this.got = [];                 // { path, status, plain, wrong, headers, size }
    this.answer = 201;
  }

  /** Gives `ctx` this service. `works: false`: its subscriptions fail, as in a browser without one. */
  async attach(ctx) {
    ctx.pushWorks = true;
    await ctx.exposeFunction('__push', (op, key) => {
      const cur = this.now.get(ctx);
      if (op === 'end') { if (cur) cur.dead = true; this.now.delete(ctx); return !!cur; }
      if (op === 'new') {
        if (!ctx.pushWorks) return 'no push service';
        const ecdh = crypto.createECDH('prime256v1');
        const s = { path: `/push/${b64u(crypto.randomBytes(120))}`, p: b64u(ecdh.generateKeys()), u: b64u(crypto.randomBytes(16)), app: key, ecdh, ctx };
        this.subs.set(s.path, s);
        this.now.set(ctx, s);
      }
      const s = this.now.get(ctx);
      return s ? { endpoint: `https://${this.host}${s.path}`, p: s.p, u: s.u } : null;
    });
    await ctx.addInitScript(() => {
      const raw = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
      const wrap = (s) => s && { endpoint: s.endpoint, getKey: (k) => raw(k === 'auth' ? s.u : s.p), unsubscribe: () => globalThis.__push('end') };
      PushManager.prototype.getSubscription = async () => wrap(await globalThis.__push('get'));
      PushManager.prototype.subscribe = async ({ userVisibleOnly, applicationServerKey }) => {
        if (!userVisibleOnly) throw new DOMException('only visible', 'NotAllowedError');
        const s = await globalThis.__push('new', btoa(String.fromCharCode(...new Uint8Array(applicationServerKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''));
        if (typeof s === 'string') throw new DOMException(s, 'AbortError');
        return wrap(s);
      };
    });
  }

  /** The HTTPS side: checks one message, answers as a push service does. */
  handle = (q, res) => {
    const parts = [];
    q.on('data', (c) => parts.push(c));
    q.on('end', () => {
      const body = Buffer.concat(parts);
      const s = this.subs.get(q.url);
      const r = { path: q.url, headers: q.headers, size: body.length, wrong: [], plain: null };
      if (!s || s.dead) r.status = 410;
      else {
        try { this.open(s, q, body, r); } catch (e) { r.wrong.push(e.message); }
        r.status = r.wrong.length ? 400 : this.answer;
      }
      this.got.push(r);
      res.writeHead(r.status);
      res.end(r.wrong.join('; '));
    });
  };

  open(s, q, body, r) {
    const must = (ok, what) => { if (!ok) r.wrong.push(what); };
    must(q.method === 'POST', 'not a POST');
    must(q.headers['content-encoding'] === 'aes128gcm', 'encoding');
    must(Number(q.headers.ttl) > 0, 'no TTL');
    must(!q.headers.topic, 'a topic would tell contacts apart');
    const [, jwt, k] = /^vapid t=([^,]+), k=(\S+)$/.exec(q.headers.authorization) || [];
    must(k === s.app, 'another application key');
    const [h, c, sig] = jwt.split('.');
    const pub = Buffer.from(s.app, 'base64url');
    const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) } });
    must(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'signature');
    const claims = JSON.parse(Buffer.from(c, 'base64url'));
    r.claims = claims;
    const left = claims.exp - Date.now() / 1000;
    must(claims.aud === `https://${this.host}`, 'audience');
    must(left > 0 && left <= 86_400, 'expiry');
    must(/^(https:|mailto:)/.test(claims.sub), 'subject');
    const salt = body.subarray(0, 16), n = body[20], theirs = body.subarray(21, 21 + n), box = body.subarray(21 + n);
    const ikm = hkdf(Buffer.from(s.u, 'base64url'), s.ecdh.computeSecret(theirs), Buffer.concat([Buffer.from('WebPush: info\0'), s.ecdh.getPublicKey(), theirs]), 32);
    const d = crypto.createDecipheriv('aes-128-gcm', hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16), hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12));
    d.setAuthTag(box.subarray(-16));
    const text = Buffer.concat([d.update(box.subarray(0, -16)), d.final()]);
    must(text.at(-1) === 2, 'padding');
    r.plain = text.subarray(0, -1);
  }
}

/** Hands `plain` to the service worker of `page`, as the browser does with a push message; the
 *  notifications shown afterwards. */
export async function deliver(page, plain) {
  const [sw] = page.context().serviceWorkers();
  await sw.evaluate(async (bytes) => {
    for (const n of await self.registration.getNotifications()) n.close();
    await self.woken({ arrayBuffer: async () => new Uint8Array(bytes).buffer });
  }, [...plain]);
  return sw.evaluate(async () => (await self.registration.getNotifications()).map((n) => ({ title: n.title, body: n.body, data: n.data })));
}
