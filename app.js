import {
  ASSUMED_MISS, REVIEW_SCOPES, SETS_PER_DAY, WEAK_ENTER, WEAK_LEAVE, answerReview, answerSet, answerWeak, buildIndex, ensureDeck,
  finishDate, focusBook, focusOn, mergeStates, trackOf, newState, openWeak, planNextSet, pruneState, restoreState, reviewCurrent, reviewIds, startReview, startSet,
  stats, syncPlan, today, unknownDeckIds, weakIds,
  grammarQuiz, rubySegments,
} from './core.js';
import {
  createGichulGist, createGist, findGichulGist, findGist, gichulVersion, loadSyncCfg, pullGichul, pullRemote, pushGichul, pushRemote,
  saveSyncCfg,
} from './sync.js';

const STORE_KEY = 'jlpt-hoedok-v1'; // 키는 그대로 두고 안의 version으로 형식을 구분한다 (v1 → v2 자동 이전)
const GICHUL_KEY = 'jlpt-hoedok-gichul'; // 기출 파일(책 내용) — 이 기기 안에만, 저장소에는 없다
const HANGUL = /[가-힣]/;
const KANJI = /[一-鿿]/;
const SCOPE_LABEL = Object.fromEntries(REVIEW_SCOPES);
const TAG_LABEL = { carry: '지난 세트에서 넘어옴', confuse: '헷갈림 복습' };
/** 집중 단어장 파일이 있으면 그 책의 뜻을 보여 준다 (지금 돌리는 책 → 다른 책 → 원래 뜻) */
function meaningOf(w) {
  const books = idx.focus?.books ?? [];
  const cur = focusBook(idx, routeKey());
  for (const b of cur ? [cur, ...books] : books) if (b.meaning.has(w.id)) return b.meaning.get(w.id);
  return w.meaning;
}
const daysOf = (id) => (idx.focus?.books ?? []).map((b) => dayLabel(b.day.get(id))).filter(Boolean).join(' · ');
/** 'N3 DAY 05' 같은 글자는 그대로, 옛 파일의 숫자는 'DAY 05'로 */
const dayLabel = (d) => (d == null ? '' : typeof d === 'number' ? `DAY ${String(d).padStart(2, '0')}` : d);
const $app = document.getElementById('app');
const $modal = document.getElementById('modal');
const $toast = document.getElementById('toast');

let idx; // 단어장 색인 (words.json + 기출 파일)
let wordsData; // words.json 원본 — 기출 파일을 넣고 뺄 때 색인을 다시 만든다
let grammarData = null; // grammar.json — 문법 150 섹션
let state; // 진도 (localStorage)
let undoStack = []; // { hash, snap } — 답하기 직전 상태 전체
let revealed = false;
let gqPick = null; // 문법 빈칸 문제에서 고른 보기 { id, i } — 지금 카드일 때만 유효
let saveFailed = false;
let afterNav = null; // 화면 이동이 끝난 뒤 띄울 창
let lastSaved = null; // 마지막 저장 내용(updatedAt 제외) — 실제로 바뀌었을 때만 updatedAt을 올린다

// ── 저장 ────────────────────────────────────────────────

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    // 책 방식(v1) 진도는 새 방식으로 옮길 때 사라지는 부분이 있어 원본을 따로 남겨 둔다
    if (parsed?.version === 1 && !localStorage.getItem(`${STORE_KEY}-old`)) localStorage.setItem(`${STORE_KEY}-old`, raw);
    const s = restoreState(parsed);
    lastSaved = bodyOf(s);
    return s;
  } catch {
    return newState();
  }
}

function bodyOf(s) {
  const { updatedAt, ...rest } = s;
  return JSON.stringify(rest);
}

function save() {
  const body = bodyOf(state);
  if (body !== lastSaved) {
    state.updatedAt = Date.now();
    lastSaved = body;
    scheduleSync();
  }
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
    saveFailed = false;
  } catch {
    if (!saveFailed) toast('저장에 실패했어요. 설정 → 백업 내보내기를 해 두세요.', 4000);
    saveFailed = true;
  }
}

// ── 동기화 ──────────────────────────────────────────────
// 앱을 열 때·다시 볼 때·인터넷이 돌아올 때 받고, 진도가 바뀌면 조금 기다렸다 올린다.

let syncCfg = loadSyncCfg();
let syncing = false;
let syncAgain = false;
let syncTimer = null;
let syncFirstDirty = 0;
let syncStatus = ''; // 설정 화면에 보여 줄 마지막 결과

function scheduleSync() {
  if (!syncCfg) return;
  const now = Date.now();
  syncFirstDirty ||= now;
  clearTimeout(syncTimer);
  // 답을 계속 누르는 동안에는 5초 쉬면 올리고, 쉬지 않아도 30초마다는 올린다
  const wait = Math.max(0, Math.min(5000, syncFirstDirty + 30000 - now));
  syncTimer = setTimeout(() => syncNow(), wait);
}

/** 원격 진도를 이 기기에 적용한다 (pull·merge 공용). */
function adoptState(next) {
  state = restoreState(next);
  pruneState(state, idx);
  ensureDeck(state, idx);
  lastSaved = bodyOf(state);
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch { /* 다음 저장 때 다시 */ }
  undoStack = [];
  revealed = false;
  if (!$modal.hidden && $modal.querySelector('[data-sync]')) showSettings();
  else go('#/');
}

/** 단어장 파일이 얼마나 새것인가 — 빌드 시각, 없으면 옛 파일끼리 구분 (책별 > 집중 1권 > 기출만) */
function gichulRank(obj) {
  return obj?.builtAt ?? (obj?.focus?.books ? 2 : obj?.focus ? 1 : obj ? 0.5 : 0);
}

/**
 * 기출·집중 단어장 파일 맞추기. 원격 gist가 바뀌었을 때만 받고, 더 새것을 쪽으로 맞춘다.
 * 진도 동기화보다 먼저 — 단어장이 다르면 진도 동기화가 멈추므로.
 */
async function syncGichul() {
  const { token } = syncCfg;
  const localText = localStorage.getItem(GICHUL_KEY);
  const local = loadGichul();
  let { gichulId, gichulVer } = syncCfg;
  if (!gichulId) gichulId = await findGichulGist(token);
  if (!gichulId) {
    if (!local) return;
    const g = await createGichulGist(token, localText);
    syncCfg = { ...syncCfg, gichulId: g.id, gichulVer: g.version };
    saveSyncCfg(syncCfg);
    return;
  }
  const ver = await gichulVersion(token, gichulId);
  let remoteRank = syncCfg.gichulRank ?? -1;
  if (ver !== gichulVer || syncCfg.gichulId !== gichulId) {
    const r = await pullGichul(token, gichulId);
    const remote = r ? JSON.parse(r.text) : null;
    remoteRank = gichulRank(remote);
    if (remote?.app === 'jlpt-hoedok-gichul' && remoteRank > gichulRank(local)) {
      localStorage.setItem(GICHUL_KEY, r.text);
      applyGichul(remote, { quiet: true });
      toast('다른 기기에서 단어장을 받았어요');
    }
    gichulVer = r?.version ?? ver;
  }
  if (local && gichulRank(local) > remoteRank) {
    gichulVer = await pushGichul(token, gichulId, localText);
    remoteRank = gichulRank(local);
  }
  syncCfg = { ...syncCfg, gichulId, gichulVer, gichulRank: remoteRank };
  saveSyncCfg(syncCfg);
}

