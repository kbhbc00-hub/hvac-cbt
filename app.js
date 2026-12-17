'use strict';

/* ============================== state ============================== */
let DB = null; // { questions, mock_exam_allocation, subjects }
let QBYID = new Map();
let EXPL = {}; // 문제별 해설, filled from data/explanations.json

// filled from data/questions.json's `subjects` (trade-independent renderer)
let SUBJECTS = [];

const practiceState = {
  filterSubject: '전체',
  filterStar: 0,
  mode: 'all',
  list: [],
  index: 0,
};

const examState = {
  questions: [],
  index: 0,
  answers: {},
  remainingSec: 60 * 60,
  timerHandle: null,
  submitted: false,
};

/* ============================== storage ============================== */
// own keys: this site shares the github.io origin with the 용접 site
const LS_PROGRESS = 'hvac_cbt_progress_v1';
const LS_HISTORY = 'hvac_cbt_exam_history_v1';

// logged-in student: every key gets the 학번 suffix so two students on one PC don't mix
let SESSION = null; // { sid, name, pin }
function K(base) { return SESSION ? base + '__' + SESSION.sid : base; }

function loadProgress() { return lsGet(LS_PROGRESS) || {}; }
function saveProgress(p) { lsSet(LS_PROGRESS, p); }
function loadHistory() { return lsGet(LS_HISTORY) || []; }
function saveHistory(h) { lsSet(LS_HISTORY, h); }

// resume: where the student was in 파트별 문제풀이, and an unfinished 모의고사
const LS_PRACTICE_POS = 'hvac_cbt_practice_pos_v1';
const LS_EXAM_SAVE = 'hvac_cbt_exam_inprogress_v1';
const LS_UPDATED = 'hvac_cbt_updated_v1';
const LS_RESET = 'hvac_cbt_reset_v1'; // which 새 학년 this device's records belong to
function lsGet(k) { try { return JSON.parse(localStorage.getItem(K(k))); } catch (e) { return null; } }
function lsRaw(k, v) { try { localStorage.setItem(K(k), JSON.stringify(v)); } catch (e) {} }
function lsSet(k, v, quiet) { lsRaw(k, v); if (!quiet) markDirty(); }
function lsDel(k) { try { localStorage.removeItem(K(k)); } catch (e) {} markDirty(); }

function savePracticePos() {
  if (!practiceState.list.length) return;
  lsSet(LS_PRACTICE_POS, {
    subject: practiceState.filterSubject,
    star: practiceState.filterStar,
    mode: practiceState.mode,
    ids: practiceState.list.map(q => q.id),
    index: practiceState.index,
  });
}

function saveExamInProgress(quiet) {
  if (examState.submitted || !examState.questions.length) return;
  lsSet(LS_EXAM_SAVE, {
    ids: examState.questions.map(q => q.id),
    answers: examState.answers,
    index: examState.index,
    remainingSec: examState.remainingSec,
    ts: Date.now(),
  }, quiet);
}

// save once more when the tab is hidden or closed
function saveAllNow() { savePracticePos(); saveExamInProgress(); syncNow(true); }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveAllNow(); });
window.addEventListener('pagehide', saveAllNow);

/* ============================== 구글 시트 동기화 ============================== */
// config.js sets window.CBT_SYNC_URL to the Apps Script web-app URL. Empty = this-device-only mode.
const SYNC_URL = (window.CBT_SYNC_URL || '').trim();
const LS_SESSION = 'hvac_cbt_session_v1';
let syncTimer = null, syncing = false, dirty = false, lastSync = 0;
let syncReady = false; // false until this device's copy was compared with the server's
let pendingLocal = false;

function markDirty() {
  if (!SESSION || !SYNC_URL) return;
  if (!syncReady) { pendingLocal = true; return; }
  lsRaw(LS_UPDATED, Date.now());
  dirty = true;
  setSyncStatus('저장 대기');
  clearTimeout(syncTimer);
  // practice answers go up within ~3 s; never more often than every 15 s
  const wait = Math.max(3000, 15000 - (Date.now() - lastSync));
  syncTimer = setTimeout(() => syncNow(false), wait);
}

function collectData() {
  return {
    v: 1,
    updatedAt: lsGet(LS_UPDATED) || Date.now(),
    progress: lsGet(LS_PROGRESS) || {},
    history: lsGet(LS_HISTORY) || [],
    practicePos: lsGet(LS_PRACTICE_POS),
    examSave: lsGet(LS_EXAM_SAVE),
  };
}

function applyData(d) {
  if (!d) return;
  lsRaw(LS_PROGRESS, d.progress || {});
  lsRaw(LS_HISTORY, d.history || []);
  if (d.practicePos) lsRaw(LS_PRACTICE_POS, d.practicePos); else try { localStorage.removeItem(K(LS_PRACTICE_POS)); } catch (e) {}
  if (d.examSave) lsRaw(LS_EXAM_SAVE, d.examSave); else try { localStorage.removeItem(K(LS_EXAM_SAVE)); } catch (e) {}
  lsRaw(LS_UPDATED, d.updatedAt || Date.now());
}

