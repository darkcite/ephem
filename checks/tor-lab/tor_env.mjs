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
