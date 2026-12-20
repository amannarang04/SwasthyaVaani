'use strict';

const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: run without persistence */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

// el('p', {class: 'x'}, 'text', child) — never innerHTML, so spoken names can't inject markup
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : String(c));
  return n;
}

// ---------- Languages ----------
// [code, native name, English name, Web Speech locale]
const LANGS = [
  ['en', 'English', 'English', 'en-IN'], ['hi', 'हिन्दी', 'Hindi', 'hi-IN'], ['bn', 'বাংলা', 'Bengali', 'bn-IN'],
  ['mr', 'मराठी', 'Marathi', 'mr-IN'], ['gu', 'ગુજરાતી', 'Gujarati', 'gu-IN'], ['pa', 'ਪੰਜਾਬੀ', 'Punjabi', 'pa-IN'],
  ['ta', 'தமிழ்', 'Tamil', 'ta-IN'], ['te', 'తెలుగు', 'Telugu', 'te-IN'], ['kn', 'ಕನ್ನಡ', 'Kannada', 'kn-IN'],
  ['ml', 'മലയാളം', 'Malayalam', 'ml-IN'],
];
const langOf = (code) => LANGS.find((l) => l[0] === code) || LANGS[0];
let EN = {};
let T = {};
const has = (k) => k in T || k in EN;
function t(k, vars) {
  let s = T[k] ?? EN[k] ?? k;
  if (vars && typeof s === 'string') s = s.replace(/\{(\w+)\}/g, (m, n) => (n in vars ? vars[n] : m));
  return s;
}

const S = {
  token: store.get('token', null),
  worker: store.get('worker', null),
  schemas: store.get('schemas', null),
  lang: store.get('lang', 'en'),
  speech: store.get('speech', null),
  caps: store.get('caps', { llm: false, stt: false, tts: false }), // what the server offers; cached for offline starts
  sttDown: 0,
  edited: new Set(), // fields she changed by hand: an AI check never overwrites them
  heard: {}, // fields as speech filled them; her corrections to names teach the server
  ask: null, // the field the app last asked for out loud
  audioId: null, // offline recording this visit came from
  vt: 'anc',
  regVt: 'anc',
  review: null,
  view: 'login',
};

async function loadLang(code) {
  const get = async (c) => { const r = await fetch(`/i18n/${c}.json`); if (!r.ok) throw new Error(r.status); return r.json(); };
  if (!EN['rec.fill']) EN = await get('en');
  try { T = code === 'en' ? EN : await get(code); } catch { T = EN; code = 'en'; }
  S.lang = code;
  store.set('lang', code);
  document.documentElement.lang = code;
  applyI18n();
}

function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = t(n.dataset.i18n); });
  document.querySelectorAll('[data-i18n-ph]').forEach((n) => { n.placeholder = t(n.dataset.i18nPh); });
  document.querySelectorAll('[data-i18n-aria]').forEach((n) => n.setAttribute('aria-label', t(n.dataset.i18nAria)));
  $('#lang-name').textContent = langOf(S.lang)[1];
  const tiles = (onPick) => LANGS.map(([code, native, english]) => el('button', {
    type: 'button', class: 'lang-tile', lang: code, 'aria-pressed': String(code === S.lang), onclick: () => onPick(code),
  }, el('span', { class: 'native' }, native), code === 'en' ? null : el('small', { lang: 'en' }, english)));
  $('#login-langs').replaceChildren(...tiles(setLang));
  $('#lang-grid').replaceChildren(...tiles((c) => { $('#lang-dialog').close(); setLang(c); }));
  renderLangSelect();
  updateSync();
}

const SAFE = new URLSearchParams(location.search).has('safe'); // fallback demo: browser speech, rules only, no voice reply
// Server speech when it is set up; after a failure, the browser's recogniser for 2 minutes
const useServer = () => !SAFE && S.caps.stt && !!window.MediaRecorder && !!navigator.mediaDevices?.getUserMedia
  && Date.now() - S.sttDown > 120000;
const speechLang = () => (S.speech && S.speech !== 'auto' ? S.speech : langOf(S.lang)[3]);
const pickedLang = () => (useServer() ? S.speech || 'auto' : speechLang());
function renderLangSelect() {
  const cur = pickedLang();
  $('#lang').replaceChildren(...(useServer() ? [el('option', { value: 'auto', selected: cur === 'auto' }, t('rec.lang_auto'))] : []),
    ...LANGS.map(([, native, english, speech]) => el('option', { value: speech, selected: speech === cur },
      english === native ? native : `${native} (${english})`)));
}

async function setLang(code) {
  S.speech = null; // speech follows the new UI language; the record screen can still change it
  store.del('speech');
  await loadLang(code);
  rerender();
}
$('#lang-btn').addEventListener('click', () => $('#lang-dialog').showModal());

function rerender() {
  if (S.view === 'home') goHome();
  else if (S.view === 'register') openRegister(S.regVt);
  else if (S.view === 'record') {
    $('#rec-title').textContent = t(`vt.${S.vt}`);
    renderSamples();
    if (!M.want) setMic(false);
    if (S.review) renderReview(collect());
  }
}

// ---------- API + offline queue ----------
async function api(path, opts = {}) {
  const headers = { ...(opts.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}) };
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401 && S.token) { logout(); throw Object.assign(new Error('session expired'), { status: 401 }); }
  if (!res.ok) {
    let msg = res.statusText;
    try { const d = (await res.json()).detail; msg = typeof d === 'string' ? d : 'Invalid data'; } catch { /* keep statusText */ }
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return (res.headers.get('content-type') || '').includes('json') ? res.json() : res;
}
const isNetworkError = (e) => e && e.status === undefined;

// Visits saved with no signal. Each carries its worker, so a shared phone never sends one under someone else's login.
const queue = () => store.get('queue', []);
const myQueue = () => queue().filter((v) => v.worker === S.worker?.id);
function enqueue(v) { store.set('queue', [...queue(), { ...v, worker: S.worker.id }]); updateSync(); }

let flushing = false;
async function flush() {
  if (flushing || !S.token) return;
  flushing = true;
  const tok = S.token; // she may log out mid-sync: never send her visits under the next login
  let sent = 0;
  try {
    for (const v of myQueue()) {
      if (S.token !== tok) break;
      try {
        await api('/api/visits', { method: 'POST', body: JSON.stringify(v) }); // same id twice is stored once
        sent += 1;
      } catch (e) {
        if (isNetworkError(e) || e.status >= 500) break;
        if (e.status !== 409) continue; // keep it for a later retry; 409 = already stored
      }
      store.set('queue', queue().filter((q) => q.id !== v.id));
    }
  } finally { flushing = false; }
  updateSync();
  if (sent) { toast(t('sync.sent', { n: sent })); if (S.view === 'home') goHome(); }
}
setInterval(() => { if (navigator.onLine && myQueue().length) flush(); }, 30000); // a weak signal never fires 'online'

function updateSync() {
  const b = $('#sync');
  const n = myQueue().length;
  b.hidden = !S.token;
  b.className = 'sync' + (!navigator.onLine ? ' offline' : n ? ' pending' : '');
  const text = !navigator.onLine ? (n ? t('sync.offline_n', { n }) : t('sync.offline')) : n ? t('sync.pending', { n }) : t('sync.ok');
  b.title = text;
  b.replaceChildren(el('span', { class: 'dot', 'aria-hidden': 'true' }), el('span', { class: 'txt' }, text));
}
window.addEventListener('online', () => { flush(); drainAudio(); toast(t('sync.back_online')); });
window.addEventListener('offline', updateSync);

// ---------- The same rules on the phone (static/rules.js) ----------
// No signal still gives a filled row, danger signs and her name corrections; the server checks everything again on sync.
async function loadRules() {
  let data = null;
  try { const r = await fetch('/rules.json'); if (r.ok) { data = await r.json(); store.set('rules', data); } } catch { /* offline */ }
  try { Rules.init(data || store.get('rules', null)); S.rulesOk = true; } catch { S.rulesOk = false; }
}

// Ask the server; with no signal, a slow network or a server error, run the same rules here
async function orLocal(call, local) {
  if (S.rulesOk && !navigator.onLine) return local();
  try { return await call(AbortSignal.timeout?.(2500)); }
  catch (e) { if (S.rulesOk && (isNetworkError(e) || e.status >= 500)) return local(); throw e; }
}

// Mirrors /api/extract with fast=true
function localExtract(transcript, expect) {
  let parsed = { fields: {}, unplaced: [] };
  try { parsed = Rules.extract(S.vt, transcript); } catch { /* a sentence the rules can't handle: she fills it by hand */ }
  let raw = Rules.review(S.vt, parsed.fields).fields;
  if (expect && !(expect in raw) && fieldsOf(S.vt).some((f) => f.key === expect && (f.type === 'int' || f.type === 'float'))) {
    const nums = Rules.numbers(transcript);
    if (nums.length === 1) raw = { ...raw, [expect]: nums[0] };
  }
  if (['husband_name', 'mother_name'].includes(expect) && !(expect in raw) && 'name' in raw) { // "रमेश" after "husband's name?"
    const { name, ...rest } = raw;
    raw = { ...rest, [expect]: name };
  }
  const { fields, learned } = applyLearned(raw);
  return { ...Rules.review(S.vt, fields), engine: 'rules', model: null, unplaced: parsed.unplaced, learned, local: true };
}
const quickExtract = (transcript, expect = null) => orLocal(
  (signal) => api('/api/extract', { method: 'POST', body: JSON.stringify({ visit_type: S.vt, transcript, fast: true, expect }), signal }),
  () => localExtract(transcript, expect));
const localFlags = (v) => (S.rulesOk ? Rules.review(v.visit_type, v.fields).flags : []);

// Her dictionary (db.apply_learned / db.learn): exact matches only
const LEARN = ['name', 'husband_name', 'mother_name'];
const normName = (v) => String(v).toLowerCase().split(/\s+/).filter(Boolean).join(' ');
function applyLearned(fields) {
  const dict = store.get('dict', []);
  const out = { ...fields };
  const learned = [];
  for (const f of LEARN) {
    const hit = fields[f] && dict.find((d) => d.field === f && d.heard === normName(fields[f]));
    if (hit) { learned.push({ field: f, heard: fields[f], fixed: hit.fixed }); out[f] = hit.fixed; }
  }
  return { fields: out, learned };
}
function learnHere(heard, final) {
  let dict = store.get('dict', []);
  for (const f of LEARN) {
    if (!heard[f] || !final[f] || normName(heard[f]) === normName(final[f])) continue;
    const h = normName(heard[f]).slice(0, 80);
    dict = [{ field: f, heard: h, fixed: String(final[f]).trim() }, ...dict.filter((d) => !(d.field === f && d.heard === h))];
  }
  store.set('dict', dict);
}

