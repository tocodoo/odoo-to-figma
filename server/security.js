'use strict';
// Who may talk to the local servers, and which sites Claude's Chrome may open.
//
// - Claude (the MCP server) talks to the render server through a Unix socket
//   (SOCKET below, readable by this user only). No web page can reach a Unix
//   socket, and a sandbox can open this one file instead of a TCP port.
// - The TCP ports (render server 3999, launcher 3998) only serve the Figma
//   plugin. A web page open in a browser can send requests to them too, so they
//   refuse any request that names another site (Origin) or another host (Host,
//   against DNS rebinding). The plugin's page has the origin "null".
// - Sites: ~/Library/Application Support/Odoo To Figma/claude-sites.txt lists
//   the sites Claude's Chrome may load (one per line). Without the file, every
//   site is allowed.

const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Odoo To Figma');
const SOCKET = process.env.O2F_SOCKET
  || (process.platform === 'win32' ? '\\\\.\\pipe\\odoo-to-figma-claude' : path.join(APP_DIR, 'claude.sock'));
const SITES_FILE = process.env.O2F_SITES || path.join(APP_DIR, 'claude-sites.txt');

// ----- TCP ports: plugin only ---------------------------------------------------

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** True when the server listens on this machine only (the default). */
function isLoopback(host) {
  return LOOPBACK.has(String(host || '').toLowerCase());
}

/**
 * Check a request that reached a TCP port. Returns null when it may go on,
 * or the reason to refuse it. `listenHost` is the address the server listens on.
 */
function tcpRefusal(req, listenHost) {
  if (isLoopback(listenHost)) {
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!LOOPBACK.has(host)) return 'Unknown host.';
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== 'null') return 'Requests from web pages are not accepted.';
  return null;
}

/** CORS headers for the plugin's page (origin "null"), and nothing for anyone else. */
function pluginCors(req, res) {
  if (req.headers.origin !== 'null') return;
  res.setHeader('Access-Control-Allow-Origin', 'null');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Vary', 'Origin');
}

// ----- Unix socket ------------------------------------------------------------

/**
 * Listen on the Claude socket. Resolves to the server, or to null when another
 * server already answers on it.
 */
function listenSocket(server) {
  const net = require('net');
  return new Promise((resolve, reject) => {
    const listen = () => {
      if (process.platform !== 'win32') fs.mkdirSync(path.dirname(SOCKET), { recursive: true });
      const old = process.umask(0o077); // the socket file: this user only
      server.once('error', (e) => { process.umask(old); reject(e); });
      server.listen(SOCKET, () => {
        process.umask(old);
        if (process.platform !== 'win32') { try { fs.chmodSync(SOCKET, 0o600); } catch (e) { /* gone */ } }
        resolve(server);
      });
    };
    if (process.platform === 'win32' || !fs.existsSync(SOCKET)) return listen();
    // A socket file is there: in use by another server, or left by a crash.
    const probe = net.connect(SOCKET);
    probe.once('connect', () => { probe.destroy(); resolve(null); });
    probe.once('error', () => { try { fs.unlinkSync(SOCKET); } catch (e) { /* gone */ } listen(); });
  });
}

function closeSocket(server) {
  return new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections && server.closeAllConnections();
  }).then(() => {
    if (process.platform !== 'win32') { try { fs.unlinkSync(SOCKET); } catch (e) { /* gone */ } }
  });
}

// ----- Sites Claude's Chrome may open ---------------------------------------------

const warned = new Set();
const PATTERN = /^(\*|(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+|\[[0-9a-f:]+\])(:\d{1,5})?$/i;

/** The patterns of claude-sites.txt, or null when every site is allowed. */
function sitePatterns() {
  let text;
  try { text = fs.readFileSync(SITES_FILE, 'utf8'); } catch (e) { return null; }
  const out = [];
  for (let line of text.split('\n')) {
    line = line.replace(/#.*/, '').trim().toLowerCase();
    if (!line) continue;
    if (!PATTERN.test(line)) {
      if (!warned.has(line)) { warned.add(line); console.warn(`claude-sites.txt: ignored "${line}"`); }
      continue;
    }
    if (line === '*') return null;
    out.push(line);
  }
  return out;
}

function splitPattern(p) {
  const m = /^(.*?)(?::(\d+))?$/.exec(p);
  return { host: m[1], port: m[2] || null };
}

/** True when Claude may open this URL. */
function siteAllowed(url) {
  const patterns = sitePatterns();
  if (!patterns) return true;
  let u;
  try { u = new URL(url); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return patterns.some((p) => {
    const s = splitPattern(p);
    if (s.port && s.port !== port) return false;
    if (s.host.startsWith('*.')) return host === s.host.slice(2) || host.endsWith(s.host.slice(1));
    return host === s.host;
  });
}

/** Throw a readable error when Claude may not open this URL. */
function checkSite(url) {
  if (siteAllowed(url)) return;
  let host = url;
  try { host = new URL(url).host; } catch (e) { /* keep */ }
  throw new Error(`Site not allowed for Claude: ${host}. Allowed sites are listed in ${SITES_FILE} (one per line, e.g. *.odoo.com or localhost:8069).`);
}

/**
 * Chrome options that keep Claude's Chrome on the allowed sites: every request
 * goes to a proxy that does not exist, except those to the allowed sites. This
 * covers links, scripts, images and fetch() too, and localhost.
 */
function chromeSiteArgs() {
  const patterns = sitePatterns();
  if (!patterns) return [];
  const bypass = ['<-loopback>']; // localhost too goes through the dead proxy unless listed
  for (const p of patterns) {
    const s = splitPattern(p);
    const port = s.port ? ':' + s.port : '';
    if (s.host.startsWith('*.')) bypass.push(s.host.slice(2) + port, s.host + port);
    else bypass.push(p);
  }
  return ['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=' + bypass.join(';')];
}

module.exports = {
  APP_DIR, SOCKET, SITES_FILE, isLoopback, tcpRefusal, pluginCors, listenSocket, closeSocket,
  sitePatterns, siteAllowed, checkSite, chromeSiteArgs,
};
