import * as N from './nutrition.js';

// ------------------------------------------------------------------ setup
const CFG = window.APP_CONFIG || {};
const DRIVE_FOLDER = 'Meal Tracker';
const DRIVE_FILE = 'meal-tracker-data.json';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const LS = {
  state: 'meals.state', key: 'meals.lookupKey', token: 'meals.token', tokenExp: 'meals.tokenExp',
  connected: 'meals.connected', folderId: 'meals.folderId', fileId: 'meals.fileId',
  oauthState: 'meals.oauthState', silentTry: 'meals.silentTry', lastSync: 'meals.lastSync',
  keep: 'meals.keep', pkce: 'meals.pkce', keepOk: 'meals.keepOk'
};
const TRACKING = [
  { k: 'water', label: 'Water', hint: 'Liters per day' },
  { k: 'times', label: 'Meal times', hint: 'Show and edit when each thing was eaten' },
  { k: 'notes', label: 'Portion notes', hint: 'A note on anything you log' },
  { k: 'weight', label: 'Weekly weight', hint: 'Record a weigh-in on any day' },
  { k: 'dose', label: 'Medication dose day', hint: 'Mark the days you take your dose' },
  { k: 'effects', label: 'Side effects', hint: 'Note how you felt' }
];
const HEALTH_KEYS = ['water', 'weight', 'dose', 'effects'];
const EFFECTS = ['Nausea', 'Constipation', 'Diarrhea', 'Heartburn', 'Fatigue', 'Low appetite'];

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* storage unavailable */ } }
};
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const clone = (o) => JSON.parse(JSON.stringify(o));
const g = (n) => String(N.r1(n));
const cal = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const totals = (entry) => N.entryTotals(entry, state.foods);
const today = () => N.ymd(new Date());
const nowTime = () => new Date().toTimeString().slice(0, 5);

function defaultSettings() {
  return {
    proteinGoal: 40, fiberGoal: 35, calorieGoal: 1600, grainGoal: 2, waterGoal: 2.5, theme: 'auto', lookupKey: '',
    track: { water: false, times: false, notes: false, weight: false, dose: false, effects: false }, t: 0
  };
}
function normalize(s) {
  const out = { version: 1, settings: { ...defaultSettings(), ...(s && s.settings) } };
  out.settings.track = { ...defaultSettings().track, ...((s && s.settings && s.settings.track) || {}) };
  for (const c of N.COLLECTIONS) out[c] = (s && s[c] && typeof s[c] === 'object') ? s[c] : {};
  return out;
}

let state = normalize(null);
const ui = {
  tab: 'today', date: today(), meal: N.mealForHour(new Date().getHours() + new Date().getMinutes() / 60),
  busy: '', sheet: null, sync: 'off', exportFrom: N.addDays(today(), -29), exportTo: today(), lookup: ''
};
let authError = '';

// ------------------------------------------------------- local persistence
const idb = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('meal-tracker', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => { this.db = req.result; resolve(this.db); };
      req.onerror = () => reject(req.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction('kv').objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async set(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
};

async function loadLocal() {
  let saved = null;
  try { saved = await idb.get('state'); } catch (e) { /* fall through */ }
  if (!saved) { try { saved = JSON.parse(ls.get(LS.state) || 'null'); } catch (e) { saved = null; } }
  if (saved) state = normalize(saved);
}
let saveTimer = 0;
function saveLocalSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveLocal, 200); }
async function saveLocal() {
  clearTimeout(saveTimer);
  try { await idb.set('state', state); }
  catch (e) { ls.set(LS.state, JSON.stringify(state)); }
}