let gichulChecked = false; // 앱을 열거나 다시 볼 때만 단어장을 확인한다 (답할 때마다 하지 않게)

async function syncNow({ manual = false, gichul = false } = {}) {
  if (!syncCfg || !idx) return;
  if (gichul || manual) gichulChecked = false;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  clearTimeout(syncTimer);
  syncFirstDirty = 0;
  try {
    if (!gichulChecked) {
      await syncGichul();
      gichulChecked = true;
    }
    const { token, gistId, base } = syncCfg;
    const remote = await pullRemote(token, gistId);
    if (remote && unknownDeckIds(remote, idx)) {
      syncStatus = '다른 기기의 단어장이 이 기기와 달라서 멈췄어요. 다른 기기에서 앱을 한 번 열어 단어장을 올린 뒤 「지금 동기화」를 눌러 주세요.';
      if (manual) toast(syncStatus, 4000);
      return;
    }
    const plan = syncPlan(state, remote, base);
    // base는 「원격에 실제로 올라간 버전의 updatedAt」이어야 한다. 올리는 동안 답을 더 누르면
    // state.updatedAt이 앞서 나가므로, 끝난 뒤의 state 값을 쓰면 다음 번에 자기 버전을 다른 기기 버전으로 오인한다.
    let synced = remote?.updatedAt ?? base;
    if (plan === 'pull') {
      adoptState(remote);
      synced = remote.updatedAt;
      toast('다른 기기 진도를 받았어요');
    } else if (plan === 'merge') {
      const merged = mergeStates(state, remote);
      merged.updatedAt = Date.now();
      await pushRemote(token, gistId, merged);
      adoptState(merged);
      synced = merged.updatedAt;
      toast('두 기기 진도를 합쳤어요');
    } else if (plan === 'push') {
      synced = state.updatedAt; // pushRemote는 부르는 순간 내용을 굳히므로 이 값이 올라간 버전이다
      await pushRemote(token, gistId, state);
    }
    syncCfg = { ...syncCfg, base: synced, at: Date.now() };
    saveSyncCfg(syncCfg);
    syncStatus = '';
    if (manual) toast(plan === 'none' ? '이미 최신이에요' : '동기화했어요');
  } catch (e) {
    syncStatus = e.status === 401 ? '토큰이 만료됐거나 틀렸어요. 끊고 다시 연결해 주세요.'
      : e.status === 404 ? '진도 gist를 찾지 못했어요. 끊고 다시 연결해 주세요.'
      : navigator.onLine === false ? '인터넷이 없어서 미뤘어요. 연결되면 다시 해요.'
      : `동기화 실패 (${e.message})`;
    if (manual) toast(syncStatus, 4000);
  } finally {
    syncing = false;
    if (syncAgain) {
      syncAgain = false;
      syncNow();
    }
  }
}

async function connectSync(token) {
  token = token.trim();
  if (!token) return toast('토큰을 붙여 넣어 주세요');
  toast('연결하는 중…', 5000);
  try {
    let gistId = await findGist(token);
    const created = !gistId;
    if (created) gistId = await createGist(token, state);
    syncCfg = { token, gistId, base: created ? state.updatedAt : null, at: created ? Date.now() : 0 };
    saveSyncCfg(syncCfg);
    if (!created) await syncNow({ manual: true });
    else toast('연결했어요. 다른 기기에서도 같은 토큰으로 연결하세요.', 3500);
    showSettings();
  } catch (e) {
    syncCfg = null;
    toast(e.status === 401 ? '토큰이 맞지 않아요' : e.status === 403 || e.status === 404 ? '토큰에 gist 권한이 없어요' : '연결하지 못했어요. 인터넷을 확인해 주세요.', 4000);
  }
}

function syncSection() {
  if (!syncCfg) {
    return `
    <h3>기기 간 동기화</h3>
    <p class="help">GitHub 토큰(gist 권한만)을 넣으면 비공개 gist에 진도를 올려 폰과 PC가 같은 진도를 써요. 두 기기에 같은 토큰을 넣으면 돼요.</p>
    <input type="password" id="sync-token" class="wide-input" placeholder="ghp_… 토큰" autocomplete="off" data-sync>
    <button class="btn wide" data-act="sync-connect">연결</button>`;
  }
  const when = syncCfg.at ? new Date(syncCfg.at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '아직 없음';
  return `
    <h3>기기 간 동기화</h3>
    <p class="help" data-sync>연결됨 · 마지막 동기화 ${esc(when)}${syncStatus ? `<br>⚠️ ${esc(syncStatus)}` : ''}<br>
    앱을 열 때 받고, 진도가 바뀌면 몇 초 뒤 올려요. 기출·한권 단어장도 같이 맞춰요(더 새 파일 쪽으로).</p>
    <div class="row-btns">
      <button class="btn" data-act="sync-now">지금 동기화</button>
      <button class="btn danger" data-act="sync-off">연결 끊기</button>
    </div>`;
}

// ── 공통 ────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (n) => n.toLocaleString('ko-KR');

function go(hash, then) {
  if (location.hash === hash || (hash === '#/' && !location.hash)) {
    closeModal();
    render();
    then?.();
  } else {
    afterNav = then ?? null;
    location.hash = hash;
  }
}

let toastTimer;
function toast(msg, ms = 1800) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), ms);
}

function dday() {
  const [y, m, d] = (state.settings.examDate || '2026-12-06').split('-').map(Number);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const n = Math.round((new Date(y, m - 1, d) - start) / 86400000);
  return n > 0 ? `D-${n}` : n === 0 ? 'D-DAY' : `D+${-n}`;
}

// 발음 — 미리 만든 mp3(app/audio, scripts/make_audio.py)를 <audio>로 튼다.
// iPhone은 무음 스위치가 켜져 있으면 음성 읽기(speechSynthesis)를 막지만, 음성 파일 재생은 막지 않는다.
// 파일이 없거나 못 틀면 음성 읽기로 대신한다.

/** make_audio.py audio_key()와 같은 FNV-1a 32비트 해시 */
function audioKey(text) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const speakText = (reading) => (reading ?? '').replace(/[～〜]/g, '').trim();

// 지금 단어와 다음 몇 단어의 소리를 미리 받아 둔다 — 누르는 순간 받기 시작하면 늦게 나온다.
// 받아 둔 것은 blob 주소로 틀어서, 서비스 워커 · Range 요청을 거치지 않고 바로 나온다.
const preloaded = new Map(); // 파일 이름 → blob 주소 (받는 중이면 null)
function preloadAudio(reading) {
  const text = speakText(reading);
  if (!text) return;
  const key = audioKey(text);
  if (preloaded.has(key)) return;
  preloaded.set(key, null);
  fetch(`./audio/${key}.mp3`)
    .then((r) => (r.ok ? r.blob() : null))
    .then((b) => (b ? preloaded.set(key, URL.createObjectURL(b)) : preloaded.delete(key)))
    .catch(() => preloaded.delete(key));
  for (const [k, u] of preloaded) {
    if (preloaded.size <= 24) break;
    if (u && player?.src === u) continue;
    if (u) URL.revokeObjectURL(u);
    preloaded.delete(k);
  }
}

