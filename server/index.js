'use strict';
// Odoo To Figma – local render server.
//   POST /capture {url, viewport, theme}   → NDJSON stream of progress + result (plugin "Import")
//   GET  /databases?url=…                  → databases of a multi-database Odoo server (industry runbots)
//   POST /session/*                        → browser session driven by Claude (MCP)
//   POST /session/export, /figma/import-*  → captures queued for the Figma plugin
//   GET  /figma/events                     → Server-Sent Events listened to by the plugin
//
// The TCP port serves the plugin only (/health, /capture, /databases, /figma/*
// below). Claude's routes (/session/*, /figma/import-*) are served on the Unix
// socket only: see security.js.

const http = require('http');
const { capture, captureHtml, listDatabases, getBrowser, closeBrowser, findChrome } = require('./capture');
const session = require('./session');
const jobs = require('./jobs');
const security = require('./security');
const pkg = require('../package.json');

const PORT = parseInt(process.env.PORT || '3999', 10);
const HOST = process.env.HOST || '127.0.0.1';

// Routes the Figma plugin uses, served on the TCP port.
function pluginRoute(method, path) {
  if (method === 'OPTIONS') return true;
  if (method === 'GET') return path === '/' || path === '/health' || path === '/databases' || path === '/figma/events'
    || path === '/figma/status' || /^\/figma\/jobs\/[\w-]+$/.test(path);
  if (method === 'POST') return path === '/capture' || /^\/figma\/jobs\/[\w-]+\/result$/.test(path);
  return false;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 25e6) reject(new Error('Body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/** `via`: 'tcp' (the plugin) or 'socket' (Claude). */
async function handle(req, res, via, listenHost = HOST) {
  const path = req.url.split('?')[0];
  // Claude's routes: whatever reaches them gets Claude's site limits (security.js).
  const claude = via === 'socket';
  if (!claude) {
    const refusal = security.tcpRefusal(req, listenHost) || (pluginRoute(req.method, path) ? null : 'Not found');
    if (refusal) {
      res.writeHead(refusal === 'Not found' ? 404 : 403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: refusal }));
    }
    security.pluginCors(req, res);
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (req.method === 'GET' && (path === '/health' || path === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, name: 'Odoo To Figma', version: pkg.version, chrome: !!findChrome() }));
  }

  if (req.method === 'GET' && path === '/databases') {
    const url = new URLSearchParams(req.url.split('?')[1] || '').get('url');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ databases: url ? await listDatabases(url).catch(() => []) : [] }));
  }

  if (req.method === 'POST' && path === '/capture') {
    let body;
    try { body = await readBody(req); } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', message: 'Invalid request.' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
    const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch (e) { /* client gone */ } };
    const started = Date.now();
    console.log(`→ capture ${body.url} [${typeof body.viewport === 'object' ? body.viewport.width : body.viewport || 'desktop'}]`);
    try {
      const result = await capture(body, (message, pct) => send({ type: 'progress', message, pct }));
      send({ type: 'result', data: result });
      const s = result.meta.stats;
      console.log(`✓ ${result.meta.title || body.url} – ${s.frames} frames, ${s.texts} textes, ${Object.keys(result.images).length} images (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (e) {
      console.error('✗', e && e.stack ? e.stack : e);
      send({ type: 'error', message: e && e.message ? e.message : String(e) });
    }
    return res.end();
  }

  // ----- Claude (MCP) -------------------------------------------------------
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const SESSION = {
    '/session/open': 'open', '/session/describe': 'describe', '/session/click': 'click', '/session/hover': 'hover', '/session/type': 'type',
    '/session/key': 'key', '/session/back': 'back', '/session/scroll': 'scroll', '/session/close': 'close',
  };
  if (req.method === 'POST' && SESSION[path]) {
    try { return json(200, await session.actions[SESSION[path]](await readBody(req))); } catch (e) { return json(500, { error: e.message || String(e) }); }
  }
  if (req.method === 'POST' && (path === '/session/export' || path === '/figma/import-url' || path === '/figma/import-html')) {
    try {
      const body = await readBody(req);
      const captures = [];
      if (path === '/session/export') captures.push(await session.actions.capture(body));
      else if (path === '/figma/import-html') captures.push(await captureHtml(body, undefined, { claude }));
      else {
        const vps = Array.isArray(body.viewports) && body.viewports.length ? body.viewports : [body.viewport || 'desktop'];
        for (const vp of vps) captures.push(await capture({ ...body, viewport: vp }, undefined, { claude }));
      }
      console.log(`→ Claude : ${captures.length} export(s) vers Figma (${captures.map((c) => c.meta.name || c.meta.title).join(', ')})`);
      const queued = captures.map((c) => jobs.add(c, { name: body.name ? (captures.length > 1 ? `${body.name} — ${c.meta.viewport.label}` : body.name) : null, autoLayout: body.autoLayout }));
      const waitMs = Math.max(0, Math.min(170, body.wait == null ? 120 : body.wait)) * 1000;
      const t0 = Date.now();
      for (const j of queued) await jobs.wait(j, Math.max(0, waitMs - (Date.now() - t0)));
      return json(200, {
        plugin: jobs.status().pluginConnected,
        jobs: queued.map((j) => ({ id: j.id, name: j.name, status: j.status, result: j.result })),
      });
    } catch (e) {
      console.error('✗', e && e.stack ? e.stack : e);
      return json(500, { error: e.message || String(e) });
    }
  }
  if (req.method === 'GET' && path === '/figma/events') return jobs.subscribe(req, res);
  if (req.method === 'GET' && path === '/figma/status') return json(200, jobs.status());
  let m;
  if (req.method === 'GET' && (m = /^\/figma\/jobs\/([\w-]+)$/.exec(path))) {
    const job = jobs.fetchJob(m[1]);
    return job ? json(200, job) : json(404, { error: 'Unknown or already imported export.' });
  }
  if (req.method === 'POST' && (m = /^\/figma\/jobs\/([\w-]+)\/result$/.exec(path))) {
    return json(jobs.complete(m[1], await readBody(req)) ? 200 : 404, { ok: true });
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
}

/**
 * Start the render server: the TCP port for the plugin, the Unix socket for
 * Claude. Resolves once both listen; `close()` stops them and Chrome.
 */
function start({ port = PORT, host = HOST } = {}) {
  const make = (via) => {
    const server = http.createServer((req, res) => handle(req, res, via, host));
    server.requestTimeout = 0; // exports wait for the Figma plugin
    server.headersTimeout = 60000;
    return server;
  };
  const tcp = make('tcp');
  return new Promise((resolve, reject) => {
    tcp.once('error', reject);
    tcp.listen(port, host, () => resolve());
  }).then(async () => {
    let sock = null;
    try {
      sock = await security.listenSocket(make('socket'));
      if (!sock) console.warn(`⚠ Another server already answers Claude on ${security.SOCKET}.`);
    } catch (e) {
      console.error(`⚠ Claude socket ${security.SOCKET}: ${e.message}`);
    }
    console.log(`Odoo To Figma – server ready on http://localhost:${port}${sock ? ` (Claude: ${security.SOCKET})` : ''}`);
    if (!findChrome()) console.warn('⚠ Google Chrome not found: set CHROME_PATH.');
    getBrowser().catch((e) => console.error('Chrome :', e.message));
    return {
      close: () => Promise.all([
        new Promise((done) => {
          tcp.close(() => done());
          tcp.closeAllConnections && tcp.closeAllConnections();
        }),
        sock ? security.closeSocket(sock) : null,
      ]).then(() => Promise.all([closeBrowser(), session.close()])),
    };
  });
}

module.exports = { start, PORT };

if (require.main === module) {
  let started = null;
  start().then((s) => { started = s; }, (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use: the server is probably already running.` : e);
    process.exit(1);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await (started ? started.close() : Promise.all([closeBrowser(), session.close()])).catch(() => {});
      process.exit(0);
    });
  }
}
