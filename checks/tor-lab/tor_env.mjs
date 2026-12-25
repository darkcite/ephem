// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Shared setup of the Tor-mode e2e tests (e2e_tor_app.mjs, e2e_tor_room.mjs).
//
// Lab (default): the offline lab of `checks/tor-lab/lab.sh up`. tor.html is served with its CSP
// naming the lab broker instead of the real one, and the lab settings are injected as
// `ephemTorLab` before the page loads (app.js `startTor`); nothing else differs.
// LIVE=1: the real Snowflake broker and the real Tor network, the page unchanged (T-10, run on
// a machine that can reach them, e.g. `LIVE=1 E2E_BROWSER=chrome node checks/tor-lab/e2e_tor_app.mjs`).
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { ROOT, serve } from '../e2e_lib.mjs';

export const LIVE = process.env.LIVE === '1';
/** RELAY=1: the real Tor network through `lab.sh relay` (a container without UDP: the local
 *  Snowflake broker and proxies relay to the Tor Project's bridge over WebSocket/TLS). */
export const RELAY = !LIVE && process.env.RELAY === '1';
/** Timeout of Tor steps (bootstrap, first dial): the real network is slower than the lab. */
export const T = LIVE || RELAY ? 300_000 : 180_000;
/** The real Tor network (LIVE or RELAY): the lab-only steps (chutney client, stand-ins reached
 *  through lab exits) are skipped. */
export const REAL = LIVE || RELAY;

const DEAD_BROKER = 'http://127.0.0.1:59999'; // nothing listens: connection refused

const labEnv = () => Object.fromEntries(fs.readFileSync('/tmp/ephlab/lab.env', 'utf8').trim().split('\n').map((l) => l.split('=')));

function labConfig() {
  const env = labEnv();
  return {
    // Bridge lines as a user would paste them (Appendix F.2). A dead broker first: every
    // rendezvous exercises the fallback to the next URL.
    bridges: labBridges(env),
    labBroker: env.BROKER_URL,
    fingerprint: env.BRIDGE_FP,
    nat: 'unrestricted',
    network: fs.readFileSync(`${env.LAB}/arti-net.toml`, 'utf8'),
    log: process.env.TOR_LOG || 'info',
  };
}

/** The lab's Snowflake as bridge lines (`dead`: only the dead broker, unusable in practice). */
export function labBridges(env = labEnv(), dead = false) {
  const line = (url) => `snowflake 192.0.2.3:80 ${env.BRIDGE_FP} fingerprint=${env.BRIDGE_FP} url=${url} ice=${env.STUN_URL}`;
  return dead ? line(`${DEAD_BROKER}/`) : `${line(`${DEAD_BROKER}/`)}\n${line(env.BROKER_URL)}`;
}

const relayEnv = () => Object.fromEntries(fs.readFileSync('/tmp/ephrelay/relay.env', 'utf8').trim().split('\n').map((l) => l.split('=')));

/** The real Tor network through the local relay: the lab's shape, the real consensus. */
function relayConfig() {
  const env = relayEnv();
  return {
    bridges: `snowflake 192.0.2.3:80 ${env.BRIDGE_FP} fingerprint=${env.BRIDGE_FP} url=${env.BROKER_URL} ice=${env.STUN_URL}`,
    labBroker: env.BROKER_URL,
    fingerprint: env.BRIDGE_FP,
    nat: 'unrestricted',
    network: '',
    log: process.env.TOR_LOG || 'info',
  };
}

const lab = LIVE ? null : RELAY ? relayConfig() : labConfig();

/** The transport arguments of the lab page's `TorNet` (checks/tor-lab/web): lab or relay. */
export function transportArgs() {
  const env = RELAY ? relayEnv() : labEnv();
  return { broker: env.BROKER_URL, fp: env.BRIDGE_FP, stun: env.STUN_URL, nat: 'unrestricted', net: RELAY ? '' : fs.readFileSync(`${env.LAB}/arti-net.toml`, 'utf8'), level: process.env.TOR_LOG || 'info' };
}

/** Static server of the repository, with the pages' CSP also naming the lab broker (lab only). The
 *  service worker refuses pages changed like that; `worker`: its hashes are changed along. */
export function serveTor(route = null, worker = false) {
  if (LIVE) return serve(null, route);
  const origins = `${DEAD_BROKER} ${new URL(lab.labBroker).origin}`;
  const page = (text) => text.replace("connect-src 'self' https:", `connect-src 'self' https: ${origins}`);
  const sum = (text) => `sha384-${crypto.createHash('sha384').update(text).digest('base64')}`;
  return serve((p, read) => {
    if (/\/(tor|index)\.html$/.test(p)) return page(read());
    if (!worker || !p.endsWith('/sw.js')) return null;
    return ['index.html', 'tor.html'].map((f) => fs.readFileSync(path.join(ROOT, 'app', f), 'utf8')).reduce((s, t) => s.replaceAll(sum(t), sum(page(t))), read());
  }, route);
}