let player = null;
function speak(reading) {
  const text = speakText(reading);
  if (!text) return;
  speechSynthesis?.cancel?.();
  player ??= new Audio();
  player.pause();
  const key = audioKey(text);
  player.src = preloaded.get(key) || `./audio/${key}.mp3`;
  // play()는 버튼을 누른 그 순간에 불러야 iPhone이 허락한다 — 기다리지 않고 바로 부른다
  player.play().catch((e) => {
    if (e?.name !== 'AbortError') speakTts(text); // 다음 단어로 넘어가며 끊긴 것은 대신 읽지 않는다
  });
}

function speakTts(text) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  u.rate = 0.9;
  const voice = speechSynthesis.getVoices().find((v) => v.lang?.startsWith('ja'));
  if (voice) u.voice = voice;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ── 회독 방식별 연결 (세트 · 약점 책 · 전체 리뷰) ─────────────

const MODES = {
  set: {
    active: () => !!T().set,
    title: () => `${focusBook(idx, routeKey())?.title ?? ''} 세트 ${T().set.no}`.trim(),
    current: () => T().set.pending[0] ?? null,
    upcoming: () => T().set.pending.slice(1, 4),
    progress() {
      const s = T().set;
      const remaining = s.pending.length + s.retry.length;
      return { done: s.ids.length - remaining, total: s.ids.length, label: `${s.pass > 1 ? `${s.pass}바퀴 · ` : ''}남은 ${remaining}/${s.ids.length}` };
    },
    tag: (id) => TAG_LABEL[T().set.tags[id]] ?? '',
    answer: (known) => answerSet(state, idx, known, { key: routeKey() }),
  },
  weak: {
    active: () => true,
    open: () => openWeak(state, idx),
    title: () => '약점 책',
    current: () => state.weak?.pending[0] ?? null,
    upcoming: () => state.weak?.pending.slice(1, 4) ?? [],
    progress() {
      const p = state.weak;
      const total = weakIds(state, idx).length;
      const remaining = p.pending.length + p.retry.length;
      return { done: total - remaining, total, label: `${p.round}회독째 · 남은 ${remaining}/${total}` };
    },
    tag: () => '',
    answer: (known) => answerWeak(state, idx, known),
  },
  review: {
    active: () => !!state.review,
    title: () => '전체 리뷰',
    current: () => reviewCurrent(state, idx),
    progress() {
      const r = state.review;
      return { done: r.pos, total: r.order.length, label: `${SCOPE_LABEL[r.scope]} · ${num(r.pos + 1)}/${num(r.order.length)}` };
    },
    tag: () => '',
    answer: (known) => answerReview(state, idx, known),
  },
};