function put(coll, id, rec) {
  rec.t = Date.now();
  state[coll][id] = rec;
  saveLocalSoon();
  scheduleSync(2500);
  return rec;
}
function setSettings(patch) {
  state.settings = { ...state.settings, ...patch, t: Date.now() };
  saveLocalSoon();
  scheduleSync(2500);
  applyTheme();
}
function applyTheme() {
  const t = state.settings.theme;
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

// ------------------------------------------------------------ food lookup
function lookupKey() { return String(state.settings.lookupKey || ls.get(LS.key) || '').trim(); }
function lookupErr(code, msg) { const e = new Error(msg); e.code = code; return e; }

async function api(path, body) {
  const base = String(CFG.lookupUrl || '').replace(/\/+$/, '');
  if (!base || !lookupKey()) throw lookupErr('setup', 'Food lookup is not set up yet. Add the passphrase in Settings.');
  if (!navigator.onLine) throw lookupErr('offline', 'You are offline, so this food could not be looked up.');
  let res;
  try {
    res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-App-Key': lookupKey(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (e) { throw lookupErr('fail', 'The lookup service could not be reached.'); }
  if (res.status === 401) throw lookupErr('auth', 'The lookup passphrase was not accepted. Check it in Settings.');
  if (!res.ok) throw lookupErr('fail', 'The lookup did not work this time.');
  return res.json();
}

function itemFromFood(key, food, qty) {
  return {
    key, name: food.name, unit: food.unit, qty,
    p1: food.p1, f1: food.f1, k1: food.k1 || 0, source: food.source, estimate: !!food.estimate,
    ...(food.w1 != null ? { w1: food.w1 } : {})
  };
}

// Text -> items. Every answer is saved, so the same food is never looked up twice:
// "t:" records remember how a typed phrase splits into foods, "f:" records hold each food's numbers.
async function lookupText(text) {
  const tk = 't:' + N.textKey(text);
  const known = state.foods[tk];
  if (known && !known.deleted && known.parts.every((p) => state.foods[p.key] && !state.foods[p.key].deleted)) {
    return known.parts.map((p) => itemFromFood(p.key, state.foods[p.key], p.qty));
  }
  let parsed;
  try { parsed = (await api('/parse', { text })).items; }
  catch (e) {
    if (e.code !== 'fail') throw e;
    parsed = N.parseQuick(text);   // the service is up but Claude is not: split it ourselves
  }
  if (!parsed || !parsed.length) throw lookupErr('fail', 'That did not look like a food.');
  const keys = parsed.map((p) => 'f:' + N.foodKey(p.name, p.unit));
  const missing = parsed.map((p, i) => i).filter((i) => !state.foods[keys[i]] || state.foods[keys[i]].deleted);
  if (missing.length) {
    const res = await api('/resolve', { items: missing.map((i) => parsed[i]) });
    res.items.forEach((r, j) => {
      const i = missing[j];
      put('foods', keys[i], {
        name: r.name || parsed[i].name, unit: r.unit || parsed[i].unit, p1: r.p1, f1: r.f1, k1: r.k1, g1: r.g1,
        w1: r.w1, source: r.source, sourceName: r.sourceName, estimate: r.estimate
      });
    });
  }
  put('foods', tk, { parts: parsed.map((p, i) => ({ key: keys[i], qty: p.qty })) });
  return parsed.map((p, i) => itemFromFood(keys[i], state.foods[keys[i]], p.qty));
}

// Foods saved before whole grains were tracked have no whole-grain number. Fetch those quietly,
// a batch at a time, so go-tos and recent foods count toward the badge without being retyped.
let grainBusy = false;
let grainRetryAt = 0;
const grainSkip = new Set();
async function fillGrains() {
  if (grainBusy || Date.now() < grainRetryAt || !CFG.lookupUrl || !lookupKey() || !navigator.onLine) return;
  grainBusy = true;
  try {
    for (;;) {
      const keys = Object.keys(state.foods).filter((k) => {
        const f = state.foods[k];
        return k.startsWith('f:') && f && !f.deleted && f.name && f.w1 == null && !grainSkip.has(k);
      }).slice(0, 30);
      if (!keys.length) break;
      const res = await api('/grains', { items: keys.map((k) => ({ name: state.foods[k].name, unit: state.foods[k].unit, g1: state.foods[k].g1 })) });
      keys.forEach((k, i) => {
        const w = res.items && res.items[i] ? res.items[i].w1 : null;
        const f = state.foods[k];
        if (w == null || !f || f.deleted) { grainSkip.add(k); return; }
        put('foods', k, { ...f, w1: w });
      });
      // Redraw, unless that would wipe something half typed.
      const q = $('.add-form input');
      if (ui.tab === 'today' && !$('#sheet').open && (!q || (!q.value && document.activeElement !== q))) render();
    }
  } catch (e) {
    grainRetryAt = Date.now() + 10 * 60 * 1000;   // offline, or the lookup service has not been updated yet
  } finally {
    grainBusy = false;
  }
}

// ----------------------------------------------------------------- logging
function entriesOn(date, meal) {
  return Object.values(state.entries)
    .filter((e) => !e.deleted && e.date === date && (!meal || e.meal === meal))
    .sort((a, b) => (a.c || 0) - (b.c || 0));
}
function logEntry(name, items, extra = {}) {
  const id = uid();
  put('entries', id, {
    id, date: ui.date, meal: ui.meal, time: ui.date === today() ? nowTime() : '', name, items: clone(items),
    portion: 1, note: '', c: Date.now(), ...extra
  });
  render();
  toast(`Logged to ${N.SLOT_LABEL[ui.meal].toLowerCase()}`, { label: 'Adjust', fn: () => openSheet('entry', id) });
  return id;
}

async function addFromText(text) {
  text = text.trim();
  if (!text || ui.busy) return;
  ui.busy = text;
  render();
  try {
    const items = await lookupText(text);
    ui.busy = '';
    const id = logEntry(items.length === 1 ? items[0].name : text, items);
    if (items.some((i) => i.source === 'none')) {
      openSheet('entry', id);
      toast('No numbers found for that. Enter them here.');
    }
  } catch (e) {
    ui.busy = '';
    // Still log it, so nothing is lost; the numbers can be typed in by hand.
    const id = logEntry(text, [{ name: text, unit: 'serving', qty: 1, p1: 0, f1: 0, k1: 0, w1: 0, source: 'manual', estimate: false }]);
    openSheet('entry', id);
    toast(e.message + ' Enter the numbers yourself for now.');
  }
}

function recentFoods() {
  const seen = new Set();
  const out = [];
  const list = Object.values(state.entries).filter((e) => !e.deleted && !e.gotoId && e.items && e.items.length === 1)
    .sort((a, b) => (b.c || 0) - (a.c || 0));
  for (const e of list) {
    const it = e.items[0];
    const k = it.key || it.name;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
    if (out.length >= 8) break;
  }
  return out;
}
function gotoList() {
  const used = {};
  for (const e of Object.values(state.entries)) if (e.gotoId && !e.deleted) used[e.gotoId] = Math.max(used[e.gotoId] || 0, e.c || 0);
  return Object.values(state.gotos).filter((x) => !x.deleted)
    .sort((a, b) => (used[b.id] || 0) - (used[a.id] || 0) || a.name.localeCompare(b.name));
}

function saveAsGoto(entries, fallbackName) {
  const items = N.gotoItemsFrom(entries);
  if (!items.length) return;
  const id = uid();
  const name = entries.length === 1 && entries[0].name ? entries[0].name : fallbackName;
  put('gotos', id, { id, name, items });
  render();
  toast(`Saved "${name}" as a go-to`, { label: 'Rename', fn: () => openSheet('goto', id) });
}

function remove(coll, id, label) {
  const old = state[coll][id];
  if (!old) return;
  put(coll, id, { id, deleted: true });
  closeSheet();
  render();
  toast(`${label} deleted`, { label: 'Undo', fn: () => { put(coll, id, old); render(); } });
}

// ---------------------------------------------------------- Google sign-in
function clientId() { return String(CFG.googleClientId || '').trim(); }
function redirectUri() { return location.origin + location.pathname.replace(/index\.html$/, ''); }
function token() { return Number(ls.get(LS.tokenExp)) > Date.now() ? ls.get(LS.token) : null; }
function clearToken() { ls.del(LS.token); ls.del(LS.tokenExp); }
function storeToken(tk, expiresIn) {
  const secs = Number(expiresIn) || 3600;
  ls.set(LS.token, tk);
  ls.set(LS.tokenExp, String(Date.now() + (secs - 90) * 1000));
}

// Staying connected. Google only gives a browser one hour at a time. When the lookup service
// has the Google client secret, it can hold a lasting sign-in for this device instead: the
// device keeps a sealed copy ("keep") that only the service can open, and trades it for a
// fresh hour whenever the last one runs out. Without the service, the hourly sign-in is used.
const RANDOM_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function randomString(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => RANDOM_CHARS[b % RANDOM_CHARS.length]).join('');
}
async function sha256Url(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function keepCall(path, body) {
  const base = String(CFG.lookupUrl || '').replace(/\/+$/, '');
  const res = await fetch(base + path, {
    method: 'POST', headers: { 'X-App-Key': lookupKey(), 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || 'error ' + res.status); e.code = data.error || ''; throw e; }
  return data;
}
// Can the lookup service keep this device connected? Asked before each sign-in and once at launch.
async function keepAvailable() {
  let ok = false;
  try { ok = !!(CFG.lookupUrl && lookupKey() && crypto.subtle && (await api('/health')).google); } catch (e) { ok = false; }
  ls.set(LS.keepOk, ok ? '1' : '0');
  return ok;
}

async function startAuth(silent) {
  if (!clientId()) return;
  const st = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const p = new URLSearchParams({
    client_id: clientId(), redirect_uri: redirectUri(), scope: SCOPE, state: st, include_granted_scopes: 'true'
  });
  if (!silent && await keepAvailable()) {
    const verifier = randomString(64);
    ls.set(LS.pkce, verifier);
    p.set('response_type', 'code');
    p.set('access_type', 'offline');
    p.set('prompt', 'consent');           // Google only hands out a lasting sign-in when it asks
    p.set('code_challenge', await sha256Url(verifier));
    p.set('code_challenge_method', 'S256');
  } else {
    p.set('response_type', 'token');
    if (silent) { p.set('prompt', 'none'); ls.set(LS.silentTry, String(Date.now())); }
  }
  ls.set(LS.oauthState, st);
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p.toString());
}

// The stay-connected sign-in comes back as "?code=...". The lookup service trades the code for
// the first hour and the sealed copy this device keeps.
async function consumeCode() {
  const q = new URLSearchParams(location.search);
  if (!q.get('state') || !(q.get('code') || q.get('error'))) return;
  history.replaceState(null, '', location.pathname);
  if (q.get('state') !== ls.get(LS.oauthState)) return;
  ls.del(LS.oauthState);
  const verifier = ls.get(LS.pkce) || '';
  ls.del(LS.pkce);
  if (!q.get('code')) {
    const err = q.get('error') || '';
    if (!/required|login|denied/.test(err)) authError = err;
    return;
  }
  try {
    const r = await keepCall('/google/exchange', { code: q.get('code'), verifier, redirectUri: redirectUri() });
    storeToken(r.access_token, r.expires_in);
    ls.set(LS.connected, '1');
    if (r.keep) ls.set(LS.keep, r.keep);
    else authError = 'no lasting sign-in was granted, so this device will need to reconnect each hour';
  } catch (e) {
    authError = 'the sign-in could not be finished (' + e.message + ')';
  }
}

// A usable access token: the current one, or a fresh hour from the lookup service.
let renewing = null;
function freshToken() {
  const tk = token();
  if (tk) return Promise.resolve(tk);
  const keep = ls.get(LS.keep);
  if (!keep || !navigator.onLine) return Promise.resolve(null);
  if (!renewing) {
    renewing = keepCall('/google/refresh', { keep })
      .then((r) => { storeToken(r.access_token, r.expires_in); return r.access_token; })
      .catch((e) => {
        // "revoked": access was removed in the Google account. "invalid": the service can no longer open the copy.
        if (e.code === 'revoked' || e.code === 'invalid') ls.del(LS.keep);
        return null;
      })
      .finally(() => { renewing = null; });
  }
  return renewing;
}

// The address can carry two things after "#": Google's sign-in result, or a one-time
// "#key=..." setup link that stores the lookup passphrase on this device.
function consumeHash() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return;
  const p = new URLSearchParams(h);
  if (p.get('key')) {
    history.replaceState(null, '', location.pathname + location.search);
    ls.set(LS.key, p.get('key'));
    return 'key';
  }
  if (!/(^|&)(access_token|error)=/.test(h)) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (p.get('state') !== ls.get(LS.oauthState)) return;
  ls.del(LS.oauthState);
  if (p.get('access_token')) {
    storeToken(p.get('access_token'), p.get('expires_in'));
    ls.set(LS.connected, '1');
  } else {
    const err = p.get('error') || '';
    if (!/required|login/.test(err)) authError = err;   // "interaction_required" just means no silent renewal
  }
}

function disconnect() {
  const keep = ls.get(LS.keep);
  if (keep) keepCall('/google/revoke', { keep }).catch(() => {});   // also end the lasting sign-in at Google
  clearToken();
  for (const k of [LS.connected, LS.folderId, LS.fileId, LS.lastSync, LS.silentTry, LS.keep, LS.pkce]) ls.del(k);
  setSync('auth');
}

// ------------------------------------------------------------ Google Drive
class AuthError extends Error {}

async function gfetch(url, opts = {}) {
  const tk = await freshToken();
  if (!tk) throw new AuthError('Not signed in');
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + tk } });
  if (res.status === 401) { clearToken(); throw new AuthError('Sign-in expired'); }
  if (!res.ok) { const err = new Error('Google Drive error ' + res.status); err.status = res.status; throw err; }
  return res;
}
async function driveFind(q) {
  const url = API + '/files?spaces=drive&pageSize=5&fields=files(id,name)&q=' + encodeURIComponent(q);
  const data = await (await gfetch(url)).json();
  return data.files && data.files[0] ? data.files[0].id : null;
}
async function ensureFolder() {
  let id = ls.get(LS.folderId);
  if (id) return id;
  id = await driveFind(`name='${DRIVE_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  if (!id) {
    const res = await gfetch(API + '/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: DRIVE_FOLDER, mimeType: 'application/vnd.google-apps.folder' })
    });
    id = (await res.json()).id;
  }
  ls.set(LS.folderId, id);
  return id;
}
async function uploadNew(name, folderId, blob) {
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name, parents: [folderId] })], { type: 'application/json' }));
  form.append('file', blob);
  const res = await gfetch(UPLOAD + '/files?uploadType=multipart&fields=id', { method: 'POST', body: form });
  return (await res.json()).id;
}

let syncing = false;
let syncQueued = false;
let syncTimer = 0;
function scheduleSync(delay) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, delay); }

async function sync(retried) {
  clearTimeout(syncTimer);
  if (!clientId()) return setSync('off');
  if (!ls.get(LS.connected)) return setSync('auth');
  if (!navigator.onLine) return setSync('offline');
  if (!token() && !ls.get(LS.keep)) return setSync('expired');
  if (syncing) { syncQueued = true; return; }
  syncing = true;
  setSync('syncing');
  let retry = false;
  try {
    const folderId = await ensureFolder();
    let fileId = ls.get(LS.fileId) || await driveFind(`name='${DRIVE_FILE}' and '${folderId}' in parents and trashed=false`);
    let remote = null;
    if (fileId) remote = await (await gfetch(`${API}/files/${fileId}?alt=media`)).json();
    // No awaits between reading `state` and replacing it, so edits made mid-sync are never lost.
    const { merged, localChanged, remoteStale } = N.mergeStates(state, remote);
    state = normalize(merged);
    const body = new Blob([JSON.stringify(state)], { type: 'application/json' });
    if (localChanged) { await saveLocal(); applyTheme(); if (!$('#sheet').open) render(); }
    if (!fileId) fileId = await uploadNew(DRIVE_FILE, folderId, body);
    else if (remoteStale) {
      await gfetch(`${UPLOAD}/files/${fileId}?uploadType=media`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body
      });
    }
    ls.set(LS.fileId, fileId);
    ls.set(LS.lastSync, String(Date.now()));
    setSync('ok');
  } catch (e) {
    if (e instanceof AuthError) {
      // With a lasting sign-in, a refused token is replaced once; a renewal that could not be
      // reached is only a failed sync. Without one, the person has to reconnect.
      if (ls.get(LS.keep) && e.message === 'Sign-in expired' && !retried) retry = true;
      else setSync(ls.get(LS.keep) ? 'error' : 'expired');
    }
    else if (e.status === 404 && !retried) { ls.del(LS.fileId); ls.del(LS.folderId); retry = true; }
    else { console.error(e); setSync(navigator.onLine ? 'error' : 'offline'); }
  } finally {
    syncing = false;
  }
  if (retry) return sync(true);
  if (syncQueued) { syncQueued = false; scheduleSync(500); }
}
function setSync(s) {
  ui.sync = s;
  if (ui.tab === 'settings' && !$('#sheet').open) {
    const el = $('#syncBox');
    if (el) el.innerHTML = syncBoxHtml();
  }
}

// ---------------------------------------------------------------- rendering
function dateTitle(d) {
  if (d === today()) return 'Today';
  if (d === N.addDays(today(), -1)) return 'Yesterday';
  return N.fromYmd(d).toLocaleDateString(undefined, { weekday: 'long' });
}
function dateSub(d) { return N.fromYmd(d).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }); }
function shortDate(d) { return N.fromYmd(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); }

function headHtml() {
  const atToday = ui.date >= today();
  return `
    <header class="top">
      <button type="button" class="day-btn" data-act="day" data-d="-1" aria-label="Previous day">&#8249;</button>
      <div class="top-title">
        <h1>${esc(dateTitle(ui.date))}</h1>
        <p>${esc(dateSub(ui.date))}</p>
      </div>
      <button type="button" class="day-btn" data-act="day" data-d="1" aria-label="Next day" ${atToday ? 'disabled' : ''}>&#8250;</button>
    </header>`;
}

const RING = 2 * Math.PI * 44;
function plateHtml(meal, value, goal) {
  value = Math.round(value);          // the plate shows whole grams, so judge the goal on what is shown
  const p = N.progress(value, goal);
  const met = value >= goal && goal > 0;
  return `
    <button type="button" class="plate${met ? ' met' : ''}" data-act="meal" data-meal="${meal}" aria-pressed="${ui.meal === meal}"
      aria-label="${N.SLOT_LABEL[meal]}: ${g(value)} of ${g(goal)} grams of protein. Log to ${N.SLOT_LABEL[meal].toLowerCase()}.">
      <span class="plate-dish">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle class="ring-track" cx="50" cy="50" r="44"/>
          <circle class="ring-fill" cx="50" cy="50" r="44" stroke-dasharray="${RING.toFixed(2)}" stroke-dashoffset="${(RING * (1 - p)).toFixed(2)}"/>
        </svg>
        <span class="plate-num">${g(Math.round(value))}</span>
        <span class="plate-of">of ${g(goal)}g</span>
      </span>
      <span class="plate-name">${N.SLOT_LABEL[meal]}</span>
    </button>`;
}

// The whole-grain badge beside the plates. It lights up once the day's servings reach the goal.
function grainBadgeHtml(value, goal) {
  const met = goal > 0 && value >= goal;
  return `
    <div class="grain${met ? ' met' : ''}" role="img"
      aria-label="Whole grains: ${N.fmtQty(value)} of ${N.fmtQty(goal)} servings${met ? ', goal met' : ''}">
      <span class="grain-dish">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 22.5V10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
          <ellipse cx="12" cy="4.8" rx="2.1" ry="3.5"/>
          <ellipse cx="8.1" cy="9.3" rx="1.9" ry="3.3" transform="rotate(-38 8.1 9.3)"/>
          <ellipse cx="15.9" cy="9.3" rx="1.9" ry="3.3" transform="rotate(38 15.9 9.3)"/>
          <ellipse cx="8.1" cy="14.6" rx="1.9" ry="3.3" transform="rotate(-38 8.1 14.6)"/>
          <ellipse cx="15.9" cy="14.6" rx="1.9" ry="3.3" transform="rotate(38 15.9 14.6)"/>
        </svg>
        <span class="grain-num">${N.fmtQty(value)}</span>
        <span class="grain-of">of ${N.fmtQty(goal)}</span>
      </span>
      <span class="grain-name">Grains</span>
    </div>`;
}

function rowNums(t) { return `<b>${g(t.protein)}g</b> protein, <b>${g(t.fiber)}g</b> fiber, <b>${cal(t.kcal)}</b> cal`; }
function estTag(items) {
  return (items || []).some((i) => i.estimate && !i.skip) ? '<span class="tag">estimate</span>' : '';
}
function grainTag(t) { return t.grains > 0 ? '<span class="tag grain">whole grain</span>' : ''; }

// The water button on Today stands beside the whole-grain badge: one tap adds half a liter, and it
// fills from the bottom toward the day's goal.
const WATER_TAP_ML = 500;
function waterButtonHtml(ml, goalL) {
  const goalMl = goalL * 1000;
  const met = goalMl > 0 && ml >= goalMl;
  return `
    <button type="button" class="water${met ? ' met' : ''}" data-act="waterTap"
      aria-label="Water: ${N.fmtLiters(ml)} of ${N.fmtLiters(goalMl)} liters${met ? ', goal met' : ''}. Tap to add half a liter.">
      <span class="water-dish">
        <span class="water-fill" style="height:${(N.progress(ml, goalMl) * 100).toFixed(1)}%"></span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5c3.6 4.6 6.5 8.2 6.5 12a6.5 6.5 0 0 1-13 0c0-3.8 2.9-7.4 6.5-12z"/></svg>
        <span class="water-num">${N.fmtLiters(ml)}</span>
        <span class="water-of">of ${N.fmtLiters(goalMl)}</span>
      </span>
      <span class="water-name">Water</span>
    </button>`;
}

function renderToday() {
  const s = state.settings;
  const t = N.dayTotals(state.entries, ui.date, state.foods);
  const fiberMet = t.fiber >= s.fiberGoal && s.fiberGoal > 0;
  const calMet = t.kcal >= s.calorieGoal && s.calorieGoal > 0;
  const gotos = gotoList().slice(0, 12);
  const recents = recentFoods();
  const groups = N.SLOTS.map((slot) => {
    const list = entriesOn(ui.date, slot);
    if (!list.length) return '';
    const sum = list.map(totals).reduce((a, x) => ({ fiber: a.fiber + x.fiber, kcal: a.kcal + x.kcal }), { fiber: 0, kcal: 0 });
    return `
      <section class="group">
        <div class="group-head">
          <h2>${N.SLOT_LABEL[slot]}</h2>
          <span class="group-sum">${g(t.protein[slot])}g protein, ${g(sum.fiber)}g fiber, ${cal(sum.kcal)} cal</span>
          <button type="button" class="link" data-act="saveMeal" data-meal="${slot}">Save as go-to</button>
        </div>
        <ul class="rows">${list.map((e) => {
          const et = totals(e);
          const bits = [];
          if (e.portion === 0.5) bits.push('half portion');
          if (e.portion === 2) bits.push('double portion');
          if (e.items.length === 1 && e.items[0].qty !== 1) bits.push(N.fmtAmount(e.items[0]));
          if (e.items.some((i) => i.skip)) bits.push('adjusted');
          if (s.track.times && e.time) bits.push(e.time);
          if (s.track.notes && e.note) bits.push(e.note);
          return `<li><button type="button" class="row" data-act="entry" data-id="${e.id}">
            <span class="row-main"><span class="row-name">${esc(e.name)}</span>${estTag(e.items)}${grainTag(et)}</span>
            ${bits.length ? `<span class="row-sub">${esc(bits.join(', '))}</span>` : ''}
            <span class="row-nums">${rowNums(et)}</span>
          </button></li>`;
        }).join('')}</ul>
      </section>`;
  }).join('');

  $('#view').innerHTML = `
    ${headHtml()}
    <div class="meals${s.track.water ? ' with-water' : ''}">
      <section class="plates" aria-label="Protein per meal">
        ${N.MEALS.map((m) => plateHtml(m, t.protein[m], s.proteinGoal)).join('')}
      </section>
      ${grainBadgeHtml(t.grains, s.grainGoal)}
      ${s.track.water ? waterButtonHtml(N.waterMl(dayRec(ui.date)), s.waterGoal) : ''}
    </div>
    <section class="fiber${fiberMet ? ' met' : ''}" aria-label="Fiber for the day">
      <div class="fiber-line"><span class="fiber-name">Fiber</span><span class="fiber-num"><b>${g(t.fiber)}</b> of ${g(s.fiberGoal)}g</span></div>
      <div class="bar"><span style="width:${(N.progress(t.fiber, s.fiberGoal) * 100).toFixed(1)}%"></span></div>
    </section>
    <section class="fiber${calMet ? ' met' : ''}" aria-label="Calories for the day">
      <div class="fiber-line"><span class="fiber-name">Calories</span><span class="fiber-num"><b>${cal(t.kcal)}</b> of ${cal(s.calorieGoal)}</span></div>
      <div class="bar"><span style="width:${(N.progress(t.kcal, s.calorieGoal) * 100).toFixed(1)}%"></span></div>
    </section>

    <section class="add">
      <div class="seg" role="group" aria-label="Log to">
        ${N.SLOTS.map((m) => `<button type="button" data-act="meal" data-meal="${m}" aria-pressed="${ui.meal === m}">${N.SLOT_LABEL[m]}</button>`).join('')}
      </div>
      <form class="add-form" data-form="add">
        <input name="q" type="text" placeholder="What did you eat?" aria-label="What did you eat?" autocomplete="off" autocapitalize="none" enterkeyhint="go" ${ui.busy ? 'disabled' : ''}>
        <button type="submit" class="btn primary" ${ui.busy ? 'disabled' : ''}>Add</button>
      </form>
      ${ui.busy ? `<p class="busy">Looking up "${esc(ui.busy)}"…</p>` : ''}
      ${gotos.length ? `<h3>Go-tos</h3><div class="chips">${gotos.map((x) =>
        `<button type="button" class="chip goto" data-act="logGoto" data-id="${x.id}">${esc(x.name)}</button>`).join('')}</div>` : ''}
      ${recents.length ? `<h3>Recent</h3><div class="chips">${recents.map((it, i) =>
        `<button type="button" class="chip" data-act="logRecent" data-i="${i}">${it.qty !== 1 ? esc(N.fmtQty(it.qty)) + ' ' : ''}${esc(it.name)}</button>`).join('')}</div>` : ''}
    </section>

    ${groups || `<p class="empty">Nothing logged ${ui.date === today() ? 'yet today' : 'on this day'}. Type what you ate, or tap a go-to.</p>`}`;
}

function renderGotos() {
  const list = gotoList();
  $('#view').innerHTML = `
    <header class="top plain"><div class="top-title"><h1>Go-tos</h1><p>Meals you eat on rotation. Tap one on Today to log it.</p></div></header>
    <button type="button" class="btn primary wide" data-act="newGoto">New go-to</button>
    ${list.length ? `<ul class="rows spaced">${list.map((x) => {
      const t = totals({ items: x.items });
      return `<li><button type="button" class="row" data-act="goto" data-id="${x.id}">
        <span class="row-main"><span class="row-name">${esc(x.name)}</span>${estTag(x.items)}${grainTag(t)}</span>
        <span class="row-sub">${esc(x.items.map((i) => i.name).join(', ') || 'No ingredients yet')}</span>
        <span class="row-nums">${rowNums(t)}</span>
      </button></li>`;
    }).join('')}</ul>` : '<p class="empty">No go-tos yet. Make one here, or tap "Save as go-to" on a meal you have logged.</p>'}`;
}

function dayRec(date) { return state.days[date] || {}; }
function setDay(patch) { put('days', ui.date, { ...dayRec(ui.date), ...patch }); render(); }

function renderHealth() {
  const tr = state.settings.track;
  const d = dayRec(ui.date);
  const lastWeight = Object.entries(state.days).filter(([k, v]) => v.weight && k < ui.date).sort((a, b) => b[0].localeCompare(a[0]))[0];
  const effects = String(d.effects || '').split(',').map((x) => x.trim()).filter(Boolean);
  const other = effects.filter((x) => !EFFECTS.includes(x)).join(', ');
  $('#view').innerHTML = `
    ${headHtml()}
    ${tr.water ? `<section class="card">
      <h2>Water</h2>
      <p class="water-total"><b>${N.fmtLiters(N.waterMl(d))}</b> of ${N.fmtLiters(state.settings.waterGoal * 1000)} L</p>
      <div class="chips center">
        <button type="button" class="chip goto" data-act="water" data-ml="500">+ 500 mL</button>
        <button type="button" class="chip goto" data-act="water" data-ml="1000">+ 1 L</button>
      </div>
      <div class="btn-row center">
        <button type="button" class="link" data-act="water" data-ml="-250" ${N.waterMl(d) ? '' : 'disabled'}>Take off 250 mL</button>
      </div>
    </section>` : ''}
    ${tr.weight ? `<section class="card">
      <h2>Weight</h2>
      <label class="field inline"><input type="number" inputmode="decimal" step="0.1" min="0" data-day="weight" value="${d.weight || ''}" placeholder="0.0" aria-label="Weight in pounds"><span>lb</span></label>
      <p class="hint">${lastWeight ? `Last recorded ${g(lastWeight[1].weight)} lb on ${esc(shortDate(lastWeight[0]))}.` : 'Record it on the day you weigh in.'}</p>
    </section>` : ''}
    ${tr.dose ? `<section class="card">
      <h2>Medication</h2>
      <button type="button" class="toggle" data-act="dose" aria-pressed="${!!d.dose}">${d.dose ? 'Dose taken this day' : 'Mark as dose day'}</button>
      ${d.dose ? `<label class="field"><span>Dose</span><input type="text" data-day="doseNote" value="${esc(d.doseNote || '')}" placeholder="e.g. 0.5 mg"></label>` : ''}
    </section>` : ''}
    ${tr.effects ? `<section class="card">
      <h2>Side effects</h2>
      <div class="chips">${EFFECTS.map((x) => `<button type="button" class="chip pick" data-act="effect" data-x="${x}" aria-pressed="${effects.includes(x)}">${x}</button>`).join('')}</div>
      <label class="field"><span>Anything else</span><input type="text" data-day="effectsOther" value="${esc(other)}" placeholder="In your own words"></label>
    </section>` : ''}
    <p class="hint center">Meal times and portion notes appear on each food when you tap it.</p>`;
}

function syncBoxHtml() {
  const last = Number(ls.get(LS.lastSync));
  const when = last ? new Date(last).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const msg = {
    off: 'Drive sync is not configured.',
    auth: 'Your data is saved on this device only. Connect Google Drive to back it up and share it between devices.',
    expired: 'Google sign-in has lapsed. Changes are saved on this device and will sync after you reconnect.',
    offline: 'Offline. Changes are saved on this device and will sync later.',
    syncing: 'Syncing with Google Drive…',
    ok: `Synced with Google Drive${when ? ' at ' + when : ''}.`,
    error: 'Google Drive sync did not work this time. It will try again on the next change.'
  }[ui.sync] || '';
  const connected = !!ls.get(LS.connected);
  const kept = !!ls.get(LS.keep);
  const canKeep = connected && !kept && ui.sync !== 'expired' && ls.get(LS.keepOk) === '1';
  return `<p class="hint">${esc(msg)}${authError ? ' Google said: ' + esc(authError) : ''}</p>
    ${kept ? '<p class="hint">This device stays connected until you disconnect it.</p>' : ''}
    ${canKeep ? `<p class="hint">This device still signs in again every hour. Reconnect once and it will stay connected.</p>
    <div class="btn-row"><button type="button" class="btn primary" data-act="connect">Stay connected</button></div>` : ''}
    <div class="btn-row">
      ${!connected || ui.sync === 'expired' ? `<button type="button" class="btn primary" data-act="connect">${connected ? 'Reconnect Drive' : 'Connect Drive'}</button>` : `<button type="button" class="btn" data-act="syncNow">Sync now</button>`}
      ${connected ? '<button type="button" class="btn quiet" data-act="disconnect">Disconnect</button>' : ''}
    </div>`;
}

function renderSettings() {
  const s = state.settings;
  $('#view').innerHTML = `
    <header class="top plain"><div class="top-title"><h1>Settings</h1></div></header>
    <section class="card">
      <h2>Goals</h2>
      <label class="field inline"><span class="grow">Protein per meal</span><input type="number" inputmode="decimal" min="1" max="300" data-set="proteinGoal" value="${g(s.proteinGoal)}"><span class="unit">g</span></label>
      <label class="field inline"><span class="grow">Fiber per day</span><input type="number" inputmode="decimal" min="1" max="200" data-set="fiberGoal" value="${g(s.fiberGoal)}"><span class="unit">g</span></label>
      <label class="field inline"><span class="grow">Calories per day</span><input type="number" inputmode="numeric" min="1" max="10000" data-set="calorieGoal" value="${g(s.calorieGoal)}"><span class="unit">cal</span></label>
      <label class="field inline"><span class="grow">Whole grains per day</span><input type="number" inputmode="decimal" min="0.5" max="20" step="0.5" data-set="grainGoal" value="${g(s.grainGoal)}"><span class="unit"></span></label>
      ${s.track.water ? `<label class="field inline"><span class="grow">Water per day</span><input type="number" inputmode="decimal" min="0.5" max="10" step="0.5" data-set="waterGoal" value="${g(s.waterGoal)}"><span class="unit">L</span></label>` : ''}
      <p class="hint goal-hint">Whole grains are counted in servings. One serving is about a slice of whole wheat bread, or half a cup of cooked oatmeal or brown rice.</p>
    </section>
    <section class="card">
      <h2>Appearance</h2>
      <div class="seg" role="group" aria-label="Appearance">
        ${[['auto', 'Match phone'], ['light', 'Light'], ['dark', 'Dark']].map(([k, l]) => `<button type="button" data-act="theme" data-k="${k}" aria-pressed="${s.theme === k}">${l}</button>`).join('')}
      </div>
    </section>
    <section class="card">
      <h2>Also track</h2>
      <p class="hint">Off by default. Anything you turn on lives on its own Health tab, never on the main screen.</p>
      ${TRACKING.map((x) => `<label class="switch"><span><b>${x.label}</b><small>${x.hint}</small></span><input type="checkbox" data-track="${x.k}" ${s.track[x.k] ? 'checked' : ''}></label>`).join('')}
    </section>
    <section class="card">
      <h2>Export for appointments</h2>
      <div class="two">
        <label class="field"><span>From</span><input type="date" data-exp="exportFrom" value="${ui.exportFrom}"></label>
        <label class="field"><span>To</span><input type="date" data-exp="exportTo" value="${ui.exportTo}"></label>
      </div>
      <div class="btn-col">
        <button type="button" class="btn primary" data-act="copyForClaude">Send to Claude</button>
        <p class="hint">Copies these dates as CSV text, ready to paste into a Claude chat.</p>
        <button type="button" class="btn" data-act="print">Print summary</button>
        <button type="button" class="btn" data-act="csvDaily">Daily summary (CSV)</button>
        <button type="button" class="btn" data-act="csvFood">Full food log (CSV)</button>
      </div>
    </section>
    <section class="card">
      <h2>Food lookup</h2>
      <p class="hint">Foods are looked up in Open Food Facts and USDA FoodData Central, then estimated by Claude if neither has them. Only the food text is sent.</p>
      <label class="field"><span>Passphrase</span><input type="password" data-set="lookupKey" value="${esc(lookupKey())}" autocomplete="off" placeholder="From your setup notes"></label>
      <div class="btn-row"><button type="button" class="btn" data-act="checkLookup">Check connection</button><span class="hint" id="lookupStatus">${esc(ui.lookup)}</span></div>
    </section>
    <section class="card">
      <h2>Backup and sync</h2>
      <div id="syncBox">${syncBoxHtml()}</div>
    </section>
    <p class="hint center">Everything you log stays on your devices and in your own Google Drive.</p>`;
}

function render() {
  const tr = state.settings.track;
  const healthOn = HEALTH_KEYS.some((k) => tr[k]);
  if (ui.tab === 'health' && !healthOn) ui.tab = 'today';
  for (const b of document.querySelectorAll('.tabs button')) {
    if (b.dataset.tab === 'health') b.hidden = !healthOn;
    if (b.dataset.tab === ui.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  ({ today: renderToday, gotos: renderGotos, health: renderHealth, settings: renderSettings })[ui.tab]();
}

// ------------------------------------------------------------------ sheets
// One bottom sheet edits either a logged entry or a saved go-to; both are a named list of items.
function sheetRec() {
  if (!ui.sheet) return null;
  const rec = state[ui.sheet.kind === 'entry' ? 'entries' : 'gotos'][ui.sheet.id];
  return rec && !rec.deleted ? rec : null;
}
function saveSheetRec(rec) {
  put(ui.sheet.kind === 'entry' ? 'entries' : 'gotos', rec.id, rec);
  renderSheet();
  render();
}
function openSheet(kind, id) {
  ui.sheet = { kind, id, swap: -1, busy: false };
  renderSheet();
  const d = $('#sheet');
  if (!d.open) d.showModal();
}
function closeSheet() {
  const d = $('#sheet');
  if (d.open) d.close();
  ui.sheet = null;
}

const SOURCE_LABEL = { off: 'Open Food Facts', usda: 'USDA', claude: 'Claude estimate', manual: 'Entered by hand', none: 'No numbers found' };
function stepFor(unit) { return /^(g|gram|ml)$/.test(unit) ? 10 : /^(oz|ounce)$/.test(unit) ? 1 : 0.5; }

function itemHtml(it, i, rec) {
  const isEntry = ui.sheet.kind === 'entry';
  const t = N.itemTotals({ ...it, skip: false }, 1, state.foods);
  const src = it.edited ? 'Corrected by you' : (SOURCE_LABEL[it.source] || '');
  if (ui.sheet.swap === i) {
    return `<li class="item"><form class="add-form" data-form="swap" data-i="${i}">
      <input name="q" type="text" placeholder="Swap ${esc(it.name)} for…" aria-label="Swap for" autocomplete="off" autocapitalize="none" ${ui.sheet.busy ? 'disabled' : ''}>
      <button type="submit" class="btn primary" ${ui.sheet.busy ? 'disabled' : ''}>${ui.sheet.busy ? 'Looking…' : 'Swap'}</button>
    </form><button type="button" class="link" data-act="swapCancel">Keep ${esc(it.name)}</button></li>`;
  }
  return `<li class="item${it.skip ? ' skipped' : ''}">
    <div class="item-head">
      <span class="item-name">${esc(it.name)}${it.estimate ? ' <span class="tag">estimate</span>' : ''}</span>
      <span class="item-src">${esc(it.skip ? 'Left out this time' : src)}</span>
    </div>
    ${it.skip ? '' : `<div class="item-grid">
      <div class="stepper">
        <button type="button" data-act="qty" data-i="${i}" data-d="-1" aria-label="Less">&minus;</button>
        <span>${esc(N.fmtAmount(it))}</span>
        <button type="button" data-act="qty" data-i="${i}" data-d="1" aria-label="More">+</button>
      </div>
      <label class="num"><span>Protein</span><input type="number" inputmode="decimal" min="0" step="0.1" data-item="${i}" data-f="protein" value="${g(t.protein)}"><i>g</i></label>
      <label class="num"><span>Fiber</span><input type="number" inputmode="decimal" min="0" step="0.1" data-item="${i}" data-f="fiber" value="${g(t.fiber)}"><i>g</i></label>
    </div>
    <div class="item-grid pair">
      <label class="num cal"><span>Calories</span><input type="number" inputmode="numeric" min="0" step="1" data-item="${i}" data-f="kcal" value="${Math.round(t.kcal)}"><i>cal</i></label>
      <label class="num plain"><span>Whole grain servings</span><input type="number" inputmode="decimal" min="0" step="0.25" data-item="${i}" data-f="grains" value="${Math.round(t.grains * 100) / 100}"></label>
    </div>`}
    <div class="item-acts">
      ${isEntry && (rec.items.length > 1 || it.skip) ? `<button type="button" class="link" data-act="skip" data-i="${i}">${it.skip ? 'Put back' : 'Leave out'}</button>` : ''}
      ${it.skip ? '' : `<button type="button" class="link" data-act="swap" data-i="${i}">Swap</button>`}
      ${!isEntry ? `<button type="button" class="link" data-act="dropItem" data-i="${i}">Remove</button>` : ''}
    </div>
  </li>`;
}

function renderSheet() {
  const rec = sheetRec();
  const d = $('#sheet');
  if (!rec) { if (d.open) d.close(); return; }
  const isEntry = ui.sheet.kind === 'entry';
  const t = totals(isEntry ? rec : { items: rec.items });
  const tr = state.settings.track;
  const keepScroll = d.scrollTop;
  d.innerHTML = `
    <div class="sheet-head">
      ${isEntry ? `<h2 id="sheetTitle">${esc(rec.name)}</h2>`
        : `<label class="field grow"><span>Name</span><input type="text" data-rec="name" value="${esc(rec.name)}" aria-label="Go-to name"></label>`}
      <button type="button" class="btn primary" data-act="close">Done</button>
    </div>
    <div class="sheet-totals"><span><b>${g(t.protein)}g</b> protein</span><span><b>${g(t.fiber)}g</b> fiber</span><span><b>${cal(t.kcal)}</b> cal</span></div>

    ${isEntry ? `
      <h3>Portion</h3>
      <div class="seg" role="group" aria-label="Portion">
        ${[[0.5, 'Half'], [1, 'Full'], [2, 'Double']].map(([v, l]) => `<button type="button" data-act="portion" data-v="${v}" aria-pressed="${(rec.portion == null ? 1 : rec.portion) === v}">${l}</button>`).join('')}
      </div>
      <h3>Meal</h3>
      <div class="seg" role="group" aria-label="Meal">
        ${N.SLOTS.map((m) => `<button type="button" data-act="moveMeal" data-meal="${m}" aria-pressed="${rec.meal === m}">${N.SLOT_LABEL[m]}</button>`).join('')}
      </div>` : ''}

    <h3>${isEntry ? (rec.items.length > 1 ? 'Ingredients, just for this time' : 'Amount and numbers') : 'Ingredients'}</h3>
    <ul class="items">${rec.items.map((it, i) => itemHtml(it, i, rec)).join('') || '<li class="hint">Nothing here yet.</li>'}</ul>
    ${!isEntry ? `<form class="add-form" data-form="ingredient">
      <input name="q" type="text" placeholder="Add an ingredient, e.g. 1 cup spinach" aria-label="Add an ingredient" autocomplete="off" autocapitalize="none" ${ui.sheet.busy ? 'disabled' : ''}>
      <button type="submit" class="btn primary" ${ui.sheet.busy ? 'disabled' : ''}>${ui.sheet.busy ? 'Looking…' : 'Add'}</button>
    </form>` : ''}

    ${isEntry && tr.times ? `<label class="field inline"><span class="grow">Time eaten</span><input type="time" data-rec="time" value="${esc(rec.time || '')}"></label>` : ''}
    ${isEntry && tr.notes ? `<label class="field"><span>Portion note</span><input type="text" data-rec="note" value="${esc(rec.note || '')}" placeholder="e.g. ate about two thirds"></label>` : ''}

    <div class="btn-row sheet-foot">
      ${isEntry ? '<button type="button" class="btn" data-act="entryToGoto">Save as go-to</button>' : ''}
      <button type="button" class="btn quiet" data-act="delete">${isEntry ? 'Delete' : 'Delete go-to'}</button>
    </div>`;
  d.scrollTop = keepScroll;
}

async function sheetLookup(text, apply) {
  text = text.trim();
  if (!text || !ui.sheet || ui.sheet.busy) return;
  const ctx = ui.sheet;
  ctx.busy = true;
  renderSheet();
  let items;
  try { items = await lookupText(text); }
  catch (e) {
    items = [{ name: text, unit: 'serving', qty: 1, p1: 0, f1: 0, k1: 0, w1: 0, source: 'manual', estimate: false }];
    toast(e.message + ' Enter the numbers yourself for now.');
  }
  ctx.busy = false;
  if (ui.sheet !== ctx) return;
  const rec = sheetRec();
  if (!rec) return;
  const next = clone(rec);
  apply(next, items);
  ctx.swap = -1;
  saveSheetRec(next);
}

// ------------------------------------------------------------------ export
function share(name, text, type) {
  const file = new File([text], name, { type });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: name }).catch(() => {});
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function rangeOk() {
  if (ui.exportFrom && ui.exportTo && ui.exportFrom > ui.exportTo) { toast('The "From" date is after the "To" date.'); return false; }
  return true;
}
function printSummary() {
  const s = state.settings;
  const daily = N.dailyRows(state, ui.exportFrom, ui.exportTo);
  const food = N.foodRows(state, ui.exportFrom, ui.exportTo);
  const tr = s.track;
  const keep = [0, 1, 2, 3, 5, 6, 7].concat(tr.water ? [8] : [], tr.weight ? [9] : [], tr.dose ? [10] : [], tr.effects ? [11] : []);
  const table = (rows, cols) => `<table><thead><tr>${cols.map((c) => `<th>${esc(rows[0][c])}</th>`).join('')}</tr></thead>
    <tbody>${rows.slice(1).map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  const days = daily.length - 1;
  const avg = (c) => (days ? g(daily.slice(1).reduce((a, r) => a + Number(r[c] || 0), 0) / days) : '0');
  $('#printArea').innerHTML = `
    <h1>Meal summary</h1>
    <p>${esc(dateSub(ui.exportFrom))} to ${esc(dateSub(ui.exportTo))}, ${days} day${days === 1 ? '' : 's'} with entries.</p>
    <p>Goals: ${g(s.proteinGoal)} g protein per meal, ${g(s.fiberGoal)} g fiber per day, ${cal(s.calorieGoal)} calories per day,
       ${g(s.grainGoal)} servings of whole grains per day.
       Averages on logged days: breakfast ${avg(1)} g, lunch ${avg(2)} g, supper ${avg(3)} g protein; fiber ${avg(5)} g;
       ${cal(avg(6))} calories; ${avg(7)} servings of whole grains.</p>
    <h2>Each day</h2>${days ? table(daily, keep) : '<p>No entries in this range.</p>'}
    ${food.length > 1 ? `<h2>Food log</h2>${table(food, [0, 1].concat(tr.times ? [2] : [], [4, 5, 6, 7, 8, 11], tr.notes ? [12] : []))}` : ''}
    <p class="fine">Entries marked "yes" under Estimate are estimates rather than database values.</p>`;
  window.print();
}

// ------------------------------------------------------------------- toast
let toastTimer = 0;
function toast(msg, action) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action.label)}</button>` : ''}`;
  if (action) $('button', el).onclick = () => { el.hidden = true; action.fn(); };
  // A modal sheet sits in the browser's top layer, so the toast has to live inside it to be seen.
  const sheet = $('#sheet');
  (sheet.open ? sheet : document.body).appendChild(el);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 7000 : 4500);
}