/** Prepares a browser context for tor.html (the lab settings, unless LIVE). */
export async function torContext(ctx, extra = {}) {
  if (lab) await ctx.addInitScript((c) => { globalThis.ephemTorLab = c; }, { ...lab, ...extra });
  else if (process.env.TOR_LOG) await ctx.addInitScript((l) => { globalThis.ephemTorLog = l; }, process.env.TOR_LOG);
  return ctx;
}

/** Waits until `page`'s onion service is up, printing the Tor status every 10 s meanwhile. */
export async function torReady(page, who) {
  const t0 = Date.now();
  let last = '';
  const tick = setInterval(async () => {
    const s = await page.textContent('#tor-state').catch(() => '');
    if (s && s !== last) console.log(`  ${who} after ${Math.round((Date.now() - t0) / 1000)} s: ${s}`);
    last = s;
  }, 10_000);
  try {
    await page.waitForFunction(() => /Reachable through Tor/.test(document.querySelector('#tor-state')?.textContent), null, { timeout: T });
    const s = await page.textContent('#tor-state');
  } finally {
    clearInterval(tick);
  }
}

/** Until `page` shows a connected chat (that of a called contact is on screen before, §13.6). */
export const connected = (page, timeout = T) => page.waitForFunction(() => {
  const v = document.querySelector('#v-chat');
  return v && !v.hidden && /onnected (to|through|directly)/.test(v.querySelector('#log').textContent);
}, null, { timeout });

/** Browser noise that says nothing about the app. */
export const noise = (text) => /Password field is not contained in a form/.test(text);

/** Page problems, without the browser's own report of the dead broker (lab only, expected). */
export const unexpected = (problems) => problems.filter((p) => LIVE || !/net::ERR_CONNECTION_REFUSED/.test(p));

/** Console lines of every page (`record(page, who)`), printed by `dumpLogs()` when a flow fails. */
const logs = [];
export function record(page, who) {
  page.on('console', (m) => {
    if (!/ERR_CONNECTION_REFUSED/.test(m.text())) logs.push(`  ${who} | ${m.text()}`);
    if (process.env.VERBOSE && !noise(m.text())) console.log(`  ${who} |`, m.text());
  });
}
/** The app's own Tor lines (`tor: …`) in full, then the last `n` other lines. */
export const dumpLogs = (n = 40) => {
  if (process.env.VERBOSE) return;
  const quiet = (l) => /unreachable|proxy ready|memquota|Downloading|Marked consensus|Directory is complete|consensus diff/.test(l);
  console.log(logs.filter((l) => /\btor: /.test(l)).join('\n'));
  console.log('  ---');
  console.log(logs.filter((l) => !quiet(l)).slice(-n).join('\n'));
};

/** GET `http://<onion><path>` through the lab's C Tor client (chutney node 010c, SOCKS 9010), as
 *  Tor Browser would; resolves to `{ status, headers, body }`. A fresh onion's descriptor may
 *  not have reached that client yet (SOCKS error 4): up to 6 tries, 10 s apart. Lab only. */
export async function torBrowserGet(onion, path = '/', port = 9010) {
  for (let i = 1; ; i++) {
    try {
      return await socksGet(onion, path, port);
    } catch (e) {
      if (i === 6) throw e;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

function socksGet(onion, path, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const chunks = [];
    let stage = 0;
    s.setTimeout(120_000, () => { s.destroy(); reject(new Error('socks: timed out')); });
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    s.on('data', (d) => {
      if (stage === 0) {
        stage = 1;
        const host = Buffer.from(onion);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0, 80])]));
      } else if (stage === 1) {
        if (d[1] !== 0) return reject(new Error(`socks: error ${d[1]}`));
        stage = 2;
        s.write(`GET ${path} HTTP/1.1\r\nHost: ${onion}\r\nConnection: close\r\n\r\n`);
      } else chunks.push(d);
    });
    s.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const [head, ...rest] = raw.split('\r\n\r\n');
      resolve({ status: Number(head.split(' ')[1]), headers: head, body: rest.join('\r\n\r\n') });
    });
  });
}

/** An HTTPS server on 127.0.0.1 with a throwaway CA, reached by the pages through a lab exit
 *  relay: { server, cfg: { host, root } }. */