function route() {
  const m = location.hash.match(/^#\/(set|weak|review)(?:-(\w+))?$/);
  return m && (m[1] === 'set' || !m[2]) ? m[1] : 'home';
}

/** 세트 화면의 책 key ('#/set-N3' → 'N3'). 전체 단어장 세트('#/set')는 null */
function routeKey() {
  return location.hash.match(/^#\/set-(\w+)$/)?.[1] ?? null;
}

/** 지금 화면의 세트 트랙 */
const T = () => trackOf(state, routeKey());
const setHash = (key) => (key ? `#/set-${key}` : '#/set');

function render() {
  const mode = route();
  if (mode !== 'home' && MODES[mode].active()) renderStudy(mode);
  else renderHome();
}

// ── 목록 화면 ────────────────────────────────────────────

function renderHome() {
  document.title = 'JLPT 회독';
  if (location.hash && location.hash !== '#/') history.replaceState(null, '', '#/');
  const st = stats(state, idx);
  const day = state.daily[today()] ?? { k: 0, s: 0, sets: 0 };
  const r = state.review;
  const weakCount = weakIds(state, idx).length;
  const focus = focusOn(state, idx);
  const sub = focus
    ? `${esc(idx.focus.title)} ${idx.focus.books.map((b) => `${esc(b.label ?? b.key)} ${num(b.ids.length)}`).join(' · ')}만 보는 중`
    : `N5~N2 ${num(st.total - idx.extra)}단어${idx.extra ? ` + 기출 ${num(idx.extra)}` : ''}`;
  const sections = (focus
    ? idx.focus.books.map((b) => `<h2>${esc(b.title)}</h2>${setSection(b.key)}`).join('')
    : setSection(null))
    + (idx.grammar ? `<h2>${esc(idx.grammar.title)}</h2>${setSection(idx.grammar.key)}` : '');

  $app.innerHTML = `
    <header class="home-head">
      <div>
        <h1>JLPT 회독</h1>
        <p class="sub">${sub}</p>
      </div>
      <span class="dday">${dday()}</span>
      <button class="icon" data-act="settings" aria-label="설정">⚙︎</button>
    </header>
    <p class="today">오늘 <b>${day.sets}</b>세트 · <b>${num(day.k + day.s)}</b>장 · 처음 본 단어 <b>${num(st.seen)}</b>/${num(st.total)} · 약점 <b>${st.weak}</b></p>

    ${sections}

    <h2>복습</h2>
    <div class="tiles">
      <button class="tile" data-act="go-review">
        <span class="tile-title">전체 리뷰</span>
        <span class="tile-sub">${r ? `${SCOPE_LABEL[r.scope]} ${num(r.pos)}/${num(r.order.length)} · 이어하기` : '범위를 골라 한 바퀴'}</span>
        ${r ? `<span class="bar"><i style="width:${Math.round((r.pos / r.order.length) * 100)}%"></i></span>` : ''}
      </button>
      <button class="tile weak" data-act="go-weak">
        <span class="tile-title">약점 책</span>
        <span class="tile-sub">${weakCount ? `${weakCount}단어${state.weak ? ` · ${state.weak.round}회독째` : ''}` : '아직 없음'}</span>
      </button>
    </div>
    <p class="credit">단어 tanos.co.uk (Jonathan Waller, CC BY) · 한국어 뜻 Claude 작성</p>`;
}

/** 세트 시작 버튼 + 진도 한 줄. key가 없으면 전체 단어장, 있으면 그 책 */
function setSection(key) {
  const t = trackOf(state, key);
  const set = t.set;
  const comp = set ? set.comp : (({ carry, fresh, confuse }) => ({ carry: carry.length, fresh: fresh.length, confuse: confuse.length }))(planNextSet(state, idx, key));
  const setTotal = set ? set.ids.length : comp.carry + comp.fresh + comp.confuse;
  const remaining = set ? set.pending.length + set.retry.length : setTotal;
  const chips = [['넘어온', comp.carry], ['새', comp.fresh], ['헷갈림', comp.confuse]]
    .filter(([, n]) => n).map(([k, n]) => `<span class="chip">${k} ${n}</span>`).join('');
  const left = t.deck.order.length - t.deck.next;
  const fin = finishDate(state, idx, new Date(), key);
  let pace = fin
    ? `하루 ${SETS_PER_DAY}세트면 <b>${fin.date.getMonth() + 1}월 ${fin.date.getDate()}일</b>에 새 단어를 다 봐요 · 남은 새 단어 ${num(left)}`
      + (fin.assumed ? ` · 세트마다 ${focusBook(idx, key)?.size?.assumedMiss ?? ASSUMED_MISS}개씩 넘어간다고 가정` : ` · 세트당 새 단어 약 ${fin.perSet}개`)
    : '새 단어를 모두 봤어요. 이제 세트는 넘어온·헷갈림 단어로 채워져요.';
  const book = focusBook(idx, key);
  if (book && book === idx.grammar) pace = pace.replaceAll('새 단어', '새 문법').replaceAll('단어로', '문법으로');
  if (book) {
    const nextDay = book.day.get(t.deck.order[t.deck.next]);
    pace += `<br>${num(t.deck.next)}/${num(book.ids.length)}${nextDay ? ` · 다음 세트는 ${esc(dayLabel(nextDay))}부터` : ''}`;
  } else if (idx.tags.size) {
    const gichulLeft = t.deck.order.slice(t.deck.next).filter((id) => idx.tags.has(id)).length;
    if (gichulLeft) pace += `<br>기출 단어 <b>${num(gichulLeft)}</b>개가 먼저 나와요`;
  }
  return `
    <button class="hero" data-act="go-set" data-key="${esc(key ?? '')}">
      <span class="hero-title">${set ? `세트 ${set.no} 이어하기` : `세트 ${t.setsDone + 1} 시작`}</span>
      <span class="hero-count">${set ? `남은 ${remaining}/${setTotal}` : `${setTotal}장`}</span>
      <span class="chips">${chips}</span>
      ${set ? `<span class="bar"><i style="width:${Math.round(((setTotal - remaining) / setTotal) * 100)}%"></i></span>` : ''}
    </button>
    <p class="pace">${pace}</p>`;
}

// ── 카드 화면 ────────────────────────────────────────────

function wordClass(word) {
  const n = [...word].length;
  return n <= 3 ? 'xl' : n <= 6 ? 'lg' : n <= 9 ? 'md' : 'sm';
}

// 문법 빈칸 문제 — 섹션 문법 전체에서 보기를 뽑는다. 보기 4개는 그대로, 순서는 카드가 나올 때마다 새로 섞는다
// (답하면 doAnswer가 캐시를 지워서 다음에 나올 때 다시 섞인다).
const quizCache = new Map();
function quizOf(w) {
  if (!w.form || !idx.grammar) return null;
  if (!quizCache.has(w.id)) {
    const items = idx.grammar.ids.map((id) => idx.byId.get(id)).filter(Boolean);
    const q = grammarQuiz(w, items);
    if (q) {
      const order = q.choices.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      q.choices = order.map((i) => q.choices[i]);
      q.labels = order.map((i) => q.labels[i]);
    }
    quizCache.set(w.id, q);
  }
  return quizCache.get(w.id);
}

/** 「漢字{よみ}」 → 한자 위에 작은 읽기 */
function rubyHtml(s) {
  return rubySegments(s).map((g) => (g.rt ? `<ruby>${esc(g.base)}<rt>${esc(g.rt)}</rt></ruby>` : esc(g.base))).join('');
}

function quizHtml(w, q, show) {
  const pick = gqPick?.id === w.id ? gqPick.i : null;
  const ans = q.choices.indexOf(q.answer);
  const sentence = q.parts
    .map((p) => (!p.blank ? rubyHtml(p.t)
      : show ? `<span class="gq-fill">${rubyHtml(p.t)}</span>` : '<span class="gq-blank">（　　　）</span>'))
    .join('');
  const buttons = q.choices.map((id, i) => {
    const cls = !show ? '' : i === ans ? ' right' : i === pick ? ' wrong' : ' dim';
    return `<button class="gq-choice${cls}" data-act="gq-pick" data-i="${i}" ${show ? 'disabled' : ''}>
      <span class="gq-no">${i + 1}</span><span lang="ja">${esc(q.labels[i])}</span></button>`;
  }).join('');
  const verdict = pick == null ? '' : pick === ans ? '<p class="gq-verdict ok">정답</p>' : `<p class="gq-verdict no">오답 — 정답은 ${ans + 1}번</p>`;
  const notes = q.choices.map((id, i) => {
    const o = idx.byId.get(id);
    return `<li class="${i === ans ? 'right' : ''}"><b>${i + 1}번</b> <span lang="ja">「${esc(q.labels[i])}」</span> ${esc(o?.meaning ?? '')}</li>`;
  }).join('');
  const back = show
    ? `<div class="back gq-back">
        ${verdict}
        ${q.ko ? `<p class="gq-ko"><span class="gq-tag">해석</span>${esc(q.ko)}</p>` : ''}
        <div class="gq-notes"><span class="gq-tag">해설</span><ul>${notes}</ul></div>
        <p class="gq-head" lang="ja">${esc(w.word)}</p>
        <p class="g-form">접속 · ${esc(w.form)}</p>
        ${w.example ? `<p class="g-ex" lang="ja">${esc(w.example)}</p>` : ''}
        ${w.memo ? `<p class="g-memo">${esc(w.memo)}</p>` : ''}
      </div>`
    : '<p class="hint">빈칸에 들어갈 것을 고르세요 · 1~4</p>';
  return `
    <div class="card gq${show ? ' revealed' : ''}">
      <p class="gq-q">次の文の（　）に入れるのに最もよいものは？</p>
      <p class="gq-sentence" lang="ja">${sentence}</p>
      <div class="gq-choices">${buttons}</div>
      ${back}
      ${show ? '<button class="speak" data-act="speak" aria-label="발음 듣기">🔊</button>' : ''}
    </div>`;
}

function pickQuiz(i) {
  const cur = currentEntry();
  const q = cur && quizOf(cur.w);
  if (!q || revealed || state.settings.glasses || i >= q.choices.length) return;
  gqPick = { id: cur.w.id, i };
  revealed = true;
  render();
  if (state.settings.autoSpeak) speak(cur.w.reading);
}

function cardHtml(w, show, tag) {
  const q = quizOf(w);
  if (q) return quizHtml(w, q, show);
  const noteJa = w.note && !HANGUL.test(w.note) ? `<p class="note" lang="ja">${esc(w.note)}</p>` : '';
  const level = idx.levelOf.get(w.id);
  const meta = [w.pos, level === '기출' || level === '한권' || level === '문법' ? '' : level, daysOf(w.id),
    w.note && HANGUL.test(w.note) ? w.note : '', tag]
    .filter(Boolean).map(esc).join(' · ');
  const tags = idx.tags.get(w.id);
  const gichul = tags ? `<p class="gichul">기출 ${esc(tags.map(([lv, sec]) => `${lv} ${sec}`).join(' · '))}</p>` : '';
  const pair = (idx.pairs.get(w.id) ?? []).map((id) => idx.byId.get(id)?.word).filter(Boolean);
  const back = show
    ? `<div class="back">
        ${w.reading !== w.word && !w.form ? `<p class="reading" lang="ja">${esc(w.reading)}</p>` : ''}
        <p class="meaning">${esc(meaningOf(w))}</p>
        ${pair.length ? `<p class="pair">≒ <span lang="ja">${esc(pair.join('・'))}</span></p>` : ''}
        <p class="pos">${meta}</p>
        ${w.form ? `<p class="g-form">접속 · ${esc(w.form)}</p>` : ''}
        ${w.example ? `<p class="g-ex" lang="ja">${esc(w.example)}</p>` : ''}
        ${w.memo ? `<p class="g-memo">${esc(w.memo)}</p>` : ''}
        ${w.form ? '' : hanjaLine(w)}
        ${gichul}
      </div>`
    : '<p class="hint">탭하면 읽기·뜻</p>';
  return `
    <div class="card${show ? ' revealed' : ''}" data-act="flip" role="button" tabindex="0" aria-label="카드 뒤집기">
      ${w.form && KANJI.test(w.word) ? `<p class="g-reading" lang="ja">${esc(w.reading)}</p>` : ''}
      <p class="word ${wordClass(w.word)}" lang="ja">${esc(w.word)}</p>
      ${noteJa}
      ${back}
      <button class="speak" data-act="speak" aria-label="발음 듣기">🔊</button>
    </div>`;
}

// 한자 음훈 (hanja.json — scripts/make_hanja.py로 만든다). 못 받아도 카드는 그대로 보인다.
let hanja = {};
fetch('./hanja.json')
  .then((r) => (r.ok ? r.json() : {}))
  .then((j) => {
    hanja = j;
    if (idx && (revealed || state?.settings?.glasses)) render();
  })
  .catch(() => {});

// ── 이 단어에서 각 한자가 어떻게 읽혔나 ──
// 단어 읽기(가나)를 한자마다 나눈다. 한자 사전의 음독 · 훈독 어간에 연탁(か→が)과 촉음(かく→かっ)을 더해 맞춰 보고,
// 끝까지 맞으면 그 나눔을 쓴다. 今日(きょう)처럼 한자별로 나눌 수 없는 읽기는 읽기를 보여 주지 않는다.
const toHira = (t) => t.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const toKata = (t) => t.replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
const isKanji = (c) => /[一-鿿々]/.test(c);
const VOICED = { か: 'が', き: 'ぎ', く: 'ぐ', け: 'げ', こ: 'ご', さ: 'ざ', し: 'じ', す: 'ず', せ: 'ぜ', そ: 'ぞ', た: 'だ', ち: 'ぢ', つ: 'づ', て: 'で', と: 'ど', は: 'ば', ひ: 'び', ふ: 'ぶ', へ: 'べ', ほ: 'ぼ' };
const I_ROW = { う: 'い', く: 'き', ぐ: 'ぎ', す: 'し', つ: 'ち', ぬ: 'に', ぶ: 'び', む: 'み', る: 'り' };
const HALF = { は: 'ぱ', ひ: 'ぴ', ふ: 'ぷ', へ: 'ぺ', ほ: 'ぽ' };

function yomiCandidates(c) {
  const e = hanja[c];
  if (!e) return [];
  const out = [];
  const add = (r, type) => {
    if (!r) return;
    const forms = [r];
    if (VOICED[r[0]]) forms.push(VOICED[r[0]] + r.slice(1));
    if (r[0] === 'ち' || r[0] === 'つ') forms.push((r[0] === 'ち' ? 'じ' : 'ず') + r.slice(1)); // 年中 ねんじゅう
    if (HALF[r[0]]) forms.push(HALF[r[0]] + r.slice(1));
    for (const f of [...forms]) if (f.length > 1 && 'つくちきり'.includes(f.at(-1))) forms.push(f.slice(0, -1) + 'っ');
    for (const f of forms) out.push({ r: f, type });
  };
  for (const r of e.on ?? []) add(toHira(r), 'on');
  for (const k of e.kun ?? []) {
    const [stem, oku = ''] = k.split('.');
    add(stem, 'kun');
    // 送り仮名를 생략해 쓰는 낱말(入口 いりぐち · 受付 うけつけ · 答 こたえ)을 위해 連用形도 넣는다
    if (oku) {
      const body = stem + oku.slice(0, -1);
      if (oku.length > 1 || oku === 'る') add(body, 'kun');
      if (I_ROW[oku.at(-1)]) add(body + I_ROW[oku.at(-1)], 'kun');
    }
  }
  return out.sort((a, b) => b.r.length - a.r.length); // 긴 것부터 — 「うまれ」를 「う」보다 먼저
}

function splitReading(word, reading) {
  const w = [...word];
  const r = toHira(reading.replace(/[～〜\s]/g, ''));
  const memo = new Map();
  const go = (i, j) => {
    if (i === w.length) return j === r.length ? [] : null;
    const key = i * 1000 + j;
    if (memo.has(key)) return memo.get(key);
    let res = null;
    const c = w[i];
    if (!isKanji(c)) {
      if (toHira(c) === r[j]) res = go(i + 1, j + 1);
      else if ('～〜・ '.includes(c)) res = go(i + 1, j);
    } else {
      const base = c === '々' && i > 0 ? w[i - 1] : c;
      for (const cand of yomiCandidates(base)) {
        if (!r.startsWith(cand.r, j)) continue;
        const rest = go(i + 1, j + cand.r.length);
        if (rest) { res = [{ c, ...cand }, ...rest]; break; }
      }
    }
    memo.set(key, res);
    return res;
  };
  return go(0, 0);
}

function hanjaLine(w) {
  const parts = splitReading(w.word, w.reading ?? '') ?? [];
  const read = new Map();
  for (const p of parts) if (p.c !== '々' && !read.has(p.c)) read.set(p.c, p);
  const items = [...new Set(w.word)].filter((c) => hanja[c]).map((c) => {
    const { h, o } = hanja[c];
    const p = read.get(c);
    const yomi = p
      ? ` <span class="yomi" lang="ja">${esc(p.type === 'on' ? toKata(p.r) : p.r)}</span><span class="ytype">${p.type === 'on' ? '음' : '훈'}</span>`
      : '';
    return `<li><span class="kj" lang="ja">${esc(c)}</span>${o ? `<span class="old">${esc(o)}</span>` : ''} ${esc(h.join(' · '))}${yomi}</li>`;
  });
  return items.length ? `<ul class="hanja">${items.join('')}</ul>` : '';
}

function renderStudy(mode) {
  const M = MODES[mode];
  M.open?.();
  save();
  const title = M.title();
  document.title = `${title} — JLPT 회독`;
  const id = M.current();
  for (const n of [id, ...(M.upcoming?.() ?? [])]) if (n) preloadAudio(idx.byId.get(n)?.reading);
  const back = '<button class="icon" data-act="home" aria-label="목록으로">‹</button>';

  if (!id) {
    $app.innerHTML = `
      <header class="topbar">${back}<div class="bar-title"><strong>${esc(title)}</strong></div></header>
      <section class="empty">
        <p>아직 약점 단어가 없어요.</p>
        <p class="help">세트·리뷰에서 <b>처음 봤을 때 「공부하겠음」</b>을 누른 횟수가 ${WEAK_ENTER}번 쌓인 단어가 여기로 와요.
        처음 봤을 때 「알고있음」을 ${WEAK_LEAVE}번 연속 누르면 빠져나가요.</p>
      </section>`;
    return;
  }

  const w = idx.byId.get(id);
  const prog = M.progress();
  const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
  const show = revealed || state.settings.glasses;
  const { glasses, autoSpeak } = state.settings;
  const canUndo = undoStack.at(-1)?.hash === location.hash;
  $app.innerHTML = `
    <div class="study">
      <header class="topbar">
        ${back}
        <div class="bar-title"><strong>${esc(title)}</strong><span>${esc(prog.label)}</span></div>
        <button class="icon toggle" data-act="glasses" aria-pressed="${glasses}" aria-label="안경: 뜻 항상 보기">👓</button>
        <button class="icon" data-act="mode-menu" aria-label="메뉴">⋯</button>
      </header>
      <div class="progress"><i style="width:${pct}%"></i></div>
      <section class="stage">${cardHtml(w, show, M.tag(id))}</section>
      <footer class="actions">
        <button class="btn study-btn" data-act="study">공부하겠음</button>
        <button class="btn know-btn" data-act="know">알고있음</button>
      </footer>
      <p class="kbd-help">Space 뜻 · Shift 발음 · → 알고있음 · ← 공부하겠음 · Z 되돌리기</p>
      <div class="subactions">
        <button class="link" data-act="undo" ${canUndo ? '' : 'disabled'}>↶ 되돌리기</button>
        <button class="link toggle" data-act="autospeak" aria-pressed="${autoSpeak}">🔊 자동 발음 ${autoSpeak ? '켜짐' : '꺼짐'}</button>
      </div>
    </div>`;
}

function currentEntry() {
  const mode = route();
  if (mode === 'home' || !MODES[mode].active()) return null;
  const id = MODES[mode].current();
  return id ? { mode, w: idx.byId.get(id) } : null;
}

function flip() {
  const cur = currentEntry();
  if (!cur || state.settings.glasses) return;
  revealed = !revealed;
  render();
  if (revealed && state.settings.autoSpeak) speak(cur.w.reading);
}

function doAnswer(known) {
  const cur = currentEntry();
  if (!cur || !$modal.hidden) return;
  const snap = JSON.stringify(state);
  const res = MODES[cur.mode].answer(known);
  if (!res) return;
  undoStack.push({ hash: location.hash, snap });
  if (undoStack.length > 20) undoStack.shift();
  save();
  for (const e of res.events) {
    const word = idx.byId.get(e.id).word;
    toast(e.type === 'weak-in' ? `약점 책에 추가: ${word}` : `약점 책 졸업 🎓 ${word}`);
  }
  revealed = false;
  gqPick = null;
  quizCache.delete(cur.w.id); // 이 문법이 다시 나오면 보기 순서를 새로 섞는다
  if (!res.complete) {
    render();
    if (state.settings.autoSpeak && state.settings.glasses) speak(currentEntry()?.w.reading);
  } else if (cur.mode === 'set') {
    go('#/', () => showSetComplete(res.complete));
  } else if (cur.mode === 'review') {
    go('#/', () => showReviewComplete(res.complete));
  } else {
    render();
    showWeakComplete(res.complete);
  }
}

function undo() {
  const last = undoStack.pop();
  if (!last) return;
  state = restoreState(JSON.parse(last.snap));
  save();
  revealed = false;
  go(last.hash);
  toast('되돌렸어요');
}

function toggleSetting(key) {
  state.settings[key] = !state.settings[key];
  save();
  render();
  toast(`${{ glasses: '안경', autoSpeak: '자동 발음' }[key]} ${state.settings[key] ? '켜짐' : '꺼짐'}`);
}

function beginSet(key = null) {
  if (!trackOf(state, key).set) {
    startSet(state, idx, undefined, key);
    save();
  }
  go(setHash(key));
}

// ── 모달 ────────────────────────────────────────────────

function openModal(html) {
  $modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  $modal.hidden = false;
}

function closeModal() {
  $modal.hidden = true;
  $modal.innerHTML = '';
}

let pendingConfirm = null;
function confirmBox(message, okLabel, onOk) {
  pendingConfirm = onOk;
  openModal(`
    <p class="confirm-msg">${message}</p>
    <div class="row-btns">
      <button class="btn" data-act="close">취소</button>
      <button class="btn danger" data-act="confirm-ok">${esc(okLabel)}</button>
    </div>`);
}

const undoLink = () => (undoStack.length ? '<button class="link center" data-act="undo">↶ 마지막 답 되돌리기</button>' : '');

function showSetComplete(c) {
  const seen = c.firstKnown + c.firstStudy;
  const list = c.missed.map((id) => idx.byId.get(id)).filter(Boolean).map((w) => `
    <li><span class="wl-word" lang="ja">${esc(w.word)}</span><span class="wl-reading" lang="ja">${esc(w.reading !== w.word ? w.reading : '')}</span><span class="wl-meaning">${esc(meaningOf(w))}</span></li>`).join('');
  openModal(`
    <p class="big">🎉</p>
    <h2 class="center">세트 ${c.no} 완료</h2>
    <p class="center">처음 봤을 때 바로 안 단어 <b>${c.firstKnown}</b> / ${seen}</p>
    ${c.missed.length
      ? `<details class="missed"><summary>다음 세트로 넘어가는 단어 <b>${c.missed.length}</b>개</summary><ul class="wordlist">${list}</ul></details>`
      : '<p class="center">다음 세트로 넘어가는 단어가 없어요 👏</p>'}
    <div class="row-btns">
      <button class="btn" data-act="close">목록으로</button>
      <button class="btn know-btn" data-act="go-set">세트 ${c.no + 1} 시작</button>
    </div>
    ${undoLink()}`);
}

function showWeakComplete(c) {
  openModal(`
    <p class="big">🎉</p>
    <h2 class="center">약점 책 ${c.round}회독 완료</h2>
    <p class="center">처음 봤을 때 바로 안 단어 <b>${c.firstKnown}</b> / ${c.firstKnown + c.firstStudy}</p>
    <div class="row-btns">
      <button class="btn" data-act="home">목록으로</button>
      <button class="btn know-btn" data-act="close">${c.round + 1}회독 시작</button>
    </div>`);
}

function showReviewComplete(c) {
  openModal(`
    <p class="big">🎉</p>
    <h2 class="center">전체 리뷰 완료 — ${esc(SCOPE_LABEL[c.scope])}</h2>
    <p class="center">알고있음 <b>${num(c.known)}</b> · 공부하겠음 <b>${num(c.study)}</b></p>
    <p class="help center">공부하겠음을 누른 단어는 다음 세트들의 헷갈림 단어로 먼저 나와요.</p>
    <button class="btn wide" data-act="close">확인</button>
    ${undoLink()}`);
}

function showReviewScopes() {
  const rows = REVIEW_SCOPES.map(([key, label]) => {
    const n = reviewIds(state, idx, key).length;
    return `<button class="scope" data-act="review-start" data-scope="${key}" ${n ? '' : 'disabled'}>
      <span>${label}</span><span class="scope-n">${num(n)}단어</span></button>`;
  }).join('');
  openModal(`
    <h2>전체 리뷰</h2>
    <p class="help">고른 범위를 섞어서 한 바퀴만 봐요. 어디까지 봤는지 저장돼서 이어 볼 수 있어요.
    여기서 모른 단어는 다음 세트들의 헷갈림 단어로 먼저 나와요.</p>
    <div class="scopes">${rows}</div>
    <button class="btn wide" data-act="close">닫기</button>`);
}

function showModeMenu() {
  const mode = route();
  if (mode === 'set') {
    const c = T().set.comp;
    openModal(`
      <h2>${esc(MODES.set.title())}</h2>
      <p>넘어온 단어 <b>${c.carry}</b> · 새 단어 <b>${c.fresh}</b> · 헷갈림 <b>${c.confuse}</b></p>
      <p class="help">세트를 끝까지 하면 처음 봤을 때 모른 단어가 전부 다음 세트로 넘어가요.
      나갔다 와도 이어서 할 수 있어요.</p>
      <button class="btn wide" data-act="close">닫기</button>`);
  } else if (mode === 'review') {
    openModal(`
      <h2>전체 리뷰 — ${esc(SCOPE_LABEL[state.review.scope])}</h2>
      <p class="help">그만두면 지금까지 답한 기록은 남고, 다음에 범위를 새로 골라 시작해요.</p>
      <div class="row-btns">
        <button class="btn" data-act="close">닫기</button>
        <button class="btn danger" data-act="review-stop">리뷰 그만두기</button>
      </div>`);
  } else {
    openModal(`
      <h2>약점 책</h2>
      <p class="help">이번 회독 진도를 지우고 1회독부터 다시 시작해요. 약점 단어 목록은 그대로예요.</p>
      <div class="row-btns">
        <button class="btn" data-act="close">닫기</button>
        <button class="btn danger" data-act="weak-reset">처음부터 다시</button>
      </div>`);
  }
}

function showSettings() {
  const s = state.settings;
  const check = (key, label) => `
    <label class="row"><span>${label}</span><input type="checkbox" data-set="${key}" ${s[key] ? 'checked' : ''}></label>`;
  openModal(`
    <h2>설정</h2>
    ${check('glasses', '안경 — 뜻 항상 보기')}
    ${check('autoSpeak', '자동 발음 (뜻이 보일 때)')}
    <label class="row"><span>시험일</span><input type="date" data-set="examDate" value="${esc(s.examDate)}"></label>
    <h3>기출 단어장 (개인용)</h3>
    <p class="help">${idx.tags.size
      ? `불러옴 — 기출 ${num(idx.tags.size)}개 (단어장에 없던 ${num(idx.extra)}개 추가). 새 단어 순서 맨 앞에 와요.`
      : 'PC에서 만든 기출 파일(gichul.json)을 불러오면 기출 단어가 먼저 나와요.'}
    동기화를 연결해 두면 다른 기기에도 자동으로 넘어가요(비공개 gist). 공개 저장소에는 올라가지 않아요.</p>
    ${idx.focus ? `${check('focusOnly', `${esc(idx.focus.title)} 단어만 보기 (${idx.focus.books.map((b) => `${esc(b.label ?? b.key)} ${num(b.ids.length)}`).join(' · ')})`)}
    <p class="help">켜 두면 목록에 책마다 세트가 따로 생기고, DAY 순서로 새 단어가 나와요. 넘어온 단어·헷갈림은 그 책 단어로만, 약점 책은 두 책 단어로만 나와요.
    끄면 전체 단어장 세트로 돌아가고, 각자 어디까지 봤는지는 따로 저장돼요.</p>` : ''}
    <div class="row-btns">
      <label class="btn">${idx.tags.size ? '다시 불러오기' : '파일 불러오기'}<input type="file" accept="application/json,.json" data-act="import-gichul" hidden></label>
      ${idx.tags.size ? '<button class="btn danger" data-act="remove-gichul">기출 지우기</button>' : ''}
    </div>
    ${syncSection()}
    <h3>백업</h3>
    <p class="help">진도는 이 기기의 브라우저에 저장돼요. 가끔 내보내 두세요.</p>
    <div class="row-btns">
      <button class="btn" data-act="export">내보내기</button>
      <label class="btn">불러오기<input type="file" accept="application/json,.json" data-act="import" hidden></label>
    </div>
    <h3>키보드</h3>
    <p class="help">Space 뜻 보기 · Shift(또는 S · ↑) 발음 · → 알고있음 · ← 공부하겠음 · Z 되돌리기 · Esc 목록</p>
    <h3>초기화</h3>
    <button class="btn danger wide" data-act="reset-all">모든 진도 지우기</button>
    <button class="btn wide" data-act="close">닫기</button>`);
}

function exportBackup() {
  const body = JSON.stringify({ app: 'jlpt-hoedok', exportedAt: new Date().toISOString(), state });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([body], { type: 'application/json' }));
  a.download = `hoedok-backup-${today().replaceAll('-', '')}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function loadGichul() {
  try {
    const obj = JSON.parse(localStorage.getItem(GICHUL_KEY) || 'null');
    return obj?.app === 'jlpt-hoedok-gichul' ? obj : null;
  } catch {
    return null;
  }
}

/** 기출 파일을 넣거나(obj) 빼고(null) 색인·덱을 다시 맞춘다. */
function applyGichul(obj, { quiet = false } = {}) {
  idx = buildIndex(wordsData, obj, grammarData);
  quizCache.clear();
  pruneState(state, idx);
  ensureDeck(state, idx);
  undoStack = [];
  save();
  if (quiet) return render(); // 동기화로 받았을 때 — 보던 화면 그대로
  closeModal();
  go('#/');
}

async function importGichul(file) {
  try {
    const text = await file.text();
    const obj = JSON.parse(text);
    if (obj?.app !== 'jlpt-hoedok-gichul') throw new Error('형식');
    localStorage.setItem(GICHUL_KEY, text);
    applyGichul(obj);
    syncNow({ gichul: true }); // 다른 기기로도 올린다 (더 새 파일일 때만)
    toast(`기출 ${num(idx.tags.size)}개${idx.focus ? ` + ${idx.focus.title} ${idx.focus.books.map((b) => `${b.label ?? b.key} ${num(b.ids.length)}`).join(' · ')}` : ''}를 불러왔어요`);
  } catch {
    toast('기출 파일이 아니거나 저장하지 못했어요');
  }
}

async function importBackup(file) {
  try {
    const obj = JSON.parse(await file.text());
    if (obj?.app !== 'jlpt-hoedok' || !obj.state) throw new Error('형식');
    confirmBox('지금 진도를 백업 파일 내용으로 바꿀까요?', '바꾸기', () => {
      state = restoreState(obj.state);
      ensureDeck(state, idx);
      save();
      undoStack = [];
      go('#/');
      toast('백업을 불러왔어요');
    });
  } catch {
    toast('백업 파일이 아니에요');
  }
}

// ── 입력 ────────────────────────────────────────────────

function handleAct(act, el) {
  switch (act) {
    case 'home': go('#/'); break;
    case 'close': closeModal(); break;
    case 'settings': showSettings(); break;
    case 'go-set': closeModal(); beginSet(el.dataset.key || null); break;
    case 'go-weak': go('#/weak'); break;
    case 'go-review':
      if (state.review) go('#/review');
      else showReviewScopes();
      break;
    case 'review-start':
      startReview(state, idx, el.dataset.scope);
      save();
      closeModal();
      go('#/review');
      break;
    case 'review-stop':
      state.review = null;
      save();
      go('#/');
      break;
    case 'weak-reset':
      state.weak = null;
      save();
      closeModal();
      render();
      break;
    case 'flip': flip(); break;
    case 'gq-pick': pickQuiz(Number(el.dataset.i)); break;
    case 'speak': speak(currentEntry()?.w.reading); break;
    case 'know': doAnswer(true); break;
    case 'study': doAnswer(false); break;
    case 'undo': closeModal(); undo(); break;
    case 'glasses': toggleSetting('glasses'); break;
    case 'autospeak': toggleSetting('autoSpeak'); break;
    case 'mode-menu': showModeMenu(); break;
    case 'export': exportBackup(); break;
    case 'sync-connect': connectSync(document.getElementById('sync-token')?.value ?? ''); break;
    case 'sync-now': syncNow({ manual: true }).then(() => { if (!$modal.hidden) showSettings(); }); break;
    case 'sync-off':
      confirmBox('이 기기의 동기화 연결을 끊을까요? 진도와 gist는 그대로 남아요.', '끊기', () => {
        syncCfg = null;
        saveSyncCfg(null);
        syncStatus = '';
        toast('연결을 끊었어요');
      });
      break;
    case 'confirm-ok': {
      const fn = pendingConfirm;
      pendingConfirm = null;
      closeModal();
      fn?.();
      break;
    }
    case 'remove-gichul':
      confirmBox('기출 단어장을 이 기기에서 지울까요? 기출에만 있던 단어는 세트에서 빠지고, 진도 기록은 남아요.', '지우기', () => {
        localStorage.removeItem(GICHUL_KEY);
        applyGichul(null);
        toast('기출 단어장을 지웠어요');
      });
      break;
    case 'reset-all':
      confirmBox('세트·리뷰·약점 책 기록을 모두 지울까요? 되돌릴 수 없어요.', '모두 지우기', () => {
        const settings = state.settings;
        state = newState();
        state.settings = settings;
        ensureDeck(state, idx);
        undoStack = [];
        save();
        go('#/');
        toast('모든 진도를 지웠어요');
      });
      break;
  }
}

let suppressClick = false;

$app.addEventListener('click', (e) => {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  const el = e.target.closest('[data-act]');
  if (el) handleAct(el.dataset.act, el);
});

$modal.addEventListener('click', (e) => {
  if (e.target === $modal) return closeModal();
  const el = e.target.closest('[data-act]');
  if (el && !el.dataset.act.startsWith('import')) handleAct(el.dataset.act, el);
});

$modal.addEventListener('change', (e) => {
  const key = e.target.dataset.set;
  if (key) {
    state.settings[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    save();
    if (route() === 'home') renderHome();
  } else if (e.target.dataset.act === 'import' && e.target.files[0]) {
    importBackup(e.target.files[0]);
  } else if (e.target.dataset.act === 'import-gichul' && e.target.files[0]) {
    importGichul(e.target.files[0]);
  }
});

document.addEventListener('keydown', (e) => {
  if (!$modal.hidden) {
    if (e.key === 'Escape') closeModal();
    return;
  }
  if (!currentEntry() || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.repeat && e.code !== 'ArrowRight' && e.code !== 'ArrowLeft') return e.preventDefault();
  // e.key가 아니라 e.code로 본다 — 한글 입력 상태에서는 S가 'ㄴ', Z가 'ㅋ'로 들어와 안 먹었다
  const c = e.code;
  const digit = /^(Digit|Numpad)([1-4])$/.exec(c);
  if (digit) pickQuiz(Number(digit[2]) - 1);
  else if (c === 'Space' || c === 'Enter' || c === 'NumpadEnter' || c === 'ArrowDown') flip();
  else if (c === 'ArrowRight') doAnswer(true);
  else if (c === 'ArrowLeft') doAnswer(false);
  else if (c === 'KeyZ' || c === 'Backspace') undo();
  else if (c === 'KeyS' || c === 'ArrowUp' || c === 'ShiftLeft' || c === 'ShiftRight') speak(currentEntry()?.w.reading);
  else if (c === 'Escape') go('#/');
  else return;
  e.preventDefault();
  document.activeElement?.blur?.(); // 마우스로 누른 버튼에 초점이 남아 Space가 그 버튼을 또 누르지 않게
});

// iPhone 두 번 눌러 확대 막기 — CSS touch-action만으로는 안 막혔다.
// 0.35초 안에 두 번째로 누르면 확대 동작을 막고, 그 누름은 클릭으로 대신 전한다.
let lastTouchEnd = 0;
let tapStart = null;
document.addEventListener('touchstart', (e) => {
  tapStart = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
}, { passive: true });
document.addEventListener('touchend', (e) => {
  const now = Date.now();
  const quick = now - lastTouchEnd < 350;
  lastTouchEnd = now;
  if (!quick || !tapStart || e.touches.length || e.changedTouches.length !== 1) return;
  const p = e.changedTouches[0];
  if (Math.abs(p.clientX - tapStart.x) > 10 || Math.abs(p.clientY - tapStart.y) > 10) return; // 끌기 · 스크롤은 그대로
  const t = e.target;
  if (t.closest?.('input, textarea, select')) return;
  e.preventDefault();
  t.closest?.('button, a, label, [data-act], .card')?.click();
}, { passive: false });

// 카드 스와이프: 오른쪽 = 알고있음, 왼쪽 = 공부하겠음
let touch = null;
$app.addEventListener('touchstart', (e) => {
  const card = e.target.closest('.card');
  if (!card || e.touches.length > 1) return;
  touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, card };
}, { passive: true });

$app.addEventListener('touchmove', (e) => {
  if (!touch) return;
  const dx = e.touches[0].clientX - touch.x;
  const dy = e.touches[0].clientY - touch.y;
  if (Math.abs(dy) > Math.abs(dx) && Math.abs(touch.dx) < 10) return;
  touch.dx = dx;
  touch.card.style.transform = `translateX(${dx}px) rotate(${dx / 25}deg)`;
  touch.card.classList.toggle('lean-know', dx > 60);
  touch.card.classList.toggle('lean-study', dx < -60);
}, { passive: true });

$app.addEventListener('touchend', () => {
  if (!touch) return;
  const { dx, card } = touch;
  touch = null;
  if (Math.abs(dx) > 10) {
    // 끌었으면 뒤따라오는 click(뒤집기)을 한 번 무시한다. click이 안 올 수도 있어 시간으로도 푼다.
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 400);
  }
  if (Math.abs(dx) > 90) {
    doAnswer(dx > 0);
  } else {
    card.style.transform = '';
    card.classList.remove('lean-know', 'lean-study');
  }
});

window.addEventListener('hashchange', () => {
  revealed = false;
  closeModal();
  render();
  window.scrollTo(0, 0);
  const then = afterNav;
  afterNav = null;
  then?.();
});

// ── 시작 ────────────────────────────────────────────────

async function init() {
  state = load();
  try {
    const res = await fetch('./words.json');
    wordsData = await res.json();
  } catch {
    $app.innerHTML = '<p class="loading">단어장을 불러오지 못했어요. 새로고침해 보세요.</p>';
    return;
  }
  idx = buildIndex(wordsData, loadGichul(), grammarData);
  pruneState(state, idx);
  ensureDeck(state, idx);
  save();
  render();
  syncNow({ gichul: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncNow({ gichul: true });
    else if (syncFirstDirty) syncNow(); // 앱을 내릴 때 밀린 진도를 올린다
  });
  window.addEventListener('online', () => syncNow({ gichul: true }));
  navigator.storage?.persist?.();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init();
