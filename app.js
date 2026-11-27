'use strict';

const GAP_MINUTES = 10;
const MAX_RESULTS = 500;

const $ = (id) => document.getElementById(id);
const els = {
  select: $('meetingSelect'), liveBadge: $('liveBadge'), video: $('videoLink'), banner: $('banner'),
  search: $('searchInput'), matchInfo: $('matchInfo'), prev: $('prevMatch'), next: $('nextMatch'),
  filterOnly: $('filterOnly'), follow: $('followLive'),
  status: $('status'), transcript: $('transcript'), jumpNew: $('jumpNew'),
  copySel: $('copySel'), copyMatches: $('copyMatches'), copyAll: $('copyAll'), saveTxt: $('saveTxt'),
  withTime: $('withTime'),
  rosterForm: $('rosterForm'), rosterInput: $('rosterInput'), roster: $('roster'), detected: $('detected'),
  applyAll: $('applyAllSuggest'), baseRoster: $('baseRoster'), guessQA: $('guessQA'),
  fixInput: $('fixInput'), fixSave: $('fixSave'), autoName: $('autoName'), fixCount: $('fixCount'),
  results: $('results'), resultCount: $('resultCount'),
  pop: $('popover'), popInput: $('popInput'), popList: $('popList'), popClear: $('popClear'),
  toast: $('toast'), rename: $('renameMeeting'), saveHwpx: $('saveHwpx'), hwpxDept: $('hwpxDept'),
  capOn: $('capOn'), capStatus: $('capStatus'), capUrl: $('capUrl'), capUrlSave: $('capUrlSave'),
  exportBtn: $('exportArchive'), importBtn: $('importArchive'), importFile: $('importFile'),
};

const state = {
  meetings: [],
  current: null,      // meeting object
  segs: [],           // [{n, t, at}] sorted by n
  byN: new Map(),     // n -> seg
  lineEl: new Map(),  // n -> element
  assign: {},         // n -> speaker label (speaker changes from this line on)
  roster: [],
  orgNames: {},       // 기관장 직함 -> 본문 인사말에서 알게 된 이름
  fixRules: [], autoName: true,
  guessQA: true, guesses: new Set(), // 질의응답 추정으로 나온 제안 (n)
  suggestions: new Map(), // n -> label
  terms: [], regex: null,
  matches: [],        // ns
  cur: -1,
  selected: new Set(),
  anchor: null, active: null,
  unseen: 0,
  loadToken: 0,
};

/* ---------- utils ---------- */
const timeFmt = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const hms = (iso) => (iso ? timeFmt.format(new Date(iso)) : '');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function store(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* storage unavailable */ }
}
function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}

let toastTimer;
function toast(msg, action) {
  els.toast.innerHTML = esc(msg);
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn small'; b.style.marginLeft = '10px'; b.textContent = action.label;
    b.onclick = () => { action.run(); els.toast.hidden = true; };
    els.toast.append(b);
  }
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, action ? 6000 : 2200);
}