export async function labHttps(handler) {
  const certs = fs.mkdtempSync(path.join(os.tmpdir(), 'ephem-ca-'));
  const ssl = (...a) => execFileSync('openssl', a, { cwd: certs, stdio: 'ignore' });
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', '/CN=Ephem lab CA', '-keyout', 'ca.key', '-out', 'ca.pem', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', 'leaf.key', '-out', 'leaf.csr');
  fs.writeFileSync(path.join(certs, 'ext'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n');
  ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'ext', '-out', 'leaf.pem');
  ssl('x509', '-in', 'ca.pem', '-outform', 'DER', '-out', 'ca.der');
  const server = https.createServer({ key: fs.readFileSync(path.join(certs, 'leaf.key')), cert: fs.readFileSync(path.join(certs, 'leaf.pem')) }, handler);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const cfg = { host: `127.0.0.1:${server.address().port}`, root: fs.readFileSync(path.join(certs, 'ca.der')).toString('base64') };
  fs.rmSync(certs, { recursive: true });
  return { server, cfg };
}

/** A stand-in for delegated-ipfs.dev (§D.5.2, §D.11): it keeps the last record PUT under each path
 *  and returns it on GET (404 before any); `routed` lists every request. `cfg` goes into
 *  `ephemTorLab.routing`. */
export async function routingStandIn() {
  const routed = [];
  const kept = new Map();
  const { server, cfg } = await labHttps((q, res) => {
    const body = [];
    q.on('data', (c) => body.push(c));
    q.on('end', () => {
      const b = Buffer.concat(body);
      routed.push({ method: q.method, url: q.url, type: q.headers['content-type'], body: b });
      const key = q.url.split('?')[0]; // GETs vary the query to get past caches
      if (q.method === 'PUT') kept.set(key, b);
      const got = q.method === 'GET' ? kept.get(key) : null;
      if (q.method === 'GET' && !got) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, got ? { 'content-type': 'application/vnd.ipfs.ipns-record', 'content-length': got.length } : {});
      res.end(got || undefined);
    });
  });
  return { server, cfg, routed };
}

const Z32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';
/** The bytes of a z-base-32 key (pkarr's names). */
function unz32(text) {
  let acc = 0, bits = 0;
  const out = [];
  for (const c of text) {
    acc = (acc << 5 | Z32.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8) out.push(acc >> (bits -= 8) & 0xff);
  }
  return Buffer.from(out);
}

/** A stand-in pkarr relay (design/relays.md of pkarr): it takes only what BEP 44 allows, checked
 *  with Node's own Ed25519. `kept` (z-base-32 name → body) can be cleared, as records expire;
 *  `puts` lists what was taken, `bad` what was refused. `cfg` goes into `ephemTorLab.pkarr`. */
export async function pkarrStandIn(extra = {}) {
  const kept = new Map(), puts = [], bad = [], gets = [];
  const { server, cfg } = await labHttps((q, res) => {
    const name = q.url.slice(1);
    const answer = (status, body) => { res.writeHead(status, { 'content-length': body?.length || 0 }); res.end(body); };
    if (q.method === 'GET') {
      gets.push(name);
      return answer(kept.has(name) ? 200 : 404, kept.get(name));
    }
    const chunks = [];
    q.on('data', (c) => chunks.push(c));
    q.on('end', () => {
      const body = Buffer.concat(chunks);
      const v = body.subarray(72);
      const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), unz32(name)]), format: 'der', type: 'spki' });
      const signed = Buffer.concat([Buffer.from(`3:seqi${body.readBigUInt64BE(64)}e1:v${v.length}:`), v]);
      if (body.length > 1072 || !crypto.verify(null, signed, key, body.subarray(0, 64))) {
        bad.push(name);
        return answer(400);
      }
      if (kept.has(name) && kept.get(name).readBigUInt64BE(64) > body.readBigUInt64BE(64)) return answer(409);
      kept.set(name, body);
      puts.push({ name, body });
      answer(204);
    });
  });
  return { server, cfg: { ...cfg, ...extra }, kept, puts, bad, gets };
}

// ---- a Nostr relay ----