// Speech with no signal: Chrome's on-device recogniser (desktop Chrome 142+, Hindi and English packs so far).
// The pack is installed on a mic tap while online; on phones without it, recordings wait on the phone instead.
const ondevice = store.get('ondevice', {});
const deviceLang = (l) => (l.startsWith('en-') ? 'en-US' : l);
const localSpeech = () => !!SR?.available && ondevice[deviceLang(speechLang())] === true;
const triedPack = new Set();
function prepareOffline() { // runs inside her tap: install() may need it to download the pack
  const lang = deviceLang(speechLang());
  if (!SR?.install || ondevice[lang] || triedPack.has(lang)) return;
  triedPack.add(lang);
  SR.install({ langs: [lang], processLocally: true })
    .then((ok) => { if (ok) { ondevice[lang] = true; store.set('ondevice', ondevice); } }).catch(() => {});
}

// ---------- UI helpers ----------
let toastTimer;
function toast(msg) {
  const box = $('#toast');
  box.textContent = msg;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 3600);
}

function show(view) {
  stopMic({ discard: true });
  if (typeof stopConv === 'function' && CONV.mode === 'qa') stopConv(false);
  hush();
  if (view !== 'record') releaseMic(); // the phone's mic light goes off outside the record screen
  const from = S.view;
  S.view = view;
  const swap = () => { document.querySelectorAll('.view').forEach((v) => { v.hidden = v.id !== `v-${view}`; }); window.scrollTo(0, 0); };
  // Detailed view: deeper screens slide in from the right, going back slides from the left
  if (rich() && from && from !== view) transition((DEPTH[view] ?? 1) < (DEPTH[from] ?? 1) ? 'back' : 'fwd', swap); else swap();
  updateSync();
}
document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => goHome()));

const fieldsOf = (vt) => S.schemas[vt].fields;
const fieldLabel = (vt, f) => (has(`f.${vt}.${f.key}`) ? t(`f.${vt}.${f.key}`) : t(`f.${f.key}`));
const unitLabel = (f) => (f.unit === 'years' || f.unit === 'months' ? t(`u.${f.unit}`) : f.unit);
function optionLabel(f, o) {
  if (f.key === 'sex') return t(`sex.${o}`);
  if (f.key === 'danger_signs') return t(`ds.${o}`);
  if (f.key === 'urine_albumin' && has(`alb.${o}`)) return t(`alb.${o}`);
  return o;
}
function fmt(f, v) {
  if (v == null || v === '') return '';
  if (f.type === 'multi') return v.map((o) => optionLabel(f, o)).join(', ');
  if (f.type === 'bool') return v ? t('rev.yes') : '';
  if (f.type === 'enum') return optionLabel(f, v);
  return f.unit && typeof v === 'number' ? `${v} ${unitLabel(f)}` : String(v);
}
function facts(vt, f) {
  const items = vt === 'anc'
    ? [f.months_pregnant && `${f.months_pregnant} ${t('u.months')}`, f.bp_systolic && `BP ${f.bp_systolic}/${f.bp_diastolic ?? '?'}`,
      f.hb_g_dl && `Hb ${f.hb_g_dl}`, f.weight_kg && `${f.weight_kg} kg`]
    : [f.age_months != null && `${f.age_months} ${t('u.months')}`, f.weight_kg && `${f.weight_kg} kg`, f.muac_cm && `MUAC ${f.muac_cm}`];
  return items.filter(Boolean).map((x) => el('span', {}, x));
}
const flagTitle = (fl) => (has(`flag.${fl.code}`) ? t(`flag.${fl.code}`) : fl.en);
const pills = (flags) => flags.filter((x) => x.level !== 'low').map((x) => el('span', { class: `pill ${x.level}` }, flagTitle(x)));
const locale = () => `${S.lang}-IN`;
const isToday = (iso) => new Date(iso).toDateString() === new Date().toDateString();

// ---------- Login ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-err');
  err.hidden = true;
  try {
    await signedIn(await api('/api/login', { method: 'POST', body: JSON.stringify({ worker_id: $('#wid').value, pin: $('#pin').value }) }));
  } catch (ex) {
    err.textContent = isNetworkError(ex) ? t('login.err_offline') : t('login.err_wrong');
    err.hidden = false;
  }
});
// One tap for testers: a random demo worker with a few past visits, no ID or PIN
document.querySelectorAll('[data-demo]').forEach((b) => b.addEventListener('click', async () => {
  b.disabled = true;
  try { await signedIn(await api('/api/demo-login', { method: 'POST', body: JSON.stringify({ role: b.dataset.demo }) })); }
  catch (ex) { toast(isNetworkError(ex) ? t('login.err_offline') : ex.message); }
  finally { b.disabled = false; }
}));

async function signedIn(r) {
  S.token = r.token; S.worker = r.worker;
  store.set('token', r.token); store.set('worker', r.worker);
  S.vt = S.regVt = r.worker.role === 'aww' ? 'child' : 'anc';
  await start();
}

function logout() {
  S.token = S.worker = null;
  ['token', 'worker', 'dict', 'recent', 'reg.anc', 'reg.child', 'phone'].forEach((k) => store.del(k)); // her copies leave with her
  $('#pin').value = '';
  show('login');
}
$('#logout').addEventListener('click', logout);

async function start() {
  try { S.schemas = await api('/api/schemas'); store.set('schemas', S.schemas); } catch (e) { if (!S.schemas) throw e; }
  loadRules();
  api('/api/dictionary').then((d) => store.set('dict', d)).catch(() => { /* offline: keep the last copy */ });
  api('/api/health').then((h) => {
    const hadCall = S.caps.call;
    S.caps = { llm: !!h.llm, stt: !!h.stt, tts: !!h.tts, call: !!h.call };
    store.set('caps', S.caps);
    if (S.view === 'home' && S.caps.call !== hadCall) goHome(); // show or hide the call button
    renderLangSelect();
    drainAudio();
  }).catch(() => { /* offline: keep the last known capabilities */ });
  await goHome();
  flush();
}

// ---------- Home ----------
const myVt = () => (S.worker.role === 'aww' ? 'child' : 'anc');
$('#rec-main').addEventListener('click', () => openRecord(myVt()));

// "Call me": the voice agent rings her phone (any phone, even a keypad one) and fills the visit by talking.
function openCall() {
  $('#call-phone').value = store.get('phone', '');
  $('#call-err').textContent = '';
  $('#call-dialog').showModal();
}
$('#call-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const phone = $('#call-phone').value.trim();
  const btn = e.submitter; btn.disabled = true;
  try {
    await api('/api/call', { method: 'POST', body: JSON.stringify({ phone }) });
    store.set('phone', phone);
    $('#call-dialog').close();
    toast(t('call.ringing', { phone }));
  } catch (err) {
    $('#call-err').textContent = t(isNetworkError(err) ? 'call.net' // a toast would sit behind the open dialog
      : { 403: 'call.unverified', 422: 'call.bad_number', 429: 'call.wait' }[err.status] || 'call.failed')
      + (err.status === 502 ? ` ${err.message}` : '');  // the calling service's reason, so a setup mistake is visible
  } finally { btn.disabled = false; }
});

async function goHome() {
  show('home');
  const w = S.worker;
  $('#hello').textContent = t('home.hello', { name: w.name });
  $('#who-role').textContent = t(`role.${w.role}`);
  $('#who-village').textContent = w.village;
  $('#rec-main-vt').textContent = t(`vt.${myVt()}`);
  const other = Object.keys(S.schemas).find((vt) => vt !== myVt());
  $('#secondary').replaceChildren(
    el('button', { class: 'ghost', type: 'button', onclick: () => startQaFromHome(myVt()) }, icon('i-chat'), t('qa.start')),
    el('button', { class: 'ghost', type: 'button', onclick: () => openVoiceCall(myVt()) }, icon('i-phone'), t('vc.start')),
    el('button', { class: 'ghost', type: 'button', onclick: () => openRegister(myVt()) }, icon('i-book'), t('home.view_register')),
    el('button', { class: 'ghost', type: 'button', onclick: () => openRecord(other) }, icon('i-mic'), t('home.record_other', { vt: t(`vt.${other}`) })));

  renderWaiting();
  const pending = myQueue().map((v) => ({ ...v, flags: localFlags(v), pending: true }));
  let saved;
  const me = S.worker.id;
  try { saved = await api('/api/visits?limit=100'); if (S.worker?.id !== me) return; store.set('recent', saved); }
  catch { saved = store.get('recent', []); }
  saved = saved.filter((v) => !pending.some((p) => p.id === v.id));
  if (S.view !== 'home') return;
  const today = [...pending, ...saved].filter((v) => isToday(v.recorded_at));
  const stat = (n, label, cls) => el('div', { class: `stat ${cls}` }, el('b', {}, String(n)), el('span', {}, label));
  $('#stats').replaceChildren(
    stat(today.length, t('home.stat_visits'), ''),
    stat(today.filter((v) => v.flags.some((f) => f.level === 'high')).length, t('home.stat_risk'), 'risk'),
    stat(pending.length, t('home.stat_pending'), pending.length ? 'wait' : ''));
  renderWeek([...pending, ...saved]);

  renderDue(w.role === 'anm' ? null : dueList([...pending, ...saved]));
  if (w.role === 'anm') renderSupervisor(me);

  const items = [...pending, ...saved].slice(0, 15);
  $('#recent').replaceChildren(...(items.length ? items.map((v) => {
    const high = v.flags.some((f) => f.level === 'high');
    return el('li', { class: high ? 'high' : '' },
      el('div', { class: 'row-top' }, el('b', {}, v.fields.name || t('home.no_name')),
        el('time', { datetime: v.recorded_at }, new Date(v.recorded_at).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))),
      el('div', { class: 'facts' }, el('span', { class: 'vt' }, t(`vt.${v.visit_type}`)), facts(v.visit_type, v.fields)),
      (v.pending || v.flags.length) ? el('div', {}, v.pending ? el('span', { class: 'pill pending' }, t('home.pending')) : null, pills(v.flags)) : null);
  }) : [el('li', { class: 'empty' }, t('home.empty'))]));
}