// ------------------------------------------------------------------ events
const actions = {
  day(b) {
    const next = N.addDays(ui.date, Number(b.dataset.d));
    if (next <= today()) { ui.date = next; render(); }
  },
  meal(b) { ui.meal = b.dataset.meal; render(); },
  logGoto(b) {
    const x = state.gotos[b.dataset.id];
    if (x && x.items.length) logEntry(x.name, x.items, { gotoId: x.id });
    else if (x) openSheet('goto', x.id);
  },
  logRecent(b) {
    const it = recentFoods()[Number(b.dataset.i)];
    if (it) logEntry(it.name, [{ ...it, skip: false }]);
  },
  entry(b) { openSheet('entry', b.dataset.id); },
  goto(b) { openSheet('goto', b.dataset.id); },
  newGoto() {
    const id = uid();
    put('gotos', id, { id, name: 'New go-to', items: [] });
    render();
    openSheet('goto', id);
    const input = $('#sheet [data-rec="name"]');
    if (input) { input.focus(); input.select(); }
  },
  saveMeal(b) {
    const slot = b.dataset.meal;
    saveAsGoto(entriesOn(ui.date, slot), `${N.SLOT_LABEL[slot]}, ${shortDate(ui.date)}`);
  },
  close() { closeSheet(); },
  portion(b) { saveSheetRec({ ...sheetRec(), portion: Number(b.dataset.v) }); },
  moveMeal(b) { saveSheetRec({ ...sheetRec(), meal: b.dataset.meal }); },
  qty(b) {
    const rec = clone(sheetRec());
    const it = rec.items[Number(b.dataset.i)];
    const step = stepFor(it.unit);
    it.qty = Math.max(step, Math.round((it.qty + step * Number(b.dataset.d)) * 100) / 100);
    saveSheetRec(rec);
  },
  skip(b) {
    const rec = clone(sheetRec());
    const it = rec.items[Number(b.dataset.i)];
    it.skip = !it.skip;
    saveSheetRec(rec);
  },
  swap(b) { ui.sheet.swap = Number(b.dataset.i); renderSheet(); const i = $('#sheet [data-form="swap"] input'); if (i) i.focus(); },
  swapCancel() { ui.sheet.swap = -1; renderSheet(); },
  dropItem(b) {
    const rec = clone(sheetRec());
    rec.items.splice(Number(b.dataset.i), 1);
    saveSheetRec(rec);
  },
  entryToGoto() { const rec = sheetRec(); closeSheet(); saveAsGoto([rec], rec.name); },
  delete() {
    const kind = ui.sheet.kind;
    remove(kind === 'entry' ? 'entries' : 'gotos', ui.sheet.id, kind === 'entry' ? 'Entry' : 'Go-to');
  },
  water(b) { setDay({ waterMl: Math.max(0, N.waterMl(dayRec(ui.date)) + Number(b.dataset.ml)) }); },
  waterTap() {
    const date = ui.date;
    const before = N.waterMl(dayRec(date));
    setDay({ waterMl: before + WATER_TAP_ML });
    toast(`Water: ${N.fmtLiters(before + WATER_TAP_ML)} L`, {
      label: 'Undo', fn: () => { put('days', date, { ...dayRec(date), waterMl: before }); render(); }
    });
  },
  dose() { setDay({ dose: !dayRec(ui.date).dose }); },
  effect(b) {
    const cur = String(dayRec(ui.date).effects || '').split(',').map((x) => x.trim()).filter(Boolean);
    const x = b.dataset.x;
    setDay({ effects: (cur.includes(x) ? cur.filter((y) => y !== x) : cur.concat(x)).join(', ') });
  },
  theme(b) { setSettings({ theme: b.dataset.k }); render(); },
  connect() { startAuth(false); },
  disconnect() { disconnect(); },
  syncNow() { sync(); },
  async checkLookup() {
    const set = (m) => { ui.lookup = m; const el = $('#lookupStatus'); if (el) el.textContent = m; };
    set('Checking…');
    try {
      const r = await api('/health');
      set(r.claude && r.usda ? 'Connected.' : `Connected, but the ${!r.claude ? 'Claude' : 'USDA'} key is missing on the server.`);
    } catch (e) { set(e.message); }
  },
  async copyForClaude() {
    if (!rangeOk()) return;
    const text = N.exportText(state, ui.exportFrom, ui.exportTo);
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      // Older browsers: copy through a hidden text box instead.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) { toast('Copying is blocked in this browser. Use a CSV button instead.'); return; }
    }
    toast('Copied. Paste it into a Claude chat.', { label: 'Open Claude', fn: () => window.open('https://claude.ai/new', '_blank', 'noopener') });
  },
  print() { if (rangeOk()) printSummary(); },
  csvDaily() { if (rangeOk()) share(`meal-summary-${ui.exportFrom}-to-${ui.exportTo}.csv`, N.toCsv(N.dailyRows(state, ui.exportFrom, ui.exportTo)), 'text/csv'); },
  csvFood() { if (rangeOk()) share(`food-log-${ui.exportFrom}-to-${ui.exportTo}.csv`, N.toCsv(N.foodRows(state, ui.exportFrom, ui.exportTo)), 'text/csv'); }
};

