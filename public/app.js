/* MyTV — personal IPTV web player (vanilla JS) */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE = 150;
const FALLBACK_LOGO = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 32"><rect width="44" height="32" fill="#1e222b"/><path d="M18 11v10l9-5z" fill="#4b5263"/></svg>');
const FALLBACK_POSTER = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 3"><rect width="2" height="3" fill="#1e222b"/></svg>');

// ---------------- storage ----------------
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
const profiles = () => store.get('profiles', []);
const saveProfiles = (list) => store.set('profiles', list);

// ---------------- state ----------------
const S = {
  profile: null,
  tab: 'live',
  cats: [],        // [{id, name}]
  items: [],       // items of current tab
  cat: '*',
  query: '',
  shown: 0,
  filtered: [],
  playingKey: '',
  m3uEpgUrl: '',
  loadToken: 0,
};

// ---------------- API ----------------
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || data?.error) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}
function xt(action, params, profile = S.profile) {
  return post('/api/xtream', { server: profile.server, username: profile.username, password: profile.password, action, params });
}
const xtBase = (p) => (p.server.includes('://') ? p.server : 'http://' + p.server).replace(/\/+$/, '').replace(/^(https?:\/\/[^/]+).*$/, '$1');
const enc = encodeURIComponent;
function streamUrl(url, headers) {
  let s = '/stream?url=' + enc(url);
  if (headers && Object.keys(headers).length) s += '&h=' + enc(JSON.stringify(headers));
  return s;
}
function b64(s) {
  if (!s) return '';
  try { return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))); } catch { return s; }
}
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// ---------------- favorites ----------------
const favKey = () => 'fav:' + S.profile?.id;
const favs = () => store.get(favKey(), {});
const itemKey = (kind, it) => `${kind}:${it.id}`;
function toggleFav(kind, it) {
  const f = favs(); const k = itemKey(kind, it);
  if (f[k]) delete f[k]; else f[k] = { kind, item: it, at: Date.now() };
  store.set(favKey(), f);
  return !!f[k];
}