// the teacher started a new year (새학년_초기화): drop this student's old records on this device
function checkReset(id) {
  if (!id || lsGet(LS_RESET) === id) return;
  [LS_PROGRESS, LS_HISTORY, LS_PRACTICE_POS, LS_EXAM_SAVE, LS_UPDATED].forEach(k => {
    try { localStorage.removeItem(K(k)); } catch (e) {}
  });
  pendingLocal = false;
  lsRaw(LS_RESET, id);
}

// what the teacher's sheet shows for this student
function summaryOf(d) {
  let correct = 0, wrong = 0;
  const bySubj = {};
  SUBJECTS.forEach(s => bySubj[s] = [0, 0]); // [correct, solved]
  Object.entries(d.progress).forEach(([id, p]) => {
    const ok = p.status === 'correct';
    if (ok) correct++; else wrong++;
    const q = QBYID.get(id);
    if (q && bySubj[q.subject]) { bySubj[q.subject][1]++; if (ok) bySubj[q.subject][0]++; }
  });
  const scores = d.history.map(h => h.score);
  const last = d.history[d.history.length - 1];
  const r1 = x => Math.round(x * 10) / 10;
  return {
    solved: correct + wrong, correct, wrong,
    subjects: bySubj,
    exams: d.history.length,
    lastScore: last ? r1(last.score) : null,
    bestScore: scores.length ? r1(Math.max(...scores)) : null,
    examList: d.history.map(h => ({ ts: h.ts, score: r1(h.score), pass: !!h.pass, subj: h.subj || null })),
  };
}

function callApi(body, keepalive) {
  const text = JSON.stringify(body);
  return fetch(SYNC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // plain text: no CORS preflight
    body: text,
    keepalive: !!keepalive && text.length < 60000,
    redirect: 'follow',
  }).then(r => r.json());
}

function syncNow(leaving) {
  if (!SESSION || !SYNC_URL || !dirty) return;
  if (syncing && !leaving) { markDirty(); return; }
  clearTimeout(syncTimer);
  syncing = true; dirty = false; lastSync = Date.now();
  setSyncStatus('저장 중…');
  const data = collectData();
  callApi({ action: 'save', sid: SESSION.sid, pin: SESSION.pin, data, summary: summaryOf(data) }, leaving)
    .then(res => {
      if (res && res.ok) setSyncStatus('저장됨 ✓', 'ok');
      else { dirty = true; setSyncStatus(res && res.error === 'wrong_pin' ? 'PIN 오류 · 다시 로그인' : res && res.error === 'not_listed' ? '명단에 없음 · 선생님께 문의' : '저장 실패', 'err'); }
    })
    .catch(() => { dirty = true; setSyncStatus('오프라인 · 이 기기에 저장됨', 'err'); })
    .finally(() => { syncing = false; if (dirty && !leaving) markDirty(); });
}

function setSyncStatus(text, kind) {
  const el = document.getElementById('sync-status');
  if (!el) return;
  el.textContent = text;
  el.className = 'sync-status' + (kind ? ' ' + kind : '');
}

function showUserBar() {
  const bar = document.getElementById('user-bar');
  if (!SESSION) { bar.style.display = 'none'; return; }
  bar.style.display = '';
  document.getElementById('user-name').textContent = SESSION.name;
  setSyncStatus('저장됨 ✓', 'ok');
}

const LOGIN_ERRORS = {
  wrong_pin: 'PIN이 맞지 않아요. PIN을 잊었으면 선생님께 말씀하세요.',
  not_listed: '선생님이 등록한 학생 명단에 없는 이름이에요. 이름을 정확히(띄어쓰기 없이) 입력했는지 확인하고, 그래도 안 되면 선생님께 말씀하세요.',
  need_name: '이름을 입력해 주세요.',
  bad_sid: '이름은 한글·영문·숫자로 20자 이내로 입력해 주세요. (띄어쓰기 없이)',
  bad_pin: 'PIN은 숫자 4자리예요.',
};