document.addEventListener('click', (ev) => {
  const tab = ev.target.closest('.tabs button');
  if (tab) { ui.tab = tab.dataset.tab; render(); window.scrollTo(0, 0); return; }
  const b = ev.target.closest('[data-act]');
  if (b && actions[b.dataset.act] && !b.disabled) actions[b.dataset.act](b);
});

document.addEventListener('submit', (ev) => {
  const form = ev.target.closest('[data-form]');
  if (!form) return;
  ev.preventDefault();
  const text = form.elements.q.value;
  if (form.dataset.form === 'add') addFromText(text);
  if (form.dataset.form === 'ingredient') sheetLookup(text, (rec, items) => { rec.items.push(...items); });
  if (form.dataset.form === 'swap') {
    const i = Number(form.dataset.i);
    sheetLookup(text, (rec, items) => { rec.items.splice(i, 1, ...items); });
  }
});

document.addEventListener('change', (ev) => {
  const el = ev.target;
  const d = el.dataset;
  if (d.set) {
    if (d.set === 'lookupKey') { ls.set(LS.key, el.value.trim()); setSettings({ lookupKey: el.value.trim() }); return; }
    const v = Number(el.value);
    if (v > 0) setSettings({ [d.set]: v }); else el.value = g(state.settings[d.set]);
    return;
  }
  if (d.track) {
    setSettings({ track: { ...state.settings.track, [d.track]: el.checked } });
    render();
    return;
  }
  if (d.exp) { ui[d.exp] = el.value; return; }
  if (d.day) {
    if (d.day === 'weight') setDay({ weight: Number(el.value) > 0 ? Number(el.value) : 0 });
    else if (d.day === 'doseNote') setDay({ doseNote: el.value.trim() });
    else if (d.day === 'effectsOther') {
      const cur = String(dayRec(ui.date).effects || '').split(',').map((x) => x.trim()).filter((x) => EFFECTS.includes(x));
      setDay({ effects: cur.concat(el.value.split(',').map((x) => x.trim()).filter(Boolean)).join(', ') });
    }
    return;
  }
  if (d.rec && sheetRec()) {
    const rec = { ...sheetRec(), [d.rec]: el.value.trim() || (d.rec === 'name' ? 'Go-to' : '') };
    put(ui.sheet.kind === 'entry' ? 'entries' : 'gotos', rec.id, rec);
    render();
    return;
  }
  if (d.item != null && sheetRec()) {
    const rec = clone(sheetRec());
    const i = Number(d.item);
    rec.items[i] = N.setItemTotal(rec.items[i], d.f, Number(el.value));
    // Remember the correction, so this food comes back right next time.
    const it = rec.items[i];
    const food = it.key && state.foods[it.key];
    const k = N.ITEM_FIELD[d.f];
    if (food && !food.deleted && k) {
      put('foods', it.key, { ...food, [k]: it[k], estimate: k === 'p1' || k === 'f1' ? false : food.estimate, edited: true });
    }
    saveSheetRec(rec);
  }
});

