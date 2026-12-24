// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Can a web page use the I2P router on the same computer? (docs/I2P.md)
//
// Tries every local port of a running i2pd or Java I2P router from a page in Chromium: a readable
// request, a blind one, SAM commands in a POST body, and a WebSocket. The control is the same port
// over plain TCP. The page itself comes from 127.0.0.1, the case with the fewest browser rules.
// PASS = a page got a two-way connection (then docs/I2P.md is out of date).
//
// Usage: node checks/i2p_probe.mjs [name:port ...]   (default: both routers' standard ports;
//        SAM must be switched on in the router)
import * as http from 'node:http';
import * as net from 'node:net';
import { check, finish, launch } from './e2e_lib.mjs';

const PORTS = ['SAM:7656', 'I2CP:7654', 'BOB:2827', 'I2PControl:7650', 'HTTP-proxy:4444', 'SOCKS:4447', 'console-java:7657', 'console-i2pd:7070', 'site:7658'];
const HELLO = 'HELLO VERSION MIN=3.0 MAX=3.3\n';
const targets = process.argv.length > 2 ? process.argv.slice(2) : PORTS;

/** What a normal program gets from the port. */
const tcp = (port, send) => new Promise((done) => {
  let got = '';
  const s = net.connect(port, '127.0.0.1', () => s.write(send));
  s.on('data', (d) => { got += d.toString('latin1'); });
  s.on('error', (e) => done(e.code));
  setTimeout(() => { s.destroy(); done(got ? JSON.stringify(got.slice(0, 50)) : 'open'); }, 800);
});

const srv = http.createServer((_, r) => { r.setHeader('content-type', 'text/html'); r.end('<title>probe</title>'); });
await new Promise((done) => srv.listen(0, '127.0.0.1', done));
const browser = await launch();
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${srv.address().port}/`);
check('raw TCP for web pages (TCPSocket)', await page.evaluate(() => typeof TCPSocket !== 'undefined'));
for (const [name, port] of targets.map((t) => t.split(':'))) {
  const control = await tcp(Number(port), name === 'SAM' ? HELLO : '');
  if (control === 'ECONNREFUSED') { console.log(`skip  ${name} :${port}: nothing listens`); continue; }
  const got = await page.evaluate(async ([port, hello]) => {
    const limit = (p) => Promise.race([p, new Promise((done) => setTimeout(done, 4000, 'timeout'))]);
    const ask = (o) => limit(fetch(`http://127.0.0.1:${port}/`, o).then((r) => (r.type === 'opaque' ? 'sent, answer hidden' : `readable, ${r.status}`), (e) => e.message));
    const socket = new Promise((done) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/`);
      w.onopen = () => done('open');
      w.onclose = (e) => done(`refused (${e.code})`);
    });
    return { fetch: await ask({}), blind: await ask({ mode: 'no-cors' }), post: await ask({ method: 'POST', mode: 'no-cors', body: hello }), websocket: await limit(socket) };
  }, [port, HELLO]);
  check(`${name} :${port}`, got.websocket === 'open' || got.fetch.startsWith('readable'), `TCP: ${control}; page: ${JSON.stringify(got)}`);
}
await browser.close();
srv.close();
finish();
