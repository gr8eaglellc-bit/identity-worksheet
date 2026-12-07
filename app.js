(() => {
'use strict';
/* ---------- helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(kid));
  }
  return el;
}
const ICONS = {
  mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  stop: '<svg viewBox="0 0 24 24" class="f"><rect x="6.5" y="6.5" width="11" height="11" rx="2.5" fill="currentColor" stroke="none"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><rect x="6.5" y="5.5" width="4" height="13" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.5" y="5.5" width="4" height="13" rx="1.2" fill="currentColor" stroke="none"/></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
  arrow: '<svg viewBox="0 0 24 24"><path d="M4 12h15M13 6l6 6-6 6"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
};
const icon = n => { const s = h('span', { class: 'ico', 'aria-hidden': 'true' }); s.innerHTML = ICONS[n]; return s; };

const pad = n => String(n).padStart(2, '0');
const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromIso = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmtDay = d => d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const fmtDur = s => `${Math.floor(s / 60)}:${pad(Math.round(s % 60) % 60)}`;

/* ---------- state (text in localStorage) ---------- */
const LS = 'idw.v1', MICFLAG = 'idw.micExplained';
const defaults = () => ({
  v: 1, goal: '', pairs: [{ old: '', new: '' }, { old: '', new: '' }, { old: '', new: '' }],
  memoDate: '', memoWhere: '', startDate: isoOf(new Date()), days: {}, step: 0, focus: false,
});
function loadState() {
  try { const s = JSON.parse(localStorage.getItem(LS)); if (s && s.v === 1) return Object.assign(defaults(), s); } catch (e) {}
  return defaults();
}
let state = loadState();
let storageOk = true;
let saveTimer, savedTimer;
function persist() {
  try { localStorage.setItem(LS, JSON.stringify(state)); storageOk = true; } catch (e) { storageOk = false; }
  flashSaved();
}
function queueSave() { clearTimeout(saveTimer); saveTimer = setTimeout(persist, 300); }
function flashSaved() {
  const el = $('#saved'); if (!el) return;
  el.lastChild.textContent = storageOk ? 'Saved' : 'Not saved (browser storage is off)';
  el.classList.add('show'); clearTimeout(savedTimer);
  savedTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------- audio store (IndexedDB) ---------- */
let dbp;
const db = () => dbp || (dbp = new Promise((res, rej) => {
  if (!window.indexedDB) return rej(new Error('no idb'));
  const r = indexedDB.open('identity-worksheet', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('audio', { keyPath: 'key' });
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
}));
const tx = (mode, fn) => db().then(d => new Promise((res, rej) => {
  const t = d.transaction('audio', mode); const r = fn(t.objectStore('audio'));
  t.oncomplete = () => res(r && r.result); t.onerror = t.onabort = () => rej(t.error);
}));
const dbGet = k => tx('readonly', s => s.get(k));
const dbPut = rec => tx('readwrite', s => s.put(rec));
const dbDel = k => tx('readwrite', s => s.delete(k));
const dbAll = () => tx('readonly', s => s.getAll());
const dbKeys = () => tx('readonly', s => s.getAllKeys());
const dbClear = () => tx('readwrite', s => s.clear());
let audioKeys = new Set();

/* ---------- voice widget ---------- */
const widgets = new Set();
let playingApi = null;
function pickMime() {
  if (!window.MediaRecorder) return '';
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'])
    if (MediaRecorder.isTypeSupported(m)) return m;
  return '';
}
function resample(arr, n) {
  if (!arr.length) return Array(n).fill(0.08);
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * arr.length / n), b = Math.max(a + 1, Math.floor((i + 1) * arr.length / n));
    out.push(Math.max(...arr.slice(a, b)));
  }
  return out;
}
function stopOthers(api) {
  for (const w of widgets) if (w !== api) { w.finishRecording(); w.pausePlayback(); }
}
function voice(key, opts = {}) {
  const { label = 'Say it out loud', hint = '', onchange } = opts;
  const root = h('div', { class: 'voice', 'data-voice': key });
  let meta = null, rec = null, error = '', confirmDel = false, explain = false, audio = null, url = null, playing = false;
  const api = { finishRecording: () => rec && stopRec(false), pausePlayback, destroy };
  widgets.add(api);

  function cleanupAudio() { if (audio) { audio.pause(); audio = null; } if (url) { URL.revokeObjectURL(url); url = null; } playing = false; }
  function destroy() { if (rec) stopRec(false); cleanupAudio(); widgets.delete(api); }
  function pausePlayback() { if (audio && playing) { audio.pause(); playing = false; render(); } }

  dbGet(key).then(m => { meta = m || null; render(); }).catch(() => { render(); });

  function micButton() {
    return h('button', { type: 'button', class: 'mic', 'aria-label': label, onclick: onMicTap }, icon('mic'));
  }
  function onMicTap() {
    error = '';
    if (!localStorage.getItem(MICFLAG)) { explain = true; render(); return; }
    start();
  }
  function render() {
    root.replaceChildren();
    if (rec) return renderRecording();
    if (meta && confirmDel) {
      root.append(h('div', { class: 'confirm', role: 'alertdialog' },
        h('span', {}, 'Remove this voice note?'),
        h('button', { type: 'button', class: 'btn', onclick: doDelete }, 'Remove'),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => { confirmDel = false; render(); } }, 'Keep it')));
      return;
    }
    if (meta) return renderPill();
    if (explain) {
      root.append(h('div', { class: 'voice-explain' },
        h('p', {}, 'Your browser will ask to use your microphone. The recording is saved only in this browser on this device.'),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn', onclick: () => { localStorage.setItem(MICFLAG, '1'); explain = false; start(); } }, 'Continue'),
          h('button', { type: 'button', class: 'linkbtn', onclick: () => { explain = false; render(); } }, 'Not now, I\u2019ll type'))));
      return;
    }
    root.append(h('div', { class: 'voice-row' }, micButton(),
      h('div', { class: 'voice-label' }, h('strong', {}, label), hint ? h('span', { class: 'hint' }, hint) : null)));
    if (error) root.append(h('p', { class: 'voice-msg', role: 'status' }, error));
  }
  function renderPill() {
    const N = 36, peaks = meta.peaks && meta.peaks.length ? meta.peaks : Array(N).fill(0.3);
    const bars = peaks.map(p => h('i', { style: `height:${Math.round(18 + 82 * Math.min(1, p))}%` }));
    const wave = h('div', { class: 'wave', 'aria-hidden': 'true' }, bars);
    const dur = h('span', { class: 'dur' }, fmtDur(meta.duration || 0));
    const play = h('button', {
      type: 'button', class: 'play', 'aria-label': playing ? 'Pause voice note' : 'Play voice note',
      onclick: togglePlay,
    }, icon(playing ? 'pause' : 'play'));
    root.append(h('div', { class: 'pill' }, play, wave, dur,
      h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Re-record', title: 'Re-record', onclick: () => { cleanupAudio(); onMicTap(); } }, icon('redo')),
      h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Delete voice note', title: 'Delete', onclick: () => { cleanupAudio(); confirmDel = true; render(); } }, icon('trash'))));
    if (error) root.append(h('p', { class: 'voice-msg', role: 'status' }, error));
    api.bars = bars; api.dur = dur;
  }
  function togglePlay() {
    if (!audio) {
      url = URL.createObjectURL(meta.blob); const a = audio = new Audio(url);
      a.addEventListener('timeupdate', () => {
        if (audio !== a || !meta) return;
        const f = meta.duration ? Math.min(1, a.currentTime / meta.duration) : 0;
        api.bars && api.bars.forEach((b, i) => b.classList.toggle('on', i < Math.round(f * api.bars.length)));
        api.dur && (api.dur.textContent = fmtDur(a.currentTime));
      });
      a.addEventListener('ended', () => { if (audio !== a) return; playing = false; root.dataset.played = '1'; render(); });
    }
    if (playing) { audio.pause(); playing = false; render(); return; }
    stopOthers(api);
    audio.play().then(() => { playing = true; root.dataset.played = '1'; render(); }).catch(() => { error = 'This browser could not play that recording.'; render(); });
  }
  async function doDelete() {
    confirmDel = false;
    try { await dbDel(key); } catch (e) {}
    meta = null; audioKeys.delete(key); render(); flashSaved(); onchange && onchange();
  }

  async function start() {
    stopOthers(api); cleanupAudio();
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      error = 'This browser can\u2019t record audio here. Typing counts too.'; render(); return;
    }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) {
      error = (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError'))
        ? 'The microphone is blocked. You can allow it in your browser\u2019s site settings, or just type. That counts too.'
        : 'We couldn\u2019t find a microphone. Typing counts too.';
      render(); return;
    }
    const mime = pickMime();
    let mr;
    try { mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); }
    catch (e) { stream.getTracks().forEach(t => t.stop()); error = 'This browser can\u2019t record audio here. Typing counts too.'; render(); return; }
    const r = { mr, stream, chunks: [], samples: [], live: [], t0: performance.now(), save: true, ctx: null, an: null, buf: null };
    try {
      r.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = r.ctx.createMediaStreamSource(stream); r.an = r.ctx.createAnalyser(); r.an.fftSize = 512;
      src.connect(r.an); r.buf = new Uint8Array(r.an.fftSize);
    } catch (e) { r.an = null; }
    mr.ondataavailable = e => { if (e.data && e.data.size) r.chunks.push(e.data); };
    mr.onstop = () => onStopped(r, mime);
    mr.start(250);
    rec = r; render();
    r.iv = setInterval(() => tick(r), 60);
  }
  function level(r) {
    if (!r.an) return 0.15;
    r.an.getByteTimeDomainData(r.buf);
    let s = 0; for (const v of r.buf) { const x = (v - 128) / 128; s += x * x; }
    return Math.min(1, Math.sqrt(s / r.buf.length) * 3.2);
  }
  function tick(r) {
    const l = level(r); r.live.push(l); r.samples.push(l);
    const secs = (performance.now() - r.t0) / 1000;
    if (r.timerEl) r.timerEl.textContent = fmtDur(secs);
    if (r.softEl && secs >= 120) r.softEl.textContent = 'That\u2019s about two minutes. Wrap up whenever you\u2019re ready.';
    const c = r.canvas; if (!c) return;
    const dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    if (c.width !== W * dpr) { c.width = W * dpr; c.height = H * dpr; }
    const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const bw = 4, gap = 3, n = Math.floor(W / (bw + gap)); const view = r.live.slice(-n);
    g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--coral').trim() || '#E07A5F';
    view.forEach((v, i) => {
      const x = W - (view.length - i) * (bw + gap), bh = Math.max(4, v * H);
      g.beginPath(); g.roundRect ? g.roundRect(x, (H - bh) / 2, bw, bh, 2) : g.rect(x, (H - bh) / 2, bw, bh); g.fill();
    });
  }
  function renderRecording() {
    const r = rec;
    r.timerEl = h('b', {}, '0:00'); r.softEl = h('span', {}, 'Tap to stop when you\u2019re done. About two minutes is plenty.');
    r.canvas = h('canvas', { 'aria-hidden': 'true' });
    root.append(h('div', { class: 'rec' },
      h('button', { type: 'button', class: 'mic', 'aria-label': 'Stop recording', onclick: () => stopRec(true) }, icon('stop')),
      h('div', { class: 'rec-body' }, r.canvas, h('div', { class: 'rec-meta' }, r.softEl, r.timerEl))),
      h('p', { class: 'sub', role: 'status', style: 'margin-top:10px' }, 'Recording\u2026 ', hint ? hint : '',
        ' ', h('button', { type: 'button', class: 'linkbtn', onclick: () => stopRec(false, true) }, 'Cancel')));
  }
  function stopRec(save, discard) {
    const r = rec; if (!r) return;
    r.save = !discard; clearInterval(r.iv);
    rec = null;
    if (discard) { render(); }
    r.mr.state !== 'inactive' ? r.mr.stop() : onStopped(r);
  }
  async function onStopped(r, mime) {
    clearInterval(r.iv);
    r.stream.getTracks().forEach(t => t.stop());
    if (r.ctx) r.ctx.close().catch(() => {});
    if (!r.save) { return; }
    const dur = (performance.now() - r.t0) / 1000;
    const blob = new Blob(r.chunks, { type: (r.mr.mimeType || mime || 'audio/webm') });
    if (!blob.size) { error = 'That recording came out empty. Try once more, or type instead.'; render(); return; }
    const m = { key, blob, mime: blob.type, duration: dur, peaks: resample(r.samples, 36), ts: Date.now() };
    try { await dbPut(m); meta = m; audioKeys.add(key); error = ''; }
    catch (e) { error = 'Your browser wouldn\u2019t save the recording (private mode can block this). Typing still saves.'; }
    render(); flashSaved(); onchange && onchange();
  }
  root.__api = api;
  render();
  return root;
}