const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const mod = (a, m = P) => ((a % m) + m) % m;
function power(b, e) {
  let r = 1n;
  for (b = mod(b); e; e >>= 1n, b = mod(b * b)) if (e & 1n) r = mod(r * b);
  return r;
}
function plus(a, b) {
  if (!a || !b) return a || b;
  if (a[0] === b[0] && a[1] !== b[1]) return null;
  const l = a[0] === b[0] ? 3n * a[0] * a[0] * power(2n * a[1], P - 2n) : (b[1] - a[1]) * power(b[0] - a[0], P - 2n);
  const x = mod(l * l - a[0] - b[0]);
  return [x, mod(l * (a[0] - x) - a[1])];
}
function times(p, k) {
  let r = null;
  for (; k; k >>= 1n, p = plus(p, p)) if (k & 1n) r = plus(r, p);
  return r;
}
const sha = (...b) => { const h = crypto.createHash('sha256'); for (const x of b) h.update(x); return h.digest(); };
const int = (b) => BigInt(`0x${b.toString('hex')}`);
/** BIP 340, from its text: nothing of the app's is in it. */
function schnorr(pub, msg, sig) {
  const x = int(pub), r = int(sig.subarray(0, 32)), s = int(sig.subarray(32));
  if (x >= P || r >= P || s >= N) return false;
  const y2 = mod(x ** 3n + 7n), y = power(y2, (P + 1n) / 4n);
  if (mod(y * y) !== y2) return false;
  const tag = sha('BIP0340/challenge');
  const e = mod(int(sha(tag, tag, sig.subarray(0, 32), pub, msg)), N);
  const R = plus(times(G, s), times([x, y & 1n ? P - y : y], N - e));
  return !!R && !(R[1] & 1n) && R[0] === r;
}

/** Whether event `e` has the id and the signature it must have (NIP-01). */
export function nostrValid(e) {
  const id = sha(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]));
  return id.toString('hex') === e.id && schnorr(Buffer.from(e.pubkey, 'hex'), id, Buffer.from(e.sig, 'hex'));
}

/** A stand-in Nostr relay over WebSocket and TLS: NIP-01 (id and signature checked), NIP-09,
 *  NIP-40. `kept` (id → event), `got` (all it took), `asked` (filters), `bad` (refused), `hosts`
 *  for `ephemTorLab.relays`: this one and one that is down. */
export async function nostrStandIn(extra = {}) {
  const kept = new Map(), got = [], asked = [], bad = [];
  const { server, cfg } = await labHttps((q, res) => res.writeHead(400).end());
  const say = (s, a) => {
    const b = Buffer.from(JSON.stringify(a));
    const head = b.length < 126 ? [0x81, b.length] : b.length < 65536 ? [0x81, 126, b.length >> 8, b.length & 255] : [0x81, 127, 0, 0, 0, 0, b.length >>> 24, b.length >> 16 & 255, b.length >> 8 & 255, b.length & 255];
    s.write(Buffer.concat([Buffer.from(head), b]));
  };
  const event = (s, e) => {
    if (!nostrValid(e)) {
      bad.push(e);
      return say(s, ['OK', e.id, false, 'invalid: bad event id or signature']);
    }
    got.push(e);
    if (e.kind === 5) {
      for (const [t, x] of e.tags) if (t === 'e' && kept.get(x)?.pubkey === e.pubkey) kept.delete(x);
    } else {
      // Replaceable kinds: one event of each author.
      if (e.kind >= 10_000 && e.kind < 20_000) for (const [id, x] of kept) if (x.kind === e.kind && x.pubkey === e.pubkey) kept.delete(id);
      kept.set(e.id, e);
    }
    say(s, ['OK', e.id, true, '']);
  };
  server.on('upgrade', (q, s) => {
    s.on('error', () => {});
    const accept = crypto.createHash('sha1').update(`${q.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    s.write(Buffer.from([0x89, 2, 1, 2])); // a ping
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2) {
        let len = buf[1] & 127, at = 2;
        if (len === 126) [len, at] = [buf.length >= 4 ? buf.readUInt16BE(2) : Infinity, 4];
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4);
        const body = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((x, i) => x ^ mask[i & 3]));
        const code = buf[0] & 15;
        buf = buf.subarray(at + 4 + len);
        if (code === 8) return s.end();
        if (code !== 1) continue;
        const m = JSON.parse(body);
        if (m[0] === 'EVENT') event(s, m[1]);
        else if (m[0] === 'REQ') {
          asked.push(m[2]);
          const { kinds, authors, until = Infinity, limit = Infinity } = m[2];
          const fit = [...kept.values()].filter((e) => kinds.includes(e.kind) && (!authors || authors.includes(e.pubkey)) && e.created_at <= until);
          // The newest first, as relays do.
          for (const e of fit.sort((a, b) => b.created_at - a.created_at).slice(0, limit)) say(s, ['EVENT', m[1], e]);
          say(s, ['EOSE', m[1]]);
        }
      }
    });
  });
  return { server, kept, got, asked, bad, cfg: { hosts: [cfg.host, '127.0.0.1:9'], root: cfg.root, ...extra } };
}