// Who is due: the newest visit of each woman or child whose next-visit date has come. Works offline, from her copy.
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function dueList(visits) {
  const today = localDay(), key = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(), newest = new Map();
  for (const v of visits) {
    const f = v.fields || {};
    if (!f.name) continue;
    const k = [v.visit_type, key(f.name), key(f.husband_name || f.mother_name)].join('|');
    if (!newest.has(k) || v.recorded_at > newest.get(k).recorded_at) newest.set(k, v);
  }
  return [...newest.values()].filter((v) => v.fields.next_visit && String(v.fields.next_visit).slice(0, 10) <= today)
    .map((v) => ({ v, late: Math.round((new Date(today) - new Date(String(v.fields.next_visit).slice(0, 10))) / 864e5) }))
    .sort((a, b) => b.late - a.late);
}
function renderDue(list) {
  const box = $('#due');
  box.hidden = !list || !list.length;
  if (box.hidden) return;
  box.replaceChildren(el('h2', {}, t('home.due', { n: list.length })), el('ul', { class: 'ledger' }, list.slice(0, 10).map(({ v, late }) =>
    el('li', { class: late > 0 ? 'high' : '' },
      el('div', { class: 'row-top' }, el('b', {}, v.fields.name),
        el('span', { class: `pill ${late > 0 ? 'high' : 'low'}` }, late > 0 ? t('home.late', { n: late }) : t('home.due_today'))),
      el('div', { class: 'facts' }, el('span', { class: 'vt' }, t(`vt.${v.visit_type}`)), facts(v.visit_type, v.fields))))));
}
// An ANM sees the high-risk women and children of her whole village, newest visit of each.
async function renderSupervisor(me) {
  let sup;
  try { sup = await api('/api/supervisor'); } catch { return; }
  if (S.view !== 'home' || S.worker?.id !== me) return;
  const box = $('#due');
  box.hidden = false;
  box.replaceChildren(el('h2', {}, t('sup.title', { village: sup.village })),
    ...(sup.overdue ? [el('p', {}, el('span', { class: 'pill high' }, t('sup.overdue', { n: sup.overdue })))] : []),
    el('ul', { class: 'ledger' }, sup.high_risk.length ? sup.high_risk.slice(0, 30).map((r) => el('li', { class: 'high' },
      el('div', { class: 'row-top' }, el('b', {}, r.fields.name),
        el('time', { datetime: r.recorded_at }, new Date(r.recorded_at).toLocaleDateString(locale(), { day: 'numeric', month: 'short' }))),
      el('div', { class: 'facts' }, el('span', { class: 'vt' }, t('sup.by', { name: r.worker })), facts(r.visit_type, r.fields)),
      el('div', {}, pills(r.flags)))) : [el('li', { class: 'empty' }, t('sup.empty'))]));
}

// Rich mode: the same app, dressed up for show. Simple stays the default; the choice is remembered on this phone.
const rich = () => document.body.classList.contains('rich');
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function setRich(on) {
  document.body.classList.toggle('rich', on);
  $('#ui-toggle').setAttribute('aria-pressed', String(on));
  store.set('rich', on);
}
const DEPTH = { login: 0, home: 1, record: 2, register: 2 };
function transition(kind, change) {
  if (!document.startViewTransition || calm()) { change(); return; }
  const h = document.documentElement;
  h.dataset.vt = kind;
  document.startViewTransition(change).finished.finally(() => { if (h.dataset.vt === kind) delete h.dataset.vt; });
}
$('#ui-toggle').addEventListener('click', (e) => {
  const on = !rich(), r = e.currentTarget.getBoundingClientRect();
  document.documentElement.style.setProperty('--vx', `${r.left + r.width / 2}px`); // the new look spreads out from the switch
  document.documentElement.style.setProperty('--vy', `${r.top + r.height / 2}px`);
  transition('theme', () => setRich(on));
  if (on && S.view === 'record') renderReadings();
});
setRich(!!store.get('rich', false));
// Detailed view: each reading drawn on the tool she already uses (BP zones, WHO Hb colour scale, MUAC tape, nine months)
const SCALES = {
  months_pregnant: { cls: 'preg', min: 0, max: 9, ticks: [0, 3, 6, 9] },
  bp_systolic: { cls: 'bp', min: 80, max: 200, ticks: [80, 120, 140, 160, 200] },
  hb_g_dl: { cls: 'hb', min: 4, max: 14, ticks: [4, 7, 11, 14] },
  muac_cm: { cls: 'muac', min: 9, max: 16, ticks: [9, 11.5, 12.5, 16] },
};
function renderReadings() {
  const box = $('#readings'), form = $('#form');
  if (!rich() || !form) return;
  const val = (k) => form.elements[k]?.value ?? '';
  for (const f of fieldsOf(S.vt).filter((x) => SCALES[x.key])) {
    const sc = SCALES[f.key];
    let g = box.querySelector(`[data-g="${f.key}"]`);
    if (!g) {
      g = el('div', { class: `gauge g-${sc.cls}`, 'data-g': f.key },
        el('div', { class: 'g-head' }, el('span', {}, fieldLabel(S.vt, f)), el('b', {})),
        el('div', { class: 'g-track' }, el('i', { class: 'g-mark' })),
        el('div', { class: 'g-ticks', 'aria-hidden': 'true' },
          sc.ticks.map((n) => el('span', { style: `left:${((n - sc.min) / (sc.max - sc.min)) * 100}%` }, String(n)))));
      box.append(g);
    }
    const v = Number(val(f.key));
    g.hidden = val(f.key) === '' || !Number.isFinite(v);
    if (g.hidden) continue;
    const unit = f.unit ? ` ${unitLabel(f)}` : '';
    g.querySelector('b').textContent = f.key === 'bp_systolic' ? `${v}/${val('bp_diastolic') || '–'}` : `${v}${unit}`;
    const p = `${Math.max(0, Math.min(100, ((v - sc.min) / (sc.max - sc.min)) * 100))}%`;
    requestAnimationFrame(() => requestAnimationFrame(() => { g.style.setProperty('--p', p); g.style.setProperty('--fill', String(Math.max(v, 1))); }));
  }
}
// Detailed view, sign-in on a laptop: one real sentence typed out, then the register row fills cell by cell
const SAMPLES = [
  { said: 'Sunita, saat mahina, BP 150 by 100, Hb saade chhe, vajan 58 nahi 56',
    row: { name: 'Sunita', months_pregnant: '7', bp_systolic: '150/100', hb_g_dl: '6.5', weight_kg: '56 kg' }, bad: ['bp_systolic', 'hb_g_dl'],
    flags: ['high_bp', 'severe_anaemia'] },
  { said: 'रीना, आठवाँ महीना, बीपी 120 बटा 80, एचबी 11, वज़न 54',
    row: { name: 'रीना', months_pregnant: '8', bp_systolic: '120/80', hb_g_dl: '11', weight_kg: '54 kg' }, bad: [], flags: [] },
  { said: 'Meena, 6 months, BP 132 over 86, Hb 9.4, weight 61',
    row: { name: 'Meena', months_pregnant: '6', bp_systolic: '132/86', hb_g_dl: '9.4', weight_kg: '61 kg' }, bad: ['hb_g_dl'],
    flags: ['moderate_anaemia'] },
];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function showcase() {
  const box = $('.showcase');
  const live = () => rich() && S.view === 'login' && has('sc.title') && box.offsetParent !== null && !document.hidden;
  for (let i = 0; ; i = (i + 1) % SAMPLES.length) {
    while (!live()) await wait(800);
    const s = SAMPLES[i], text = box.querySelector('.sc-text');
    const cells = Object.entries(s.row).map(([k, v]) => el('div', { class: `sc-cell${s.bad.includes(k) ? ' bad' : ''}` },
      el('small', {}, has(`f.anc.${k}`) ? t(`f.anc.${k}`) : t(`f.${k}`)), el('b', {}, v)));
    box.querySelector('.sc-row').replaceChildren(...cells);
    box.querySelector('.sc-flags').replaceChildren();
    if (calm()) { text.textContent = s.said; cells.forEach((c) => c.classList.add('on')); return; }
    text.textContent = '';
    for (const ch of s.said) { text.textContent += ch; await wait(34); }
    await wait(350);
    for (const c of cells) { c.classList.add('on'); await wait(170); }
    await wait(250);
    box.querySelector('.sc-flags').replaceChildren(...(s.flags.length
      ? s.flags.map((code) => el('div', { class: 'flag high' }, el('b', {}, t(`flag.${code}`))))
      : [el('div', { class: 'flag ok' }, el('b', {}, t('rev.no_flags')))]));
    await wait(3600);
  }
}
showcase();

function renderWeek(visits) {
  const days = [...Array(7)].map((_, i) => { const d = new Date(); d.setDate(d.getDate() - 6 + i); return d; });
  const rows = days.map((d) => {
    const on = visits.filter((v) => localDay(new Date(v.recorded_at)) === localDay(d));
    return { d, n: on.length, high: on.filter((v) => v.flags.some((f) => f.level === 'high')).length };
  });
  const max = Math.max(1, ...rows.map((r) => r.n));
  $('#week').hidden = !rows.some((r) => r.n); // an empty chart says nothing
  $('#week').setAttribute('aria-label', `${t('home.week')}: ${rows.map((r) => r.n).join(', ')}`);
  $('#week').replaceChildren(
    el('div', { class: 'wk-head' }, el('span', {}, t('home.week')), el('span', {}, el('i'), t('home.stat_risk'))),
    el('div', { class: 'wk-cols' }, rows.map((r, i) => el('div', { class: `wk-col${i === 6 ? ' today' : ''}` },
      el('b', {}, r.n ? String(r.n) : ''),
      el('div', { class: 'wk-bar', style: `--h:${(r.n / max) * 100}%;--r:${r.n ? (r.high / r.n) * 100 : 0}%;--d:${i * 50}ms` }, el('i')),
      el('span', {}, r.d.toLocaleDateString(locale(), { weekday: 'short' }))))));
}

function icon(id, size = 20) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', size); svg.setAttribute('height', size); svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

// ---------- Record ----------