// ---------------- data loading ----------------
async function loadTab() {
  const token = ++S.loadToken;
  const p = S.profile;
  S.items = []; S.cats = []; S.cat = '*'; S.shown = 0;
  $('#items').innerHTML = ''; $('#categories').innerHTML = '';
  if (!p) { renderEmpty(); return; }
  $('#layout').classList.toggle('grid-mode', S.tab === 'movies' || S.tab === 'series');

  if (S.tab === 'favorites') { renderFavorites(); return; }
  setStatus('Loading…');
  try {
    if (p.type === 'm3u') {
      const data = await post('/api/m3u', { url: p.url });
      if (token !== S.loadToken) return;
      S.m3uEpgUrl = p.epgUrl || data.epgUrl.split(',')[0] || '';
      S.items = data.channels.map((c) => ({ id: c.id, name: c.name, logo: c.logo, cat: c.group, url: c.url, headers: c.headers, epgId: c.tvgId, catchup: c.catchup, catchupSource: c.catchupSource, catchupDays: c.catchupDays }));
      const groups = [...new Set(S.items.map((i) => i.cat))].sort((a, b) => a.localeCompare(b));
      S.cats = groups.map((g) => ({ id: g, name: g }));
    } else {
      const map = { live: ['get_live_categories', 'get_live_streams'], movies: ['get_vod_categories', 'get_vod_streams'], series: ['get_series_categories', 'get_series'] }[S.tab];
      const [cats, list] = await Promise.all([xt(map[0]), xt(map[1])]);
      if (token !== S.loadToken) return;
      S.cats = (Array.isArray(cats) ? cats : []).map((c) => ({ id: String(c.category_id), name: c.category_name }));
      const arr = Array.isArray(list) ? list : [];
      if (S.tab === 'live') S.items = arr.map((s) => ({ id: String(s.stream_id), name: s.name, logo: s.stream_icon, cat: String(s.category_id), epgId: s.epg_channel_id, num: s.num, archive: +s.tv_archive || 0, archiveDays: +s.tv_archive_duration || 0 }));
      if (S.tab === 'movies') S.items = arr.map((s) => ({ id: String(s.stream_id), name: s.name, logo: s.stream_icon, cat: String(s.category_id), ext: s.container_extension || 'mp4', rating: s.rating }));
      if (S.tab === 'series') S.items = arr.map((s) => ({ id: String(s.series_id), name: s.name, logo: s.cover, cat: String(s.category_id), rating: s.rating }));
    }
    renderCategories();
    applyFilter();
  } catch (e) {
    if (token !== S.loadToken) return;
    setStatus('');
    $('#items').innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}<br><br><button class="btn" onclick="loadTab()">Retry</button></div>`;
  }
}

function setStatus(t) { $('#status').textContent = t; }

// ---------------- rendering: categories / lists ----------------
function renderCategories() {
  const counts = {};
  for (const i of S.items) counts[i.cat] = (counts[i.cat] || 0) + 1;
  const cats = [{ id: '*', name: 'All' }, ...S.cats.filter((c) => counts[c.id])];
  $('#categories').innerHTML = cats.map((c) =>
    `<button data-cat="${esc(c.id)}" class="${c.id === S.cat ? 'active' : ''}"><span>${esc(c.name)}</span><span class="count">${c.id === '*' ? S.items.length : counts[c.id]}</span></button>`).join('');
}

function applyFilter() {
  const q = S.query.toLowerCase();
  S.filtered = S.items.filter((i) => (S.cat === '*' || i.cat === S.cat) && (!q || i.name.toLowerCase().includes(q)));
  S.shown = 0;
  $('#items').innerHTML = S.tab === 'live' ? '<div id="list"></div>' : '<div class="grid" id="list"></div>';
  setStatus(`${S.filtered.length.toLocaleString()} ${S.tab === 'live' ? 'channels' : S.tab === 'movies' ? 'movies' : 'series'}`);
  if (!S.filtered.length) $('#items').innerHTML = '<div class="empty">Nothing found.</div>';
  renderMore();
}

function renderMore() {
  const list = $('#list'); if (!list) return;
  const slice = S.filtered.slice(S.shown, S.shown + PAGE);
  S.shown += slice.length;
  const kind = S.tab;
  const f = favs();
  const html = slice.map((it) => kind === 'live' ? channelRow(it, f) : card(kind, it, f)).join('');
  list.insertAdjacentHTML('beforeend', html);
  $('#items .more')?.remove();
  if (S.shown < S.filtered.length) $('#items').insertAdjacentHTML('beforeend', `<button class="more">Show more (${(S.filtered.length - S.shown).toLocaleString()} left)</button>`);
  if (kind === 'live') observeEpg(list);
}

function channelRow(it, f) {
  const key = itemKey('live', it);
  return `<div class="ch ${key === S.playingKey ? 'playing' : ''}" data-kind="live" data-id="${esc(it.id)}" tabindex="0">
    <img class="logo" loading="lazy" src="${esc(it.logo || FALLBACK_LOGO)}" onerror="this.src='${FALLBACK_LOGO}'" alt="">
    <div class="meta"><div class="name">${it.num ? `<span class="muted">${esc(it.num)}</span> ` : ''}${esc(it.name)}${catchupDays(it) ? ' <span class="cu-icon" title="Catch-up available">⏪</span>' : ''}</div><div class="epg" data-epg="${esc(it.id)}"></div></div>
    <button class="star ${f[key] ? 'on' : ''}" data-star aria-label="Favorite">★</button></div>`;
}
function card(kind, it, f) {
  const key = itemKey(kind, it);
  return `<div class="card" data-kind="${kind}" data-id="${esc(it.id)}" tabindex="0" title="${esc(it.name)}">
    <img loading="lazy" src="${esc(it.logo || FALLBACK_POSTER)}" onerror="this.src='${FALLBACK_POSTER}'" alt="">
    <div class="t">${esc(it.name)}</div>
    <button class="star ${f[key] ? 'on' : ''}" data-star aria-label="Favorite">★</button></div>`;
}

function renderFavorites() {
  const f = Object.values(favs()).sort((a, b) => b.at - a.at);
  $('#categories').innerHTML = '';
  setStatus('');
  if (!f.length) { $('#items').innerHTML = '<div class="empty">No favorites yet. Tap ★ on any channel, movie or series.</div>'; return; }
  const groups = { live: 'Channels', movies: 'Movies', series: 'Series' };
  let html = '';
  for (const [kind, label] of Object.entries(groups)) {
    const its = f.filter((x) => x.kind === kind).map((x) => x.item);
    if (!its.length) continue;
    const ff = favs();
    html += `<div class="fav-section"><h4>${label}</h4>${kind === 'live' ? its.map((i) => channelRow(i, ff)).join('') : `<div class="grid">${its.map((i) => card(kind, i, ff)).join('')}</div>`}</div>`;
  }
  $('#items').innerHTML = html;
  $('#items').querySelectorAll('.fav-section').forEach((s) => observeEpg(s));
}

function renderEmpty() {
  setStatus('');
  $('#items').innerHTML = `<div class="empty">Add your Xtream Codes account or a free channel playlist to get started.<br><br><button class="btn primary" onclick="openProfiles()">Add a profile</button></div>`;
}

// lookup item by kind/id (works in Favorites too)
function findItem(kind, id) {
  if (S.tab === kind) { const it = S.items.find((i) => i.id === id); if (it) return it; }
  return favs()[`${kind}:${id}`]?.item;
}

// ---------------- EPG in channel list ----------------
let epgObserver; const epgQueue = []; let epgActive = 0; const nowCache = new Map();
function observeEpg(root) {
  if (!epgObserver) {
    epgObserver = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { epgObserver.unobserve(e.target); epgQueue.push(e.target); }
      pumpEpg();
    }, { root: null, rootMargin: '200px' });
  }
  root.querySelectorAll('.epg[data-epg]:empty').forEach((el) => epgObserver.observe(el));
}
async function pumpEpg() {
  const p = S.profile; if (!p) return;
  if (p.type === 'm3u') {
    if (!S.m3uEpgUrl) { epgQueue.length = 0; return; }
    const batch = epgQueue.splice(0);
    const els = batch.map((el) => [el, findItem('live', el.dataset.epg)]).filter(([, it]) => it?.epgId);
    if (!els.length) return;
    try {
      const res = await post('/api/xmltv/now', { url: S.m3uEpgUrl, ids: [...new Set(els.map(([, it]) => it.epgId))] });
      for (const [el, it] of els) { const n = res[it.epgId]; if (n) el.textContent = `${fmtTime(n.now.start)} ${n.now.title}`; }
    } catch { /* guide unavailable */ }
    return;
  }
  while (epgActive < 4 && epgQueue.length) {
    const el = epgQueue.shift(); const id = el.dataset.epg;
    if (!el.isConnected) continue;
    epgActive++;
    shortEpg(id).then((list) => {
      const now = Date.now() / 1000; const cur = list.find((x) => x.start <= now && x.stop > now) || list[0];
      if (cur) el.textContent = `${fmtTime(cur.start * 1000)} ${cur.title}`;
    }).catch(() => {}).finally(() => { epgActive--; pumpEpg(); });
  }
}
async function shortEpg(id) {
  const key = S.profile.id + ':' + id;
  if (!nowCache.has(key)) nowCache.set(key, xt('get_short_epg', { stream_id: id, limit: 2 }).then((d) => (d.epg_listings || []).map(xtProg)));
  return nowCache.get(key);
}
const xtProg = (e) => ({ start: +e.start_timestamp, stop: +e.stop_timestamp, title: b64(e.title), desc: b64(e.description), ...(e.has_archive !== undefined ? { archive: +e.has_archive } : {}) });

// ---------------- player ----------------
const video = $('#video');
let hls = null, mts = null;
function stopPlayer() {
  if (hls) { hls.destroy(); hls = null; }
  if (mts) { try { mts.destroy(); } catch {} mts = null; }
  video.removeAttribute('src'); video.load();
}
function msg(t) { $('#playerMsg').textContent = t || ''; }

/** sources: [{url, type:'hls'|'ts'|'file', headers}] tried in order */
function playSources(sources) {
  stopPlayer();
  let i = 0;
  const next = (err) => {
    if (i >= sources.length) { msg(`Can't play this stream${err ? ` (${err})` : ''}. It may be offline or in a format your browser doesn't support.`); return; }
    const src = sources[i++]; const u = streamUrl(src.url, src.headers);
    stopPlayer(); msg('Loading…');
    const fail = (e) => next(e);
    if (src.type === 'hls') {
      if (window.Hls && Hls.isSupported()) {
        hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
        hls.on(Hls.Events.ERROR, (_, d) => {
          if (!d.fatal) return;
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return; }
          fail(d.details);
        });
        hls.loadSource(u); hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = u; video.onerror = () => fail('native HLS');
      } else return fail('HLS unsupported');
    } else if (src.type === 'ts') {
      if (!(window.mpegts && mpegts.getFeatureList().mseLivePlayback)) return fail('MPEG-TS unsupported');
      const live = src.live !== false;
      mts = mpegts.createPlayer({ type: 'mpegts', isLive: live, url: new URL(u, location.href).href }, live ? { enableStashBuffer: false, liveBufferLatencyChasing: true } : { enableStashBuffer: true });
      mts.on(mpegts.Events.ERROR, (t, d) => fail(d || t));
      mts.attachMediaElement(video); mts.load();
    } else {
      video.src = u; video.onerror = () => fail(video.error?.message || 'file');
    }
    video.play().catch(() => {});
  };
  video.onplaying = () => msg('');
  next();
}

// ---------------- live + catch-up ----------------
let nowTimer;
const DAY = 86400;

/** how many days back this channel can be replayed (0 = no catch-up) */
function catchupDays(it) {
  if (!it) return 0;
  if (S.profile?.type === 'm3u') return it.catchup ? (+it.catchupDays || 7) : 0;
  return +it.archive ? (+it.archiveDays || 3) : 0;
}

function liveSources(it) {
  const p = S.profile;
  if (p.type === 'm3u') {
    const isTs = /\.ts(\?|$)/i.test(it.url);
    return [{ url: it.url, type: isTs ? 'ts' : /\.(mp4|mkv|webm)(\?|$)/i.test(it.url) ? 'file' : 'hls', headers: it.headers }, ...(isTs ? [] : [{ url: it.url, type: 'ts', headers: it.headers }])];
  }
  const b = `${xtBase(p)}/live/${enc(p.username)}/${enc(p.password)}/${it.id}`;
  return [{ url: b + '.m3u8', type: 'hls' }, { url: b + '.ts', type: 'ts' }];
}

// --- time helpers ---
function partsInTz(ms, tz) {
  const o = {};
  let parts;
  try { parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(ms); }
  catch { parts = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(ms); }
  for (const p of parts) o[p.type] = p.value;
  return { Y: o.year, m: o.month, d: o.day, H: o.hour === '24' ? '00' : o.hour, M: o.minute, S: o.second };
}
const fmtTokens = (ms, fmt, tz) => { const t = partsInTz(ms, tz); return fmt.replace(/[YmdHMS]/g, (c) => t[c]); };
const dayStart = (offset) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offset); return d.getTime() / 1000; };
function dayLabel(offset) {
  if (offset === 0) return 'Today'; if (offset === -1) return 'Yesterday'; if (offset === 1) return 'Tomorrow';
  return new Date(dayStart(offset) * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

// Xtream timeshift needs the provider's timezone
let tzPromise = null;
function serverTz() {
  if (!tzPromise) tzPromise = xt(undefined, {}).then((d) => d.server_info?.timezone || '').catch(() => '');
  return tzPromise;
}

/** build catch-up sources for a past programme (start/stop in unix seconds) */
async function catchupSources(it, prog) {
  const p = S.profile;
  const start = Math.floor(prog.start), stop = Math.ceil(prog.stop), now = Math.floor(Date.now() / 1000);
  const durSec = stop - start, durMin = Math.ceil(durSec / 60);
  if (p.type !== 'm3u') {
    const tz = await serverTz();
    const st = fmtTokens(start * 1000, 'Y-m-d:H-M', tz);
    const b = xtBase(p), u = enc(p.username), pw = enc(p.password);
    return [
      { url: `${b}/timeshift/${u}/${pw}/${durMin}/${st}/${it.id}.ts`, type: 'ts', live: false },
      { url: `${b}/streaming/timeshift.php?username=${u}&password=${pw}&stream=${it.id}&start=${st}&duration=${durMin}`, type: 'ts', live: false },
      { url: `${b}/timeshift/${u}/${pw}/${durMin}/${st}/${it.id}.m3u8`, type: 'hls' },
    ];
  }
  // M3U catch-up conventions (as used by Kodi IPTV Simple / TiviMate)
  const fill = (tpl) => tpl
    .replace(/\$?\{(utc|start|utcend|end|lutc|now|timestamp):([^}]+)\}/g, (_, k, f) => fmtTokens(({ utc: start, start, utcend: stop, end: stop }[k] ?? now) * 1000, f))
    .replace(/\$?\{duration:(\d+)\}/g, (_, n) => String(Math.round(durSec / +n)))
    .replace(/\$?\{(utc|start)\}/g, start).replace(/\$?\{(utcend|end)\}/g, stop)
    .replace(/\$?\{(lutc|now|timestamp)\}/g, now).replace(/\$?\{duration\}/g, durSec)
    .replace(/\$?\{offset\}/g, now - start)
    .replace(/\{([YmdHMS])\}/g, (_, c) => partsInTz(start * 1000)[c]);
  const mode = String(it.catchup).toLowerCase();
  let url;
  if (mode === 'append') url = it.url + fill(it.catchupSource);
  else if ((mode === 'default' || mode === 'catchup') && it.catchupSource) url = /^https?:/i.test(it.catchupSource) ? fill(it.catchupSource) : it.url + fill(it.catchupSource);
  else if (mode === 'flussonic' || mode === 'flussonic-hls' || mode === 'fs' || mode === 'flussonic-ts') {
    url = /\/mpegts(\?|$)/.test(it.url) ? it.url.replace(/\/mpegts(\?|$)/, `/timeshift_abs-${start}.ts$1`)
      : it.url.replace(/\/([\w-]+)\.m3u8(\?|$)/, `/$1-${start}-${durSec}.m3u8$2`);
  } else if (mode === 'xc') {
    const m = it.url.match(/^(https?:\/\/[^/]+)\/(?:live\/)?([^/]+)\/([^/]+)\/(\d+)(\.\w+)?$/);
    if (m) url = `${m[1]}/timeshift/${m[2]}/${m[3]}/${durMin}/${fmtTokens(start * 1000, 'Y-m-d:H-M')}/${m[4]}.ts`;
  }
  if (!url) url = it.url + (it.url.includes('?') ? '&' : '?') + `utc=${start}&lutc=${now}`; // "shift"
  const isHls = /\.m3u8?(\?|$)/i.test(url);
  return [{ url, type: isHls ? 'hls' : 'ts', live: false, headers: it.headers }, ...(isHls ? [] : [{ url, type: 'hls', headers: it.headers }])];
}

function markPlaying(it) {
  document.querySelectorAll('.ch.playing').forEach((e) => e.classList.remove('playing'));
  document.querySelectorAll(`.ch[data-id="${CSS.escape(it.id)}"]`).forEach((e) => e.classList.add('playing'));
}

function playLive(it) {
  const p = S.profile;
  const sameChannel = S.playingKey === itemKey('live', it) && S.liveItem;
  S.playingKey = itemKey('live', it); S.liveItem = it; S.catchup = null;
  markPlaying(it);
  store.set('last:' + p.id, it);
  playSources(liveSources(it));
  renderNowBar();
  if (sameChannel && S.guideList) { S.guideDay = 0; renderGuide(true); updateNowLine(); return; }
  S.guideDay = 0; S.guideList = null;
  $('#detail').innerHTML = '<h3>TV guide</h3><div class="muted">Loading guide…</div>';
  clearInterval(nowTimer);
  loadSchedule(it);
  nowTimer = setInterval(() => loadSchedule(it, true), 60e3);
}

async function playCatchup(prog) {
  const it = S.liveItem; if (!it) return;
  S.catchup = prog;
  renderNowBar(); renderGuide(false);
  playSources(await catchupSources(it, prog));
}

function renderNowBar() {
  const it = S.liveItem; const c = S.catchup;
  const days = catchupDays(it);
  if (c) {
    $('#nowBar').innerHTML = `<h2>${esc(it.name)} <span class="badge">CATCH-UP</span></h2>
      <div class="muted">${esc(c.title)} · ${dayLabel(Math.floor((c.start - dayStart(0)) / DAY))} ${fmtTime(c.start * 1000)}–${fmtTime(c.stop * 1000)}</div>
      <button class="btn live-btn" data-golive>● Back to live</button>`;
  } else {
    $('#nowBar').innerHTML = `<h2>${esc(it.name)}${days ? ` <span class="badge soft" title="Catch-up available">⏪ ${days} day${days > 1 ? 's' : ''}</span>` : ''}</h2><div class="muted" id="nowLine"></div>`;
  }
}

function updateNowLine() {
  const el = $('#nowLine'); if (!el || !S.guideList) return;
  const now = Date.now() / 1000;
  const cur = S.guideList.find((x) => x.start <= now && x.stop > now);
  if (!cur) { el.innerHTML = ''; return; }
  const pct = Math.min(100, ((now - cur.start) / (cur.stop - cur.start)) * 100);
  el.innerHTML = `Now: <b>${esc(cur.title)}</b> · ${fmtTime(cur.start * 1000)}–${fmtTime(cur.stop * 1000)}<div class="progress"><div style="width:${pct}%"></div></div>`;
}

async function loadSchedule(it, quiet) {
  const p = S.profile; let list = [];
  try {
    if (p.type === 'm3u') {
      if (!S.m3uEpgUrl || !it.epgId) throw new Error('none');
      list = (await post('/api/xmltv/schedule', { url: S.m3uEpgUrl, id: it.epgId })).map((x) => ({ ...x, start: x.start / 1000, stop: x.stop / 1000 }));
    } else {
      const d = await xt('get_simple_data_table', { stream_id: it.id });
      list = (d.epg_listings || []).map(xtProg);
      if (!list.length) list = await shortEpg(it.id);
    }
  } catch { list = []; }
  if (S.playingKey !== itemKey('live', it)) return;
  const seen = new Set();
  S.guideList = list.sort((a, b) => a.start - b.start).filter((x) => { const k = x.start + '|' + x.title; if (seen.has(k)) return false; seen.add(k); return true; });
  if (!S.catchup) updateNowLine();
  renderGuide(!quiet);
}

function canReplay(it, x, now) {
  const days = catchupDays(it);
  return days > 0 && x.stop <= now && x.start >= now - days * DAY && x.archive !== 0;
}

function renderGuide(scroll) {
  const it = S.liveItem; const list = S.guideList || []; const p = S.profile;
  const box = $('#detail');
  if (!list.length) {
    box.innerHTML = `<h3>TV guide</h3><div class="muted">No guide data for this channel${p.type === 'm3u' && !S.m3uEpgUrl ? ' (add an EPG URL to this profile)' : ''}.</div>`;
    return;
  }
  const now = Date.now() / 1000;
  const days = catchupDays(it);
  const minDay = -Math.min(days, 7);
  const offsets = [];
  for (let o = minDay; o <= 2; o++) {
    const a = dayStart(o), z = dayStart(o + 1);
    if (o === 0 || list.some((x) => x.start < z && x.stop > a)) offsets.push(o);
  }
  if (!offsets.includes(S.guideDay)) S.guideDay = 0;
  const a = dayStart(S.guideDay), z = dayStart(S.guideDay + 1);
  const rows = list.filter((x) => x.start < z && x.stop > a);
  const prevScroll = box.querySelector('.guide-rows')?.scrollTop || 0;
  box.innerHTML = `<h3>TV guide${days ? ` <span class="hint">· tap a past show marked ▶ to watch it</span>` : ''}</h3>
    ${offsets.length > 1 ? `<div class="days">${offsets.map((o) => `<button data-day="${o}" class="${o === S.guideDay ? 'active' : ''}">${dayLabel(o)}</button>`).join('')}</div>` : ''}
    <div class="guide-rows">${rows.length ? rows.map((x) => {
      const isNow = x.start <= now && x.stop > now;
      const replay = canReplay(it, x, now);
      const watching = S.catchup && S.catchup.start === x.start;
      const cls = ['prog', isNow ? 'now' : '', x.stop <= now ? 'past' : '', replay || (isNow && S.catchup) ? 'clickable' : '', watching ? 'watching' : ''].join(' ');
      const tag = watching ? '<span class="tag">▶ Watching</span>' : isNow ? `<span class="tag live">${S.catchup ? 'LIVE · tap to return' : 'LIVE'}</span>` : replay ? '<span class="tag">▶ Catch-up</span>' : '';
      return `<div class="${cls}" data-start="${x.start}"><div class="time">${fmtTime(x.start * 1000)}–${fmtTime(x.stop * 1000)}</div><div><div>${esc(x.title)} ${tag}</div>${x.desc ? `<div class="desc">${esc(x.desc)}</div>` : ''}</div></div>`;
    }).join('') : '<div class="muted">No programmes listed for this day.</div>'}</div>`;
  // scroll only the guide list, never the page (keeps the video in view)
  const rb = box.querySelector('.guide-rows'); const target = rb.querySelector('.prog.watching, .prog.now');
  rb.scrollTop = scroll ? (target ? target.offsetTop - 60 : 0) : prevScroll;
}

$('#detail').addEventListener('click', (e) => {
  const day = e.target.closest('[data-day]');
  if (day) { S.guideDay = +day.dataset.day; renderGuide(false); return; }
  const row = e.target.closest('.prog.clickable[data-start]');
  if (!row || !S.liveItem) return;
  const x = (S.guideList || []).find((p) => String(p.start) === row.dataset.start); if (!x) return;
  const now = Date.now() / 1000;
  if (x.start <= now && x.stop > now) playLive(S.liveItem); else playCatchup(x);
});
$('#nowBar').addEventListener('click', (e) => { if (e.target.closest('[data-golive]') && S.liveItem) playLive(S.liveItem); });

function zap(delta) {
  if (S.tab !== 'live' || !S.playingKey) return;
  const idx = S.filtered.findIndex((i) => itemKey('live', i) === S.playingKey);
  const it = S.filtered[idx + delta];
  if (it) { playLive(it); document.querySelector(`.ch[data-id="${CSS.escape(it.id)}"]`)?.scrollIntoView({ block: 'nearest' }); }
}

// ---------------- movies ----------------
async function openMovie(it) {
  const p = S.profile; clearInterval(nowTimer);
  document.querySelectorAll('.card.active').forEach((e) => e.classList.remove('active'));
  document.querySelector(`.card[data-kind="movies"][data-id="${CSS.escape(it.id)}"]`)?.classList.add('active');
  $('#nowBar').innerHTML = '';
  $('#detail').innerHTML = '<div class="muted">Loading…</div>';
  let info = {}, ext = it.ext;
  try { const d = await xt('get_vod_info', { vod_id: it.id }); info = d.info || {}; ext = d.movie_data?.container_extension || ext; } catch {}
  $('#detail').innerHTML = `<div class="vod-head"><img src="${esc(info.movie_image || it.logo || FALLBACK_POSTER)}" onerror="this.src='${FALLBACK_POSTER}'" alt="">
    <div><h2>${esc(info.name || it.name)}</h2>
    <div class="muted">${[info.releasedate?.slice(0, 4), info.genre, info.duration, info.rating ? `★ ${info.rating}` : ''].filter(Boolean).map(esc).join(' · ')}</div>
    <p>${esc(info.plot || info.description || '')}</p>
    ${info.cast ? `<p class="muted"><b>Cast:</b> ${esc(info.cast)}</p>` : ''}
    <button class="btn primary" id="playMovie">▶ Play</button></div></div>`;
  $('#playMovie').onclick = () => {
    $('#nowBar').innerHTML = `<h2>${esc(info.name || it.name)}</h2>`;
    playSources([{ url: `${xtBase(p)}/movie/${enc(p.username)}/${enc(p.password)}/${it.id}.${ext}`, type: ext === 'm3u8' ? 'hls' : ext === 'ts' ? 'ts' : 'file' }]);
  };
}

// ---------------- series ----------------
async function openSeries(it) {
  const p = S.profile; clearInterval(nowTimer);
  document.querySelectorAll('.card.active').forEach((e) => e.classList.remove('active'));
  document.querySelector(`.card[data-kind="series"][data-id="${CSS.escape(it.id)}"]`)?.classList.add('active');
  $('#nowBar').innerHTML = '';
  $('#detail').innerHTML = '<div class="muted">Loading…</div>';
  let d;
  try { d = await xt('get_series_info', { series_id: it.id }); } catch (e) { $('#detail').innerHTML = `<div class="muted">Couldn't load: ${esc(e.message)}</div>`; return; }
  const info = d.info || {};
  const eps = d.episodes && typeof d.episodes === 'object' ? d.episodes : {};
  const seasons = Object.keys(eps).sort((a, b) => +a - +b);
  const progressKey = `prog:${p.id}:series:${it.id}`;
  let season = store.get(progressKey, {}).season || seasons[0];
  if (!seasons.includes(season)) season = seasons[0];
  const render = () => {
    const last = store.get(progressKey, {});
    $('#detail').innerHTML = `<div class="vod-head"><img src="${esc(info.cover || it.logo || FALLBACK_POSTER)}" onerror="this.src='${FALLBACK_POSTER}'" alt="">
      <div><h2>${esc(info.name || it.name)}</h2>
      <div class="muted">${[info.releaseDate?.slice(0, 4), info.genre, info.rating ? `★ ${info.rating}` : ''].filter(Boolean).map(esc).join(' · ')}</div>
      <p>${esc(info.plot || '')}</p></div></div>
      ${seasons.length ? `<div class="seasons">${seasons.map((s) => `<button data-season="${esc(s)}" class="${s === season ? 'active' : ''}">Season ${esc(s)}</button>`).join('')}</div>` : '<div class="muted">No episodes.</div>'}
      <div>${(eps[season] || []).map((e) => `<div class="ep ${last.episode === String(e.id) ? 'playing' : ''}" data-ep="${esc(e.id)}"><span class="n">${esc(e.episode_num)}</span><span>${esc(e.title)}${e.info?.duration ? ` <span class="muted">· ${esc(e.info.duration)}</span>` : ''}</span></div>`).join('')}</div>`;
    $('#detail').querySelectorAll('[data-season]').forEach((b) => (b.onclick = () => { season = b.dataset.season; render(); }));
    $('#detail').querySelectorAll('[data-ep]').forEach((row) => (row.onclick = () => {
      const e = (eps[season] || []).find((x) => String(x.id) === row.dataset.ep); if (!e) return;
      store.set(progressKey, { season, episode: String(e.id) });
      const ext = e.container_extension || 'mp4';
      $('#nowBar').innerHTML = `<h2>${esc(info.name || it.name)}</h2><div class="muted">S${esc(season)} · E${esc(e.episode_num)} — ${esc(e.title)}</div>`;
      playSources([{ url: `${xtBase(p)}/series/${enc(p.username)}/${enc(p.password)}/${e.id}.${ext}`, type: ext === 'm3u8' ? 'hls' : 'file' }]);
      render();
    }));
  };
  render();
}