/* ---------- local archive (IndexedDB) ---------- */
// Captions are kept only in this browser: meetings {id, subject, conf_date, segment_count, nextN, updated}
// and segments {mid, n, t, at}.
const DB = (() => {
  let opening;
  const open = () => opening || (opening = new Promise((resolve, reject) => {
    const req = indexedDB.open('munche-minutes', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('meetings', { keyPath: 'id' });
      db.createObjectStore('segs', { keyPath: ['mid', 'n'] }).createIndex('mid', 'mid');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  async function run(stores, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const req = fn(tx);
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  return {
    meetings: () => run('meetings', 'readonly', (tx) => tx.objectStore('meetings').getAll()),
    segs: (mid) => run('segs', 'readonly', (tx) => tx.objectStore('segs').index('mid').getAll(mid)),
    save: (meeting, rows) => run(['meetings', 'segs'], 'readwrite', (tx) => {
      if (meeting) tx.objectStore('meetings').put(meeting);
      const s = tx.objectStore('segs');
      for (const r of rows) s.put(r);
    }),
  };
})();

// Strip runtime-only fields before writing a meeting record.
const meetingRecord = (m) => ({
  id: m.id, subject: m.subject, conf_date: m.conf_date, segment_count: m.segment_count, nextN: m.nextN, updated: m.updated,
});
function asMeeting(rec) { return { ...rec, xcgcd: rec.id, collecting: false }; }
const kstDate = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(d);

/* ---------- meetings ---------- */
async function loadMeetings(initial) {
  let recs = [];
  try { recs = await DB.meetings(); } catch (e) {
    if (initial) toast('이 브라우저에서 저장소(IndexedDB)를 쓸 수 없어, 새로고침하면 받은 자막이 사라집니다.');
  }
  const known = new Map(state.meetings.map((m) => [m.id, m]));
  for (const r of recs) {
    const m = known.get(r.id);
    if (m) { if (m !== cap.meeting) Object.assign(m, r); } else known.set(r.id, asMeeting(r));
  }
  state.meetings = [...known.values()].sort((a, b) => String(b.id).localeCompare(String(a.id)));
  markLive();
  renderMeetingSelect();

  if (initial) {
    const fromHash = decodeURIComponent(location.hash.slice(1));
    const pick = state.meetings.find((m) => m.id === fromHash) || state.meetings[0];
    if (pick) selectMeeting(pick.id);
    else setStatus('아직 받은 자막이 없습니다. 문체위 생중계가 시작되면 자동으로 받아 이 브라우저에 저장합니다.');
  }
}

function showBanner(text, actionLabel, action) {
  els.banner.innerHTML = `<span>${esc(text)}</span>`;
  if (actionLabel) {
    const b = document.createElement('button');
    b.className = 'btn small'; b.textContent = actionLabel; b.onclick = action;
    els.banner.append(b);
  }
  els.banner.hidden = false;
}

function renderMeetingSelect() {
  const cur = state.current?.id;
  els.select.innerHTML = state.meetings.map((m) => {
    const label = `${m.collecting ? '● 생중계 · ' : ''}${m.conf_date || '날짜미상'} ${m.subject} (${m.segment_count.toLocaleString()}줄)`;
    return `<option value="${esc(m.id)}"${m.id === cur ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');
  els.select.disabled = !state.meetings.length;
}

function updateMeetingChrome() {
  const m = state.current;
  const waiting = !m?.collecting && m && m === cap.meeting && cap.status === 'open';
  els.liveBadge.hidden = !m?.collecting && !waiting;
  els.liveBadge.textContent = m?.collecting ? '● 생중계' : '⏸ 자막 대기';
  els.liveBadge.classList.toggle('paused', !!waiting);
  els.video.href = 'https://assembly.webcast.go.kr/main/';
  els.video.hidden = false;
  els.rename.hidden = !m;
  document.title = `${m?.collecting ? '● ' : ''}문체위 실시간 속기 - 한국관광공사 상황반`;
}

async function selectMeeting(id) {
  const m = state.meetings.find((x) => x.id === id);
  if (!m) return;
  const token = ++state.loadToken;
  state.current = m;
  state.segs = []; state.byN = new Map();
  state.selected.clear(); state.active = null; state.anchor = null; state.unseen = 0;
  state.assign = load(`munche.assign.${id}`, {});
  els.select.value = id;
  history.replaceState(null, '', `#${encodeURIComponent(id)}`);
  updateMeetingChrome();
  els.transcript.innerHTML = '';
  setStatus('속기를 불러오는 중…');

  try {
    await flushCapture();
    const rows = await DB.segs(id);
    if (token !== state.loadToken) return;
    mergeSegments(rows);
    // Captions that arrived while the archive was being read.
    if (m === cap.meeting) mergeSegments([...cap.rows.values()]);
  } catch (e) {
    if (token !== state.loadToken) return;
    if (m === cap.meeting) mergeSegments([...cap.rows.values()]);
    else { setStatus(`저장된 속기를 읽지 못했습니다 (${e.message}).`); return; }
  }
  setStatus(state.segs.length ? '' : '아직 속기가 없습니다.');
  renderAll();
  if (m.collecting && els.follow.checked) scrollToBottom();
  else window.scrollTo(0, 0);
  updateBanner();
}

function setStatus(text) { els.status.textContent = text; }

/* ---------- segments ---------- */
// Returns segments that are new (not previously known). Existing ones whose text changed are updated in place.
function mergeSegments(list) {
  const added = [];
  for (const raw of list) {
    if (raw == null || raw.n == null || !raw.t) continue;
    const prev = state.byN.get(raw.n);
    const text = String(raw.t).trim();
    if (prev) {
      if (prev.raw !== text) { prev.raw = text; prev.t = correctText(text); const el = state.lineEl.get(raw.n); if (el) fillLine(el, prev); }
      continue;
    }
    const seg = { n: raw.n, raw: text, t: correctText(text), at: raw.at };
    state.byN.set(seg.n, seg);
    added.push(seg);
  }
  if (added.length) {
    const lastN = state.segs.length ? state.segs[state.segs.length - 1].n : -Infinity;
    state.segs.push(...added);
    if (added.some((s) => s.n < lastN)) state.segs.sort((a, b) => a.n - b.n);
    else added.sort((a, b) => a.n - b.n);
  }
  return added;
}

// Live captions for the meeting on screen.
function ingest(rows) {
  if (!state.current) return;
  const wasNearBottom = nearBottom();
  const lastBefore = state.segs[state.segs.length - 1]?.n;
  const added = mergeSegments(rows);
  if (!added.length) return;
  setStatus('');
  computeSuggestions();
  // Out-of-order arrival is rare; fall back to a full render when it happens.
  if (lastBefore != null && added[0].n < lastBefore) renderAll(true);
  else appendLines(added);
  refreshSearch(false);
  renderDetected();
  updateFixCount();
  if (els.follow.checked && wasNearBottom) scrollToBottom();
  else { state.unseen += added.length; showJumpNew(); }
}

/* ---------- live capture: 국회 인터넷의사중계 AI 자막 WebSocket ---------- */
// The webcast player gets this address from live_play.asp (xsami) and appends /hls for the HLS player.
// Messages: {segment, transcript, transcripts: [[화자구분, 문장], ...], final}. A segment is re-sent as it is refined.
const WS_DEFAULT = 'wss://smiai.webcast.go.kr:8091/aistt/munche/hls';
const LIVE_IDLE_MS = 90000; // no caption for this long → 자막 대기
const FLUSH_MS = 1500;
const cap = {
  url: load('munche.wsUrl', WS_DEFAULT),
  on: load('munche.capture', true),
  ws: null,
  status: 'off',        // off | connecting | open | other-tab
  owner: false,         // this tab holds the capture lock
  lastMsg: 0, received: 0,
  conn: 0, retry: 0, retryTimer: null,
  meeting: null,        // meeting receiving captions
  segMap: new Map(),    // `${conn}:${segment}` -> row
  rows: new Map(),      // n -> row (this session, capture meeting)
  pending: new Map(),   // n -> row not yet written
  flushTimer: null,
  releaseLock: null,
};
const bc = 'BroadcastChannel' in window ? new BroadcastChannel('munche-capture') : null;

function captionText(msg) {
  let t = Array.isArray(msg.transcripts)
    ? msg.transcripts.map((x) => String(x?.[1] ?? '').trim().replace(/^-\s*/, '')).filter(Boolean).join(' ')
    : String(msg.transcript ?? '');
  t = t.replace(/&nbsp;/g, ' ').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return t;
}

function captureMeeting() {
  const today = kstDate();
  if (cap.meeting?.conf_date === today) return cap.meeting;
  // A new day starts a new meeting; captions already mapped belong to the old one.
  flushCapture();
  cap.segMap.clear(); cap.rows.clear();
  const id = `${today}-1`;
  let m = state.meetings.find((x) => x.id === id);
  if (!m) {
    m = asMeeting({ id, subject: '문체위 회의', conf_date: today, segment_count: 0, nextN: 1, updated: new Date().toISOString() });
    state.meetings.unshift(m);
    state.meetings.sort((a, b) => String(b.id).localeCompare(String(a.id)));
  }
  cap.meeting = m;
  return m;
}

function onCaption(msg) {
  if (msg == null || msg.segment == null) return;
  const text = captionText(msg);
  if (!text) return;
  const m = captureMeeting();
  const key = `${cap.conn}:${msg.segment}`;
  let row = cap.segMap.get(key);
  const isNew = !row;
  if (isNew) {
    row = { mid: m.id, n: m.nextN++, t: text, at: new Date().toISOString() };
    cap.segMap.set(key, row);
    cap.rows.set(row.n, row);
    m.segment_count++;
  } else if (row.t === text) {
    return;
  } else {
    row.t = text;
  }
  m.updated = new Date().toISOString();
  cap.pending.set(row.n, row);
  if (!cap.flushTimer) cap.flushTimer = setTimeout(flushCapture, FLUSH_MS);
  cap.lastMsg = Date.now(); cap.received++;
  bc?.postMessage({ type: 'rows', meeting: meetingRecord(m), rows: [row] });

  const wasLive = m.collecting;
  markLive();
  if (!wasLive || isNew) renderMeetingSelect();
  if (state.current === m) ingest([row]);
  else if (!state.current) selectMeeting(m.id);
  updateBanner();
  renderCapture();
}

async function flushCapture() {
  clearTimeout(cap.flushTimer); cap.flushTimer = null;
  if (!cap.meeting || !cap.pending.size) return;
  const rows = [...cap.pending.values()];
  cap.pending.clear();
  try { await DB.save(meetingRecord(cap.meeting), rows); } catch { /* kept in memory for this session */ }
}

function markLive() {
  const live = cap.owner && cap.status === 'open' && Date.now() - cap.lastMsg < LIVE_IDLE_MS;
  for (const m of state.meetings) m.collecting = live && m === cap.meeting;
  if (state.current) updateMeetingChrome();
}

function updateBanner() {
  const m = cap.meeting;
  if (m?.collecting && state.current !== m) {
    showBanner(`문체위 생중계 자막 수신 중: ${m.conf_date} ${m.subject}`, '이동', () => selectMeeting(m.id));
  } else {
    els.banner.hidden = true;
  }
}

function connect() {
  clearTimeout(cap.retryTimer); cap.retryTimer = null;
  if (!cap.on || !cap.owner) return;
  try { cap.ws?.close(); } catch { /* already closed */ }
  let ws;
  try { ws = new WebSocket(cap.url, 'echo-protocol'); } catch (e) {
    cap.status = 'off'; renderCapture(`주소 오류: ${e.message}`); return;
  }
  cap.ws = ws; cap.conn++; cap.status = 'connecting'; renderCapture();
  ws.binaryType = 'arraybuffer';
  let opened = 0; let got = false;
  ws.onopen = () => { if (cap.ws !== ws) return; opened = Date.now(); cap.status = 'open'; renderCapture(); markLive(); };
  ws.onmessage = (e) => {
    if (cap.ws !== ws || typeof e.data !== 'string') return;
    if (!got) { got = true; cap.retry = 0; }
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    onCaption(msg);
  };
  ws.onclose = () => {
    if (cap.ws !== ws) return;
    cap.ws = null; cap.status = 'off';
    markLive(); renderCapture(); flushCapture();
    if (cap.on && cap.owner) {
      // The server closes right away when the channel has no broadcast; keep checking.
      const idle = opened && !got && Date.now() - opened < 5000;
      if (opened && !idle) cap.retry = 0;
      const wait = Math.min(30000, 5000 * 2 ** Math.min(cap.retry++, 3));
      cap.retryTimer = setTimeout(connect, wait);
      if (idle) { cap.status = 'idle'; renderCapture(`${Math.round(wait / 1000)}초마다 확인`); }
      else renderCapture(`연결 끊김 · ${Math.round(wait / 1000)}초 뒤 다시 연결`);
    }
  };
}

function disconnect() {
  clearTimeout(cap.retryTimer); cap.retryTimer = null;
  const ws = cap.ws; cap.ws = null; cap.status = cap.owner ? 'off' : 'other-tab'; cap.retry = 0;
  try { ws?.close(); } catch { /* already closed */ }
  flushCapture(); markLive(); renderCapture();
}

// Only one tab captures (otherwise each tab would number the same captions separately); the others follow it.
function claimCapture() {
  if (!navigator.locks) { cap.owner = true; connect(); return; }
  navigator.locks.request('munche-capture', { ifAvailable: true }, (lock) => {
    if (!lock) {
      cap.status = 'other-tab'; renderCapture();
      // Take over when the capturing tab closes.
      navigator.locks.request('munche-capture', () => new Promise((release) => { cap.releaseLock = release; cap.owner = true; connect(); }));
      return undefined;
    }
    return new Promise((release) => { cap.releaseLock = release; cap.owner = true; connect(); });
  });
}

bc?.addEventListener('message', ({ data }) => {
  if (data?.type !== 'rows' || cap.owner) return;
  let m = state.meetings.find((x) => x.id === data.meeting.id);
  if (!m) { m = asMeeting(data.meeting); state.meetings.unshift(m); state.meetings.sort((a, b) => String(b.id).localeCompare(String(a.id))); }
  else Object.assign(m, data.meeting);
  m.collecting = true;
  clearTimeout(m.liveTimer);
  m.liveTimer = setTimeout(() => { m.collecting = false; renderMeetingSelect(); if (state.current === m) updateMeetingChrome(); }, LIVE_IDLE_MS);
  renderMeetingSelect();
  if (state.current === m) { updateMeetingChrome(); ingest(data.rows); }
  else if (!state.current) selectMeeting(m.id);
  if (state.current !== m) showBanner(`문체위 생중계 자막 수신 중 (다른 탭): ${m.conf_date} ${m.subject}`, '이동', () => selectMeeting(m.id));
});

function renderCapture(note) {
  const el = els.capStatus;
  if (!el) return;
  let text; let cls = '';
  if (!cap.on) { text = '꺼짐'; } else if (cap.status === 'other-tab') { text = '다른 탭에서 받는 중'; cls = 'ok'; } else if (cap.status === 'connecting') { text = '연결 중…'; } else if (cap.status === 'open') {
    const live = Date.now() - cap.lastMsg < LIVE_IDLE_MS;
    text = live ? `● 자막 수신 중 (${cap.received.toLocaleString()}건)` : '연결됨 · 중계 시작 대기';
    cls = live ? 'live' : 'ok';
  } else if (cap.status === 'idle') { text = '문체위 자막 방송 없음 · 대기 중'; cls = 'ok'; } else { text = '연결 안 됨'; cls = 'bad'; }
  el.textContent = note ? `${text} — ${note}` : text;
  el.className = `cap-status ${cls}`;
}
setInterval(() => { if (cap.owner) { markLive(); renderMeetingSelect(); renderCapture(); updateBanner(); } }, 15000);
window.addEventListener('pagehide', () => { flushCapture(); });

/* ---------- backup ---------- */
async function exportArchive() {
  await flushCapture();
  const meetings = (await DB.meetings()).map((m) => ({ ...m, assign: load(`munche.assign.${m.id}`, {}) }));
  const segs = [];
  for (const m of meetings) segs.push(...await DB.segs(m.id));
  const blob = new Blob([JSON.stringify({ app: 'munche-minutes', version: 1, exported: new Date().toISOString(), meetings, segs })], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `문체위_속기_백업_${kstDate()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importArchive(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('백업 파일을 읽지 못했습니다.'); return; }
  if (data?.app !== 'munche-minutes' || !Array.isArray(data.meetings) || !Array.isArray(data.segs)) { toast('이 앱의 백업 파일이 아닙니다.'); return; }
  const existing = new Map((await DB.meetings()).map((m) => [m.id, m]));
  let added = 0;
  for (const m of data.meetings) {
    if (!m?.id || m.id === cap.meeting?.id) continue;
    const rows = data.segs.filter((s) => s.mid === m.id && s.n != null && s.t);
    const cur = existing.get(m.id);
    // Same meeting on both sides: keep whichever has more lines.
    if (cur && cur.segment_count >= rows.length) continue;
    const { assign, ...rec } = m;
    rec.segment_count = rows.length;
    rec.nextN = Math.max(rec.nextN || 0, ...rows.map((s) => s.n + 1), 1);
    await DB.save(rec, rows);
    if (assign && !localStorage.getItem(`munche.assign.${m.id}`)) store(`munche.assign.${m.id}`, assign);
    added++;
  }
  toast(added ? `회의 ${added}건을 가져왔습니다.` : '새로 가져올 회의가 없습니다.');
  state.meetings = state.meetings.filter((m) => m === cap.meeting);
  await loadMeetings(false);
  if (!state.current && state.meetings[0]) selectMeeting(state.meetings[0].id);
  else if (state.current) selectMeeting(state.current.id);
}

/* ---------- speakers ---------- */
const NAME_STOP = new Set(['존경하는', '여러', '우리', '모든', '다른', '해당', '그러면', '다음은', '다음으로', '이어서', '먼저', '간사', '각', '소속', '여야', '전체', '참석', '증인', '국민의힘', '민주당', '직무대리', '직무대행', '권한대행']);
const okName = (s) => s && s.length >= 2 && s.length <= 4 && !NAME_STOP.has(s) && !/위원|회$|님$/.test(s);
const RE_CALL = /([가-힣]{2,4})\s*(?:위원|의원)님?[,.\s]*(?:수고(?:하셨|많으셨)습니다[.,\s]*)?(?:보충\s*|추가\s*)?(?:질의|질문|말씀|발언|토론|의사진행\s*발언)(?:을|를)?\s*(?:이어\s*가|해|하여|하)?\s*(?:주시기\s*바랍니다|주십시오|주세요|주시죠|하시겠습니다|하십시오|바랍니다)/;
// "○○○ 위원님께 의사진행발언 1분 드리겠습니다", "○○○ 위원님부터", or a bare "○○○ 위원님" line.
const RE_GIVE = /([가-힣]{2,4})\s*위원님께\s*[^.]{0,20}?(?:발언|질의|시간|\d+\s*분)[^.]{0,10}?드리겠습니다/;
const RE_FROM = /([가-힣]{2,4})\s*위원님부터/;
const RE_BARE = /^\s*(?:네|예)?\s*([가-힣]{2,4})\s*위원님[.?!\s]*$/;
const RE_NEXT = /(?:다음은|다음으로|이어서|다음\s*순서는|다음\s*질의(?:자)?는)\s*([가-힣]{2,4})\s*(?:위원|의원)님(?![^.]{0,24}순(?:입니다|으로|서))/;
const RE_INTRO = /([가-힣]{2,4})\s*(위원장|소위원장|간사|위원|의원|장관|차관|청장|원장|사장|이사장|회장|처장|실장|본부장)입니다/;
const RE_ANSWER = /(장관|차관|청장|이사장|위원장|사장|원장|관장|총장|회장|처장|실장|본부장)님?\s*(?:께서\s*)?답변(?:해|하여|하시|을)?/;

/* ---------- 문체위 기본 명부 (data.js) ---------- */
const MEMBERS = MUNCHE.members;
const MEMBER_NAMES = MEMBERS.map((m) => m.name);
const CHAIR = MEMBERS.find((m) => m.role === '위원장');
// Lawmakers only: "○○○ 위원", "위원장 ○○○", "간사 ○○○". Agency heads such as
// "게임물관리위원장" or "영화진흥위원회 위원장" count as answerers.
const isQuestioner = (label) => /^(위원장|간사)(\s|$)|\s(위원|간사)$/.test(label || '');
const memberLabel = (name) => (CHAIR && name === CHAIR.name ? `위원장 ${name}` : `${name} 위원`);

// 회의록식 직함: 국립국어원+원장 → 국립국어원장, 국립중앙극장+극장장 → 국립중앙극장장, 한국관광공사+사장 → 한국관광공사사장.
const TITLE_JOIN = ['사무국', '극장', '전당', '본부', '원', '관', '청', '소', '국', '교', '회', '단'];
function titleOf(org, head) {
  for (const p of TITLE_JOIN) if (org.endsWith(p) && head.startsWith(p) && head.length > p.length) return org + head.slice(p.length);
  return org + head;
}
const ORGS = MUNCHE.orgs.map(([org, head, name, ...aliases]) => ({ org, head, name, aliases, title: titleOf(org, head) }));
const squash = (s) => s.replace(/\s+/g, '');
const ORG_BY_KEY = new Map(); // 공백 없는 기관명·약칭 -> [org]
for (const o of ORGS) {
  for (const k of [o.org, ...o.aliases]) {
    const key = squash(k);
    if (!ORG_BY_KEY.has(key)) ORG_BY_KEY.set(key, []);
    ORG_BY_KEY.get(key).push(o);
  }
}
const spaced = (s) => [...s].map(reEsc).join('\\s*');
const ORG_ALT = [...ORG_BY_KEY.keys()].sort((a, b) => b.length - a.length).map(spaced).join('|');
const HEAD_ALT = [...new Set(ORGS.map((o) => o.head))].sort((a, b) => b.length - a.length).join('|');
// "한국관광공사 사장 박성혁입니다", "한국콘텐츠진흥원장 김윤지입니다", "국가유산청장 허민입니다"
const RE_ORG_INTRO = new RegExp(`(${ORG_ALT})\\s*(${HEAD_ALT}|장)\\s*([가-힣]{2,4})입니다`);
// "사행산업통합감독위원회 최병환 위원장입니다"
const RE_ORG_INTRO2 = new RegExp(`(${ORG_ALT})\\s*([가-힣]{2,4})\\s+(${HEAD_ALT})입니다`);
// 이름 없이: "국가유산진흥원장입니다"
const RE_ORG_INTRO0 = new RegExp(`(${ORG_ALT})\\s*(${HEAD_ALT}|장)입니다`);
// 부처 간부: "김정훈 기획조정실장입니다"
const RE_STAFF_INTRO = /^[^가-힣]*(?:예\s*)?([가-힣]{2,4})\s+([가-힣]{2,10}(?:실장|국장|단장|본부장|정책관|기획관|대변인|차관|차장))입니다/;
const RE_ORG_ANY =new RegExp(`(${ORG_ALT})`, 'g');
// "전주시갑 김윤덕입니다", "대구 북구을의 김승수입니다", "김승수 위원입니다"
const RE_MEMBER_INTRO = new RegExp(`(?:^|[\\s의])(${MEMBER_NAMES.join('|')})(?:\\s*위원)?입니다`);

function officialLabel(o) {
  const name = state.orgNames[o.title] || o.name;
  return name ? `${o.title} ${name}` : o.title;
}
// 인사말에서 들은 기관장 이름을 기억한다 (기본 명부에 이름이 있고 비슷하면 그쪽을 쓴다).
function learnOfficial(o, heard, lastByHead) {
  const known = o.name && closestName(heard, [o.name]);
  if (!known && state.orgNames[o.title] !== heard) { state.orgNames[o.title] = heard; store('munche.orgNames', state.orgNames); }
  const label = officialLabel(o);
  lastByHead[o.head] = label;
  return label;
}
function findOrg(key, head) {
  const list = ORG_BY_KEY.get(squash(key)) || [];
  return list.find((o) => o.head === head) || (head === '장' || !head ? list[0] : null) || null;
}

// 답변 요청 직전 말에서 기관을 찾는다: "관광공사 사장님 답변해 주십시오"
function answererLabel(before, head, lastByHead) {
  const mentions = [...before.slice(-40).matchAll(RE_ORG_ANY)];
  for (let k = mentions.length - 1; k >= 0; k--) {
    const o = findOrg(mentions[k][1], head);
    if (o && o.head === head) return officialLabel(o);
  }
  if (head === '장관' || head === '청장') {
    const o = ORGS.find((x) => x.head === head);
    return officialLabel(o);
  }
  if (lastByHead[head]) return lastByHead[head];
  return head === '위원장' ? null : head;
}

/* ---------- 이름·용어 교정 ---------- */
// 한글 자모 단위 편집거리로 "윤영근 위원" → "윤용근 위원", "최희영 장관" → "최휘영 장관"처럼 고친다.
function jamo(s) {
  const out = [];
  for (const ch of s) {
    const c = ch.charCodeAt(0) - 0xac00;
    if (c < 0 || c > 11171) { out.push(ch); continue; }
    out.push(`c${Math.floor(c / 588)}`, `v${Math.floor((c % 588) / 28)}`);
    if (c % 28) out.push(`t${c % 28}`);
  }
  return out;
}
function editDist(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const jamoCache = new Map();
const jamoOf = (s) => { if (!jamoCache.has(s)) jamoCache.set(s, jamo(s)); return jamoCache.get(s); };
function closestName(tok, names) {
  if (names.includes(tok)) return tok;
  let best = null; let bd = Infinity; let tie = false;
  const ja = jamo(tok);
  for (const n of names) {
    const d = editDist(ja, jamoOf(n));
    if (d < bd) { bd = d; best = n; tie = false; } else if (d === bd) tie = true;
  }
  const limit = best && best.length >= 3 ? 2 : 1;
  return best && !tie && bd <= limit ? best : null;
}
const NAME_POOL = {
  장관: ORGS.filter((o) => o.head === '장관' && o.name).map((o) => o.name),
  청장: ORGS.filter((o) => o.head === '청장' && o.name).map((o) => o.name),
};
const RE_NAME_FIX = /(?<![가-힣])([가-힣]{2,4}?)(\s*)(위원장|위원|의원|간사|장관|청장)/g;

function buildFixRules(text) {
  const rules = [];
  const add = (from, to) => { from = from.trim(); to = to.trim(); if (from && from !== to) rules.push([new RegExp(spaced(squash(from)), 'g'), to, squash(from)]); };
  for (const [from, to] of MUNCHE.fixes) add(from, to);
  for (const line of text.split('\n')) {
    const parts = line.split(/=>|→|->/);
    if (parts.length === 2) add(parts[0], parts[1]);
  }
  return rules;
}

function correctText(raw) {
  let s = raw;
  for (const [re, to, from] of state.fixRules) {
    // "관광공사 => 한국관광공사"가 이미 맞게 적힌 "한국관광공사"를 또 바꾸지 않도록.
    const at = to.indexOf(from);
    s = s.replace(re, (hit, off, str) => (at >= 0 && squash(str.slice(Math.max(0, off - at - 2), off + hit.length + to.length)).includes(squash(to)) ? hit : to));
  }
  if (state.autoName) {
    s = s.replace(RE_NAME_FIX, (all, tok, sp, suf) => {
      if (NAME_STOP.has(tok)) return all;
      const name = closestName(tok, NAME_POOL[suf] || MEMBER_NAMES);
      return name && name !== tok ? name + sp + suf : all;
    });
  }
  return s;
}

function recorrectAll() {
  for (const seg of state.segs) seg.t = correctText(seg.raw);
  renderAll(true);
  updateFixCount();
}
function updateFixCount() {
  const n = state.segs.reduce((k, s) => k + (s.t !== s.raw), 0);
  els.fixCount.textContent = n ? `${n}줄 교정됨` : '';
}

function chairLabel() {
  if (CHAIR) return memberLabel(CHAIR.name);
  return state.roster.find((r) => /^위원장/.test(r) || / 위원장$/.test(r)) || '위원장';
}

function computeSuggestions() {
  const sug = new Map();
  const segs = state.segs;
  const eff = effectiveSpeakers();
  const put = (i, label) => {
    const s = segs[i];
    if (!s || state.assign[s.n] !== undefined) return;
    if (eff[i] === label) return;
    sug.set(s.n, label);
  };
  const lastByHead = {}; // 이 회의에서 마지막으로 인사한 기관장 (직함별)
  for (let i = 0; i < segs.length; i++) {
    const t = segs[i].t;
    let m = t.match(RE_ORG_INTRO);
    if (m && m.index < 80 && okName(m[3]) && !HEAD_ALT.split('|').includes(m[3])) {
      const o = findOrg(m[1], m[2]);
      if (o) { put(i, learnOfficial(o, m[3], lastByHead)); continue; }
    }
    m = t.match(RE_ORG_INTRO2);
    if (m && m.index < 80 && okName(m[2])) {
      const o = findOrg(m[1], m[3]);
      if (o) { put(i, learnOfficial(o, m[2], lastByHead)); continue; }
    }
    m = t.match(RE_ORG_INTRO0);
    if (m && m.index < 30) {
      const o = findOrg(m[1], m[2]);
      if (o) { const label = officialLabel(o); lastByHead[o.head] = label; put(i, label); continue; }
    }
    m = t.match(RE_STAFF_INTRO);
    if (m && okName(m[1]) && !MEMBER_NAMES.includes(m[1])) { put(i, `${m[2]} ${m[1]}`); continue; }
    m = t.slice(0, 40).match(RE_MEMBER_INTRO);
    if (m) { put(i, memberLabel(m[1])); continue; }
    m = t.match(RE_INTRO);
    if (m && m.index < 30 && okName(m[1])) {
      const role = m[2] === '의원' ? '위원' : m[2];
      put(i, role === '위원' || role === '간사' ? memberLabel(m[1]) : `${m[1]} ${role}`);
      continue;
    }
    m = t.match(RE_CALL) || t.match(RE_NEXT) || t.match(RE_GIVE) || t.match(RE_FROM) || t.match(RE_BARE);
    if (m && okName(m[1])) {
      put(i, chairLabel());
      put(i + 1, memberLabel(m[1]));
      continue;
    }
    m = t.match(RE_ANSWER);
    if (m) {
      const label = answererLabel(t.slice(0, m.index), m[1], lastByHead);
      if (label) put(i + 1, label);
    }
  }
  state.guesses = state.guessQA ? guessQA(sug) : new Set();
  state.suggestions = sug;
}

/* ---------- 질의응답 추정 (적극 모드) ---------- */
// 위원 질의 시간 안에서 "…하셨습니까" 다음 줄이 "예, 저희가…"로 시작하면 답변자,
// 답변 중에 "그러면…", "○○ 사장님" 같은 말이 나오면 다시 질의 위원으로 추정한다.
const RE_Q_END = /(?:니까|까요|세요|시죠|시지요|거예요|잖아요|십시오|하시고요|겁니까|건가요|나요|어요\?|\?)\s*$/;
const RE_A_START = /^(?:예|네|그렇습니다|맞습니다|아닙니다|아니요|아니고요|저희가|저희는|저희도|제가\s*알기로|말씀하신|위원님\s*(?:말씀|께서|지적|질의)|지적하신|지적해\s*주신|검토하겠습니다|살펴보겠습니다|그\s*부분은|그\s*부분에\s*대해서는|현재\s*저희|일단\s*저희)/;
const RE_Q_START = /^(?:그러면|그럼|그런데|아니\s|아니요\s*그게|그래서\s*제가|자\s|다음\s*(?:PPT|자료|화면)|PPT|화면|자료\s*(?:보|화면)|제가\s*(?:보기|질의|말씀|묻|여쭤))/;
const VOC_HEADS = '장관|차관|청장|차장|이사장|위원장|사장|원장|관장|총장|회장|처장|실장|국장|본부장|단장|대표|소장';
const RE_VOCATIVE = new RegExp(`(?:(${ORG_ALT})\\s*)?(?:([가-힣]{2,4})\\s+)?(${VOC_HEADS})님`, 'g');

// 이름이 아니라 말끝·조사로 끝나는 말: "당시에 원장님", "이것은 장관님"
const RE_NOT_NAME = /(?:다|요|에|은|는|이|가|을|를|의|고|서|게|까|죠|면|데|든|만|께|던|된|할|님)$/;
// 질의 위원이 부른 답변자: "관광공사 사장님", "최병환 위원장님", "장관님".
// 직함만 부른 경우("원장님")는 이 회의에서 그 직함으로 인사한 기관장이 하나일 때만 특정한다.
function addressedOfficial(t, byHead) {
  let found = null;
  for (const m of t.matchAll(RE_VOCATIVE)) {
    const [, org, name, head] = m;
    if (org) { const o = findOrg(org, head) || findOrg(org); if (o) { found = officialLabel(o); continue; } }
    if (name && okName(name) && !RE_NOT_NAME.test(name)) {
      const o = ORGS.find((x) => {
        const known = state.orgNames[x.title] || x.name;
        return x.head === head && known && closestName(name, [known]);
      });
      if (o) { found = officialLabel(o); continue; }
      if (head !== '위원장') { found = `${head} ${name}`; continue; } // 명부에 없는 간부: "총장 강동정"
    }
    if (head === '위원장') continue; // 맨 "위원장님"은 대개 사회자
    if (head === '장관' || head === '청장') { found = officialLabel(ORGS.find((x) => x.head === head)); continue; }
    const seen = byHead[head];
    if (seen && seen.size === 1) found = [...seen][0];
  }
  return found;
}
const isIntro = (t) => RE_ORG_INTRO.test(t) || RE_ORG_INTRO2.test(t) || RE_ORG_INTRO0.test(t) || RE_STAFF_INTRO.test(t);

function guessQA(sug) {
  const guesses = new Set();
  const segs = state.segs;
  const byHead = {};      // 이 회의에서 인사·지정된 기관장 (직함별)
  for (const l of [...Object.values(state.assign), ...sug.values()]) {
    const o = ORGS.find((x) => l === x.title || l.startsWith(`${x.title} `));
    if (o) (byHead[o.head] ||= new Set()).add(l);
  }
  let asker = null;       // 질의 중인 위원
  let answerer = null;    // 그 위원이 부른 답변자
  let mode = 'q';
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const t = s.t;
    const explicit = state.assign[s.n] !== undefined ? state.assign[s.n] : sug.get(s.n);
    if (explicit !== undefined) {
      const cur = explicit || null;
      if (!cur || cur === chairLabel()) asker = null;
      else if (isQuestioner(cur)) { asker = cur; answerer = addressedOfficial(t, byHead); mode = 'q'; }
      else if (isIntro(t)) asker = null; // 업무보고·인사말
      else { mode = 'a'; answerer = cur; }
      continue;
    }
    if (!asker) continue;
    if (/^(?:예\s*)?수고(?:하셨|많으셨)습니다/.test(t)) { // 질의 시간 끝: 사회자
      sug.set(s.n, chairLabel()); guesses.add(s.n); asker = null; continue;
    }
    const prev = segs[i - 1]?.t || '';
    const voc = addressedOfficial(t, byHead);
    if (mode === 'q') {
      if (voc) answerer = voc;
      if (answerer && RE_A_START.test(t) && (RE_Q_END.test(prev) || addressedOfficial(prev, byHead))) {
        sug.set(s.n, answerer); guesses.add(s.n); mode = 'a';
      }
    } else if (RE_Q_START.test(t) || voc || (RE_Q_END.test(t) && !RE_A_START.test(t) && t.length > 15)) {
      if (voc) answerer = voc;
      sug.set(s.n, asker); guesses.add(s.n); mode = 'q';
    }
  }
  return guesses;
}

// Speaker label effective at each index of state.segs.
function effectiveSpeakers() {
  const out = new Array(state.segs.length);
  let cur = null;
  for (let i = 0; i < state.segs.length; i++) {
    const a = state.assign[state.segs[i].n];
    if (a !== undefined) cur = a || null;
    out[i] = cur;
  }
  return out;
}

function saveAssign() { if (state.current) store(`munche.assign.${state.current.xcgcd}`, state.assign); }

function setSpeaker(n, label, { silent } = {}) {
  if (label) {
    state.assign[n] = label;
    addToRoster(label, true);
  } else {
    delete state.assign[n];
  }
  saveAssign();
  computeSuggestions();
  renderAll(true);
  renderDetected();
  if (!silent) toast(label ? `화자 지정: ${label}` : '화자 지정 해제');
}

function applyAllSuggestions() {
  if (!state.suggestions.size) return;
  const before = { ...state.assign };
  const count = state.suggestions.size;
  for (const [n, label] of state.suggestions) state.assign[n] = label;
  saveAssign();
  computeSuggestions();
  renderAll(true);
  renderDetected();
  toast(`제안 ${count}건 적용`, {
    label: '되돌리기',
    run: () => { state.assign = before; saveAssign(); computeSuggestions(); renderAll(true); renderDetected(); },
  });
}

/* ---------- roster ---------- */
function addToRoster(label, quiet) {
  label = label.trim();
  if (!label || state.roster.includes(label)) return;
  state.roster.push(label);
  store('munche.roster', state.roster);
  renderRoster();
  if (!quiet) toast(`명부에 추가: ${label}`);
}

function renderRoster() {
  els.roster.innerHTML = '';
  state.roster.forEach((name, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="num">${i < 9 ? i + 1 : ''}</span><span class="name" title="선택한 줄에 지정">${esc(name)}</span><button class="rm" title="명부에서 삭제">×</button>`;
    li.querySelector('.name').onclick = () => {
      if (state.active == null) return toast('먼저 본문에서 줄을 클릭해 주세요.');
      setSpeaker(state.active, name);
    };
    li.querySelector('.rm').onclick = () => {
      state.roster.splice(i, 1);
      store('munche.roster', state.roster);
      renderRoster();
    };
    els.roster.append(li);
  });
}

// 기본 명부: 위원 16명과 피감기관장. 클릭하면 선택한 줄부터 화자로 지정.
function renderBaseRoster() {
  const box = els.baseRoster.querySelector('.base-list');
  box.innerHTML = '';
  const group = (title, labels) => {
    const h = document.createElement('div');
    h.className = 'lbl'; h.textContent = title;
    box.append(h);
    for (const l of labels) {
      const b = document.createElement('button');
      b.className = 'chip'; b.textContent = l;
      b.onclick = () => {
        if (state.active == null) return toast('먼저 본문에서 줄을 클릭해 주세요.');
        setSpeaker(state.active, l);
      };
      box.append(b);
    }
  };
  group(`위원 ${MEMBERS.length}명`, MEMBERS.map((m) => memberLabel(m.name)));
  group(`피감기관 ${new Set(ORGS.map((o) => o.org)).size}곳`, ORGS.map(officialLabel));
}

function renderDetected() {
  const labels = [...new Set(state.suggestions.values())].filter((l) => !state.roster.includes(l));
  els.detected.innerHTML = labels.length ? '<span class="lbl">본문에서 감지된 화자 (클릭해 명부에 추가)</span>' : '';
  for (const l of labels) {
    const b = document.createElement('button');
    b.className = 'chip'; b.textContent = `+ ${l}`;
    b.onclick = () => addToRoster(l);
    els.detected.append(b);
  }
  els.applyAll.hidden = !state.suggestions.size;
  const g = [...state.suggestions.keys()].filter((n) => state.guesses.has(n)).length;
  els.applyAll.textContent = `화자 제안 ${state.suggestions.size}건 모두 적용${g ? ` (추정 ${g}건 포함)` : ''}`;
}

/* ---------- rendering ---------- */
function highlight(text) {
  if (!state.regex) return esc(text);
  let out = ''; let last = 0;
  state.regex.lastIndex = 0;
  for (const m of text.matchAll(state.regex)) {
    if (!m[0]) continue;
    out += esc(text.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + esc(text.slice(last));
}

const isMatch = (seg) => !!state.regex && seg.t.search(state.regex) !== -1;

function fillLine(el, seg) {
  const sug = state.suggestions.get(seg.n);
  el.querySelector('.x').innerHTML =
    (sug ? `<span class="sug${state.guesses.has(seg.n) ? ' guess' : ''}" data-sug="${esc(sug)}" title="클릭하면 이 줄부터 화자로 지정">${state.guesses.has(seg.n) ? '추정' : '제안'} · ${esc(sug)} ✓</span>` : '') + highlight(seg.t) +
    (seg.t !== seg.raw ? `<span class="fx" title="AI 자막 원문: ${esc(seg.raw)}">교정</span>` : '');
}

function makeLine(seg) {
  const el = document.createElement('div');
  el.className = 'ln';
  el.dataset.n = seg.n;
  el.innerHTML = `<span class="t">${esc(hms(seg.at))}</span><span class="x"></span>` +
    `<span class="tools"><button data-act="spk" title="이 줄부터 화자 지정">화자</button><button data-act="copy" title="이 줄 복사">복사</button></span>`;
  fillLine(el, seg);
  if (state.selected.has(seg.n)) el.classList.add('sel');
  if (state.active === seg.n) el.classList.add('active');
  state.lineEl.set(seg.n, el);
  return el;
}

function makeSpeakerHeader(n, label) {
  const h = document.createElement('div');
  h.className = 'spk';
  h.dataset.n = n;
  h.innerHTML = `<button class="spk-name" data-act="sum" title="클릭하면 질의·답변 요지 요약">◯ ${esc(label)}</button>${isQuestioner(label) && label !== chairLabel() ? '<button class="edit" data-act="ai" title="AI가 이 질의 구간의 질문·답변 화자를 나눠 지정합니다 (API 키 필요)">AI 화자</button>' : ''}<button class="edit" data-act="block" title="이 화자의 발언을 한꺼번에 복사 (시각 없이)">발언 복사</button><button class="edit" data-act="edit" title="화자 바꾸기">변경</button><button class="del" data-act="del" title="여기서 화자 지정 해제">해제</button>`;
  return h;
}

function makeGap(prev, seg) {
  if (!prev?.at || !seg?.at) return null;
  const min = Math.round((new Date(seg.at) - new Date(prev.at)) / 60000);
  if (min < GAP_MINUTES) return null;
  const g = document.createElement('div');
  g.className = 'gap';
  g.textContent = `— ${min}분 공백 (정회·중계 중단 등) —`;
  return g;
}

function renderAll(keepScroll) {
  const y = window.scrollY;
  computeSuggestions();
  const filter = els.filterOnly.checked && state.regex;
  const eff = effectiveSpeakers();
  const frag = document.createDocumentFragment();
  state.lineEl = new Map();
  let lastShownSpk;
  let prevSeg = null;
  state.segs.forEach((seg, i) => {
    if (filter && !isMatch(seg)) return;
    if (!filter) {
      const gap = makeGap(prevSeg, seg);
      if (gap) frag.append(gap);
    }
    const spk = eff[i];
    if (spk && (spk !== lastShownSpk || state.assign[seg.n] !== undefined)) {
      frag.append(makeSpeakerHeader(findAssignAnchor(i), spk));
    }
    lastShownSpk = spk;
    frag.append(makeLine(seg));
    prevSeg = seg;
  });
  els.transcript.replaceChildren(frag);
  if (filter && !state.matches.length) setStatus('일치하는 줄이 없습니다.');
  else if (state.segs.length) setStatus('');
  refreshSearch(false);
  renderDetected();
  updateFixCount();
  if (keepScroll) window.scrollTo(0, y);
}

// The line where the speaker effective at index i was assigned.
function findAssignAnchor(i) {
  for (let j = i; j >= 0; j--) if (state.assign[state.segs[j].n] !== undefined) return state.segs[j].n;
  return state.segs[i].n;
}

function appendLines(added) {
  const filter = els.filterOnly.checked && state.regex;
  const frag = document.createDocumentFragment();
  let prev = state.segs[state.segs.indexOf(added[0]) - 1] || null;
  for (const seg of added) {
    if (filter && !isMatch(seg)) { prev = seg; continue; }
    if (!filter) { const gap = makeGap(prev, seg); if (gap) frag.append(gap); }
    const el = makeLine(seg);
    el.classList.add('new');
    frag.append(el);
    prev = seg;
  }
  els.transcript.append(frag);
  // A suggestion may now target the line before the new ones (e.g. a call that just completed).
  const before = state.lineEl.get(state.segs[state.segs.indexOf(added[0]) - 1]?.n);
  if (before) fillLine(before, state.byN.get(Number(before.dataset.n)));
}

/* ---------- search ---------- */
function buildRegex(value) {
  state.terms = value.split(/[,，]/).map((s) => s.replace(/\s+/g, '')).filter(Boolean);
  if (!state.terms.length) { state.regex = null; return; }
  // Spacing-insensitive: AI captions space words inconsistently.
  const parts = state.terms.map((t) => [...t].map(reEsc).join('\\s*'));
  state.regex = new RegExp(parts.join('|'), 'gi');
}

function refreshSearch(resetCursor) {
  const prevCur = state.matches[state.cur];
  state.matches = state.regex ? state.segs.filter(isMatch).map((s) => s.n) : [];
  if (resetCursor) state.cur = -1;
  else state.cur = prevCur != null ? state.matches.indexOf(prevCur) : -1;
  els.matchInfo.textContent = state.regex
    ? (state.matches.length ? `${state.cur >= 0 ? state.cur + 1 : '–'} / ${state.matches.length}` : '0건')
    : '';
  els.copyMatches.disabled = !state.matches.length;
  els.resultCount.textContent = state.regex ? `${state.matches.length.toLocaleString()}건` : '';
  renderResults();
}

function renderResults() {
  els.results.innerHTML = '';
  if (!state.regex) {
    els.results.innerHTML = '<li class="more">키워드를 입력하면 일치하는 줄이 여기에 모입니다.</li>';
    return;
  }
  const frag = document.createDocumentFragment();
  state.matches.slice(0, MAX_RESULTS).forEach((n, idx) => {
    const seg = state.byN.get(n);
    const li = document.createElement('li');
    li.innerHTML = `<span class="rt">${esc(hms(seg.at))}</span>${highlight(seg.t)}`;
    li.onclick = () => gotoMatch(idx);
    frag.append(li);
  });
  if (state.matches.length > MAX_RESULTS) {
    const li = document.createElement('li');
    li.className = 'more';
    li.textContent = `… 외 ${(state.matches.length - MAX_RESULTS).toLocaleString()}건 (↑↓ 버튼으로 이동)`;
    frag.append(li);
  }
  els.results.append(frag);
}

function gotoMatch(idx) {
  if (!state.matches.length) return;
  state.cur = (idx + state.matches.length) % state.matches.length;
  document.querySelectorAll('.ln.cur').forEach((e) => e.classList.remove('cur'));
  const n = state.matches[state.cur];
  const el = state.lineEl.get(n);
  els.matchInfo.textContent = `${state.cur + 1} / ${state.matches.length}`;
  if (!el) return;
  el.classList.add('cur');
  setActive(n);
  scrollToLine(el);
}

function scrollToLine(el) {
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}

let searchTimer;
els.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    buildRegex(els.search.value);
    renderAll(!els.filterOnly.checked);
    refreshSearch(true);
    store('munche.query', els.search.value);
  }, 160);
});
els.search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); gotoMatch(e.shiftKey ? state.cur - 1 : state.cur + 1); }
  if (e.key === 'Escape') { els.search.value = ''; els.search.dispatchEvent(new Event('input')); }
});
els.prev.onclick = () => gotoMatch(state.cur - 1);
els.next.onclick = () => gotoMatch(state.cur + 1);
els.filterOnly.onchange = () => { renderAll(); window.scrollTo(0, 0); };