function setStep(step) {
  const order = ['speak', 'check', 'save'];
  document.querySelectorAll('#steps li').forEach((li) => {
    const d = order.indexOf(li.dataset.step) - order.indexOf(step);
    li.className = d < 0 ? 'done' : d === 0 ? 'on' : '';
    if (d === 0) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
}

function renderSamples() {
  $('#samples').replaceChildren(...t(`samples.${S.vt}`).map((s) => el('button', {
    class: 'chip', type: 'button', title: s,
    onclick: () => { stopMic({ discard: true }); M.segs = []; showUndo(); $('#transcript').value = s; fill(); },
  }, s)));
}

function openRecord(vt) {
  S.vt = vt;
  S.review = null;
  show('record');
  setStep('speak');
  $('#rec-title').textContent = t(`vt.${vt}`);
  $('#transcript').value = '';
  M.segs = [];
  showUndo();
  $('#review').hidden = true;
  $('#qa-panel').hidden = true;
  $('#readings').replaceChildren();
  $('#readback').hidden = true;
  S.audioId = null;
  renderLangSelect();
  const priv = useServer() ? 'rec.privacy_server' : 'rec.privacy';
  $('#privacy').dataset.i18n = priv;
  $('#privacy').textContent = t(priv);
  renderSamples();
  setMic(false);
  if (/FBAN|FBAV|Instagram|Line\//.test(navigator.userAgent)) toast(t('rec.open_browser'));
}

$('#lang').addEventListener('change', (e) => { S.speech = e.target.value; store.set('speech', S.speech); });

// ---------- Mic: hold to talk, or tap once for hands-free ----------
// Two engines. With server speech set up, the phone records audio and the server writes it down (Sarvam, then
// ElevenLabs): it handles Hinglish, and a recording made with no signal waits on the phone instead of being lost.
// Otherwise the browser's own recogniser, which streams words as she speaks. Speech arrives in parts ("segments");
// the worker can take the last part back by voice ("scratch that") or with the Undo button.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const SCRATCH = /(?:^|\s)(scratch that|delete that|undo that|cancel that|मिटा दो|हटा दो|mita do|hata do)[\s.!?।]*$/i;
const FILLER = /(^|\s)(?:um+|uh+|uhm|hmm+|erm?|अं|उम्म|हम्म)(?=\s|$)/gi;
const HOLD_MS = 400; // pressed longer than this = push-to-talk; shorter = tap for hands-free
const IDLE_MS = 30000; // hands-free stops itself after this much silence
const MAX_REC_MS = 28000; // the server's real-time speech API takes 30 s per request
const VOICE_RMS = 0.02; // louder than this counts as speech (noise suppression is on)
const M = { want: false, mode: '', rec: null, base: '', segs: [], from: 0, interim: '', retries: 0, err: null,
  t0: 0, heard: 0, voice: 0, tick: null, downAt: 0, tapToStop: false, fillAfter: true, discard: false,
  server: false, local: false, patch: null, busy: false, stt: null };
const R = { stream: null, rec: null, ctx: null, an: null, buf: null, chunks: [], voiced: 0 };
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

// "um", and the same word twice in a row (stutter, or Chrome repeating itself after a restart)
const tidy = (text) => text.replace(FILLER, ' ').split(/\s+/).filter((w, i, a) => w && w.toLowerCase() !== (a[i - 1] || '').toLowerCase()).join(' ');

function renderTranscript() {
  $('#transcript').value = [M.base, ...M.segs].filter(Boolean).join(' ');
  showUndo();
}
function showUndo() { $('#undo').hidden = !M.segs.length; }

function addFinal(text) {
  const f = tidy(text);
  if (!f) return;
  const cmd = f.match(SCRATCH);
  if (cmd) { // "…scratch that": drop this part, or the one before if the command came on its own
    if (!f.slice(0, cmd.index).trim() && M.segs.length) M.segs.pop();
    toast(t('rec.undone'));
    renderTranscript();
    return;
  }
  const lc = (x) => x.toLowerCase();
  const last = M.segs.length > M.from ? M.segs[M.segs.length - 1] : null;
  if (last && lc(f).startsWith(lc(last))) M.segs[M.segs.length - 1] = f; // Android re-sends the whole session so far
  else if (!(last && lc(last).endsWith(lc(f)))) M.segs.push(f); // ...or repeats the last part exactly
  renderTranscript();
}

function setMic(on) {
  const can = useServer() || !!SR;
  for (const b of [$('#mic'), $('#answer')]) {
    b.classList.toggle('listening', on);
    b.setAttribute('aria-pressed', String(on));
  }
  $('#mic').setAttribute('aria-label', t(on ? 'rec.stop' : 'rec.start'));
  $('#meter').hidden = !on;
  $('#mic-hint').hidden = on || !can;
  $('#transcript').readOnly = on; // typing while speech is arriving would be overwritten
  if (!on) $('#live').textContent = '';
  status(M.busy ? t('rec.writing') : !can ? t('rec.no_speech_support') : !on ? t('rec.tap_to_speak')
    : M.mode === 'hold' ? t('rec.holding') : t('rec.listening'));
}
const status = (msg) => { $('#mic-status').textContent = msg; };

// patch: {expect} when she is answering the question the app read out; her words then fix just those fields
function startMic(mode, patch = null) {
  if (M.want || M.busy) return;
  hush();
  const local = !navigator.onLine && localSpeech();
  if (navigator.onLine) prepareOffline();
  if (useServer() && !local) { startRecorder(mode, patch); return; } // offline, the recording waits on the phone
  if (!SR) { toast(t('rec.no_speech_support')); return; }
  if (!navigator.onLine && !local) { toast(t('rec.net_needed')); return; } // no on-device pack: Chrome's recogniser is online-only
  if (local) toast(t('rec.listen_local'));
  Object.assign(M, { want: true, server: false, local, mode, patch, base: $('#transcript').value.trim(), segs: [], retries: 0, err: null,
    t0: Date.now(), heard: Date.now(), fillAfter: true, discard: false });
  setMic(true);
  clearInterval(M.tick);
  M.tick = setInterval(onTick, 250);
  listen();
}

function stopMic({ fill: fillAfter = true, discard = false } = {}) {
  if (!M.want && !M.rec && !R.rec) return;
  Object.assign(M, { want: false, fillAfter, discard });
  clearInterval(M.tick);
  if (M.server) { // onstop sends the audio; if the recorder never started there is nothing to send
    if (R.rec && R.rec.state !== 'inactive') R.rec.stop(); else if (!R.rec) setMic(false);
    return;
  }
  if (M.rec) { try { discard ? M.rec.abort() : M.rec.stop(); } catch { finish(); } } else finish(); // onend calls finish
}

function finish() {
  if (!M.discard && M.interim) addFinal(M.interim); // words cut off by a break are kept, not lost
  M.interim = '';
  setMic(false);
  if (M.discard || !M.fillAfter) return;
  if (M.patch) { const said = M.segs.join(' ').trim(); if (said) patchRow(said, M.patch.expect); }
  else if ($('#transcript').value.trim()) fill();
}

// Android Chrome ignores `continuous` and ends after ~1 s of silence; desktop ends after ~15 s.
// So restart until the worker stops; each restart is a new session whose results join the same transcript.
function listen() {
  let rec;
  try { rec = new SR(); } catch { M.want = false; finish(); return; }
  M.rec = rec;
  M.from = M.segs.length;
  rec.lang = M.local ? deviceLang(speechLang()) : speechLang();
  if (M.local) rec.processLocally = true;
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) addFinal(r[0].transcript); else interim += `${r[0].transcript} `;
    }
    M.interim = interim.trim();
    $('#live').textContent = M.interim;
    M.heard = M.voice = Date.now();
    if (M.retries) { M.retries = 0; setMic(true); }
  };
  rec.onspeechstart = () => { M.voice = Date.now(); };
  rec.onerror = (e) => {
    M.err = e.error;
    const fatal = { 'not-allowed': 'rec.mic_denied', 'service-not-allowed': 'rec.mic_denied', 'audio-capture': 'rec.mic_busy',
      'language-not-supported': 'rec.lang_unsupported' }[e.error];
    if (fatal) { M.want = false; toast(t(fatal)); }
    if (M.local && e.error === 'language-not-supported') { delete ondevice[rec.lang]; store.set('ondevice', ondevice); } // pack removed
  };
  rec.onend = () => {
    M.rec = null;
    if (M.interim && !M.discard) addFinal(M.interim); // a break mid-sentence keeps the unfinished words
    M.interim = '';
    $('#live').textContent = '';
    if (!M.want) { finish(); return; }
    if (M.err === 'network') { // a blip: keep everything, retry quietly with backoff
      if (M.retries >= 3) { M.want = false; clearInterval(M.tick); toast(t('rec.lost')); finish(); return; }
      M.retries += 1;
      status(t('rec.reconnecting'));
      M.err = null;
      setTimeout(() => { if (M.want && !M.rec) listen(); }, 600 * 2 ** M.retries);
      return;
    }
    M.err = null;
    listen();
  };
  try { rec.start(); } catch { M.rec = null; M.want = false; finish(); }
}

// ---------- Server speech: record on the phone, write it down on the server ----------
async function startRecorder(mode, patch) {
  Object.assign(M, { want: true, server: true, mode, patch, base: $('#transcript').value.trim(), segs: [], from: 0,
    t0: Date.now(), heard: Date.now(), voice: 0, fillAfter: true, discard: false });
  setMic(true);
  try {
    if (!R.stream?.active) {
      R.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      R.an = null;
    }
  } catch (e) {
    M.want = false;
    setMic(false);
    toast(t(e.name === 'NotAllowedError' ? 'rec.mic_denied' : 'rec.mic_busy'));
    return;
  }
  if (!M.want) { setMic(false); return; } // she let go before the mic opened
  try {
    if (R.ctx && !R.an) {
      R.an = R.ctx.createAnalyser();
      R.an.fftSize = 1024;
      R.buf = new Float32Array(R.an.fftSize);
      R.ctx.createMediaStreamSource(R.stream).connect(R.an);
    }
  } catch { R.an = null; }
  // Without a running level meter we cannot tell silence from speech, so the empty-recording check is skipped
  R.voiced = R.an && R.ctx.state === 'running' ? 0 : 99;
  const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported?.(m));
  try {
    R.rec = new MediaRecorder(R.stream, type ? { mimeType: type } : {});
    R.chunks = [];
    R.rec.ondataavailable = (e) => { if (e.data.size) R.chunks.push(e.data); };
    R.rec.onstop = onRecorded;
    R.rec.start();
  } catch {
    R.rec = null; M.want = false; setMic(false); toast(t('rec.mic_busy'));
    return;
  }
  M.t0 = M.heard = Date.now();
  clearInterval(M.tick);
  M.tick = setInterval(onTick, 100);
}

async function onRecorded() {
  const rec = R.rec;
  R.rec = null;
  clearInterval(M.tick);
  const blob = new Blob(R.chunks, { type: rec?.mimeType || 'audio/webm' });
  R.chunks = [];
  const secs = (Date.now() - M.t0) / 1000;
  if (M.discard) { setMic(false); return; }
  if (secs < 0.5 || R.voiced < 3) { setMic(false); toast(t('rec.not_heard')); return; }
  const job = { id: newId(), worker: S.worker.id, vt: S.vt, lang: pickedLang(), blob, secs, at: new Date().toISOString(), text: null };
  const patch = M.patch;
  M.busy = true;
  setMic(false);
  try {
    const r = await transcribe(job);
    if (!r.text) { toast(t('rec.not_heard')); return; }
    if (!patch) M.stt = { secs, ms: r.ms, engine: r.engine };
    addFinal(r.text);
    if (patch) { const said = M.segs.join(' ').trim(); if (said) await patchRow(said, patch.expect); }
    else if (M.fillAfter) await fill();
  } catch (e) {
    if (e.status === 401) return;
    if (e.status >= 500) S.sttDown = Date.now(); // the browser's recogniser takes over for a while
    if (patch) toast(t('rec.answer_failed'));
    else if (isNetworkError(e) || e.status >= 500 || e.status === 429) {
      try { await idb.put(job); toast(t(navigator.onLine ? 'rec.audio_kept' : 'rec.audio_offline')); } catch { toast(t('rec.lost')); }
    } else toast(e.message);
  } finally {
    M.busy = false;
    setMic(false);
  }
}