// resolves when the student logged in (or chose to go without); the site starts after this
function loginGate() {
  return new Promise(resolve => {
    if (!SYNC_URL) return resolve();
    const saved = (() => { try { return JSON.parse(localStorage.getItem(LS_SESSION)); } catch (e) { return null; } })();
    if (saved && saved.sid && saved.pin) {
      SESSION = saved;
      showUserBar();
      setSyncStatus('불러오는 중…');
      // get the newest copy before the site draws; after 8 s go on with this device's copy
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      const t = setTimeout(() => {
        setSyncStatus('오프라인 · 이 기기에 저장됨', 'err');
        finish();
      }, 8000);
      callApi({ action: 'login', sid: saved.sid, pin: saved.pin, name: saved.name })
        .then(res => {
          if (res && res.ok) { checkReset(res.resetId); mergeServer(res.data, done); }
          else if (res && (res.error === 'wrong_pin' || res.error === 'not_listed')) { logout(); return; }
          else { syncReady = true; setSyncStatus('저장 실패', 'err'); }
        })
        .catch(() => { syncReady = true; setSyncStatus('오프라인 · 이 기기에 저장됨', 'err'); })
        .finally(() => { clearTimeout(t); finish(); });
      return;
    }
    const box = document.getElementById('login-screen');
    box.style.display = '';
    const form = document.getElementById('login-form');
    const msg = document.getElementById('login-msg');
    const btn = document.getElementById('login-btn');
    form.addEventListener('submit', e => {
      e.preventDefault();
      const name = document.getElementById('login-name').value.replace(/\s+/g, '');
      const sid = name; // the name is the login id
      const pin = document.getElementById('login-pin').value.trim();
      if (!name) { msg.textContent = LOGIN_ERRORS.need_name; return; }
      if (!/^[0-9A-Za-z가-힣]{1,20}$/.test(name)) { msg.textContent = LOGIN_ERRORS.bad_sid; return; }
      if (!/^\d{4}$/.test(pin)) { msg.textContent = LOGIN_ERRORS.bad_pin; return; }
      btn.disabled = true; msg.textContent = '확인 중…';
      callApi({ action: 'login', sid, name, pin })
        .then(res => {
          if (!res || !res.ok) { msg.textContent = LOGIN_ERRORS[res && res.error] || '로그인하지 못했어요. 잠시 후 다시 해 주세요.'; return; }
          SESSION = { sid, name: res.name || name, pin };
          try { localStorage.setItem(LS_SESSION, JSON.stringify(SESSION)); } catch (e) {}
          checkReset(res.resetId);
          mergeServer(res.data, false);
          box.style.display = 'none';
          showUserBar();
          if (res.created) showNotice(SESSION.name + ' 학생, 등록됐어요. 다음부터 같은 이름과 PIN으로 들어오면 돼요.');
          else showNotice(SESSION.name + ' 학생, 지난 기록을 불러왔어요.');
          resolve();
        })
        .catch(() => { msg.textContent = '서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.'; })
        .finally(() => { btn.disabled = false; });
    });
    document.getElementById('skip-login-btn').addEventListener('click', () => {
      box.style.display = 'none';
      showNotice('로그인 없이 시작해요. 기록은 이 기기에만 저장돼요.');
      resolve();
    });
  });
}

// newer copy wins: server (another device) or this device (offline work)
function mergeServer(server, siteAlreadyRunning) {
  syncReady = true;
  const localAt = lsGet(LS_UPDATED) || 0;
  if (server && (server.updatedAt || 0) > localAt) {
    pendingLocal = false;
    applyData(server);
    if (siteAlreadyRunning && DB) {
      // another device saved newer work: redraw with it
      if (!restorePracticePos()) rebuildPracticeList();
      renderExamHistory();
      renderResumeBox();
    }
    setSyncStatus('저장됨 ✓', 'ok');
  } else if (pendingLocal || localAt > ((server && server.updatedAt) || 0)) {
    pendingLocal = false;
    markDirty();
  } else {
    setSyncStatus('저장됨 ✓', 'ok');
  }
}

function logout() {
  try { localStorage.removeItem(LS_SESSION); } catch (e) {}
  location.reload();
}

// in-page confirm dialog (browser confirm/alert are blocked in some hosts)
function askConfirm(msg, okLabel) {
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = '<div class="modal" role="dialog" aria-modal="true"><p></p>' +
      '<div class="modal-actions"><button class="btn-secondary" data-r="0">취소</button>' +
      '<button class="btn-primary" data-r="1"></button></div></div>';
    wrap.querySelector('p').textContent = msg;
    wrap.querySelector('[data-r="1"]').textContent = okLabel || '확인';
    const done = v => { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = e => { if (e.key === 'Escape') done(false); };
    wrap.addEventListener('click', e => {
      if (e.target === wrap) return done(false);
      const b = e.target.closest('[data-r]');
      if (b) done(b.dataset.r === '1');
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    wrap.querySelector('[data-r="1"]').focus();
  });
}

function showNotice(msg) {
  const n = document.createElement('div');
  n.className = 'notice';
  n.textContent = msg;
  document.body.appendChild(n);
  setTimeout(() => n.remove(), 4000);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ============================== boot ============================== */
document.addEventListener('DOMContentLoaded', () => {
  initTabs();
  document.getElementById('logout-btn').addEventListener('click', async () => {
    if (dirty) syncNow(true);
    if (await askConfirm('로그아웃할까요? 기록은 저장되어 있어서 다시 로그인하면 이어서 풀 수 있어요.', '로그아웃')) logout();
  });
  const questions = fetch('data/questions.json?v=' + Date.now(), { cache: 'no-store' }).then(r => r.json());
  // 해설 (optional): { "<question id>": "해설 text" }
  fetch('data/explanations.json?v=' + Date.now(), { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : {}))
    .then(x => { EXPL = x || {}; })
    .catch(() => {});
  Promise.all([questions, loginGate()])
    .then(([data]) => {
      DB = data;
      SUBJECTS = DB.subjects;
      DB.questions.forEach(q => QBYID.set(q.id, q));
      document.getElementById('header-subtitle').textContent =
        '기출문제 ' + DB.questions.length.toLocaleString() + '제 분석 기반 학습 도구';
      initPracticeTab();
      initExamTab();
    })
    .catch(err => {
      document.querySelector('#tab-practice .panel-inner').innerHTML =
        '<div class="card"><p>문제 데이터를 불러오지 못했습니다. 로컬 서버(예: <code>python -m http.server</code>)로 이 폴더를 열어야 합니다. (' + esc(err) + ')</p></div>';
    });
});

function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    });
  });
}