/* ---------- navigation ---------- */
const main = $('#main');
function steps() {
  const s = [{ t: 'welcome' }, { t: 'aim' }];
  state.pairs.forEach((_, i) => s.push({ t: 'pair', i }));
  s.push({ t: 'memo' }, { t: 'track' });
  return s;
}
function go(i) {
  persist();
  for (const w of [...widgets]) w.destroy();
  const all = steps(); state.step = Math.max(0, Math.min(all.length - 1, i)); queueSave();
  render(); window.scrollTo({ top: 0 }); main.focus({ preventScroll: true });
}
function render() {
  const all = steps(); state.step = Math.min(state.step, all.length - 1);
  const st = all[state.step];
  document.body.classList.toggle('focus', !!state.focus);
  $('#focus').setAttribute('aria-pressed', state.focus ? 'true' : 'false');
  $('#focus').textContent = state.focus ? 'Exit focus' : 'Focus mode';
  $('#tab-ws').setAttribute('aria-current', st.t !== 'track');
  $('#tab-tr').setAttribute('aria-current', st.t === 'track');
  const total = all.length - 1, pct = Math.round(state.step / total * 100);
  $('#plabel').textContent = state.step === 0 ? 'Start here' : `Prompt ${state.step} of ${total}`;
  $('#pfill').style.width = pct + '%';
  $('#pbar').setAttribute('aria-valuenow', pct);
  main.replaceChildren(); const scr = h('section', { class: 'screen' }); main.append(scr);
  ({ welcome, aim, pair, memo, track })[st.t](scr, st, all);
  renderFooter();
}
const navRow = (scr, all, nextLabel, nextFn) => {
  const backable = state.step > 0;
  scr.append(h('div', { class: 'nav' },
    backable ? h('button', { type: 'button', class: 'linkbtn', onclick: () => go(state.step - 1) }, 'Back') : h('span'),
    nextFn !== null ? h('button', { type: 'button', class: 'btn', onclick: nextFn || (() => go(state.step + 1)) }, nextLabel || 'Next', icon('arrow')) : null));
};
function autogrow(t) { t.style.height = 'auto'; t.style.height = Math.max(t.scrollHeight + 2, 104) + 'px'; }
function textarea(id, val, ph, onInput, rows) {
  const t = h('textarea', { id, placeholder: ph || '', rows: rows || 3, 'aria-describedby': id === 'goal' ? 'goal-d' : null });
  t.value = val || '';
  t.addEventListener('input', () => { autogrow(t); onInput(t.value); queueSave(); });
  requestAnimationFrame(() => autogrow(t));
  return t;
}