/* ---------- selection ---------- */
function setActive(n) {
  if (state.active != null) state.lineEl.get(state.active)?.classList.remove('active');
  state.active = n;
  if (n != null) state.lineEl.get(n)?.classList.add('active');
}

function paintSelection() {
  for (const [n, el] of state.lineEl) el.classList.toggle('sel', state.selected.has(n));
  els.copySel.disabled = !state.selected.size;
  els.copySel.textContent = state.selected.size ? `선택 복사 (${state.selected.size}줄)` : '선택 복사';
}

function visibleNs() { return [...state.lineEl.keys()]; }

function clickLine(n, e) {
  if (e.shiftKey && state.anchor != null) {
    const vis = visibleNs();
    const a = vis.indexOf(state.anchor); const b = vis.indexOf(n);
    if (a >= 0 && b >= 0) {
      if (!(e.ctrlKey || e.metaKey)) state.selected.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) state.selected.add(vis[i]);
    }
  } else if (e.ctrlKey || e.metaKey) {
    state.selected.has(n) ? state.selected.delete(n) : state.selected.add(n);
    state.anchor = n;
  } else {
    const only = state.selected.size === 1 && state.selected.has(n);
    state.selected.clear();
    if (!only) state.selected.add(n);
    state.anchor = n;
  }
  setActive(n);
  paintSelection();
}