/* ============================== PRACTICE TAB ============================== */
function initPracticeTab() {
  const subjWrap = document.getElementById('subject-filter');
  subjWrap.innerHTML = '';
  ['전체', ...SUBJECTS].forEach(s => {
    const b = document.createElement('button');
    b.className = 'chip' + (s === '전체' ? ' active' : '');
    b.textContent = s;
    b.dataset.subject = s;
    b.addEventListener('click', () => {
      practiceState.filterSubject = s;
      setActiveChip(subjWrap, b);
      rebuildPracticeList();
    });
    subjWrap.appendChild(b);
  });

  const starWrap = document.getElementById('star-filter');
  starWrap.innerHTML = '';
  [[0, '전체'], [1, '★'], [2, '★★'], [3, '★★★']].forEach(([val, label]) => {
    const b = document.createElement('button');
    b.className = 'chip' + (val === 0 ? ' active' : '');
    b.textContent = label;
    b.addEventListener('click', () => {
      practiceState.filterStar = val;
      setActiveChip(starWrap, b);
      rebuildPracticeList();
    });
    starWrap.appendChild(b);
  });

  document.querySelectorAll('[data-mode]').forEach(b => {
    b.addEventListener('click', () => {
      practiceState.mode = b.dataset.mode;
      setActiveChip(b.parentElement, b);
      rebuildPracticeList();
    });
  });
  document.querySelector('[data-mode="all"]').classList.add('active');

  document.getElementById('shuffle-btn').addEventListener('click', () => {
    shuffleArray(practiceState.list);
    practiceState.index = 0;
    renderPracticeQuestion();
  });
  document.getElementById('reset-progress-btn').addEventListener('click', async () => {
    if (await askConfirm('맞음/틀림 기록과 오답노트를 모두 초기화할까요?', '초기화')) {
      saveProgress({});
      rebuildPracticeList();
    }
  });
  document.getElementById('prev-btn').addEventListener('click', () => {
    if (practiceState.index > 0) { practiceState.index--; renderPracticeQuestion(); }
  });
  document.getElementById('next-btn').addEventListener('click', () => {
    if (practiceState.index < practiceState.list.length - 1) { practiceState.index++; renderPracticeQuestion(); }
  });

  if (!restorePracticePos()) rebuildPracticeList();
}

function restorePracticePos() {
  const pos = lsGet(LS_PRACTICE_POS);
  if (!pos || !Array.isArray(pos.ids)) return false;
  const list = pos.ids.map(id => QBYID.get(id)).filter(Boolean);
  if (!list.length) return false;
  practiceState.filterSubject = pos.subject || '전체';
  practiceState.filterStar = pos.star || 0;
  practiceState.mode = pos.mode || 'all';
  document.querySelectorAll('#subject-filter .chip').forEach(c =>
    c.classList.toggle('active', c.dataset.subject === practiceState.filterSubject));
  document.querySelectorAll('#star-filter .chip').forEach((c, i) =>
    c.classList.toggle('active', i === practiceState.filterStar));
  document.querySelectorAll('[data-mode]').forEach(c =>
    c.classList.toggle('active', c.dataset.mode === practiceState.mode));
  practiceState.list = list;
  practiceState.index = Math.min(Math.max(pos.index || 0, 0), list.length - 1);
  document.getElementById('practice-count').textContent = list.length + '문제';
  document.getElementById('practice-empty').style.display = 'none';
  document.getElementById('practice-body').style.display = '';
  renderPracticeQuestion();
  updatePracticeStatsPanel();
  if (practiceState.index > 0) showNotice('지난번 풀던 ' + (practiceState.index + 1) + '번 문제부터 이어서 풉니다.');
  return true;
}

function setActiveChip(wrap, btn) {
  wrap.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
  btn.classList.add('active');
}

function rebuildPracticeList() {
  const progress = loadProgress();
  let list = DB.questions.filter(q => {
    if (practiceState.filterSubject !== '전체' && q.subject !== practiceState.filterSubject) return false;
    if (practiceState.filterStar !== 0 && q.stars !== practiceState.filterStar) return false;
    const p = progress[q.id];
    if (practiceState.mode === 'wrong' && !(p && p.status === 'wrong')) return false;
    if (practiceState.mode === 'unseen' && p) return false;
    return true;
  });
  practiceState.list = list;
  practiceState.index = 0;
  document.getElementById('practice-count').textContent = list.length + '문제';
  if (!list.length) lsDel(LS_PRACTICE_POS);

  const empty = document.getElementById('practice-empty');
  const body = document.getElementById('practice-body');
  if (list.length === 0) {
    empty.style.display = '';
    body.style.display = 'none';
  } else {
    empty.style.display = 'none';
    body.style.display = '';
    renderPracticeQuestion();
  }
  updatePracticeStatsPanel();
}