async function transcribe(job) {
  if (!navigator.onLine) throw new Error('offline');
  const fd = new FormData();
  fd.append('audio', job.blob, `visit.${job.blob.type.includes('mp4') ? 'mp4' : 'webm'}`);
  fd.append('lang', job.lang);
  return api('/api/stt', { method: 'POST', body: fd });
}

function releaseMic() {
  R.stream?.getTracks().forEach((tr) => tr.stop());
  R.stream = null;
  R.an = null;
}

function onTick() {
  const ms = Date.now() - M.t0;
  const s = Math.floor(ms / 1000);
  $('#mic-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  if (M.server && R.an && R.ctx.state === 'running') {
    R.an.getFloatTimeDomainData(R.buf);
    let sum = 0;
    for (const x of R.buf) sum += x * x;
    if (Math.sqrt(sum / R.buf.length) > VOICE_RMS) { M.voice = M.heard = Date.now(); R.voiced += 1; }
  }
  $('#meter').classList.toggle('hearing', Date.now() - M.voice < 900);
  if (M.server && ms > MAX_REC_MS) { toast(t('rec.too_long')); stopMic(); return; }
  // A spoken answer ends when she stops talking, so she taps once, not twice
  if (M.server && M.patch && R.voiced >= 3 && R.voiced < 99 && Date.now() - M.voice > 1400) { stopMic(); return; }
  if (M.mode === 'free' && Date.now() - M.heard > IDLE_MS) { toast(t('rec.idle_stop')); stopMic(); }
}

const micBtn = $('#mic');
micBtn.addEventListener('contextmenu', (e) => e.preventDefault()); // long-press must not open a menu
micBtn.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || M.busy) return;
  if (M.want) { M.tapToStop = true; return; }
  try { micBtn.setPointerCapture(e.pointerId); } catch { /* not all browsers */ }
  M.downAt = Date.now();
  startMic('hold');
});
micBtn.addEventListener('pointerup', () => {
  if (M.tapToStop) { M.tapToStop = false; stopMic(); return; }
  if (!M.downAt) return;
  const held = Date.now() - M.downAt;
  M.downAt = 0;
  if (!M.want) return;
  if (held >= HOLD_MS) stopMic(); // push-to-talk: letting go ends it
  else { M.mode = 'free'; setMic(true); } // quick tap: hands-free until the next tap
});
micBtn.addEventListener('pointercancel', () => { if (M.downAt) { M.downAt = 0; if (M.want) stopMic(); } });
micBtn.addEventListener('click', (e) => { // keyboard (Enter/Space) only; pointer clicks are handled above
  if (e.detail !== 0) return;
  if (M.want) stopMic(); else startMic('free');
});
$('#answer').addEventListener('click', () => (M.want ? stopMic() : startMic('free', { expect: S.ask })));

$('#undo').addEventListener('click', () => {
  if (!M.segs.length) return;
  M.segs.pop();
  renderTranscript();
  toast(t('rec.undone'));
});
// Once she edits the text by hand, the spoken parts no longer line up with it, so Undo goes away
let dictated;
$('#transcript').addEventListener('input', (e) => {
  M.segs = []; showUndo();
  // keyboard dictation (Gboard voice typing, iPhone dictation) drops a whole sentence in at once: fill the row without a tap
  const burst = e.inputType === 'insertFromPaste' || e.inputType === 'insertReplacementText' || (e.data || '').length >= 12;
  clearTimeout(dictated);
  if (burst && !M.want) dictated = setTimeout(() => { if ($('#transcript').value.trim()) fill(); }, 700);
});

// ---------- Voice reply ----------
// iPhones play sound only after a tap, so the first tap anywhere plays silence and starts the level meter
const player = new Audio();
const voiceCache = new Map();
let unlocked = false;
function silentWav() {
  const n = 1600;
  const b = new DataView(new ArrayBuffer(44 + n));
  const w = (o, str) => [...str].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); b.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); b.setUint32(16, 16, true);
  b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, 8000, true); b.setUint32(28, 16000, true);
  b.setUint16(32, 2, true); b.setUint16(34, 16, true); w(36, 'data'); b.setUint32(40, n, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function unlockAudio() {
  if (!R.ctx) { try { R.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* no level meter */ } }
  if (R.ctx?.state === 'suspended') R.ctx.resume().catch(() => {});
  if (unlocked) return;
  unlocked = true;
  player.src = silentWav();
  player.play().catch(() => { unlocked = false; });
}
document.addEventListener('pointerup', unlockAudio, true);
document.addEventListener('keydown', unlockAudio, true);

const voiceOn = () => store.get('voice', true) && !SAFE;
$('#voice').addEventListener('change', (e) => { store.set('voice', e.target.checked); if (!e.target.checked) hush(); });
function hush() { player.pause(); window.speechSynthesis?.cancel(); }

async function say(text) {
  if (!voiceOn()) return;
  const lang = langOf(S.lang)[3];
  if (S.caps.tts && navigator.onLine) {
    try {
      let url = voiceCache.get(`${lang}|${text}`);
      if (!url) {
        const res = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text, lang }) });
        url = URL.createObjectURL(await res.blob());
        voiceCache.set(`${lang}|${text}`, url);
      }
      if (M.want) return; // she has started speaking; do not talk over her
      player.src = url;
      await player.play();
      return;
    } catch { /* fall back to the phone's own voice */ }
  }
  const vs = (window.speechSynthesis?.getVoices() || []).filter((x) => x.lang.replace('_', '-').startsWith(S.lang));
  const v = (!navigator.onLine && vs.find((x) => x.localService)) || vs[0]; // online-only voices go silent with no signal
  if (!v || M.want) return; // no voice for this language on the phone: the text on screen is enough
  const u = new SpeechSynthesisUtterance(text);
  u.voice = v;
  u.lang = v.lang;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// After filling, the app says who it heard, any danger sign, and asks for the first missing key value.
const ASK = { anc: ['name', 'husband_name', 'months_pregnant', 'bp_systolic', 'hb_g_dl', 'weight_kg'], child: ['name', 'mother_name', 'age_months', 'weight_kg', 'muac_cm'] };
const short = (s) => s.split(' (')[0];
function readBack() {
  const v = collect();
  S.ask = ASK[S.vt].find((k) => v[k] == null) || null;
  const f = S.ask && fieldsOf(S.vt).find((x) => x.key === S.ask);
  const label = S.ask === 'bp_systolic' ? 'BP' : f && short(fieldLabel(S.vt, f));
  const high = (S.review.flags || []).filter((x) => x.level === 'high').map((x) => short(flagTitle(x)));
  const text = [v.name, ...high].filter(Boolean).map((x) => `${x}.`)
    .concat(S.ask ? t('rb.ask', { field: label }) : t('rb.done')).join(' ');
  $('#rb-text').textContent = text;
  $('#voice').checked = voiceOn();
  $('#readback').hidden = false;
  say(text);
}

// ---------- Fill: rules at once, then an AI check that never touches what she edited ----------
const SAVE_WORD = /^(save|सेव|सेव्ह|সেভ|સેવ|ਸੇਵ|சேவ்|சேமி|సేవ్|ಸೇವ್|ಉಳಿಸಿ|സേവ്)$/i;
const isSave = (s) => {
  const w = s.toLowerCase().replace(/[.!?,।]/g, ' ').split(/\s+/).filter(Boolean);
  return w.length > 0 && w.length <= 3 && w.some((x) => SAVE_WORD.test(x));
};
const norm = (v) => (v == null || v === '' || v === false || (Array.isArray(v) && !v.length) ? null
  : Array.isArray(v) ? [...v].sort().join() : String(v).trim().toLowerCase());

$('#fill').addEventListener('click', () => (M.want ? stopMic() : fill()));
let fillSeq = 0;
async function fill() {
  const transcript = $('#transcript').value.trim();
  if (!transcript) { toast(t('rec.need_text')); return; }
  const seq = ++fillSeq;
  S.checkCtl?.abort();
  const btn = $('#fill');
  btn.disabled = true;
  const t0 = performance.now();
  try {
    S.review = await quickExtract(transcript);
    S.review.fillMs = Math.round(performance.now() - t0);
  } catch (e) {
    if (!isNetworkError(e) && e.status < 500) { toast(e.message); return; }
    S.review = { fields: {}, flags: [], missing: [], problems: [], unplaced: [], learned: [], engine: 'manual' };
    toast(t('rec.offline_manual'));
  } finally { btn.disabled = false; }
  S.review.stt = M.stt;
  M.stt = null;
  S.edited = new Set();
  S.heard = { ...S.review.fields };
  renderReview();
  setStep('check');
  $('#review').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  readBack();
  if (S.caps.llm && !SAFE && S.review.engine === 'rules' && !S.review.local) checkWithAi(seq, transcript);
}

async function checkWithAi(seq, transcript) {
  const ctl = new AbortController();
  S.checkCtl = ctl;
  const timer = setTimeout(() => ctl.abort(), 6000); // if the AI is slow, the rules' answer stands
  S.review.checking = true;
  renderEngine();
  const t0 = performance.now();
  let r = null;
  try { r = await api('/api/extract', { method: 'POST', body: JSON.stringify({ visit_type: S.vt, transcript }), signal: ctl.signal }); }
  catch { /* slow, offline or AI error: the rules' answer stands */ }
  finally { clearTimeout(timer); }
  if (seq !== fillSeq || S.view !== 'record' || !S.review) return;
  S.review.checking = false;
  if (r?.engine === 'llm') {
    const changed = merge(r.fields, (k) => !S.edited.has(k));
    changed.forEach((k) => { S.heard[k] = r.fields[k]; });
    Object.assign(S.review, { engine: 'llm', model: r.model, checkMs: Math.round(performance.now() - t0), changed: changed.length,
      learned: r.learned?.length ? r.learned : S.review.learned });
    if (changed.length) { try { await refreshFlags(); } catch { /* offline: flags refresh on save */ } if (!M.want) readBack(); }
  }
  renderEngine();
}

// Write values into the form; returns the keys that changed, each one flashes once
function merge(fields, ok) {
  const now = collect();
  const changed = [];
  for (const f of fieldsOf(S.vt)) {
    if (!ok(f.key) || norm(fields[f.key]) === norm(now[f.key])) continue;
    setValue(f, fields[f.key]);
    changed.push(f.key);
  }
  return changed;
}

function setValue(f, v) {
  const wrap = document.querySelector(`#form [data-key="${f.key}"]`);
  if (!wrap) return;
  if (f.type === 'multi') wrap.querySelectorAll('input').forEach((n) => { n.checked = (v || []).includes(n.value); });
  else {
    const n = wrap.querySelector(`[name="${f.key}"]`);
    if (f.type === 'bool') n.checked = !!v; else n.value = v ?? '';
  }
  wrap.classList.toggle('filled', norm(v) != null);
  wrap.classList.remove('pulse');
  void wrap.offsetWidth; // restart the flash
  wrap.classList.add('pulse');
}

