// Personal IPTV server: serves the web app and proxies provider requests
// (avoids browser CORS / mixed-content blocks). Node 18+, no framework.
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const USER_AGENT = process.env.USER_AGENT || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/manifest.json': ['public/manifest.json', 'application/manifest+json'],
  '/icon.svg': ['public/icon.svg', 'image/svg+xml'],
  '/vendor/hls.min.js': ['node_modules/hls.js/dist/hls.min.js', 'text/javascript'],
  '/vendor/mpegts.js': ['node_modules/mpegts.js/dist/mpegts.js', 'text/javascript'],
};

// ---------- helpers ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readBody(req, limit = 1e6) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw new Error('Body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

function checkHttpUrl(u) {
  let url;
  try { url = new URL(u); } catch { throw new Error('Invalid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) URLs are allowed');
  return url;
}

async function upstream(url, opts = {}) {
  return fetch(url, {
    redirect: 'follow',
    ...opts,
    headers: { 'User-Agent': USER_AGENT, Accept: '*/*', ...(opts.headers || {}) },
  });
}

async function fetchText(url, timeoutMs = 60000) {
  const r = await upstream(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`Upstream HTTP ${r.status}`);
  let buf = Buffer.from(await r.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  return buf.toString('utf8');
}

// tiny TTL cache
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.promise;
  const promise = fn();
  cache.set(key, { exp: Date.now() + ttlMs, promise });
  promise.catch(() => cache.delete(key));
  return promise;
}

// ---------- Xtream Codes ----------
function xtreamBase(server) {
  const url = checkHttpUrl(server.includes('://') ? server : `http://${server}`);
  return url.origin;
}

async function xtreamApi({ server, username, password, action, params = {} }) {
  const base = xtreamBase(server);
  const q = new URLSearchParams({ username, password });
  if (action) q.set('action', action);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
  const url = `${base}/player_api.php?${q}`;
  const ttl = !action ? 0 : action.includes('epg') || action === 'get_simple_data_table' ? 5 * 60e3 : 10 * 60e3;
  const run = async () => {
    const text = await fetchText(url, 60000);
    try { return JSON.parse(text); } catch { throw new Error('Provider did not return JSON (check server URL)'); }
  };
  return ttl ? cached(`x:${url}`, ttl, run) : run();
}

// ---------- M3U ----------
function parseAttrs(s) {
  const out = {};
  const re = /([\w-]+)="([^"]*)"/g; let m;
  while ((m = re.exec(s))) out[m[1].toLowerCase()] = m[2];
  return out;
}

function parseM3U(text) {
  const lines = text.split(/\r?\n/);
  const header = lines[0]?.startsWith('#EXTM3U') ? parseAttrs(lines[0]) : {};
  const channels = []; let cur = null; let idx = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const comma = line.lastIndexOf(',');
      const attrs = parseAttrs(line.slice(0, comma > 0 ? comma : undefined));
      cur = {
        name: (comma > 0 ? line.slice(comma + 1) : '').trim() || attrs['tvg-name'] || 'Channel',
        logo: attrs['tvg-logo'] || '',
        group: (attrs['group-title'] || 'Uncategorized').split(';')[0] || 'Uncategorized',
        tvgId: attrs['tvg-id'] || '',
        headers: {},
      };
      const cu = attrs.catchup || attrs['catchup-type'] || header.catchup || header['catchup-type'];
      if (cu || attrs['tvg-rec'] || attrs.timeshift) {
        cur.catchup = cu || 'default';
        cur.catchupSource = attrs['catchup-source'] || header['catchup-source'] || '';
        cur.catchupDays = Number(attrs['catchup-days'] || attrs['tvg-rec'] || attrs.timeshift || header['catchup-days'] || 7);
      }
    } else if (line.startsWith('#EXTVLCOPT') && cur) {
      const m = line.match(/http-(user-agent|referrer|referer)=(.*)$/i);
      if (m) cur.headers[m[1].toLowerCase().startsWith('ref') ? 'Referer' : 'User-Agent'] = m[2].trim();
    } else if (line.startsWith('#EXTGRP:') && cur) {
      cur.group = line.slice(8).trim() || cur.group;
    } else if (!line.startsWith('#')) {
      const ch = cur || { name: line, logo: '', group: 'Uncategorized', tvgId: '', headers: {} };
      ch.url = line; ch.id = String(idx++);
      if (!Object.keys(ch.headers).length) delete ch.headers;
      channels.push(ch); cur = null;
    }
  }
  return { epgUrl: header['x-tvg-url'] || header['url-tvg'] || '', channels };
}

// ---------- XMLTV ----------
function parseXmltvTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/.exec(s || '');
  if (!m) return 0;
  const [, Y, Mo, D, h, mi, sec = '00', tz = '+0000'] = m;
  const sign = tz[0] === '-' ? -1 : 1;
  const off = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
  return Date.UTC(+Y, +Mo - 1, +D, +h, +mi, +sec) - off * 60e3;
}
const decodeXml = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');