// 화자 지정 줄부터 다음 화자 지정 직전까지.
function speakerBlock(n) {
  const segs = state.segs;
  const i0 = segs.findIndex((s) => s.n === n);
  if (i0 < 0) return [];
  let j = i0 + 1;
  while (j < segs.length && state.assign[segs[j].n] === undefined) j++;
  return segs.slice(i0, j);
}

els.transcript.addEventListener('click', (e) => {
  const sugEl = e.target.closest('.sug');
  const lineEl = e.target.closest('.ln');
  const hdr = e.target.closest('.spk');
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (hdr) {
    const n = Number(hdr.dataset.n);
    if (act === 'edit') openPopover(n, e.target);
    if (act === 'del') setSpeaker(n, null);
    if (act === 'sum') openSummary(n, e.target);
    if (act === 'ai') runSpeakerAI(n, e.target);
    if (act === 'block') {
      const block = speakerBlock(n);
      copyText(formatSegs(block), `발언 ${block.length}줄 복사했습니다`);
    }
    return;
  }
  if (!lineEl) return;
  const n = Number(lineEl.dataset.n);
  if (sugEl) { setSpeaker(n, sugEl.dataset.sug); return; }
  if (act === 'spk') { setActive(n); openPopover(n, e.target); return; }
  if (act === 'copy') { copyText(formatSegs([state.byN.get(n)]), '1줄 복사했습니다'); return; }
  if (String(window.getSelection())) return; // user is selecting text with the mouse
  clickLine(n, e);
});