/* ---------- screens ---------- */
function welcome(scr, st, all) {
  scr.append(
    h('h1', {}, '30-Day New Identity Worksheet'),
    h('p', { class: 'lead' }, 'A calm, step-by-step way to name the beliefs you\u2019re ready to put down, practice the ones you want to live from, and notice one small piece of evidence each day.'),
    h('ol', { class: 'steps' },
      h('li', {}, h('b', {}, 'Start with 3 pairs today. '), 'Write an old belief, then what the version of you who already lives your goal would believe. You can add more later, up to 10.'),
      h('li', {}, h('b', {}, 'Say your new beliefs out loud once. '), 'Record them here, or use any voice-memo app and note where it is.'),
      h('li', {}, h('b', {}, 'Each day, give your brain one piece of evidence. '), 'One decision or one action as the new you. Note it on the 30-day tracker.'),
      h('li', {}, h('b', {}, 'Listen morning and night if you can. '), 'A day still counts if you did the evidence and missed a listen. Two missed days don\u2019t reset anything.')),
    h('div', { class: 'note' }, h('p', { class: 'small' }, 'Your notes and voice recordings stay in this browser on this device. Nothing is uploaded.')));
  navRow(scr, all, 'Let\u2019s start');
}
function aim(scr, st, all) {
  scr.append(
    h('h2', {}, 'My 30-day aim'),
    h('p', { class: 'sub', id: 'goal-d' }, 'One line about what you\u2019re working toward. It\u2019s yours, and you can change it any time.'),
    h('div', { class: 'field' },
      h('label', { class: 'lbl sr', for: 'goal' }, 'My 30-day aim'),
      textarea('goal', state.goal, 'Write your aim in your own words', v => state.goal = v, 2),
      voice('aim', { hint: 'Say it like it\u2019s already true' })));
  navRow(scr, all);
}
const EXAMPLES = [
  ['I always start things and never finish.', 'I finish what matters, one small step at a time.'],
  ['I\u2019m behind everyone else.', 'I move at my own pace, and my pace is enough.'],
  ['Rest means I\u2019m being lazy.', 'Rest is part of how I do good work.'],
];
function pair(scr, st, all) {
  const i = st.i, p = state.pairs[i], week1 = i < 3;
  const old = textarea('old' + i, p.old, 'A belief that keeps you where you are', v => { p.old = v; }, 3);
  const nw = textarea('new' + i, p.new, 'What the version of you living your goal believes', v => { p.new = v; mark(); }, 3);
  const mark = () => old.classList.toggle('struck', !!p.new.trim() && document.activeElement !== old);
  old.addEventListener('blur', mark); old.addEventListener('focus', mark); mark();
  scr.append(
    h('h2', {}, `Belief pair ${i + 1}`),
    h('p', { class: 'sub' }, week1 ? 'Week 1: start here. Three pairs is plenty for today.' : 'Optional: add this later, whenever you\u2019re ready.'),
    h('div', { class: 'pair' },
      h('div', { class: 'col old' }, h('label', { class: 'tag', for: 'old' + i }, 'Old identity'), old,
        voice(`pair-${i}-old`, { hint: 'Say the old belief out loud' })),
      h('div', { class: 'arrow', 'aria-hidden': 'true' }, icon('arrow')),
      h('div', { class: 'col new' }, h('label', { class: 'tag', for: 'new' + i }, 'New identity'), nw,
        voice(`pair-${i}-new`, { hint: 'Say it like it\u2019s already true' }))));
  const ex = h('details', { class: 'examples' }, h('summary', {}, 'See example pairs'),
    h('p', { class: 'sub', style: 'margin-top:6px' }, 'Only use these if they\u2019re actually true for you.'),
    EXAMPLES.map(([o, n]) => h('div', { class: 'ex' },
      h('div', {}, h('small', {}, 'Old'), o, h('small', {}, 'New'), n),
      h('button', { type: 'button', class: 'linkbtn', onclick: () => { p.old = o; p.new = n; old.value = o; nw.value = n; autogrow(old); autogrow(nw); mark(); queueSave(); } }, 'Use this'))));
  scr.append(ex);
  const last = i === state.pairs.length - 1;
  navRow(scr, all, last ? 'Next: your voice memo' : 'Next');
  if (last && state.pairs.length < 10)
    scr.append(h('button', { type: 'button', class: 'linkbtn addpair nofocus', onclick: () => { state.pairs.push({ old: '', new: '' }); go(state.step + 1); } }, icon('plus'), ' Add another belief'));
}
function memo(scr, st, all) {
  const news = state.pairs.map(p => p.new.trim()).filter(Boolean);
  scr.append(h('h2', {}, 'Your voice memo'),
    h('p', { class: 'sub' }, 'Record yourself saying your new beliefs once, out loud, as if they\u2019re already true. Then you can listen back each morning and night.'));
  if (news.length) scr.append(h('ul', { class: 'belief-list' }, news.map(n => h('li', {}, n))));
  else scr.append(h('div', { class: 'note' }, h('p', {}, 'Write at least one new belief first. Use Back to find your pairs.')));
  scr.append(h('div', { class: 'field' }, voice('memo', { label: 'Record your new beliefs', hint: 'Say it like it\u2019s already true', onchange: () => {
    if (audioKeys.has('memo') && !state.memoDate) { state.memoDate = isoOf(new Date()); const e1 = $('#memoDate'); if (e1) e1.value = state.memoDate; }
    if (audioKeys.has('memo') && !state.memoWhere) { state.memoWhere = 'Saved in this app'; const e2 = $('#memoWhere'); if (e2) e2.value = state.memoWhere; }
    persist();
  } })));
  const d = h('input', { type: 'date', id: 'memoDate' }); d.value = state.memoDate;
  d.addEventListener('input', () => { state.memoDate = d.value; queueSave(); });
  const w = h('input', { type: 'text', id: 'memoWhere', placeholder: 'App or file name' }); w.value = state.memoWhere;
  w.addEventListener('input', () => { state.memoWhere = w.value; queueSave(); });
  scr.append(h('div', { class: 'row2 field' },
    h('div', {}, h('label', { class: 'lbl', for: 'memoDate' }, 'Date I recorded the new beliefs'), d),
    h('div', {}, h('label', { class: 'lbl', for: 'memoWhere' }, 'Where the recording is'), w)),
    h('div', { class: 'note nofocus' }, h('p', { class: 'small' }, 'Listen each morning and night for 30 days if you can. Telling your brain who you\u2019re becoming is half of it. Showing it a little evidence each day is the other half. When an old thought comes up, notice it as the old identity and choose the new one.')));
  navRow(scr, all, 'Next: your 30 days');
}

