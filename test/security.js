'use strict';
// Who may reach the render server, and which sites Claude's Chrome may load.
// Usage: node test/security.js   (needs Google Chrome)

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PORT = 4998;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'o2f-sec-'));
const SOCKET = path.join(tmp, 'claude.sock');
const SITES = path.join(tmp, 'claude-sites.txt');

let failures = 0;
function check(ok, label, detail) {
  console.log(`${ok ? '✓' : '✗'} ${label}${!ok && detail !== undefined ? ` (${JSON.stringify(detail)})` : ''}`);
  if (!ok) failures++;
}

// Two local sites: one allowed for Claude, one not (it counts every request it gets).
let blockedHits = [];
const allowed = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Allowed</h1>'); });
const blocked = http.createServer((req, res) => { blockedHits.push(req.url); res.writeHead(200); res.end('x'); });

function tcp(method, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function sock(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ socketPath: SOCKET, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    req.end(data || undefined);
  });
}

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

(async () => {
  // ----- unit: site patterns and TCP rules ----------------------------------------
  process.env.O2F_SITES = SITES;
  fs.writeFileSync(SITES, '# test\n*.odoo.com\nlocalhost:8069\nexample.org # comment\nbad;entry\n');
  const security = require('../server/security');
  const cases = [
    ['https://odoo.com/', true], ['https://www.odoo.com/app', true], ['https://evilodoo.com/', false],
    ['http://localhost:8069/web', true], ['http://localhost:8070/', false], ['http://127.0.0.1:8069/', false],
    ['https://example.org/', true], ['https://www.example.org/', false], ['file:///etc/passwd', false], ['https://1.1.1.1/', false],
  ];
  for (const [u, want] of cases) check(security.siteAllowed(u) === want, `site ${u} → ${want ? 'allowed' : 'refused'}`);
  const args = security.chromeSiteArgs().join(' ');
  check(args.includes('<-loopback>') && args.includes('odoo.com;*.odoo.com') && !args.includes('bad'), 'Chrome options from the site list', args);
  const req = (headers) => ({ headers });
  check(security.tcpRefusal(req({ host: 'localhost:3998' }), '127.0.0.1') === null, 'launcher: local program accepted');
  check(security.tcpRefusal(req({ host: 'localhost:3998', origin: 'null' }), '127.0.0.1') === null, 'launcher: plugin (origin null) accepted');
  check(security.tcpRefusal(req({ host: 'localhost:3998', origin: 'https://evil.example' }), '127.0.0.1') !== null, 'launcher: web page refused');
  check(security.tcpRefusal(req({ host: 'evil.example:3998' }), '127.0.0.1') !== null, 'launcher: other host name refused (DNS rebinding)');

  // ----- render server -------------------------------------------------------------
  const allowedPort = await listen(allowed);
  const blockedPort = await listen(blocked);
  fs.writeFileSync(SITES, `localhost:${allowedPort}\n`);
  const server = spawn(process.execPath, [path.join(__dirname, '../server/index.js')], {
    env: { ...process.env, PORT: String(PORT), O2F_SOCKET: SOCKET, O2F_SITES: SITES, O2F_PROFILE: path.join(tmp, 'profile') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('  [server] ' + d));
  try {
    for (let i = 0; i < 60 && !fs.existsSync(SOCKET); i++) await new Promise((r) => setTimeout(r, 250));
    check(fs.existsSync(SOCKET), 'Claude socket created');
    check((fs.statSync(SOCKET).mode & 0o077) === 0, 'socket readable by this user only', (fs.statSync(SOCKET).mode & 0o777).toString(8));

    // TCP port: the plugin only
    let r = await tcp('GET', '/health');
    check(r.status === 200 && !r.headers['access-control-allow-origin'], 'TCP /health from a local program: 200, no CORS', r.status);
    r = await tcp('GET', '/health', { Origin: 'null' });
    check(r.status === 200 && r.headers['access-control-allow-origin'] === 'null', 'TCP /health from the plugin: 200, CORS for "null" only', r.headers['access-control-allow-origin']);
    r = await tcp('GET', '/figma/events', { Origin: 'https://evil.example' });
    check(r.status === 403, 'TCP /figma/events from a web page: 403', r.status);
    r = await tcp('OPTIONS', '/capture', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' });
    check(r.status === 403 && !r.headers['access-control-allow-origin'], 'TCP preflight from a web page: 403', r.status);
    r = await tcp('GET', '/health', { Host: 'evil.example:4998' });
    check(r.status === 403, 'TCP with another host name (DNS rebinding): 403', r.status);
    for (const p of ['/session/open', '/session/describe', '/figma/import-html', '/figma/import-url', '/session/export']) {
      r = await tcp('POST', p);
      check(r.status === 404, `TCP ${p}: not served (Claude goes through the socket)`, r.status);
    }

    // Socket: Claude, limited to its sites
    r = await sock('GET', '/health');
    check(r.status === 200, 'socket /health: 200', r.status);
    r = await sock('POST', '/session/open', { url: `http://localhost:${blockedPort}/` });
    check(r.status === 500 && /not allowed/.test(r.body.error || ''), 'open_page on a site not listed: refused', r.body);
    r = await sock('POST', '/session/open', { url: `http://localhost:${allowedPort}/` });
    check(r.status === 200, 'open_page on a listed site: opened', r.body.error);
    blockedHits = [];
    // Links, scripts, fetch() and images towards a site not listed never leave Chrome
    // (nor the server, which re-downloads the images Chrome did not load).
    const html = `<h1>Test</h1><img src="http://localhost:${blockedPort}/img.png" width="40" height="40">`
      + `<div style="width:40px;height:40px;background:url(http://localhost:${blockedPort}/bg.png)"></div>`
      + `<script>fetch('http://localhost:${blockedPort}/fetch').catch(()=>{})</script>`;
    r = await sock('POST', '/figma/import-html', { html, name: 'sec', wait: 0 });
    check(r.status === 200, 'import_html_to_figma: capture queued', r.body.error);
    await new Promise((res) => setTimeout(res, 500));
    check(blockedHits.length === 0, 'import_html_to_figma: no request reached the site not listed', blockedHits);
  } finally {
    server.kill('SIGTERM');
    await new Promise((res) => server.once('exit', res));
    allowed.close(); blocked.close();
  }
  check(!fs.existsSync(SOCKET), 'socket removed when the server stops');
  console.log(failures ? `\n✗ ${failures} check(s) failed` : '\n✓ Security checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