$('#sheet').addEventListener('close', () => { ui.sheet = null; document.body.appendChild($('#toast')); });
$('#sheet').addEventListener('click', (ev) => { if (ev.target === ev.currentTarget) closeSheet(); });   // tap outside
window.addEventListener('online', () => scheduleSync(500));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // Coming back the next morning should show the new day, not yesterday.
  if (ui.lastSeen && ui.lastSeen !== today() && ui.date === ui.lastSeen) {
    ui.date = today();
    ui.meal = N.mealForHour(new Date().getHours());
    render();
  }
  ui.lastSeen = today();
  scheduleSync(800);
  fillGrains();
});

// -------------------------------------------------------------------- boot
(async function boot() {
  const hashed = consumeHash();
  await loadLocal();
  await consumeCode();
  if (hashed === 'key') { setSettings({ lookupKey: ls.get(LS.key) }); ui.tab = 'settings'; }
  ui.lastSeen = today();
  applyTheme();
  render();
  if (hashed === 'key') toast('Lookup passphrase saved on this device.');
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  // Renew a lapsed Google sign-in quietly, but only at launch so it never interrupts logging.
  const lastTry = Number(ls.get(LS.silentTry)) || 0;
  if (clientId() && ls.get(LS.connected) && !ls.get(LS.keep) && !token() && navigator.onLine && Date.now() - lastTry > 10 * 60 * 1000) { startAuth(true); return; }
  await sync();     // first, so whole-grain numbers another device already fetched are not fetched again
  // A device connected the hourly way: find out whether it could stay connected, for the note in Settings.
  if (ls.get(LS.connected) && !ls.get(LS.keep) && navigator.onLine) keepAvailable().then(() => setSync(ui.sync));
  fillGrains();
})();