function updatePracticeStatsPanel() {
  const progress = loadProgress();
  let correct = 0, wrong = 0, unseen = 0;
  practiceState.list.forEach(q => {
    const p = progress[q.id];
    if (!p) unseen++;
    else if (p.status === 'correct') correct++;
    else wrong++;
  });
  document.getElementById('pstat-total').textContent = practiceState.list.length;
  document.getElementById('pstat-correct').textContent = correct;
  document.getElementById('pstat-wrong').textContent = wrong;
  document.getElementById('pstat-unseen').textContent = unseen;
}

const CIRCLE_NUMS = ['①', '②', '③', '④'];

// Always render the stem text, even when a figure is present.
function renderStemArea(q, containerEl) {
  containerEl.innerHTML = '';
  const textEl = document.createElement('div');
  textEl.className = 'stem-text';
  textEl.textContent = q.stem;
  containerEl.appendChild(textEl);
  if (q.stem_image) {
    const img = document.createElement('img');
    img.className = 'stem-diagram';
    img.src = q.stem_image;
    img.alt = '문제 그림';
    containerEl.appendChild(img);
  }
}

function renderChoiceButtons(q, wrap, onSelect, selectedNum) {
  wrap.innerHTML = '';
  if (q.choices_image) {
    const img = document.createElement('img');
    img.className = 'choice-diagram';
    img.src = q.choices_image;
    img.alt = '선택지 그림 (위에서부터 / 왼쪽부터 ①②③④)';
    wrap.appendChild(img);
    const row = document.createElement('div');
    row.className = 'choice-num-row';
    for (let i = 1; i <= 4; i++) {
      const btn = document.createElement('button');
      btn.className = 'choice-btn choice-num-btn' + (selectedNum === i ? ' selected-marker' : '');
      btn.innerHTML = '<span class="num">' + CIRCLE_NUMS[i - 1] + '</span>';
      btn.addEventListener('click', () => onSelect(i, btn, wrap));
      row.appendChild(btn);
    }
    wrap.appendChild(row);
  } else {
    q.choices.forEach((choiceText, i) => {
      const num = i + 1;
      const btn = document.createElement('button');
      btn.className = 'choice-btn' + (selectedNum === num ? ' selected-marker' : '');
      btn.innerHTML = '<span class="num">' + num + '.</span><span>' + esc(choiceText) + '</span>';
      btn.addEventListener('click', () => onSelect(num, btn, wrap));
      wrap.appendChild(btn);
    });
  }
}

function renderPracticeQuestion() {
  const q = practiceState.list[practiceState.index];
  if (!q) return;
  document.getElementById('q-index').textContent = (practiceState.index + 1) + ' / ' + practiceState.list.length;
  document.getElementById('q-subject-badge').textContent = q.subject;
  document.getElementById('q-stars').textContent = '★'.repeat(q.stars) + '☆'.repeat(3 - q.stars);
  renderStemArea(q, document.getElementById('q-stem'));

  const choicesWrap = document.getElementById('q-choices');
  const feedback = document.getElementById('q-feedback');
  feedback.textContent = '';
  feedback.className = 'q-feedback';
  const freqInfo = document.getElementById('q-freq-info');
  freqInfo.textContent = '';
  const explEl = document.getElementById('q-expl');
  explEl.style.display = 'none';
  explEl.textContent = '';

  renderChoiceButtons(q, choicesWrap, (num, btn) => onPracticeAnswer(q, num, btn, choicesWrap));

  document.getElementById('nav-position').textContent = (practiceState.index + 1) + ' / ' + practiceState.list.length;
  document.getElementById('prev-btn').disabled = practiceState.index === 0;
  document.getElementById('next-btn').disabled = practiceState.index === practiceState.list.length - 1;
  savePracticePos();
}

function onPracticeAnswer(q, selectedNum, btnEl, choicesWrap) {
  const buttons = choicesWrap.querySelectorAll('.choice-btn');
  if (buttons[0].disabled) return; // already answered
  buttons.forEach((b, i) => {
    b.disabled = true;
    if (i + 1 === q.answer) b.classList.add('correct');
    if (i + 1 === selectedNum && selectedNum !== q.answer) b.classList.add('incorrect');
    if (i + 1 === selectedNum) b.classList.add('selected-marker');
  });

  const isCorrect = selectedNum === q.answer;
  const feedback = document.getElementById('q-feedback');
  feedback.textContent = isCorrect ? '정답입니다! 🎉' : ('오답입니다. 정답은 ' + q.answer + '번입니다.');
  feedback.className = 'q-feedback ' + (isCorrect ? 'correct' : 'incorrect');

  const freqInfo = document.getElementById('q-freq-info');
  const n = q.freq || 1;
  showExplanation(q, document.getElementById('q-expl'));
  freqInfo.textContent = '기출 데이터에서 유사 문제가 ' + n + '회 확인됨' +
    (q.dates && q.dates.length ? ' (최근: ' + formatDate(q.dates[q.dates.length - 1]) + ')' : '');

  const progress = loadProgress();
  progress[q.id] = { status: isCorrect ? 'correct' : 'wrong', ts: Date.now() };
  saveProgress(progress);
  updatePracticeStatsPanel();
}