/* tracker */
let selDay = null;
const dayState = n => state.days[n] || (state.days[n] = {});
const counted = n => { const d = state.days[n] || {}; return d.did === 'yes' || !!(d.evidence || '').trim() || audioKeys.has(`day-${n}-evidence`); };
function todayIndex() {
  const t = fromIso(isoOf(new Date())), s = fromIso(state.startDate);
  return Math.round((t - s) / 86400000); // 0-based; may be <0 or >29
}
function streak() {
  let end = Math.min(todayIndex(), 29); if (end < 0) return 0;
  if (!counted(end + 1)) end--;
  let n = 0; while (end >= 0 && counted(end + 1)) { n++; end--; }
  return n;
}
function track(scr, st, all) {
  scr.append(h('h2', {}, '30-day evidence tracker'),
    h('p', { class: 'sub' }, 'Give your brain at least one piece of evidence a day that you\u2019re becoming this person. A day counts if you did the evidence, even if you missed a listen. Two missed days don\u2019t reset anything.'),
    h('div', { class: 'summary', id: 'summary', 'aria-live': 'polite' }));
  const grid = h('div', { class: 'dots', id: 'dots', role: 'group', 'aria-label': '30 days' });
  scr.append(grid,
    h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'g' }), 'Counted'), h('span', {}, h('i'), 'Open')),
    h('p', { class: 'sub', style: 'text-align:center;margin:0 auto 24px' }, 'Days 1 to 7 are Week 1. The rest are here when you\u2019re ready. Tap any day to check in.'),
    h('div', { id: 'checkin' }));
  const sd = h('input', { type: 'date', id: 'startDate' }); sd.value = state.startDate;
  sd.addEventListener('change', () => { if (sd.value) { state.startDate = sd.value; persist(); renderGrid(); renderCheckin(); } });
  scr.append(h('div', { class: 'field nofocus', style: 'max-width:260px;margin-top:28px' }, h('label', { class: 'lbl', for: 'startDate' }, 'Day 1 is'), sd));
  const ti = todayIndex(); selDay = (ti >= 0 && ti <= 29) ? ti + 1 : null;
  renderGrid(); renderCheckin();
  navRow(scr, all, null, null);
}
function renderGrid() {
  const grid = $('#dots'); if (!grid) return;
  grid.replaceChildren();
  const ti = todayIndex(), s = fromIso(state.startDate);
  for (let n = 1; n <= 30; n++) {
    const date = new Date(s.getFullYear(), s.getMonth(), s.getDate() + n - 1);
    const future = n - 1 > ti, isToday = n - 1 === ti, done = counted(n);
    const b = h('button', {
      type: 'button', 'data-day': n,
      class: `dot${done ? ' done' : ''}${isToday ? ' today' : ''}${future ? ' future' : ''}${selDay === n ? ' sel' : ''}`,
      'aria-label': `Day ${n}, ${fmtDay(date)}${isToday ? ', today' : ''}${done ? ', counted' : future ? ', not yet' : ', open'}`,
      'aria-pressed': selDay === n ? 'true' : 'false',
      'aria-disabled': future ? 'true' : null,
      onclick: () => { if (future) return; selDay = n; renderGrid(); renderCheckin(true); },
    }, String(n));
    grid.append(b);
  }
  const total = [...Array(30)].filter((_, i) => counted(i + 1)).length, run = streak();
  $('#summary').replaceChildren(h('span', {}, h('b', {}, total), ' of 30 days counted'),
    h('span', {}, run > 0 ? [h('b', {}, run), run === 1 ? ' day in a row' : ' days in a row'] : 'Your next day starts fresh'));
}
function renderCheckin(scroll) {
  const box = $('#checkin'); if (!box) return;
  for (const w of [...widgets]) if (w.inCheckin) w.destroy();
  box.replaceChildren();
  if (!selDay) { box.append(h('p', { class: 'muted' }, 'Tap a day to check in.')); return; }
  const n = selDay, d = dayState(n), s = fromIso(state.startDate);
  const date = new Date(s.getFullYear(), s.getMonth(), s.getDate() + n - 1);
  const warm = h('p', { class: 'warm', 'aria-live': 'polite' });
  const upd = () => {
    warm.textContent = counted(n) ? 'You showed up today. That counts.' : d.did === 'no' ? 'That\u2019s okay. One small action tomorrow is enough.' : '';
    renderGrid();
  };
  const seg = (field, opts) => {
    const wrap = h('div', { class: 'seg', role: 'group' });
    opts.forEach(([val, txt]) => {
      const b = h('button', { type: 'button', class: 'chip', 'aria-pressed': d[field] === val ? 'true' : 'false', onclick: () => {
        d[field] = d[field] === val ? '' : val; persist();
        [...wrap.children].forEach((c, i) => c.setAttribute('aria-pressed', d[field] === opts[i][0] ? 'true' : 'false')); upd();
      } }, txt);
      wrap.append(b);
    });
    return wrap;
  };
  const evid = textarea('evidence', d.evidence, 'One decision or action, big or small', v => { d.evidence = v; });
  evid.addEventListener('input', () => { clearTimeout(evid._t); evid._t = setTimeout(upd, 400); });
  const thought = textarea('thought', d.thought, 'Optional', v => { d.thought = v; }, 2);
  const v = voice(`day-${n}-evidence`, { label: 'Say it out loud', hint: 'Or leave a quick voice note', onchange: upd });
  v.__api.inCheckin = true;
  box.append(h('div', { class: 'checkin', id: 'checkin-card', tabindex: '-1' },
    h('h3', {}, `Day ${n} \u00b7 ${fmtDay(date)}`),
    warm,
    h('p', { class: 'q' }, 'Did you do one thing as the new you today?'), seg('did', [['yes', 'Yes'], ['no', 'Not today']]),
    h('div', { class: 'field', style: 'margin-top:14px' }, h('label', { class: 'lbl', for: 'evidence' }, 'Today\u2019s evidence (optional)'),
      h('p', { class: 'sub', id: 'evidence-d' }, 'Typing or a voice note counts as done.'), evid, v),
    h('p', { class: 'q' }, 'Did you listen to your voice memo?'),
    h('div', { class: 'seg', role: 'group' },
      ...[['am', 'Morning'], ['pm', 'Night']].map(([k, t]) => h('button', { type: 'button', class: 'chip', 'aria-pressed': d[k] ? 'true' : 'false', onclick: e => { d[k] = !d[k]; e.currentTarget.setAttribute('aria-pressed', d[k] ? 'true' : 'false'); persist(); } }, t))),
    h('p', { class: 'sub', style: 'margin-top:4px' }, 'Missed a listen? The day still counts.'),
    h('div', { class: 'field', style: 'margin-top:18px' }, h('label', { class: 'lbl', for: 'thought' }, 'An old thought that came up'), thought),
    h('p', { class: 'q' }, 'Did you choose the new identity?'), seg('chose', [['yes', 'Yes'], ['no', 'Not this time']])));
  upd();
  if (scroll) $('#checkin-card').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

/* ---------- footer, export, print, reset ---------- */
function renderFooter() {
  const f = $('#foot'); f.replaceChildren();
  const tools = h('div', { class: 'tools' },
    h('button', { type: 'button', class: 'linkbtn', id: 'export', onclick: exportJson }, 'Export (JSON)'),
    h('button', { type: 'button', class: 'linkbtn', id: 'print', onclick: () => { buildPrint(); window.print(); } }, 'Print or save as PDF'),
    h('button', { type: 'button', class: 'linkbtn', id: 'reset', onclick: showReset }, 'Reset'));
  f.append(tools, h('div', { id: 'resetbox' }),
    h('p', {}, 'Your notes and voice recordings stay in this browser on this device. Nothing is uploaded. Clearing your browser data removes them, so export now and then if you want a copy.'),
    h('p', {}, 'This is a personal-growth and self-organization tool inspired by a publicly shared exercise. It is not medical or psychological advice and does not diagnose, treat, or cure ADHD or any condition.'),
    h('p', {}, 'Inspired by a TikTok exercise from Dr. Sana Chaudhry (@dr.sana_c).'));
}
function showReset() {
  const box = $('#resetbox');
  box.replaceChildren(h('div', { class: 'confirm', role: 'alertdialog' },
    h('span', {}, 'Clear everything on this device, including voice notes? This can\u2019t be undone.'),
    h('button', { type: 'button', class: 'btn', id: 'reset-yes', onclick: doReset }, 'Yes, clear it'),
    h('button', { type: 'button', class: 'btn ghost', onclick: () => box.replaceChildren() }, 'Keep my work')));
}
async function doReset() {
  for (const w of [...widgets]) w.destroy();
  try { await dbClear(); } catch (e) {}
  audioKeys = new Set(); localStorage.removeItem(LS); state = defaults(); persist(); selDay = null; render();
}
const blobToDataUrl = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
async function exportJson() {
  persist();
  const audio = {};
  try { for (const r of await dbAll()) audio[r.key] = { mime: r.mime, duration: r.duration, recordedAt: new Date(r.ts).toISOString(), dataUrl: await blobToDataUrl(r.blob) }; } catch (e) {}
  const out = { app: '30-Day New Identity Worksheet', exportedAt: new Date().toISOString(), worksheet: state, voiceNotes: audio };
  const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' })), download: `identity-worksheet-${isoOf(new Date())}.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function buildPrint() {
  const r = $('#printRoot'), s = fromIso(state.startDate), yn = v => v === 'yes' ? 'Yes' : v === 'no' ? 'No' : '';
  const vn = k => audioKeys.has(k) ? ' (voice note recorded)' : '';
  r.replaceChildren(
    h('h1', {}, '30-Day New Identity Worksheet'),
    h('h2', {}, 'My 30-day aim'), h('p', {}, (state.goal || '\u2014') + vn('aim')),
    h('h2', {}, 'Old identity and new identity'),
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Old identity'), h('th', {}, 'New identity'))),
      h('tbody', {}, state.pairs.map((p, i) => h('tr', {}, h('td', {}, i + 1), h('td', {}, p.old + vn(`pair-${i}-old`)), h('td', {}, p.new + vn(`pair-${i}-new`)))))),
    h('h2', {}, 'Voice memo'),
    h('p', {}, `Date recorded: ${state.memoDate || '\u2014'}. Where it is: ${state.memoWhere || '\u2014'}.${vn('memo')}`),
    h('h2', {}, '30-day evidence tracker'),
    h('table', {}, h('thead', {}, h('tr', {}, ['Day', 'Date', 'Morning listen', 'Night listen', 'Evidence', 'Old thought', 'Chose new identity', 'Counted'].map(t => h('th', {}, t)))),
      h('tbody', {}, [...Array(30)].map((_, i) => { const n = i + 1, d = state.days[n] || {}, dt = new Date(s.getFullYear(), s.getMonth(), s.getDate() + i);
        return h('tr', {}, h('td', {}, n), h('td', {}, fmtDay(dt)), h('td', {}, d.am ? 'Yes' : ''), h('td', {}, d.pm ? 'Yes' : ''),
          h('td', {}, (d.evidence || '') + vn(`day-${n}-evidence`)), h('td', {}, d.thought || ''), h('td', {}, yn(d.chose)), h('td', {}, counted(n) ? 'Yes' : '')); }))),
    h('p', {}, 'Personal-growth and self-organization tool. Not medical or psychological advice.'));
}
window.addEventListener('beforeprint', buildPrint);

/* ---------- boot ---------- */
$('#tab-ws').addEventListener('click', () => go(state.step === steps().length - 1 ? 1 : state.step || 1));
$('#tab-tr').addEventListener('click', () => go(steps().length - 1));
$('#focus').addEventListener('click', () => { state.focus = !state.focus; persist(); render(); });
window.addEventListener('pagehide', () => { for (const w of widgets) w.finishRecording(); persist(); });
dbKeys().then(k => { audioKeys = new Set(k); }).catch(() => {}).finally(() => { render(); });
window.__idw = { get state() { return state; } };
})();