/* ---------- popover ---------- */
let popN = null; let popHl = 0; let popPicked = false;
function popOptions() {
  const q = els.popInput.value.replace(/\s+/g, '');
  const pool = [...new Set([
    ...state.roster, ...state.suggestions.values(), ...Object.values(state.assign), ...MEMBERS.map((m) => memberLabel(m.name)),
    ...(q ? ORGS.map(officialLabel) : []),
  ])];
  return pool.filter((l) => !q || l.replace(/\s+/g, '').includes(q));
}
function renderPopList() {
  const opts = popOptions();
  popHl = Math.min(popHl, Math.max(0, opts.length - 1));
  els.popList.innerHTML = '';
  opts.forEach((l, i) => {
    const b = document.createElement('button');
    b.textContent = l;
    if (i === popHl) b.className = 'hl';
    b.onclick = () => { closePopover(); setSpeaker(popN, l); };
    els.popList.append(b);
  });
}
function openPopover(n, anchorEl) {
  popN = n; popHl = 0; popPicked = false;
  els.popInput.value = '';
  renderPopList();
  els.popClear.hidden = state.assign[n] === undefined;
  els.pop.hidden = false;
  const r = anchorEl.getBoundingClientRect();
  const w = els.pop.offsetWidth; const h = els.pop.offsetHeight;
  els.pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  els.pop.style.top = `${r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6}px`;
  els.popInput.focus();
}
function closePopover() { els.pop.hidden = true; }
els.popInput.addEventListener('input', () => { popHl = 0; popPicked = false; renderPopList(); });
els.popInput.addEventListener('keydown', (e) => {
  const opts = popOptions();
  if (e.key === 'ArrowDown') { e.preventDefault(); popHl = Math.min(popHl + 1, opts.length - 1); popPicked = true; renderPopList(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); popHl = Math.max(popHl - 1, 0); popPicked = true; renderPopList(); }
  else if (e.key === 'Escape') closePopover();
  else if (e.key === 'Enter') {
    e.preventDefault();
    // Arrow-picked entry wins; otherwise typed text is taken as a (possibly new) speaker.
    const typed = els.popInput.value.trim();
    const chosen = popPicked || !typed ? opts[popHl] : typed;
    if (chosen) { closePopover(); setSpeaker(popN, chosen); }
  }
});
els.popClear.onclick = () => { closePopover(); setSpeaker(popN, null); };
document.addEventListener('mousedown', (e) => {
  if (!els.pop.hidden && !els.pop.contains(e.target) && !e.target.closest('[data-act]')) closePopover();
});