// ---------------- profiles ----------------
function fillProfileSelect() {
  const list = profiles();
  $('#profileSelect').innerHTML = list.length ? list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') : '<option value="">No profile</option>';
  const cur = store.get('currentProfile', list[0]?.id);
  S.profile = list.find((p) => p.id === cur) || list[0] || null;
  if (S.profile) $('#profileSelect').value = S.profile.id;
  const isM3u = S.profile?.type === 'm3u';
  document.querySelectorAll('#tabs [data-tab="movies"], #tabs [data-tab="series"]').forEach((b) => (b.hidden = isM3u));
  if (isM3u && (S.tab === 'movies' || S.tab === 'series')) setTab('live', true);
}
function switchProfile(id) {
  store.set('currentProfile', id);
  stopPlayer(); msg('Pick a channel to start watching'); $('#nowBar').innerHTML = ''; $('#detail').innerHTML = '';
  S.playingKey = ''; S.liveItem = null; S.catchup = null; S.guideList = null; tzPromise = null; nowCache.clear(); clearInterval(nowTimer);
  fillProfileSelect(); loadTab();
}
window.openProfiles = function openProfiles() { renderProfileList(); resetForm(); $('#profileDialog').showModal(); };
window.loadTab = loadTab;

function renderProfileList() {
  const list = profiles();
  $('#profileList').innerHTML = list.length ? list.map((p) => `<li><div class="grow"><b>${esc(p.name)}</b><small>${p.type === 'xtream' ? `Xtream · ${esc(p.server)} · ${esc(p.username)}` : `M3U · ${esc(p.url)}`}</small></div>
    <button data-edit="${esc(p.id)}">Edit</button><button data-del="${esc(p.id)}">Delete</button></li>`).join('') : '<li class="muted">No profiles yet.</li>';
}
function resetForm(p) {
  const f = $('#profileForm'); f.reset();
  f.dataset.type = p?.type || 'xtream';
  $('#formTitle').textContent = p ? 'Edit profile' : 'Add a profile';
  for (const k of ['type', 'name', 'server', 'username', 'password', 'url', 'epgUrl', 'id']) if (p && p[k] != null) f.elements[k].value = p[k];
  $('#formMsg').textContent = ''; $('#formMsg').className = 'form-msg';
}
function formProfile() {
  const f = $('#profileForm'); const v = Object.fromEntries(new FormData(f));
  const p = { id: v.id || crypto.randomUUID?.() || String(Date.now()), type: v.type, name: v.name.trim() };
  if (v.type === 'xtream') Object.assign(p, { server: v.server.trim().replace(/\/+$/, ''), username: v.username.trim(), password: v.password });
  else Object.assign(p, { url: v.url.trim(), epgUrl: v.epgUrl.trim() });
  return p;
}
async function testProfile(p) {
  const m = $('#formMsg'); m.className = 'form-msg'; m.textContent = 'Testing…';
  try {
    if (p.type === 'xtream') {
      if (!p.server || !p.username || !p.password) throw new Error('Fill in server, username and password');
      const d = await xt(undefined, {}, p);
      const u = d.user_info || {};
      if (u.auth === 0 || u.status && u.status !== 'Active') throw new Error(`Account ${u.status || 'not authorized'}`);
      const exp = u.exp_date ? new Date(+u.exp_date * 1000).toLocaleDateString() : 'never';
      m.textContent = `✓ Connected · status ${u.status || 'OK'} · expires ${exp} · max ${u.max_connections || '?'} connection(s)`;
    } else {
      if (!p.url) throw new Error('Enter a playlist URL');
      const d = await post('/api/m3u', { url: p.url });
      m.textContent = `✓ ${d.channels.length.toLocaleString()} channels found${d.epgUrl ? ' · guide included' : ''}`;
    }
    m.className = 'form-msg ok'; return true;
  } catch (e) { m.className = 'form-msg err'; m.textContent = e.message; return false; }
}