// Her spoken answer to the question: fills only what it names; a bare number goes to the field that was asked for
async function patchRow(said, expect) {
  if (isSave(said)) { $('#save').click(); return; }
  let r;
  try {
    r = await quickExtract(said, expect);
    if (!Object.keys(r.fields).length && S.caps.llm && !SAFE && !r.local) {
      r = await api('/api/extract', { method: 'POST', body: JSON.stringify({ visit_type: S.vt, transcript: said, expect }) });
    }
  } catch (e) { toast(isNetworkError(e) ? t('rec.answer_failed') : e.message); return; }
  const got = Object.keys(r.fields);
  if (!got.length) { toast(t('rb.not_understood')); return; }
  merge(r.fields, (k) => got.includes(k));
  got.forEach((k) => { S.edited.add(k); S.heard[k] = r.fields[k]; });
  try { await refreshFlags(); } catch { /* offline: flags refresh on save */ }
  readBack();
}

function renderFlags(r) {
  const flags = r.flags || [];
  $('#flags').replaceChildren(...(flags.length
    ? flags.map((f) => el('div', { class: `flag ${f.level}` }, el('b', {}, flagTitle(f)),
      has(`flag.${f.code}.do`) ? el('span', {}, t(`flag.${f.code}.do`)) : null))
    : [el('div', { class: 'flag ok' }, el('b', {}, t('rev.no_flags')))]));
  document.querySelectorAll('#form [data-key]').forEach((n) => n.classList.toggle('missing', (r.missing || []).includes(n.dataset.key)));
  renderReadings();
  const p = $('#problems');
  p.hidden = !(r.problems || []).length;
  p.textContent = (r.problems || []).join('; ');
}

// The receipt: how long each step took, so a slow step is visible instead of a mystery
function renderEngine() {
  const r = S.review;
  const bits = [];
  if (r.stt) bits.push(t('rcpt.heard', { s: r.stt.secs.toFixed(1), ms: r.stt.ms, engine: r.stt.engine === 'sarvam' ? 'Sarvam' : 'ElevenLabs' }));
  if (r.fillMs != null) bits.push(t(r.local ? 'rcpt.on_phone' : 'rcpt.filled', { ms: r.fillMs }));
  if (r.checking) bits.push(t('rcpt.checking'));
  else if (r.checkMs != null) bits.push(t('rcpt.checked', { s: (r.checkMs / 1000).toFixed(1), n: r.changed }));
  $('#engine').replaceChildren(el('b', {}, t(`rev.engine_${r.engine}`)), ' ', t('rev.check_all'),
    bits.length ? el('span', { class: 'receipt' }, bits.join('. ').replace(/([^.…])$/, '$1.')) : null);
  $('#learned').replaceChildren(...(r.learned || []).map((l) => el('span', { class: 'chip learned' }, t('rev.learned', l))));
}

// values: re-render keeps what the worker already typed (used when the language changes mid-review)
function renderReview(values) {
  const r = S.review;
  const fields = values || r.fields;
  $('#review').hidden = false;
  renderEngine();
  const un = $('#unplaced');
  un.hidden = !r.unplaced?.length;
  un.textContent = t('rev.unplaced', { nums: (r.unplaced || []).join(', ') });
  let n = 0;
  $('#form').replaceChildren(...fieldsOf(S.vt).map((f) => fieldInput(f, fields[f.key], values ? 0 : n++)));
  renderFlags(r);
}

function fieldInput(f, v, order) {
  const filled = v != null && v !== '' && !(Array.isArray(v) && !v.length);
  const caption = el('span', { class: 'cap' }, fieldLabel(S.vt, f), f.unit ? el('small', {}, ` (${unitLabel(f)})`) : null,
    f.required ? el('em', {}, t('rev.required')) : null);
  const wrap = (input, full) => el('div', { class: `field${full ? ' full' : ''}${filled ? ' filled' : ''}`, 'data-key': f.key, style: `--d:${order * 45}ms` },
    el('label', {}, caption, input));
  switch (f.type) {
    case 'text': return wrap(el('input', { name: f.key, value: v ?? '', autocomplete: 'off', oninput: recheck }), true);
    case 'int': case 'float':
      return wrap(el('input', { name: f.key, type: 'number', inputMode: f.type === 'int' ? 'numeric' : 'decimal', step: f.type === 'int' ? '1' : '0.1', min: f.min, max: f.max, value: v ?? '', oninput: recheck }));
    case 'date': return wrap(el('input', { name: f.key, type: 'date', value: v ?? '', oninput: recheck }));
    case 'enum':
      return wrap(el('select', { name: f.key, onchange: recheck }, el('option', { value: '' }, t('rev.not_set')),
        f.options.map((o) => el('option', { value: o, selected: o === v }, optionLabel(f, o)))));
    case 'bool':
      return el('div', { class: `field full${filled ? ' filled' : ''}`, 'data-key': f.key, style: `--d:${order * 45}ms` },
        el('label', { class: 'check' }, el('input', { name: f.key, type: 'checkbox', checked: !!v, onchange: recheck }), caption));
    case 'multi':
      return el('fieldset', { class: `field full${filled ? ' filled' : ''}`, 'data-key': f.key, style: `--d:${order * 45}ms` },
        el('legend', { class: 'cap' }, fieldLabel(S.vt, f)),
        el('div', { class: 'multi' }, f.options.map((o) => el('label', {},
          el('input', { type: 'checkbox', name: f.key, value: o, checked: (v || []).includes(o), onchange: recheck }),
          optionLabel(f, o)))));
    default: return el('div');
  }
}

function collect() {
  const out = {};
  for (const f of fieldsOf(S.vt)) {
    if (f.type === 'multi') {
      const vals = [...document.querySelectorAll(`#form input[name="${f.key}"]:checked`)].map((n) => n.value);
      if (vals.length) out[f.key] = vals;
      continue;
    }
    const n = document.querySelector(`#form [name="${f.key}"]`);
    if (!n) continue;
    if (f.type === 'bool') { if (n.checked) out[f.key] = true; continue; }
    const val = n.value.trim();
    if (val === '') continue;
    out[f.key] = f.type === 'int' || f.type === 'float' ? Number(val) : val;
  }
  return out;
}

async function refreshFlags() {
  const fields = collect();
  const r = await orLocal((signal) => api('/api/check', { method: 'POST', body: JSON.stringify({ visit_type: S.vt, fields }), signal }),
    () => Rules.review(S.vt, fields));
  Object.assign(S.review, { flags: r.flags, missing: r.missing, problems: r.problems });
  renderFlags(S.review);
}

let recheckTimer;
function recheck(e) {
  const n = e?.target;
  if (n) {
    n.closest('.field')?.classList.toggle('filled', n.type === 'checkbox' ? n.checked : n.value !== '');
    S.edited.add(n.name);
  }
  clearTimeout(recheckTimer);
  recheckTimer = setTimeout(() => refreshFlags().catch(() => { /* offline: flags refresh on save */ }), 350);
}

$('#save').addEventListener('click', async () => {
  if (M.want) stopMic({ discard: true });
  hush();
  const fields = collect();
  const missing = fieldsOf(S.vt).filter((f) => f.required && !(f.key in fields));
  if (missing.length) { toast(t('rev.required_missing', { fields: missing.map((f) => fieldLabel(S.vt, f)).join(', ') })); return; }
  S.checkCtl?.abort();
  setStep('save');
  const visit = {
    id: newId(), visit_type: S.vt, transcript: $('#transcript').value.trim().slice(0, 2000), fields,
    engine: S.review?.engine || 'manual', recorded_at: new Date().toISOString(), heard: S.heard,
  };
  const btn = $('#save');
  btn.disabled = true;
  learnHere(S.heard, fields); // her correction applies to the next recording even before this visit syncs
  let msg;
  try {
    // a timed-out save may still have landed: the retry sends the same id, which the server stores once
    const saved = await api('/api/visits', { method: 'POST', body: JSON.stringify(visit), signal: AbortSignal.timeout?.(8000) });
    const high = saved.flags.filter((f) => f.level === 'high').length;
    msg = high ? t('rev.saved_high', { n: high }) : t('rev.saved');
  } catch (e) {
    if (!isNetworkError(e) && e.status < 500) { toast(e.message); setStep('check'); return; }
    enqueue(visit); // offline or server error: keep it on the phone and retry later
    const high = localFlags(visit).filter((f) => f.level === 'high').length;
    msg = high ? t('rev.saved_offline_high', { n: high }) : t('rev.saved_offline');
  } finally { btn.disabled = false; }
  if (S.audioId) { idb.del(S.audioId).catch(() => {}); S.audioId = null; } // the visit now holds what the recording said
  toast(msg);
  await goHome();
  say(msg);
});