/* ---------- copy / export ---------- */
function formatSegs(list) {
  const withTime = els.withTime.checked;
  const fmt = document.querySelector('input[name="fmt"]:checked').value;
  const eff = effectiveSpeakers();
  const idxOf = new Map(state.segs.map((s, i) => [s.n, i]));
  const items = list.filter(Boolean).map((s) => ({ s, i: idxOf.get(s.n) })).sort((a, b) => a.i - b.i);
  const out = [];
  if (fmt === 'lines') {
    let lastSpk;
    for (const { s, i } of items) {
      if (eff[i] && eff[i] !== lastSpk) out.push(`◯${eff[i]}`);
      lastSpk = eff[i];
      out.push(`${withTime ? `[${hms(s.at)}] ` : ''}${s.t}`);
    }
    return out.join('\n');
  }
  // Minutes format: consecutive lines of the same speaker become one paragraph.
  let group = null;
  const flush = () => {
    if (!group) return;
    const head = (withTime ? `[${group.time}] ` : '') + (group.spk ? `◯${group.spk}  ` : '');
    out.push(head + group.texts.join(' '));
    group = null;
  };
  for (const { s, i } of items) {
    const spk = eff[i];
    if (!group || group.spk !== spk || i !== group.lastI + 1) {
      const gap = group && i !== group.lastI + 1;
      flush();
      if (gap) out.push('(중략)');
      group = { spk, time: hms(s.at), texts: [] };
    }
    group.texts.push(s.t);
    group.lastI = i;
  }
  flush();
  return out.join('\n\n');
}

async function copyText(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta); ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(msg);
}