// ---------------- events ----------------
function setTab(tab, silent) {
  S.tab = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#search').value = ''; S.query = '';
  if (!silent) loadTab();
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) setTab(b.dataset.tab); });
$('#categories').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-cat]'); if (!b) return;
  S.cat = b.dataset.cat;
  document.querySelectorAll('#categories button').forEach((x) => x.classList.toggle('active', x === b));
  applyFilter(); $('#browser').scrollTop = 0;
});
let searchT;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchT);
  searchT = setTimeout(() => {
    S.query = e.target.value.trim();
    if (S.tab === 'favorites') { renderFavorites(); const q = S.query.toLowerCase(); document.querySelectorAll('#items [data-id]').forEach((el) => { el.hidden = q && !el.textContent.toLowerCase().includes(q); }); }
    else applyFilter();
  }, 200);
});
$('#items').addEventListener('click', (e) => {
  if (e.target.closest('.more')) { renderMore(); return; }
  const el = e.target.closest('[data-kind][data-id]'); if (!el) return;
  const kind = el.dataset.kind; const it = findItem(kind, el.dataset.id); if (!it) return;
  if (e.target.closest('[data-star]')) { e.target.closest('[data-star]').classList.toggle('on', toggleFav(kind, it)); return; }
  if (kind === 'live') playLive(it); else if (kind === 'movies') openMovie(it); else openSeries(it);
});
$('#items').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('[data-id]')) e.target.click(); });
$('#browser').addEventListener('scroll', () => {
  const b = $('#browser');
  if (b.scrollTop + b.clientHeight > b.scrollHeight - 400 && S.shown < S.filtered.length && S.tab !== 'favorites') renderMore();
});
$('#profileSelect').addEventListener('change', (e) => switchProfile(e.target.value));
$('#manageBtn').addEventListener('click', () => window.openProfiles());
$('#ptype').addEventListener('change', (e) => ($('#profileForm').dataset.type = e.target.value));
$('#profileForm').addEventListener('click', (e) => {
  const pre = e.target.closest('[data-preset]'); if (!pre) return;
  const f = $('#profileForm');
  if (pre.dataset.preset === 'all') { f.elements.url.value = 'https://iptv-org.github.io/iptv/index.m3u'; f.elements.name.value ||= 'Free TV'; }
  else {
    const cc = $('#presetCountry').value.trim().toLowerCase();
    if (!/^[a-z]{2}$/.test(cc)) { $('#formMsg').textContent = 'Enter a 2-letter country code, e.g. us, fr, ma'; return; }
    f.elements.url.value = `https://iptv-org.github.io/iptv/countries/${cc}.m3u`; f.elements.name.value ||= `Free TV (${cc.toUpperCase()})`;
  }
});
$('#testBtn').addEventListener('click', () => testProfile(formProfile()));
$('#profileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const p = formProfile();
  if (!(await testProfile(p)) && !confirm('The test failed. Save anyway?')) return;
  const list = profiles(); const i = list.findIndex((x) => x.id === p.id);
  if (i >= 0) list[i] = p; else list.push(p);
  saveProfiles(list); renderProfileList(); resetForm();
  $('#profileDialog').close(); switchProfile(p.id);
});
$('#profileList').addEventListener('click', (e) => {
  const ed = e.target.closest('[data-edit]'), del = e.target.closest('[data-del]');
  if (ed) resetForm(profiles().find((p) => p.id === ed.dataset.edit));
  if (del && confirm('Delete this profile and its favorites?')) {
    saveProfiles(profiles().filter((p) => p.id !== del.dataset.del));
    localStorage.removeItem('fav:' + del.dataset.del);
    renderProfileList();
    if (S.profile?.id === del.dataset.del) switchProfile(profiles()[0]?.id || '');
  }
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || $('#profileDialog').open) return;
  if (e.key === 'ArrowUp' && e.ctrlKey || e.key === 'PageUp' || e.key === 'ChannelUp') { e.preventDefault(); zap(-1); }
  if (e.key === 'ArrowDown' && e.ctrlKey || e.key === 'PageDown' || e.key === 'ChannelDown') { e.preventDefault(); zap(1); }
  if (e.key === 'f') { document.fullscreenElement ? document.exitFullscreen() : video.requestFullscreen?.(); }
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
});

// ---------------- boot ----------------
fillProfileSelect();
loadTab().then(() => {
  if (!S.profile) { window.openProfiles(); return; }
  const last = store.get('last:' + S.profile.id);
  if (last && S.tab === 'live') {
    $('#nowBar').innerHTML = `<div class="muted">Last watched: <a href="#" id="resume">${esc(last.name)}</a></div>`;
    $('#resume').onclick = (ev) => { ev.preventDefault(); playLive(S.items.find((i) => i.id === last.id) || last); };
  }
});