function showExplanation(q, el) {
  const text = EXPL[q.id];
  if (!text) { el.style.display = 'none'; return; }
  el.innerHTML = '<div class="expl-title">해설</div>';
  const body = document.createElement('div');
  body.className = 'expl-body';
  body.textContent = text; // line breaks kept by CSS
  el.appendChild(body);
  el.style.display = '';
}

// '2027MMDD' dates in the source are placeholder labels for CBT 복원 회차
function formatDate(d) {
  if (!d || d.length !== 8) return d;
  if (Number(d.slice(0, 4)) >= 2027) return 'CBT 복원문제';
  return d.slice(0, 4) + '.' + d.slice(4, 6) + '.' + d.slice(6, 8);
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

/* ============================== EXAM TAB ============================== */
function initExamTab() {
  renderAllocTable();
  renderExamHistory();
  renderResumeBox();
  document.getElementById('start-exam-btn').addEventListener('click', async () => {
    if (lsGet(LS_EXAM_SAVE) &&
        !(await askConfirm('풀던 모의고사 기록이 지워집니다. 새로 시작할까요?', '새로 시작'))) return;
    lsDel(LS_EXAM_SAVE);
    startExam();
  });
  document.getElementById('exam-submit-btn').addEventListener('click', async () => {
    const left = examState.questions.length - Object.keys(examState.answers).length;
    const msg = (left > 0 ? '아직 ' + left + '문제를 풀지 않았습니다. ' : '') + '제출하시겠습니까? 제출 후에는 수정할 수 없습니다.';
    if (await askConfirm(msg, '제출하기')) submitExam();
  });
  document.getElementById('eprev-btn').addEventListener('click', () => {
    if (examState.index > 0) { examState.index--; renderExamQuestion(); renderExamGrid(); }
  });
  document.getElementById('enext-btn').addEventListener('click', () => {
    if (examState.index < examState.questions.length - 1) { examState.index++; renderExamQuestion(); renderExamGrid(); }
  });
}

function renderAllocTable() {
  const alloc = DB.mock_exam_allocation;
  const total = SUBJECTS.reduce((a, s) => a + (alloc[s] || 0), 0);
  const table = document.getElementById('alloc-table');
  let html = '<tr><th>파트</th>' + SUBJECTS.map(s => '<th>' + esc(s) + '</th>').join('') + '<th>합계</th></tr>';
  html += '<tr><td>문제 수</td>' + SUBJECTS.map(s => '<td>' + (alloc[s] || 0) + '</td>').join('') + '<td><b>' + total + '</b></td></tr>';
  table.innerHTML = html;
}

function renderExamHistory() {
  const hist = loadHistory();
  const wrap = document.getElementById('exam-history');
  if (hist.length === 0) { wrap.innerHTML = ''; return; }
  let html = '<h3>이전 응시 기록</h3>';
  hist.slice().reverse().slice(0, 5).forEach(h => {
    html += '<div class="history-row"><span>' + new Date(h.ts).toLocaleString('ko-KR') + '</span>' +
      '<span>' + h.score.toFixed(1) + '점 · <span class="' + (h.pass ? 'pass">합격' : 'fail">불합격') + '</span></span></div>';
  });
  wrap.innerHTML = html;
}

function renderResumeBox() {
  const box = document.getElementById('exam-resume');
  const sv = lsGet(LS_EXAM_SAVE);
  const qs = sv && Array.isArray(sv.ids) ? sv.ids.map(id => QBYID.get(id)).filter(Boolean) : [];
  if (!sv || !qs.length || sv.remainingSec <= 0) {
    box.style.display = 'none';
    box.innerHTML = '';
    if (sv) lsDel(LS_EXAM_SAVE);
    return;
  }
  const m = Math.floor(sv.remainingSec / 60), s = sv.remainingSec % 60;
  box.style.display = '';
  box.innerHTML = '<div class="resume-title">⏸ 풀다 만 모의고사가 있어요</div>' +
    '<div class="resume-info">답안 ' + Object.keys(sv.answers || {}).length + ' / ' + qs.length + ' · 남은 시간 ' +
    String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') +
    ' · ' + new Date(sv.ts).toLocaleString('ko-KR') + ' 저장</div>' +
    '<button id="resume-exam-btn" class="btn-primary big">이어서 풀기</button>';
  document.getElementById('resume-exam-btn').addEventListener('click', () => resumeExam(sv, qs));
  // open the 모의고사 tab so the student sees it right away
  const examTab = document.querySelector('.tab-btn[data-tab="exam"]');
  if (examTab && !renderResumeBox.shown) { renderResumeBox.shown = true; showNotice('풀다 만 모의고사가 있어요. [실전 모의고사] 탭에서 이어서 풀 수 있습니다.'); }
}

function resumeExam(sv, qs) {
  examState.questions = qs;
  examState.answers = sv.answers || {};
  examState.index = Math.min(sv.index || 0, qs.length - 1);
  examState.remainingSec = sv.remainingSec;
  examState.submitted = false;
  document.getElementById('exam-intro').style.display = 'none';
  document.getElementById('exam-result').style.display = 'none';
  document.getElementById('exam-running').style.display = '';
  renderExamGrid();
  renderExamQuestion();
  startTimer();
}

function weightedSample(items, weightFn, n) {
  // Efraimidis-Spirakis weighted sampling without replacement
  const keyed = items.map(it => ({ it, key: Math.pow(Math.random(), 1 / Math.max(weightFn(it), 0.01)) }));
  keyed.sort((a, b) => b.key - a.key);
  return keyed.slice(0, n).map(k => k.it);
}

function startExam() {
  const alloc = DB.mock_exam_allocation;
  let picked = [];
  SUBJECTS.forEach(s => {
    const pool = DB.questions.filter(q => q.subject === s);
    const n = Math.min(alloc[s] || 0, pool.length);
    picked = picked.concat(weightedSample(pool, q => q.stars, n));
  });
  shuffleArray(picked);
  examState.questions = picked;
  examState.index = 0;
  examState.answers = {};
  examState.remainingSec = 60 * 60;
  examState.submitted = false;

  document.getElementById('exam-intro').style.display = 'none';
  document.getElementById('exam-result').style.display = 'none';
  document.getElementById('exam-running').style.display = '';

  renderExamGrid();
  renderExamQuestion();
  startTimer();
}

function startTimer() {
  clearInterval(examState.timerHandle);
  updateTimerDisplay();
  examState.timerHandle = setInterval(() => {
    examState.remainingSec--;
    updateTimerDisplay();
    if (examState.remainingSec % 5 === 0) saveExamInProgress(true);
    if (examState.remainingSec % 60 === 0) markDirty(); // server copy of the clock, once a minute
    if (examState.remainingSec <= 0) {
      clearInterval(examState.timerHandle);
      submitExam();
      showNotice('제한 시간이 종료되어 자동으로 제출되었습니다.');
    }
  }, 1000);
}

function updateTimerDisplay() {
  const m = Math.floor(examState.remainingSec / 60);
  const s = examState.remainingSec % 60;
  const el = document.getElementById('exam-timer');
  el.textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  el.classList.toggle('low', examState.remainingSec <= 300);
}

function renderExamQuestion() {
  const q = examState.questions[examState.index];
  document.getElementById('eq-index').textContent = '문제 ' + (examState.index + 1) + ' / ' + examState.questions.length;
  document.getElementById('eq-subject-badge').textContent = q.subject;
  renderStemArea(q, document.getElementById('eq-stem'));
  document.getElementById('exam-progress-text').textContent =
    '답안 작성: ' + Object.keys(examState.answers).length + ' / ' + examState.questions.length;

  const wrap = document.getElementById('eq-choices');
  renderChoiceButtons(q, wrap, (num) => {
    examState.answers[q.id] = num;
    renderExamQuestion();
    renderExamGrid();
  }, examState.answers[q.id]);

  document.getElementById('eprev-btn').disabled = examState.index === 0;
  document.getElementById('enext-btn').disabled = examState.index === examState.questions.length - 1;
  saveExamInProgress();
}

function renderExamGrid() {
  const grid = document.getElementById('exam-grid');
  grid.innerHTML = '';
  examState.questions.forEach((q, i) => {
    const cell = document.createElement('div');
    cell.className = 'grid-cell' +
      (examState.answers[q.id] ? ' answered' : '') +
      (i === examState.index ? ' current' : '');
    cell.textContent = i + 1;
    cell.addEventListener('click', () => { examState.index = i; renderExamQuestion(); renderExamGrid(); });
    grid.appendChild(cell);
  });
}

function submitExam() {
  if (examState.submitted) return;
  examState.submitted = true;
  clearInterval(examState.timerHandle);
  lsDel(LS_EXAM_SAVE);

  const subjectStats = {};
  SUBJECTS.forEach(s => subjectStats[s] = { total: 0, correct: 0 });

  const wrongList = [];
  examState.questions.forEach(q => {
    subjectStats[q.subject].total++;
    const sel = examState.answers[q.id];
    if (sel === q.answer) {
      subjectStats[q.subject].correct++;
    } else {
      wrongList.push({ q, sel });
    }
  });

  const totalCorrect = examState.questions.length - wrongList.length;
  const score = (totalCorrect / examState.questions.length) * 100;
  const pass = score >= 60;

  const subj = {};
  SUBJECTS.forEach(s => subj[s] = [subjectStats[s].correct, subjectStats[s].total]);
  saveHistory([...loadHistory(), { ts: Date.now(), score, pass, subj }]);

  document.getElementById('exam-running').style.display = 'none';
  const resEl = document.getElementById('exam-result');
  resEl.style.display = '';

  let html = '<div class="result-summary">';
  html += '<div class="result-score">' + score.toFixed(1) + '점</div>';
  html += '<div class="result-badge ' + (pass ? 'pass' : 'fail') + '">' + (pass ? '합격 (60점 이상)' : '불합격 (60점 미만)') + '</div>';
  html += '<p style="color:var(--text-muted); font-size:13px; margin-top:8px;">' + totalCorrect + ' / ' + examState.questions.length + '문제 정답</p>';
  html += '</div>';

  html += '<table class="subject-score-table"><tr><th>파트</th><th>정답 수</th><th>정답률</th></tr>';
  SUBJECTS.forEach(s => {
    const st = subjectStats[s];
    if (st.total === 0) return;
    const rate = (st.correct / st.total) * 100;
    html += '<tr><td>' + esc(s) + '</td><td>' + st.correct + ' / ' + st.total + '</td><td>' + rate.toFixed(0) + '%</td></tr>';
  });
  html += '</table>';

  html += '<button id="retry-exam-btn" class="btn-primary big">다시 응시하기</button>';

  // 문제 다시 보기: 틀린 문제 / 맞은 문제 / 전체를 골라서 볼 수 있음
  const reviewAll = examState.questions.map((q, i) => {
    const sel = examState.answers[q.id];
    return { q, sel, no: i + 1, ok: sel === q.answer };
  });
  const renderReviewItem = ({ q, sel, no, ok }) => {
    let h = '<div class="review-item ' + (ok ? 'is-ok' : 'is-wrong') + '"><div class="rq-head"><span class="rq-no">' + no + '번</span><span class="rq-badge ' + (ok ? 'ok' : 'ng') + '">' + (ok ? '맞음' : (sel ? '틀림' : '미응답')) + '</span></div>';
    h += '<div class="rq-stem">[' + esc(q.subject) + '] ' + esc(q.stem) + '</div>';
    if (q.stem_image) h += '<img class="stem-diagram" src="' + q.stem_image + '" alt="문제 그림">';
    if (q.choices_image) {
      h += '<img class="choice-diagram" src="' + q.choices_image + '" alt="선택지 그림">';
      for (let num = 1; num <= 4; num++) {
        let cls = 'rq-choice';
        if (num === q.answer) cls += ' correct-ans';
        else if (num === sel) cls += ' wrong-ans';
        h += '<div class="' + cls + '">' + CIRCLE_NUMS[num - 1] + (num === q.answer ? ' (정답)' : (num === sel ? ' (선택)' : '')) + '</div>';
      }
    } else {
      q.choices.forEach((text, i) => {
        const num = i + 1;
        let cls = 'rq-choice';
        if (num === q.answer) cls += ' correct-ans';
        else if (num === sel) cls += ' wrong-ans';
        h += '<div class="' + cls + '">' + num + '. ' + esc(text) + (num === q.answer && num === sel ? ' (내 답 · 정답)' : '') + '</div>';
      });
    }
    if (EXPL[q.id]) h += '<div class="q-expl"><div class="expl-title">해설</div><div class="expl-body">' + esc(EXPL[q.id]) + '</div></div>';
    return h + '</div>';
  };
  const okCount = reviewAll.filter(r => r.ok).length;
  html += '<div class="review-list"><h2>문제 다시 보기</h2>' +
    '<div class="review-filter">' +
    '<button type="button" data-f="wrong">틀린 문제 (' + wrongList.length + ')</button>' +
    '<button type="button" data-f="ok">맞은 문제 (' + okCount + ')</button>' +
    '<button type="button" data-f="all">전체 (' + reviewAll.length + ')</button>' +
    '</div><div id="review-body"></div></div>';

  resEl.innerHTML = html;
  const showReview = f => {
    const list = reviewAll.filter(r => f === 'all' || (f === 'ok' ? r.ok : !r.ok));
    document.getElementById('review-body').innerHTML = list.length ? list.map(renderReviewItem).join('') :
      '<p style="color:var(--text-muted);padding:12px 0;">' + (f === 'wrong' ? '틀린 문제가 없어요. 모두 맞혔어요!' : '해당하는 문제가 없어요.') + '</p>';
    resEl.querySelectorAll('.review-filter button').forEach(b => b.classList.toggle('active', b.dataset.f === f));
  };
  resEl.querySelectorAll('.review-filter button').forEach(b => b.addEventListener('click', () => showReview(b.dataset.f)));
  showReview(wrongList.length ? 'wrong' : 'all');
  document.getElementById('retry-exam-btn').addEventListener('click', () => {
    resEl.style.display = 'none';
    document.getElementById('exam-intro').style.display = '';
    renderExamHistory();
    renderResumeBox();
  });

  // persist wrong answers into practice progress too, so 오답노트 mode picks them up
  const progress = loadProgress();
  wrongList.forEach(({ q }) => { progress[q.id] = { status: 'wrong', ts: Date.now() }; });
  examState.questions.forEach(q => {
    if (examState.answers[q.id] === q.answer) progress[q.id] = { status: 'correct', ts: Date.now() };
  });
  saveProgress(progress);
}