async function loadXmltv(url) {
  checkHttpUrl(url);
  return cached(`xmltv:${url}`, 6 * 3600e3, async () => {
    const text = await fetchText(url, 180000);
    const from = Date.now() - 8 * 86400e3, to = Date.now() + 36 * 3600e3; // past week kept for catch-up
    const byChannel = new Map();
    const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g; let m;
    while ((m = re.exec(text))) {
      const a = parseAttrs(m[1]);
      const start = parseXmltvTime(a.start), stop = parseXmltvTime(a.stop);
      if (stop < from || start > to) continue;
      const title = m[2].match(/<title[^>]*>([\s\S]*?)<\/title>/);
      const desc = m[2].match(/<desc[^>]*>([\s\S]*?)<\/desc>/);
      const list = byChannel.get(a.channel) || [];
      list.push({ start, stop, title: title ? decodeXml(title[1]) : '', desc: desc ? decodeXml(desc[1]) : '' });
      byChannel.set(a.channel, list);
    }
    for (const l of byChannel.values()) l.sort((x, y) => x.start - y.start);
    return byChannel;
  });
}

// ---------- stream proxy ----------
function proxied(u, hdr) {
  let s = `/stream?url=${encodeURIComponent(u)}`;
  if (hdr) s += `&h=${encodeURIComponent(hdr)}`;
  return s;
}

function rewritePlaylist(text, baseUrl, hdr) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${proxied(new URL(u, baseUrl).href, hdr)}"`);
    }
    return proxied(new URL(t, baseUrl).href, hdr);
  }).join('\n');
}

async function handleStream(req, res, q) {
  const target = checkHttpUrl(q.get('url'));
  let extra = {};
  if (q.get('h')) { try { extra = JSON.parse(q.get('h')); } catch {} }
  const headers = {};
  if (extra['User-Agent']) headers['User-Agent'] = extra['User-Agent'];
  if (extra.Referer) headers.Referer = extra.Referer;
  if (req.headers.range) headers.Range = req.headers.range;

  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const r = await upstream(target.href, { headers, signal: ac.signal });
  const ct = r.headers.get('content-type') || '';
  // a .m3u8 path that actually serves video (some catch-up servers do) must be piped, not buffered
  const isPlaylist = /mpegurl/i.test(ct) || (/\.m3u8?$/i.test(new URL(r.url).pathname) && !/video|octet-stream|mp2t/i.test(ct));

  if (isPlaylist && r.ok) {
    const text = await r.text();
    if (text.trimStart().startsWith('#EXTM3U')) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' });
      return res.end(rewritePlaylist(text, r.url, q.get('h')));
    }
    res.writeHead(r.status, { 'Content-Type': ct || 'application/octet-stream' });
    return res.end(text);
  }

  const out = { 'Cache-Control': 'no-cache' };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = r.headers.get(h); if (v) out[h] = v;
  }
  res.writeHead(r.status, out);
  if (!r.body) return res.end();
  Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
}

// ---------- router ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (APP_PASSWORD) {
    const auth = req.headers.authorization || '';
    const ok = auth.startsWith('Basic ') && Buffer.from(auth.slice(6), 'base64').toString().split(':').slice(1).join(':') === APP_PASSWORD;
    if (!ok) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="IPTV"' }); return res.end('Login required'); }
  }

  if (req.method === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    const fp = path.join(__dirname, file);
    try { statSync(fp); } catch { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': p.startsWith('/vendor') ? 'max-age=86400' : 'no-cache' });
    return createReadStream(fp).pipe(res);
  }

  try {
    if (p === '/stream' && req.method === 'GET') return await handleStream(req, res, url.searchParams);

    if (p === '/api/xtream' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      if (!b.server || !b.username || !b.password) return sendJson(res, 400, { error: 'server, username and password are required' });
      return sendJson(res, 200, await xtreamApi(b));
    }

    if (p === '/api/m3u' && req.method === 'POST') {
      const { url: u } = JSON.parse(await readBody(req));
      checkHttpUrl(u);
      const data = await cached(`m3u:${u}`, 30 * 60e3, async () => parseM3U(await fetchText(u, 120000)));
      return sendJson(res, 200, data);
    }

    if (p === '/api/xmltv/now' && req.method === 'POST') {
      const { url: u, ids } = JSON.parse(await readBody(req));
      const map = await loadXmltv(u);
      const now = Date.now(); const out = {};
      for (const id of (ids || []).slice(0, 500)) {
        const list = map.get(id); if (!list) continue;
        const i = list.findIndex((x) => x.start <= now && x.stop > now);
        if (i >= 0) out[id] = { now: list[i], next: list[i + 1] || null };
      }
      return sendJson(res, 200, out);
    }

    if (p === '/api/xmltv/schedule' && req.method === 'POST') {
      const { url: u, id } = JSON.parse(await readBody(req));
      const map = await loadXmltv(u);
      return sendJson(res, 200, map.get(id) || []);
    }

    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (res.headersSent) return res.destroy();
    sendJson(res, 502, { error: e.name === 'TimeoutError' ? 'Provider timed out' : e.message });
  }
}

http.createServer((req, res) => { handle(req, res); }).listen(PORT, HOST, () => {
  console.log(`IPTV app running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (!APP_PASSWORD && HOST === '0.0.0.0') console.log('Tip: set APP_PASSWORD=... before exposing this beyond your home network.');
});
