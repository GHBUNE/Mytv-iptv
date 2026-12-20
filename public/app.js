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
      S.items = data.channels.map((c) => ({ id: c.id, name: c.name, logo: c.logo, cat: c.group, url: c.url, headers: c.headers, epgId: c.tvgId }));
      const groups = [...new Set(S.items.map((i) => i.cat))].sort((a, b) => a.localeCompare(b));
      S.cats = groups.map((g) => ({ id: g, name: g }));
    } else {
      const map = { live: ['get_live_categories', 'get_live_streams'], movies: ['get_vod_categories', 'get_vod_streams'], series: ['get_series_categories', 'get_series'] }[S.tab];
      const [cats, list] = await Promise.all([xt(map[0]), xt(map[1])]);
      if (token !== S.loadToken) return;
      S.cats = (Array.isArray(cats) ? cats : []).map((c) => ({ id: String(c.category_id), name: c.category_name }));
      const arr = Array.isArray(list) ? list : [];
      if (S.tab === 'live') S.items = arr.map((s) => ({ id: String(s.stream_id), name: s.name, logo: s.stream_icon, cat: String(s.category_id), epgId: s.epg_channel_id, num: s.num, archive: +s.tv_archive || 0 }));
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
    <div class="meta"><div class="name">${it.num ? `<span class="muted">${esc(it.num)}</span> ` : ''}${esc(it.name)}</div><div class="epg" data-epg="${esc(it.id)}"></div></div>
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
const xtProg = (e) => ({ start: +e.start_timestamp, stop: +e.stop_timestamp, title: b64(e.title), desc: b64(e.description) });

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
      mts = mpegts.createPlayer({ type: 'mpegts', isLive: true, url: new URL(u, location.href).href }, { enableStashBuffer: false, liveBufferLatencyChasing: true });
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

// ---------------- live ----------------
let nowTimer;
function playLive(it) {
  const p = S.profile;
  S.playingKey = itemKey('live', it);
  document.querySelectorAll('.ch.playing').forEach((e) => e.classList.remove('playing'));
  document.querySelectorAll(`.ch[data-id="${CSS.escape(it.id)}"]`).forEach((e) => e.classList.add('playing'));
  store.set('last:' + p.id, it);
  if (p.type === 'm3u') {
    const isTs = /\.ts(\?|$)/i.test(it.url);
    playSources([{ url: it.url, type: isTs ? 'ts' : /\.(mp4|mkv|webm)(\?|$)/i.test(it.url) ? 'file' : 'hls', headers: it.headers }, ...(isTs ? [] : [{ url: it.url, type: 'ts', headers: it.headers }])]);
  } else {
    const b = `${xtBase(p)}/live/${enc(p.username)}/${enc(p.password)}/${it.id}`;
    playSources([{ url: b + '.m3u8', type: 'hls' }, { url: b + '.ts', type: 'ts' }]);
  }
  $('#nowBar').innerHTML = `<h2>${esc(it.name)}</h2><div class="muted" id="nowLine"></div>`;
  $('#detail').innerHTML = '<h3>TV guide</h3><div class="muted">Loading guide…</div>';
  clearInterval(nowTimer);
  loadSchedule(it);
  nowTimer = setInterval(() => loadSchedule(it, true), 60e3);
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
  const now = Date.now() / 1000;
  list = list.filter((x) => x.stop > now - 1800).sort((a, b) => a.start - b.start).slice(0, 40);
  const cur = list.find((x) => x.start <= now && x.stop > now);
  if (cur) {
    const pct = Math.min(100, ((now - cur.start) / (cur.stop - cur.start)) * 100);
    $('#nowLine') && ($('#nowLine').innerHTML = `Now: <b>${esc(cur.title)}</b> · ${fmtTime(cur.start * 1000)}–${fmtTime(cur.stop * 1000)}<div class="progress"><div style="width:${pct}%"></div></div>`);
  }
  if (quiet && !cur) return;
  $('#detail').innerHTML = '<h3>TV guide</h3>' + (list.length ? list.map((x) =>
    `<div class="prog ${x === cur ? 'now' : ''}"><div class="time">${fmtTime(x.start * 1000)}–${fmtTime(x.stop * 1000)}</div><div><div>${esc(x.title)}</div>${x.desc ? `<div class="desc">${esc(x.desc)}</div>` : ''}</div></div>`).join('')
    : `<div class="muted">No guide data for this channel${p.type === 'm3u' && !S.m3uEpgUrl ? ' (add an EPG URL to this profile)' : ''}.</div>`);
}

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
  S.playingKey = ''; nowCache.clear(); clearInterval(nowTimer);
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