// ---------- Recordings kept on the phone ----------
// Made with no signal, or when every speech service failed. Written down when the phone is back online;
// she still checks and saves each one herself.
const idb = (() => {
  let conn;
  const open = () => conn || (conn = new Promise((ok, no) => {
    const r = indexedDB.open('boloregister', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('audio', { keyPath: 'id' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { conn = null; no(r.error); };
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((ok, no) => {
      const tx = db.transaction('audio', mode);
      const req = fn(tx.objectStore('audio'));
      tx.oncomplete = () => ok(req.result);
      tx.onerror = () => no(tx.error);
    });
  };
  return { all: () => run('readonly', (st) => st.getAll()), put: (v) => run('readwrite', (st) => st.put(v)),
    del: (id) => run('readwrite', (st) => st.delete(id)) };
})();
const myRecordings = async () => (await idb.all()).filter((j) => j.worker === S.worker?.id);

let draining = false;
async function drainAudio() {
  if (draining || !navigator.onLine || !S.token || !S.caps.stt) return;
  draining = true;
  try {
    for (const j of (await myRecordings()).filter((x) => x.text == null)) {
      try { const r = await transcribe(j); await idb.put({ ...j, text: r.text }); } catch (e) { if (isNetworkError(e) || e.status >= 500) break; }
    }
  } catch { /* no IndexedDB */ } finally { draining = false; }
  if (S.view === 'home') renderWaiting();
}

async function renderWaiting() {
  let jobs = [];
  try { jobs = await myRecordings(); } catch { /* no IndexedDB */ }
  if (S.view !== 'home') return;
  const box = $('#waiting');
  box.hidden = !jobs.length;
  const when = (iso) => new Date(iso).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const row = (j) => el('li', {}, el('button', { type: 'button', class: 'wait-row', onclick: () => openRecording(j) },
    el('div', { class: 'row-top' }, el('b', {}, `${when(j.at)}, ${Math.round(j.secs)} s`),
      el('span', { class: `pill ${j.text == null ? 'pending' : 'low'}` }, t(j.text == null ? 'home.wait_net' : 'home.wait_ready'))),
    j.text ? el('span', { class: 'wait-text' }, j.text) : null));
  box.replaceChildren(...(jobs.length ? [el('h2', {}, t('home.waiting')), el('ul', { class: 'ledger' }, jobs.map(row))] : []));
}

async function openRecording(j) {
  if (j.text == null) {
    try { const r = await transcribe(j); j = { ...j, text: r.text }; await idb.put(j); } catch { toast(t('home.wait_net')); return; }
  }
  if (!j.text) { await idb.del(j.id).catch(() => {}); toast(t('rec.not_heard')); renderWaiting(); return; }
  openRecord(j.vt);
  S.audioId = j.id;
  $('#transcript').value = j.text;
  fill();
}

// ---------- Register ----------
async function openRegister(vt) {
  S.regVt = vt;
  show('register');
  $('#reg-tabs').replaceChildren(...Object.keys(S.schemas).map((k) => el('button', {
    type: 'button', role: 'tab', 'aria-selected': String(k === vt), onclick: () => openRegister(k),
  }, t(`vt.${k}`))));
  $('#reg-title').textContent = t('reg.title', { vt: t(`vt.${vt}`) });
  $('#print-head').textContent = `${S.worker.name} (${S.worker.id}), ${S.worker.village}, ${new Date().toLocaleDateString(locale())}`;
  let rows;
  const me = S.worker.id;
  try {
    rows = (await api(`/api/visits?visit_type=${vt}&limit=500`)).reverse();
    if (S.worker?.id !== me) return; // someone else logged in while this loaded
    store.set(`reg.${vt}`, rows);
  }
  catch { // never opened online: the home screen's copy of recent visits is better than nothing
    rows = store.get(`reg.${vt}`, null) || store.get('recent', []).filter((v) => v.visit_type === vt).reverse();
    toast(t(rows.length ? 'reg.offline_copy' : 'reg.need_net'));
  }
  rows = rows.concat(myQueue().filter((v) => v.visit_type === vt && !rows.some((r) => r.id === v.id))
    .map((v) => ({ ...v, flags: localFlags(v), pending: true })));
  if (S.view !== 'register' || S.regVt !== vt) return;
  const fields = fieldsOf(vt);
  $('#reg-empty').hidden = rows.length > 0;
  $('#reg').replaceChildren(
    el('thead', {}, el('tr', {}, el('th', {}, t('reg.no')), el('th', {}, t('reg.date')),
      fields.map((f) => el('th', {}, fieldLabel(vt, f), f.unit ? el('small', {}, unitLabel(f)) : null)), el('th', {}, t('reg.risk')))),
    el('tbody', {}, rows.map((v, i) => {
      const level = v.flags.some((f) => f.level === 'high') ? 'high' : v.flags.some((f) => f.level === 'medium') ? 'medium' : '';
      return el('tr', { class: level ? `risk-${level}` : '' }, el('td', { class: 'num' }, i + 1),
        el('td', {}, new Date(v.recorded_at).toLocaleDateString(locale())),
        fields.map((f) => el('td', {}, fmt(f, v.fields[f.key]))),
        el('td', {}, v.pending ? el('span', { class: 'pill pending' }, t('home.pending')) : null,
          v.flags.map((f) => el('span', { class: `pill ${f.level}` }, flagTitle(f)))));
    })));
}
$('#print').addEventListener('click', () => window.print());
$('#csv').addEventListener('click', async () => {
  try {
    const res = await api(`/api/visits.csv?visit_type=${S.regVt}`);
    const url = URL.createObjectURL(await res.blob());
    el('a', { href: url, download: `register-${S.regVt}-${S.worker.id}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch { toast(t('reg.csv_need_net')); }
});

// ---------- Guided Q&A & Full-Screen Voice Call ----------
// Asks one question at a time, speaks it aloud, listens automatically for the reply, fills the register row,
// reads the whole row back, and saves on "yes" / "हाँ". Works with zero extra API keys (uses browser speech).
const CONV = {
  active: false, mode: null, seq: 0, callId: null, vt: 'anc', lang: 'en',
  muted: false, speaker: true, rec: null, silence: null, timer: null, t0: 0,
  lastSay: '', state: 'ended', interim: '', finalText: '', savedVisit: null,
};

const convLang = () => (S.lang === 'hi' || speechLang().startsWith('hi') ? 'hi' : 'en');
const convVoiceLang = () => (convLang() === 'hi' ? 'hi-IN' : 'en-IN');

function stopConvRec() {
  clearTimeout(CONV.silence);
  CONV.silence = null;
  if (CONV.rec) {
    const r = CONV.rec;
    CONV.rec = null;
    try { r.onresult = null; r.onend = null; r.onerror = null; r.abort(); } catch { /* ignore */ }
  }
  $('#qa-live').textContent = '';
  $('#vc-live').textContent = '';
}

function setConvState(state) {
  CONV.state = state;
  const label = t(`vc.state_${state}`);
  if (CONV.mode === 'call') {
    const dlg = $('#voice-call-dialog');
    dlg.classList.remove('ringing', 'speaking', 'listening', 'thinking', 'paused', 'ended');
    dlg.classList.add(state);
    $('#vc-status').textContent = label;
  } else if (CONV.mode === 'qa') {
    const badge = $('#qa-state');
    badge.className = `qa-state ${state}`;
    badge.textContent = label;
    const mic = $('#qa-mic');
    mic.classList.toggle('listening', state === 'listening');
    $('#qa-mic-lbl').textContent = t(state === 'listening' ? 'qa.stop_listen' : 'qa.listen');
  }
}

function addConvBubble(who, text) {
  if (!text) return;
  const target = CONV.mode === 'call' ? $('#vc-log') : $('#qa-log');
  const cls = CONV.mode === 'call' ? 'vc-bubble' : 'qa-bubble';
  target.append(el('div', { class: `${cls} ${who}` }, text));
  target.scrollTop = target.scrollHeight;
}

function formatTimer(sec) {
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

function playRingTone() {
  try {
    const ctx = R.ctx || new (window.AudioContext || window.webkitAudioContext)();
    R.ctx = ctx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.05, now + 0.04);
    g.gain.setValueAtTime(0.05, now + 0.65);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.72);
    g.connect(ctx.destination);
    for (const freq of [440, 480]) {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = freq;
      o.connect(g);
      o.start(now);
      o.stop(now + 0.74);
    }
  } catch { /* audio blocked: silent ring is fine */ }
}

async function sayAndWait(text, seq, forceSpeaker) {
  if (!text || seq !== CONV.seq || !CONV.active) return;
  const speakOn = CONV.mode === 'call' ? CONV.speaker : (forceSpeaker || voiceOn());
  if (!speakOn) return;
  const lang = convVoiceLang();
  if (S.caps.tts && navigator.onLine) {
    try {
      let url = voiceCache.get(`${lang}|${text}`);
      if (!url) {
        const res = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text, lang }) });
        url = URL.createObjectURL(await res.blob());
        voiceCache.set(`${lang}|${text}`, url);
      }
      if (seq !== CONV.seq || !CONV.active) return;
      player.src = url;
      await new Promise((resolve) => {
        const done = () => { player.onended = null; player.onerror = null; clearTimeout(tm); resolve(); };
        const tm = setTimeout(done, 18000);
        player.onended = done;
        player.onerror = done;
        player.play().catch(done);
      });
      return;
    } catch { /* fall back to browser voice */ }
  }
  if (!window.speechSynthesis || seq !== CONV.seq || !CONV.active) return;
  const voices = speechSynthesis.getVoices() || [];
  const prefix = lang.slice(0, 2);
  const v = voices.find((x) => x.lang.replace('_', '-').startsWith(lang))
    || voices.find((x) => x.lang.replace('_', '-').startsWith(prefix))
    || voices[0];
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(tm);
      resolve();
    };
    const u = new SpeechSynthesisUtterance(text);
    if (v) u.voice = v;
    u.lang = v ? v.lang : lang;
    u.rate = 0.98;
    u.onend = done;
    u.onerror = done;
    const tm = setTimeout(done, Math.min(18000, Math.max(3000, text.length * 110)));
    try {
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } catch { done(); }
  });
}

function listenForConv(seq) {
  if (seq !== CONV.seq || !CONV.active || CONV.muted) return;
  stopConvRec();
  if (!SR || !navigator.onLine) {
    setConvState('paused');
    const inp = CONV.mode === 'call' ? $('#vc-text') : $('#qa-input');
    inp?.focus();
    return;
  }
  let rec;
  try { rec = new SR(); } catch { setConvState('paused'); return; }
  CONV.rec = rec;
  CONV.interim = '';
  CONV.finalText = '';
  rec.lang = convVoiceLang();
  rec.continuous = true;
  rec.interimResults = true;
  setConvState('listening');
  const liveEl = CONV.mode === 'call' ? $('#vc-live') : $('#qa-live');

  const submitCaptured = () => {
    if (seq !== CONV.seq || !CONV.active) return;
    const heard = [CONV.finalText, CONV.interim].join(' ').replace(/\s+/g, ' ').trim();
    stopConvRec();
    if (heard) sendConvReply(heard, false);
    else setConvState('paused');
  };

  rec.onresult = (e) => {
    if (seq !== CONV.seq || !CONV.active) return;
    let fin = '';
    let inter = '';
    for (let i = 0; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) fin += `${r[0].transcript} `;
      else inter += `${r[0].transcript} `;
    }
    CONV.finalText = fin.trim();
    CONV.interim = inter.trim();
    liveEl.textContent = [CONV.finalText, CONV.interim].filter(Boolean).join(' ');
    clearTimeout(CONV.silence);
    CONV.silence = setTimeout(submitCaptured, 1500);
  };
  rec.onerror = (e) => {
    if (seq !== CONV.seq || !CONV.active) return;
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      toast(t('rec.mic_denied'));
      CONV.muted = true;
      updateMuteUi();
    }
    if (e.error === 'audio-capture') toast(t('rec.mic_busy'));
    stopConvRec();
    setConvState('paused');
  };
  rec.onend = () => {
    if (seq !== CONV.seq || !CONV.active || CONV.rec !== rec) return;
    const heard = [CONV.finalText, CONV.interim].join(' ').replace(/\s+/g, ' ').trim();
    CONV.rec = null;
    clearTimeout(CONV.silence);
    liveEl.textContent = '';
    if (heard) sendConvReply(heard, false);
    else setConvState('paused');
  };
  try { rec.start(); } catch { CONV.rec = null; setConvState('paused'); }
}

function updateMuteUi() {
  const b = $('#vc-mute');
  b.classList.toggle('muted', CONV.muted);
  b.setAttribute('aria-pressed', String(CONV.muted));
  b.querySelector('use').setAttribute('href', CONV.muted ? '#i-mute' : '#i-mic');
  $('#vc-mute-lbl').textContent = t(CONV.muted ? 'vc.unmute' : 'vc.mute');
}

function updateSpeakerUi() {
  const b = $('#vc-speaker');
  b.classList.toggle('off', !CONV.speaker);
  b.setAttribute('aria-pressed', String(CONV.speaker));
  b.querySelector('use').setAttribute('href', CONV.speaker ? '#i-speaker' : '#i-speaker-off');
  $('#vc-speaker-lbl').textContent = t(CONV.speaker ? 'vc.speaker' : 'vc.speaker_off');
}

function renderConvState(res) {
  const prog = res.progress || { done: 0, total: 6 };
  const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
  CONV.lastSay = res.question || res.say || '';

  if (CONV.mode === 'call') {
    $('#vc-bar').style.width = `${pct}%`;
    const fields = res.fields || {};
    const gotSet = new Set(res.got || []);
    const chips = fieldsOf(CONV.vt)
      .filter((f) => fields[f.key] != null && fields[f.key] !== '' && fields[f.key] !== false)
      .map((f) => {
        const val = f.key === 'bp_systolic' && fields.bp_diastolic ? `${fields.bp_systolic}/${fields.bp_diastolic}` : fmt(f, fields[f.key]);
        if (f.key === 'bp_diastolic' && fields.bp_systolic) return null;
        return el('span', { class: `vc-chip${gotSet.has(f.key) ? ' new' : ''}` }, `${short(fieldLabel(CONV.vt, f))}: ${val}`);
      }).filter(Boolean);
    $('#vc-fields').replaceChildren(...chips);
    $('#vc-flags').replaceChildren(...pills(res.flags || []));
    $('#vc-preview').hidden = !chips.length && !(res.flags || []).length;
  } else if (CONV.mode === 'qa') {
    $('#qa-step').textContent = `${prog.done}/${prog.total}`;
    $('#qa-bar').style.width = `${pct}%`;
    $('#qa-question').textContent = res.question || res.say || '';
    if (!S.review) {
      S.review = { fields: {}, flags: [], missing: [], problems: [], unplaced: [], learned: [], engine: 'rules' };
      renderReview(res.fields || {});
    }
    const got = res.got || [];
    merge(res.fields || {}, (k) => got.includes(k));
    got.forEach((k) => { S.edited.add(k); S.heard[k] = res.fields[k]; });
    Object.assign(S.review, { flags: res.flags || [], missing: res.missing || [], problems: [] });
    renderFlags(S.review);
    setStep(res.complete ? 'save' : 'check');
  }
}

async function handleTurnResponse(res, seq) {
  if (seq !== CONV.seq || !CONV.active) return;
  renderConvState(res);
  addConvBubble('bot', res.say);

  if (res.saved) {
    CONV.savedVisit = res.visit || true;
    setConvState('speaking');
    await sayAndWait(res.say, seq, false);
    if (seq !== CONV.seq) return;
    setConvState('ended');
    if (CONV.mode === 'call') {
      clearInterval(CONV.timer);
      $('#vc-controls').hidden = true;
      $('#vc-form').hidden = true;
      $('#vc-done').hidden = false;
      toast(res.say);
    } else {
      toast(res.say);
      stopConv(false);
      await goHome();
    }
    return;
  }

  setConvState('speaking');
  await sayAndWait(res.say, seq, false);
  if (seq !== CONV.seq || !CONV.active) return;
  if (!CONV.muted) listenForConv(seq);
  else setConvState('paused');
}

async function startConv(mode, vt) {
  stopMic({ discard: true });
  stopConv(false);
  hush();
  const seq = ++CONV.seq;
  Object.assign(CONV, {
    active: true, mode, callId: null, vt, lang: convLang(),
    muted: false, speaker: mode === 'call' ? true : voiceOn(),
    lastSay: '', interim: '', finalText: '', savedVisit: null,
  });

  if (mode === 'call') {
    const dlg = $('#voice-call-dialog');
    $('#vc-vt').textContent = t(`vt.${vt}`);
    $('#vc-log').replaceChildren();
    $('#vc-fields').replaceChildren();
    $('#vc-flags').replaceChildren();
    $('#vc-preview').hidden = true;
    $('#vc-controls').hidden = false;
    $('#vc-form').hidden = false;
    $('#vc-done').hidden = true;
    $('#vc-text').value = '';
    $('#vc-bar').style.width = '0%';
    $('#vc-timer').textContent = '00:00';
    $('#vc-phone-link').hidden = !S.caps.call;
    updateMuteUi();
    updateSpeakerUi();
    setConvState('ringing');
    if (!dlg.open) dlg.showModal();
    playRingTone();
    await wait(900);
    if (seq !== CONV.seq || !CONV.active) return;
  } else {
    $('#qa-panel').hidden = false;
    $('#qa-log').replaceChildren();
    $('#qa-input').value = '';
    $('#qa-bar').style.width = '0%';
    $('#qa-step').textContent = '0/6';
    $('#qa-question').textContent = '';
    if (!S.review) {
      S.review = { fields: {}, flags: [], missing: [], problems: [], unplaced: [], learned: [], engine: 'rules' };
      S.edited = new Set();
      S.heard = {};
      renderReview({});
    }
    setConvState('thinking');
    $('#qa-panel').scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
  }

  let res;
  try {
    res = await api('/api/local-call/start', {
      method: 'POST',
      body: JSON.stringify({
        visit_type: vt,
        lang: CONV.lang,
        fields: mode === 'qa' && $('#form')?.elements.length ? collect() : {},
      }),
    });
  } catch (e) {
    toast(isNetworkError(e) ? t('rec.net_needed') : e.message);
    stopConv(false);
    if (mode === 'call' && $('#voice-call-dialog').open) $('#voice-call-dialog').close();
    return;
  }
  if (seq !== CONV.seq || !CONV.active) return;
  CONV.callId = res.call_id;
  if (mode === 'call') {
    CONV.t0 = Date.now();
    clearInterval(CONV.timer);
    CONV.timer = setInterval(() => {
      $('#vc-timer').textContent = formatTimer(Math.floor((Date.now() - CONV.t0) / 1000));
    }, 1000);
  }
  await handleTurnResponse(res, seq);
}

async function sendConvReply(text, skip = false) {
  if (!CONV.active || !CONV.callId) return;
  stopConvRec();
  hush();
  const seq = ++CONV.seq;
  if (skip) addConvBubble('me', t('qa.skipped'));
  else if (text) addConvBubble('me', text);
  setConvState('thinking');
  try {
    const res = await api('/api/local-call/reply', {
      method: 'POST',
      body: JSON.stringify({
        call_id: CONV.callId,
        said: text || '',
        skip,
        fields: CONV.mode === 'qa' && $('#form')?.elements.length ? collect() : null,
      }),
    });
    if (seq !== CONV.seq || !CONV.active) return;
    await handleTurnResponse(res, seq);
  } catch (e) {
    if (seq !== CONV.seq || !CONV.active) return;
    toast(isNetworkError(e) ? t('rec.net_needed') : e.message);
    setConvState('paused');
  }
}

function stopConv(notifyServer = true) {
  const id = CONV.callId;
  CONV.seq += 1;
  CONV.active = false;
  CONV.callId = null;
  stopConvRec();
  clearInterval(CONV.timer);
  CONV.timer = null;
  hush();
  if (notifyServer && id && navigator.onLine) {
    api('/api/local-call/end', { method: 'POST', body: JSON.stringify({ call_id: id }) }).catch(() => {});
  }
  if (CONV.mode === 'qa') $('#qa-panel').hidden = true;
  CONV.mode = null;
}

function openVoiceCall(vt) {
  startConv('call', vt || myVt());
}

async function startQaFromHome(vt) {
  openRecord(vt || myVt());
  await startConv('qa', vt || myVt());
}

$('#qa-start').addEventListener('click', () => startConv('qa', S.vt));
$('#rec-call').addEventListener('click', () => openVoiceCall(S.vt));
$('#qa-stop').addEventListener('click', () => stopConv(true));
$('#qa-skip').addEventListener('click', () => sendConvReply('', true));
$('#qa-repeat').addEventListener('click', async () => {
  if (!CONV.active || !CONV.lastSay) return;
  stopConvRec();
  const seq = ++CONV.seq;
  setConvState('speaking');
  await sayAndWait(CONV.lastSay, seq, true);
  if (seq === CONV.seq && CONV.active && !CONV.muted) listenForConv(seq);
});
$('#qa-mic').addEventListener('click', () => {
  if (!CONV.active) return;
  if (CONV.rec) {
    CONV.muted = true;
    stopConvRec();
    setConvState('paused');
  } else {
    CONV.muted = false;
    listenForConv(CONV.seq);
  }
});
$('#qa-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const val = $('#qa-input').value.trim();
  if (!val) return;
  $('#qa-input').value = '';
  CONV.muted = false;
  sendConvReply(val, false);
});

$('#vc-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const val = $('#vc-text').value.trim();
  if (!val) return;
  $('#vc-text').value = '';
  sendConvReply(val, false);
});
$('#vc-mute').addEventListener('click', () => {
  if (!CONV.active) return;
  CONV.muted = !CONV.muted;
  updateMuteUi();
  if (CONV.muted) { stopConvRec(); if (CONV.state === 'listening') setConvState('paused'); }
  else if (CONV.state === 'paused') listenForConv(CONV.seq);
});
$('#vc-speaker').addEventListener('click', () => {
  CONV.speaker = !CONV.speaker;
  updateSpeakerUi();
  if (!CONV.speaker) hush();
});
$('#vc-skip').addEventListener('click', () => sendConvReply('', true));
function closeVoiceCall() {
  const wasSaved = !!CONV.savedVisit;
  const vt = CONV.vt;
  stopConv(true);
  if ($('#voice-call-dialog').open) $('#voice-call-dialog').close();
  if (wasSaved && S.view === 'home') goHome();
  return vt;
}
$('#vc-hangup').addEventListener('click', closeVoiceCall);
$('#vc-close').addEventListener('click', closeVoiceCall);
$('#voice-call-dialog').addEventListener('cancel', (e) => { e.preventDefault(); closeVoiceCall(); });
$('#vc-view-reg').addEventListener('click', () => {
  const vt = closeVoiceCall();
  openRegister(vt);
});
$('#vc-again').addEventListener('click', () => openVoiceCall(CONV.vt));
$('#vc-real-call').addEventListener('click', () => {
  closeVoiceCall();
  openCall();
});

// ---------- Boot ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
loadLang(S.lang).catch(() => {}).finally(() => {
  if (S.token && S.worker) {
    S.vt = S.regVt = myVt();
    start().catch(() => show('login'));
  } else {
    show('login');
  }
});