const selectedSegs = () => [...state.selected].map((n) => state.byN.get(n));
els.copySel.onclick = () => copyText(formatSegs(selectedSegs()), `${state.selected.size}줄 복사했습니다`);
els.copyMatches.onclick = () => copyText(formatSegs(state.matches.map((n) => state.byN.get(n))), `검색 결과 ${state.matches.length}줄 복사했습니다`);
els.copyAll.onclick = () => copyText(formatSegs(state.segs), `전체 ${state.segs.length.toLocaleString()}줄 복사했습니다`);
els.saveTxt.onclick = () => {
  const m = state.current;
  if (!m) return;
  const header = [
    m.subject, `일자: ${m.conf_date || ''}`,
    '출처: 국회 인터넷의사중계 AI 자막 (미확정 속기 — 공식 회의록과 다를 수 있음)', '',
  ].join('\n');
  const blob = new Blob([`${header}\n${formatSegs(state.segs)}\n`], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `문체위_${m.conf_date || ''}_${m.subject.replace(/[\\/:*?"<>|\s]+/g, '_')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

/* ---------- HWPX 녹취록 (공사 보고자료 양식) ---------- */
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];
function kstParts(iso) {
  const d = iso ? new Date(iso) : new Date();
  const [y, mo, da] = kstDate(d).split('-').map(Number);
  const wd = WEEKDAY[new Date(Date.UTC(y, mo - 1, da)).getUTCDay()];
  return { y, mo, da, wd, hm: hms(d.toISOString()).slice(0, 5) };
}
const dateHead = (p) => `’${String(p.y).slice(2)}. ${p.mo}. ${p.da}(${p.wd})`; // ’26. 11. 27(금)
const dateBody = (p) => `${p.mo}. ${p.da}.(${p.wd})`; // 11. 27.(금)

function transcriptSpec(list, dept) {
  const m = state.current;
  const withTime = els.withTime.checked;
  const eff = effectiveSpeakers();
  const idxOf = new Map(state.segs.map((s, i) => [s.n, i]));
  const items = list.filter(Boolean).map((s) => ({ s, i: idxOf.get(s.n) })).sort((a, b) => a.i - b.i);
  const firstAt = items[0]?.s.at; const lastAt = items[items.length - 1]?.s.at;
  const day = kstParts(firstAt || `${m.conf_date}T12:00:00+09:00`);
  const span = firstAt ? ` ${kstParts(firstAt).hm}~${kstParts(lastAt).hm}` : '';
  const speakers = new Set(items.map(({ i }) => eff[i]).filter(Boolean));

  const body = [
    { type: 'h1', text: '회의 개요' },
    { type: 'h2', lead: '(일  시)', text: `${dateBody(day)}${span}` },
    { type: 'h2', lead: '(회  의)', text: m.subject },
    { type: 'h2', lead: '(분  량)', text: `${items.length.toLocaleString()}줄${speakers.size ? `, 화자 ${speakers.size}명` : ''}${items.length < state.segs.length ? ' (선택 구간)' : ''}` },
    { type: 'note', text: '국회 인터넷의사중계 AI 자막을 옮긴 미확정 녹취로, 인용 전 공식 회의록 확인 필요' },
    { type: 'h1', text: '녹취 내용' },
  ];
  // 회의록 양식과 같이: 같은 화자의 연속된 줄은 한 문단, 건너뛴 곳은 (중략)
  let group = null;
  const flush = () => {
    if (!group) return;
    const text = (withTime ? `[${group.time}] ` : '') + group.texts.join(' ');
    body.push(group.spk ? { type: 'h2', lead: `(${group.spk})`, text } : { type: 'h2', text });
    group = null;
  };
  for (const { s, i } of items) {
    const spk = eff[i];
    if (!group || group.spk !== spk || i !== group.lastI + 1) {
      const gap = group && i !== group.lastI + 1;
      flush();
      if (gap) body.push({ type: 'h3', text: '(중략)' });
      group = { spk, time: hms(s.at), texts: [] };
    }
    group.texts.push(s.t);
    group.lastI = i;
  }
  flush();
  return { title: `${m.subject} 녹취록`, date: dateHead(day), dept, body };
}

els.hwpxDept.value = load('munche.hwpxDept', '국회상황반');
els.hwpxDept.onchange = () => store('munche.hwpxDept', els.hwpxDept.value.trim());
els.saveHwpx.onclick = async () => {
  const m = state.current;
  if (!m || !state.segs.length) { toast('저장할 속기가 없습니다.'); return; }
  const list = state.selected.size ? selectedSegs() : state.segs;
  const btn = els.saveHwpx;
  btn.disabled = true; btn.textContent = '만드는 중…';
  try {
    const spec = transcriptSpec(list, els.hwpxDept.value.trim() || '국회상황반');
    const blob = await HWPX.build(spec);
    const d = kstParts(list[0]?.at || `${m.conf_date}T12:00:00+09:00`);
    const ymd = `${String(d.y).slice(2)}${String(d.mo).padStart(2, '0')}${String(d.da).padStart(2, '0')}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${ymd}_${spec.title.replace(/[\\/:*?"<>|]+/g, '_')}.hwpx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast(`${state.selected.size ? '선택한' : '전체'} ${list.length.toLocaleString()}줄을 HWPX로 저장했습니다`);
  } catch (e) {
    toast(`HWPX 저장 실패: ${e.message}`);
  } finally {
    btn.disabled = false; btn.textContent = 'HWPX 저장';
  }
};

// 본문을 드래그해 복사하면 (회의록 양식일 때) 줄바꿈 없이 화자별 한 문단으로 붙인다.
document.addEventListener('copy', (e) => {
  const sel = window.getSelection();
  const text = String(sel);
  if (!text || isTyping(e.target) || !sel.rangeCount) return;
  if (!els.transcript.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
  if (document.querySelector('input[name="fmt"]:checked').value !== 'minutes') return;
  const paras = [];
  for (const raw of text.split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('◯')) paras.push(`◯${line.slice(1).trim()}  `);
    else if (paras.length) paras[paras.length - 1] += (paras[paras.length - 1].endsWith('  ') ? '' : ' ') + line;
    else paras.push(line);
  }
  e.preventDefault();
  e.clipboardData.setData('text/plain', paras.map((p) => p.trimEnd()).join('\n\n'));
});

// Ctrl+C with lines selected (and no text highlighted) copies them in the chosen format.
document.addEventListener('copy', (e) => {
  if (String(window.getSelection()) || !state.selected.size || isTyping(e.target)) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', formatSegs(selectedSegs()));
  toast(`${state.selected.size}줄 복사했습니다`);
});

/* ---------- keyboard ---------- */
const isTyping = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
document.addEventListener('keydown', (e) => {
  if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); els.search.focus(); els.search.select(); return; }
  if (e.key === 'Escape') {
    if (!els.sum.hidden) { closeSummary(); return; }
    closePopover(); state.selected.clear(); paintSelection(); return;
  }
  if (state.active == null) return;
  if (/^[1-9]$/.test(e.key)) {
    const label = state.roster[Number(e.key) - 1];
    if (label) setSpeaker(state.active, label);
    return;
  }
  if (e.key === '0') { setSpeaker(state.active, null); return; }
  if (e.key === 'j' || e.key === 'k') {
    const vis = visibleNs();
    const i = vis.indexOf(state.active) + (e.key === 'j' ? 1 : -1);
    if (vis[i] != null) { setActive(vis[i]); state.lineEl.get(vis[i]).scrollIntoView({ block: 'nearest' }); }
  }
});

/* ---------- scrolling ---------- */
const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 200;
function scrollToBottom() {
  window.scrollTo(0, document.documentElement.scrollHeight);
  state.unseen = 0; els.jumpNew.hidden = true;
}
function showJumpNew() {
  if (!state.unseen) return;
  els.jumpNew.textContent = `새 발언 ${state.unseen}줄 ↓`;
  els.jumpNew.hidden = false;
}
els.jumpNew.onclick = scrollToBottom;
window.addEventListener('scroll', () => { if (nearBottom()) { state.unseen = 0; els.jumpNew.hidden = true; } }, { passive: true });
els.follow.onchange = () => { if (els.follow.checked && state.current?.collecting) scrollToBottom(); };

/* ---------- AI summary (질의·답변 요지) ---------- */
// Pinned SDK build served as an ES module; loaded only when a summary is first requested.
const SDK_URL = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@0.129.0/+esm';
const SUM_MODEL = 'claude-opus-5-5';
const SUM_MAX_CHARS = 60000;
const SUM_SCHEMA = {
  type: 'object',
  properties: {
    question: { type: 'string', description: '질문 요지 (100자 내외)' },
    answer: { type: 'string', description: '답변 요지 (100자 내외). 답변이 없으면 "답변 없음"' },
    answerer: { type: 'string', description: '주로 답변한 사람의 기관·직위(이름이 나오면 함께). 알 수 없으면 빈 문자열' },
  },
  required: ['question', 'answer', 'answerer'],
  additionalProperties: false,
};
const SUM_SYSTEM = [
  '국회 상임위원회 회의의 실시간 AI 자막(속기)에서 한 위원의 질의 구간을 받아, 상황 보고용으로 질문 요지와 답변 요지를 정리한다.',
  '- 질문 요지: 질의자가 무엇을 지적·요구·질문했는지 100자 내외.',
  '- 답변 요지: 답변자가 무엇이라고 답했는지(인정, 해명, 약속, 검토 등) 100자 내외. 답변이 없으면 "답변 없음".',
  '- 개조식 명사형으로 끝맺는다(예: "~지적", "~요구", "~검토하겠다고 답변").',
  '- 원문에 없는 내용을 덧붙이지 않는다. 숫자·기관명·사업명은 원문 그대로 쓴다.',
  '- 자막은 음성 인식 결과라 오탈자가 있다. 문맥상 명백한 경우에만 바로잡는다.',
  '- 화자 표시는 사용자가 지정한 것이며, 답변자의 말이 질의자 이름 아래 섞여 있을 수 있다. 문맥으로 질문과 답변을 구분한다.',
].join('\n');

Object.assign(els, {
  sum: $('summary'), sumHead: $('sumHead'), sumTitle: $('sumTitle'), sumMeta: $('sumMeta'),
  sumClose: $('sumClose'), sumBody: $('sumBody'), sumCopy: $('sumCopy'), sumRetry: $('sumRetry'), sumKey: $('sumKey'),
});

let sdkPromise = null;
let sumReq = 0;
let sumCtx = null;

function loadSdk() {
  sdkPromise ||= import(SDK_URL).catch((e) => { sdkPromise = null; throw e; });
  return sdkPromise;
}

const getApiKey = () => load('munche.apiKey', '');

// The 질의 block a speaker header starts: runs until the next speaker change to a
// different 위원/위원장, so answers from 장관·기관장 stay inside the block.
function summaryRange(n) {
  const segs = state.segs;
  const start = segs.findIndex((s) => s.n === n);
  if (start < 0) return null;
  const eff = effectiveSpeakers();
  const label = eff[start];
  let end = segs.length - 1;
  for (let j = start + 1; j < segs.length; j++) {
    const a = state.assign[segs[j].n];
    if (a === undefined || a === label) continue;
    if (!isQuestioner(label) || isQuestioner(a)) { end = j - 1; break; }
  }
  return { start, end, label, eff };
}

function summaryText({ start, end, eff }) {
  const out = [];
  let cur;
  for (let i = start; i <= end; i++) {
    const s = state.segs[i];
    if (i === start || eff[i] !== cur) {
      cur = eff[i];
      out.push(`\n[${hms(s.at)}] ${cur || '화자 미지정'}:`);
    }
    out.push(s.t);
  }
  return out.join(' ').replace(/ \n/g, '\n').trim();
}

function openSummary(n, anchorEl) {
  const r = summaryRange(n);
  if (!r) return;
  const first = state.segs[r.start];
  const last = state.segs[r.end];
  sumCtx = {
    xcgcd: state.current.xcgcd, label: r.label || '화자 미지정',
    startN: first.n, endN: last.n, t1: hms(first.at), t2: hms(last.at),
    lines: r.end - r.start + 1,
    open: !!state.current.collecting && r.end === state.segs.length - 1,
    text: summaryText(r),
    result: null,
  };
  els.sumTitle.textContent = `◯ ${sumCtx.label}`;
  els.sumMeta.textContent = `${sumCtx.t1}–${sumCtx.t2} · ${sumCtx.lines}줄`;
  placeSummary(anchorEl);

  const cached = load(summaryKey(), null);
  if (cached) renderSummary(cached);
  else if (!getApiKey()) renderKeyForm();
  else runSummary();
}

const summaryKey = () => `munche.sum.${sumCtx.xcgcd}.${sumCtx.startN}-${sumCtx.endN}`;

function placeSummary(anchorEl) {
  els.sum.hidden = false;
  if (els.sum.dataset.moved) return; // keep where the user dragged it
  const r = anchorEl.getBoundingClientRect();
  const w = els.sum.offsetWidth;
  els.sum.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 16))}px`;
  els.sum.style.top = `${Math.max(8, Math.min(r.bottom + 8, innerHeight - els.sum.offsetHeight - 16))}px`;
}

function closeSummary() { els.sum.hidden = true; sumReq++; }

function setSumBusy(busy) {
  els.sumRetry.disabled = busy || !sumCtx;
  els.sumCopy.disabled = busy || !sumCtx?.result;
}

async function runSummary() {
  const apiKey = getApiKey();
  if (!apiKey) return renderKeyForm();
  const ctx = sumCtx;
  const req = ++sumReq;
  if (ctx.text.length > SUM_MAX_CHARS) {
    els.sumBody.innerHTML = `<p class="sum-err">이 구간이 너무 깁니다(${ctx.text.length.toLocaleString()}자). 다음 위원의 화자 지정이 빠져 있는지 확인해 주세요.</p>`;
    return;
  }
  els.sumBody.innerHTML = '<p class="sum-wait">요약하는 중…</p>';
  setSumBusy(true);
  try {
    const { default: Anthropic } = await loadSdk();
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    try {
      const res = await client.beta.messages.create({
        model: SUM_MODEL,
        max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: SUM_SCHEMA } },
        system: SUM_SYSTEM,
        messages: [{
          role: 'user',
          content: `회의: ${state.current.subject} (${state.current.conf_date})\n질의자: ${ctx.label}\n\n<속기>\n${ctx.text}\n</속기>`,
        }],
      });
      if (req !== sumReq) return;
      if (res.stop_reason === 'refusal') throw new Error('AI가 이 구간의 요약을 거절했습니다.');
      if (res.stop_reason === 'max_tokens') throw new Error('요약이 중간에 끊겼습니다. 다시 시도해 주세요.');
      const block = res.content.find((b) => b.type === 'text');
      const data = JSON.parse(block.text);
      const result = { ...data, at: new Date().toISOString() };
      if (!ctx.open) store(summaryKey(), result); // an unfinished live block will change; don't cache it
      renderSummary(result);
    } catch (e) {
      throw apiError(e, Anthropic);
    }
  } catch (e) {
    if (req !== sumReq) return;
    els.sumBody.innerHTML = `<p class="sum-err">${esc(e.message || '요약에 실패했습니다.')}</p>`;
  } finally {
    if (req === sumReq) setSumBusy(false);
  }
}

// SDK 오류를 한국어 안내로 바꾼다.
function apiError(e, Anthropic) {
  if (e instanceof Anthropic.AuthenticationError) return new Error('API 키가 올바르지 않습니다. 화자 이름 클릭 → 요약 창의 [API 키]에서 다시 입력해 주세요.');
  if (e instanceof Anthropic.RateLimitError) return new Error('요청이 많아 잠시 제한됐습니다. 잠시 후 다시 시도해 주세요.');
  if (e instanceof Anthropic.APIConnectionError) return new Error('AI 서버에 연결하지 못했습니다. 네트워크를 확인해 주세요.');
  if (e instanceof Anthropic.APIError && /credit balance/i.test(e.message)) {
    return new Error('API 크레딧 잔액이 없습니다. console.anthropic.com → Plans & Billing에서 크레딧을 충전한 뒤 다시 시도해 주세요. (Claude Pro 구독과 API 요금은 별개입니다)');
  }
  if (e instanceof Anthropic.APIError) return new Error(`AI 요청 오류 (${e.status ?? '?'}): ${e.message}`);
  return e;
}

/* ---------- AI 화자 나누기 ---------- */
const SPK_MAX_LINES = 500;
const SPK_SCHEMA = {
  type: 'object',
  properties: {
    changes: {
      type: 'array',
      description: '화자가 바뀌는 줄. 줄 번호 순서대로.',
      items: {
        type: 'object',
        properties: {
          n: { type: 'integer', description: '화자가 바뀌는 줄의 번호' },
          speaker: { type: 'string', description: '그 줄부터 말하는 사람. 후보 명단의 표기를 그대로 쓴다.' },
        },
        required: ['n', 'speaker'],
        additionalProperties: false,
      },
    },
  },
  required: ['changes'],
  additionalProperties: false,
};
const SPK_SYSTEM = [
  '국회 상임위원회(국정감사 등) 실시간 AI 자막에서 한 위원의 질의 시간을 받아, 줄마다 누가 말하는지 판단한다.',
  '- 질의 위원의 질문과 답변자(장관·기관장·간부·증인·참고인)의 답변이 번갈아 나온다. 사회자(위원장)가 끼어들 수 있다.',
  '- 화자가 바뀌는 줄만 changes에 넣는다. 첫 줄은 질의 위원이다.',
  '- 한 줄에 두 사람 말이 섞여 있으면 그 줄을 시작하는 사람으로 정한다.',
  '- 화자는 후보 명단의 표기를 그대로 쓴다. 명단에 없는 사람이 분명하면 회의록식으로 "기관직위 이름"(모르면 직위만)으로 쓴다.',
  '- 답변자는 질의 위원이 부른 호칭("○○ 사장님", "장관님")과 답변 내용으로 판단한다. 확신이 없으면 바꾸지 않는다.',
  '- 자막은 음성 인식 결과라 문장부호가 없고 오탈자가 있다.',
].join('\n');

let spkBusy = false;
async function runSpeakerAI(n, btn) {
  if (spkBusy) return toast('AI 화자 분석이 이미 진행 중입니다.');
  const apiKey = getApiKey();
  if (!apiKey) return toast('Anthropic API 키가 필요합니다. 화자 이름을 눌러 요약 창의 [API 키]에서 입력해 주세요.');
  const r = summaryRange(n);
  if (!r) return;
  const lines = state.segs.slice(r.start, r.end + 1);
  if (lines.length > SPK_MAX_LINES) return toast(`구간이 너무 깁니다(${lines.length}줄). 다음 위원의 화자 지정이 빠져 있는지 확인해 주세요.`);

  // 후보: 질의 위원, 사회자, 이 회의에서 지정·제안된 기관장, 이 구간에 언급된 기관의 기관장
  const cand = new Set([r.label, chairLabel()]);
  for (const l of [...Object.values(state.assign), ...state.suggestions.values()]) if (l && !isQuestioner(l)) cand.add(l);
  const text = lines.map((s) => s.t).join(' ');
  for (const m of text.matchAll(RE_ORG_ANY)) for (const o of ORG_BY_KEY.get(squash(m[1])) || []) cand.add(officialLabel(o));

  spkBusy = true;
  const oldText = btn.textContent;
  btn.textContent = '분석 중…'; btn.disabled = true;
  try {
    const { default: Anthropic } = await loadSdk();
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    let res;
    try {
      res = await client.beta.messages.create({
        model: SUM_MODEL,
        max_tokens: 8000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: SPK_SCHEMA } },
        system: SPK_SYSTEM,
        messages: [{
          role: 'user',
          content: `회의: ${state.current.subject} (${state.current.conf_date})\n질의 위원: ${r.label}\n` +
            `후보 명단:\n${[...cand].map((c) => `- ${c}`).join('\n')}\n\n` +
            `<속기>\n${lines.map((s) => `${s.n}\t${s.t}`).join('\n')}\n</속기>`,
        }],
      });
    } catch (e) { throw apiError(e, Anthropic); }
    if (res.stop_reason === 'refusal') throw new Error('AI가 이 구간의 분석을 거절했습니다.');
    if (res.stop_reason === 'max_tokens') throw new Error('분석이 중간에 끊겼습니다. 다시 시도해 주세요.');
    const { changes } = JSON.parse(res.content.find((b) => b.type === 'text').text);

    const inBlock = new Set(lines.map((s) => s.n));
    const norm = new Map([...cand].map((c) => [squash(c), c]));
    const before = { ...state.assign };
    let count = 0;
    let cur = r.label;
    for (const { n: cn, speaker } of changes.sort((a, b) => a.n - b.n)) {
      const label = norm.get(squash(speaker || '')) || (speaker || '').trim();
      if (!inBlock.has(cn) || !label || label === cur) continue;
      state.assign[cn] = label; cur = label; count++;
    }
    if (!count) return toast('AI가 바꿀 화자를 찾지 못했습니다.');
    saveAssign(); computeSuggestions(); renderAll(true); renderDetected();
    toast(`AI 화자 지정 ${count}곳`, {
      label: '되돌리기',
      run: () => { state.assign = before; saveAssign(); computeSuggestions(); renderAll(true); renderDetected(); },
    });
  } catch (e) {
    toast(e.message || 'AI 화자 분석에 실패했습니다.');
  } finally {
    spkBusy = false;
    if (btn.isConnected) { btn.textContent = oldText; btn.disabled = false; }
  }
}

function renderSummary(result) {
  sumCtx.result = result;
  els.sumBody.innerHTML =
    `<section><h4>질문 요지</h4><p>${esc(result.question)}</p></section>` +
    `<section><h4>답변 요지${result.answerer ? ` <span>· ${esc(result.answerer)}</span>` : ''}</h4><p>${esc(result.answer)}</p></section>` +
    `<p class="sum-note">AI 요약 · ${esc(hms(result.at))} 생성${sumCtx.open ? ' · 진행 중인 질의라 이후 발언은 빠져 있음' : ''} · 인용 전 원문 확인</p>`;
  setSumBusy(false);
}

function renderKeyForm() {
  els.sumBody.innerHTML = `
    <form class="sum-keyform">
      <p>요약에는 Anthropic API 키가 필요합니다. 키는 이 브라우저에만 저장되고 Anthropic API로만 전송됩니다.</p>
      <input type="password" placeholder="sk-ant-..." autocomplete="off" value="${esc(getApiKey())}" />
      <div class="row"><button class="btn primary small" type="submit">저장하고 요약</button>${getApiKey() ? '<button class="btn small" type="button" data-act="forget">키 삭제</button>' : ''}</div>
    </form>`;
  const form = els.sumBody.querySelector('form');
  form.onsubmit = (e) => {
    e.preventDefault();
    const v = form.querySelector('input').value.trim();
    if (!v) return;
    store('munche.apiKey', v);
    if (sumCtx) runSummary();
  };
  form.querySelector('[data-act=forget]')?.addEventListener('click', () => {
    try { localStorage.removeItem('munche.apiKey'); } catch { /* storage unavailable */ }
    toast('API 키를 삭제했습니다');
    renderKeyForm();
  });
  setSumBusy(false);
  form.querySelector('input').focus();
}

els.sumClose.onclick = closeSummary;
els.sumRetry.onclick = () => { if (sumCtx) runSummary(); };
els.sumKey.onclick = renderKeyForm;
els.sumCopy.onclick = () => {
  const r = sumCtx?.result;
  if (!r) return;
  copyText(
    `◯${sumCtx.label} 질의 (${sumCtx.t1}~${sumCtx.t2})\n` +
    `· 질문 요지: ${r.question}\n` +
    `· 답변 요지${r.answerer ? `(${r.answerer})` : ''}: ${r.answer}`,
    '요약을 복사했습니다',
  );
};

// Drag the panel by its header.
els.sumHead.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  const box = els.sum.getBoundingClientRect();
  const dx = e.clientX - box.left; const dy = e.clientY - box.top;
  els.sumHead.setPointerCapture(e.pointerId);
  const move = (ev) => {
    els.sum.style.left = `${Math.max(0, Math.min(ev.clientX - dx, innerWidth - box.width))}px`;
    els.sum.style.top = `${Math.max(0, Math.min(ev.clientY - dy, innerHeight - 40))}px`;
    els.sum.dataset.moved = '1';
  };
  const up = () => { els.sumHead.removeEventListener('pointermove', move); els.sumHead.removeEventListener('pointerup', up); };
  els.sumHead.addEventListener('pointermove', move);
  els.sumHead.addEventListener('pointerup', up);
});

/* ---------- misc wiring ---------- */
els.select.onchange = () => selectMeeting(els.select.value);
els.applyAll.onclick = applyAllSuggestions;
els.fixSave.onclick = () => {
  store('munche.fix', els.fixInput.value);
  state.fixRules = buildFixRules(els.fixInput.value);
  recorrectAll();
  toast(`교정 사전 적용 (${state.fixRules.length - MUNCHE.fixes.length}개 항목)`);
};
els.guessQA.onchange = () => {
  state.guessQA = els.guessQA.checked;
  store('munche.guessQA', state.guessQA);
  renderAll(true);
};
els.autoName.onchange = () => {
  state.autoName = els.autoName.checked;
  store('munche.autoName', state.autoName);
  recorrectAll();
};
els.baseRoster.addEventListener('toggle', () => { if (els.baseRoster.open) renderBaseRoster(); });
els.rosterForm.onsubmit = (e) => { e.preventDefault(); addToRoster(els.rosterInput.value); els.rosterInput.value = ''; };
els.rename.onclick = async () => {
  const m = state.current;
  if (!m) return;
  const name = window.prompt('회의 이름 (예: 2026년도 국정감사 - 문화체육관광부)', m.subject);
  if (!name || !name.trim()) return;
  m.subject = name.trim();
  try { await DB.save(meetingRecord(m), []); } catch { /* shown for this session */ }
  if (m === cap.meeting) bc?.postMessage({ type: 'rows', meeting: meetingRecord(m), rows: [] });
  renderMeetingSelect(); updateBanner();
};
els.capOn.onchange = () => {
  cap.on = els.capOn.checked;
  store('munche.capture', cap.on);
  if (cap.on) connect(); else disconnect();
  renderCapture();
};
els.capUrlSave.onclick = () => {
  const v = els.capUrl.value.trim() || WS_DEFAULT;
  if (!/^wss?:\/\//.test(v)) { toast('wss:// 로 시작하는 주소를 넣어 주세요.'); return; }
  cap.url = v; els.capUrl.value = v;
  if (v === WS_DEFAULT) { try { localStorage.removeItem('munche.wsUrl'); } catch { /* storage unavailable */ } } else store('munche.wsUrl', v);
  if (cap.on && cap.owner) connect();
  toast('자막 주소를 바꿨습니다.');
};
els.exportBtn.onclick = () => exportArchive().catch((e) => toast(`백업 실패: ${e.message}`));
els.importBtn.onclick = () => els.importFile.click();
els.importFile.onchange = () => {
  const f = els.importFile.files[0];
  els.importFile.value = '';
  if (f) importArchive(f).catch((e) => toast(`가져오기 실패: ${e.message}`));
};

/* ---------- boot ---------- */
state.roster = load('munche.roster', []);
state.orgNames = load('munche.orgNames', {});
state.autoName = load('munche.autoName', true);
state.guessQA = load('munche.guessQA', true);
els.guessQA.checked = state.guessQA;
els.autoName.checked = state.autoName;
els.fixInput.value = load('munche.fix', '');
state.fixRules = buildFixRules(els.fixInput.value);
renderRoster();
const savedQuery = load('munche.query', '');
if (savedQuery) { els.search.value = savedQuery; buildRegex(savedQuery); }
refreshSearch(true);
els.capOn.checked = cap.on;
els.capUrl.value = cap.url;
renderCapture();
loadMeetings(true).finally(claimCapture);
