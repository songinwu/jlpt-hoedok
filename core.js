// 회독 로직 — DOM에 의존하지 않는다 (tests/core.test.js에서 node로 검증)
//
// 세트: N3·N2를 섞은 고정 순서에서 새 단어를 꺼내고, 직전 세트에서 첫눈에 모른 단어(넘어온 단어)는
//       개수 제한 없이 전부, 옛 헷갈림 단어는 10장을 붙인다. 합이 100이 안 되면 새 단어를 더 꺼낸다.
//       세트 안에서는 '공부하겠음' 단어가 다 알 때까지 반복된다.
// 첫눈: 세트·약점 책 회독·전체 리뷰에서 그 단어를 처음 본 순간의 답. 약점·넘어옴 판정은 이것만 본다.

export const STATE_VERSION = 2;
export const SET_TARGET = 100; // 세트 목표 장수
export const SET_MIN_NEW = 50; // 새 단어 최소
export const SET_CONFUSE = 10; // 헷갈림 단어 고정 장수
export const WEAK_ENTER = 2; // 첫눈에 모른 횟수가 이만큼 쌓이면 약점 책으로
export const WEAK_LEAVE = 2; // 약점 단어를 첫눈에 연속 이만큼 맞히면 졸업
export const SETS_PER_DAY = 2; // 예상 완주일 계산용
export const ASSUMED_MISS = 30; // 세트 기록이 없을 때 예상 완주일에 쓰는 '세트당 넘어가는 단어 수'
export const GRAMMAR_SET = { target: 30, minNew: 15, confuse: 5, assumedMiss: 10 }; // 문법 세트는 작게
export const REVIEW_SCOPES = [
  ['all', '전체'],
  ['seen', '지금까지 본 단어'],
  ['gichul', '기출'],
  ['N5', 'N5'],
  ['N4', 'N4'],
  ['N3', 'N3'],
  ['N2', 'N2'],
  ['weak', '약점'],
  ['hw-N3', '한권 N3'],
  ['hw-N2', '한권 N2'],
  ['gr', 'N2 문법'],
];

/**
 * data: words.json (tanos N5~N2, 공개).
 * gichul: 기출 파일 (개인용, 기기 안에만) — { tags: {id: [[급수, 유형]]}, words: [기출에만 있는 단어], pairs: {id: [id]} }
 */
export function buildIndex(data, gichul = null, grammar = null) {
  const level = new Map(data.books.map((b) => [b.id, b.level]));
  const byId = new Map();
  const levelOf = new Map();
  for (const w of data.words) {
    byId.set(w.id, w);
    levelOf.set(w.id, level.get(w.book));
  }
  const order = data.words.map((w) => w.id);
  for (const w of gichul?.words ?? []) {
    byId.set(w.id, w);
    levelOf.set(w.id, w.id.startsWith('h-') ? '한권' : '기출');
    order.push(w.id);
  }
  const tags = new Map(Object.entries(gichul?.tags ?? {}).filter(([id]) => byId.has(id)));
  const pairs = new Map(Object.entries(gichul?.pairs ?? {}).filter(([id]) => byId.has(id)));
  // 집중 단어장(한권으로 끝내기 N3 · N2, DAY 순서) — 책마다 세트를 따로 돌린다 (트랙)
  const f = gichul?.focus;
  const rawBooks = f?.books ?? (f?.ids ? [{ key: 'focus', title: f.title, ids: f.ids, day: f.day, meaning: f.meaning }] : []);
  const books = rawBooks
    .map((b) => ({
      key: b.key,
      title: b.title ?? b.key,
      ids: b.ids.filter((id) => byId.has(id)),
      set: new Set(b.ids),
      day: new Map(Object.entries(b.day ?? {})),
      meaning: new Map(Object.entries(b.meaning ?? {})),
    }))
    .filter((b) => b.ids.length);
  // 약점 책 범위(set)는 두 책 단어만 — 아래 기출 섹션을 넣기 전에 정한다
  const focusSet = new Set(books.flatMap((b) => b.ids));
  // N2 기출 단어만 도는 섹션 (2026-12-04) — 시험 전에 기출 단어를 한 바퀴 돌리는 용도. 단어장 순서대로.
  const gichulN2 = order.filter((id) => tags.get(id)?.some(([lv]) => lv === 'N2'));
  if (books.length && gichulN2.length) {
    books.unshift({ key: 'K2', label: '기출N2', title: 'N2 기출 단어', ids: gichulN2, set: new Set(gichulN2), day: new Map(), meaning: new Map() });
  }
  const focus = books.length ? { title: f.title ?? '집중 단어장', books, set: focusSet } : null;
  // 문법 (grammar.json, 공개) — 단어장(order)에는 넣지 않고 자기 섹션(트랙)에서만 돈다. 세트는 작게.
  let gram = null;
  grammar ??= gichul?.grammar ?? null; // 문법은 비공개 기출 파일 안에 있다 (2026-12-01부터)
  if (grammar?.items?.length) {
    for (const g of grammar.items) {
      byId.set(g.id, g);
      levelOf.set(g.id, '문법');
    }
    const ids = grammar.items.map((g) => g.id);
    gram = {
      key: grammar.key ?? 'G', title: grammar.title ?? '문법', ids, set: new Set(ids),
      day: new Map(), meaning: new Map(), size: GRAMMAR_SET,
    };
  }
  return { byId, levelOf, order, tags, pairs, focus, grammar: gram, extra: gichul?.words?.length ?? 0 };
}

/** 집중 단어장 모드인가 (파일에 focus가 있고 설정에서 끄지 않았을 때) */
export function focusOn(state, idx) {
  return !!idx.focus && state.settings.focusOnly !== false;
}

export function focusBook(idx, key) {
  if (!key) return null;
  if (idx.grammar?.key === key) return idx.grammar;
  return idx.focus?.books.find((b) => b.key === key) ?? null;
}

/** 세트 크기 — 책에 size가 있으면 그것(문법), 없으면 단어 기본값 */
function sizeOf(idx, key) {
  const z = focusBook(idx, key)?.size;
  return {
    target: z?.target ?? SET_TARGET, minNew: z?.minNew ?? SET_MIN_NEW,
    confuse: z?.confuse ?? SET_CONFUSE, assumedMiss: z?.assumedMiss ?? ASSUMED_MISS,
  };
}

/**
 * 세트 진행 묶음(트랙). key가 없으면 전체 단어장 = state 자신, 책 key면 state.tracks[key].
 * 둘 다 { deck, set, carry, prevSet, missLog, setsDone }를 가진다. 단어 기록(words)·날짜별 기록은 공유한다.
 */
export function trackOf(state, key) {
  if (!key) return state;
  state.tracks ??= {};
  return (state.tracks[key] ??= { deck: { order: [], next: 0 }, set: null, carry: [], prevSet: [], missLog: [], setsDone: 0 });
}

/** 이 트랙에서 다룰 단어만 남기는 거르개 (전체 단어장 트랙은 null = 거르지 않음) */
function onlyOf(idx, key) {
  return focusBook(idx, key)?.set ?? null;
}

export function newState() {
  return {
    version: STATE_VERSION,
    settings: { glasses: false, autoSpeak: false, examDate: '2026-12-06', focusOnly: true },
    deck: { order: [], next: 0 }, // 새 단어 순서(섞음)와 다음에 꺼낼 위치
    tracks: {}, // 집중 단어장 책별 세트 진행 — key → { deck(DAY 순), set, carry, prevSet, missLog, setsDone }
    set: null, // 진행 중인 세트
    setsDone: 0,
    missLog: [], // 최근 세트들의 넘어간 단어 수 — 예상 완주일용
    carry: [], // 다음 세트로 넘어갈 단어
    prevSet: [], // 직전 세트 단어 — 헷갈림 단어에서 뺀다
    review: null, // 진행 중인 전체 리뷰
    weak: null, // 약점 책 회독
    words: {}, // id → { miss, weak, streak, last, reviewMiss }
    tick: 0, // 첫눈 답마다 1씩 — '오래 안 본' 순서용
    daily: {}, // 'YYYY-MM-DD' → { k, s, sets }
    updatedAt: 0, // 마지막으로 내용이 바뀐 시각(ms) — 기기 간 동기화용
  };
}

export function restoreState(raw) {
  const s = newState();
  if (!raw || typeof raw !== 'object') return s;
  if (raw.version === 1) return migrateV1(raw);
  if (raw.version !== STATE_VERSION) return s;
  return { ...s, ...raw, settings: { ...s.settings, ...raw.settings } };
}

// v1(책 41권)에서 약점·모른 횟수·설정·날짜별 기록만 옮긴다. 책별 진도는 새 방식에 대응하는 것이 없다.
function migrateV1(raw) {
  const s = newState();
  const { glasses, autoSpeak, examDate } = raw.settings ?? {};
  Object.assign(s.settings, { glasses: !!glasses, autoSpeak: !!autoSpeak, examDate: examDate || s.settings.examDate });
  for (const [id, w] of Object.entries(raw.words ?? {})) {
    s.words[id] = { miss: w.miss ?? 0, weak: !!w.weak, streak: w.streak ?? 0, last: 1, reviewMiss: false };
  }
  s.tick = 1;
  for (const [day, v] of Object.entries(raw.daily ?? {})) s.daily[day] = { k: v.k ?? 0, s: v.s ?? 0, sets: 0 };
  return s;
}

export function today(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export function shuffle(list, rng = Math.random) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 새 단어 순서를 만들거나, 단어장이 바뀐 만큼 맞춘다.
 * 없어진 단어는 빼고, 새로 생긴 단어는 아직 안 꺼낸 단어들과 함께 다시 섞는다 (N4·N5 추가가 뒤로 몰리지 않게).
 * 그다음 기출 단어를 안 꺼낸 구간의 맨 앞으로 모은다 — 순서는 그대로 두는 안정 분할이라 몇 번 불러도 같다.
 */
export function ensureDeck(state, idx, rng = Math.random) {
  const d = state.deck;
  if (!d.order.length) {
    d.order = shuffle(idx.order, rng);
    d.next = 0;
  } else {
    const used = d.order.slice(0, d.next).filter((id) => idx.byId.has(id));
    let rest = d.order.slice(d.next).filter((id) => idx.byId.has(id));
    const known = new Set(d.order);
    const added = idx.order.filter((id) => !known.has(id));
    if (added.length) rest = shuffle([...rest, ...added], rng);
    d.order = [...used, ...rest];
    d.next = used.length;
  }
  if (idx.tags?.size) {
    const rest = d.order.slice(d.next);
    const first = rest.filter((id) => idx.tags.has(id));
    d.order = [...d.order.slice(0, d.next), ...first, ...rest.filter((id) => !idx.tags.has(id))];
  }
  for (const b of [...(idx.focus?.books ?? []), ...(idx.grammar ? [idx.grammar] : [])]) {
    // 꺼낸 단어는 그대로, 나머지는 파일의 DAY 순서대로 (파일을 다시 불러와도 진도가 유지된다)
    const f = trackOf(state, b.key).deck;
    const used = f.order.slice(0, f.next).filter((id) => b.set.has(id) && idx.byId.has(id));
    const usedSet = new Set(used);
    f.order = [...used, ...b.ids.filter((id) => !usedSet.has(id))];
    f.next = used.length;
  }
}

/** 단어장에서 사라진 단어(기출 파일을 지운 경우 등)를 진행 중인 세트·넘어온 단어에서 뺀다. */
export function pruneState(state, idx, rng = Math.random) {
  const ok = (id) => idx.byId.has(id);
  for (const t of [state, ...Object.values(state.tracks ?? {})]) {
    t.carry = t.carry.filter(ok);
    const s = t.set;
    if (!s) continue;
    for (const k of ['pending', 'retry', 'ids', 'missed']) s[k] = s[k].filter(ok);
    const n = (tag) => s.ids.filter((id) => s.tags[id] === tag).length;
    s.comp = { carry: n('carry'), fresh: n('new'), confuse: n('confuse') };
    if (!s.pending.length && advance(s, rng)) t.set = null;
  }
}

// ── 첫눈 기록 ──────────────────────────────────────────

function wordStat(state, id) {
  return (state.words[id] ??= { miss: 0, weak: false, streak: 0, last: 0, reviewMiss: false });
}

function record(state, id, known, ctx) {
  const w = wordStat(state, id);
  state.tick += 1;
  w.last = state.tick;
  w.at = Date.now(); // 동기화 병합용 — 두 기기에서 같은 단어를 봤으면 나중 기록을 쓴다
  w.reviewMiss = ctx === 'review' && !known; // 리뷰에서 모르면 헷갈림 1순위, 다른 데서 다시 보면 푼다
  const events = [];
  if (known) {
    w.streak += 1;
    if (w.weak && w.streak >= WEAK_LEAVE) {
      Object.assign(w, { weak: false, streak: 0 });
      events.push({ type: 'weak-out', id });
    }
  } else {
    w.miss += 1;
    w.streak = 0;
    if (!w.weak && w.miss >= WEAK_ENTER) {
      w.weak = true;
      events.push({ type: 'weak-in', id });
    }
  }
  return events;
}

function countDay(state, known, now) {
  const day = (state.daily[today(now)] ??= { k: 0, s: 0, sets: 0 });
  if (known) day.k += 1;
  else day.s += 1;
  return day;
}

// ── 다 알 때까지 반복하는 묶음 (세트·약점 책 공용) ─────────────

function newLoop(ids, rng) {
  return { pending: shuffle(ids, rng), retry: [], seen: {}, pass: 1, firstKnown: 0, firstStudy: 0 };
}

function take(loop, known) {
  const id = loop.pending.shift();
  if (!id) return null;
  const first = !(id in loop.seen);
  if (first) {
    loop.seen[id] = known ? 'k' : 's';
    if (known) loop.firstKnown += 1;
    else loop.firstStudy += 1;
  }
  if (!known) loop.retry.push(id);
  return { id, first };
}

/** pass가 끝났으면 다음 pass로 넘긴다. 남은 단어가 없으면 true(묶음 끝). */
function advance(loop, rng) {
  if (loop.pending.length) return false;
  if (!loop.retry.length) return true;
  loop.pass += 1;
  loop.pending = shuffle(loop.retry, rng);
  loop.retry = [];
  return false;
}

// ── 세트 ────────────────────────────────────────────────

function confuseScore(state, w) {
  return (w.reviewMiss ? 1000 : 0) + (w.weak ? 100 : 0) + 10 * w.miss - 20 * w.streak + (state.tick - w.last) / 50;
}

/** 헷갈림 단어: 리뷰에서 모름 → 약점 → 모른 횟수 → 오래 안 본 순. 본 적 있는 단어만, 직전 세트는 뺀다. */
export function pickConfusing(state, idx, n, exclude = new Set(), key = null) {
  const prev = new Set(trackOf(state, key).prevSet);
  const only = onlyOf(idx, key);
  const cands = Object.entries(state.words).filter(
    ([id, w]) => w.last && idx.byId.has(id) && !exclude.has(id) && !prev.has(id) && (!only || only.has(id)),
  );
  cands.sort((a, b) => confuseScore(state, b[1]) - confuseScore(state, a[1]) || a[0].localeCompare(b[0]));
  return cands.slice(0, n).map(([id]) => id);
}

/** 다음 세트 구성 미리보기 — 상태를 바꾸지 않는다. */
export function planNextSet(state, idx, key = null) {
  const t = trackOf(state, key);
  const only = onlyOf(idx, key);
  const carry = [...new Set(t.carry)].filter((id) => idx.byId.has(id) && (!only || only.has(id)));
  const deck = t.deck;
  const left = deck.order.length - deck.next;
  const z = sizeOf(idx, key);
  const nConfuse = left > 0 ? z.confuse : Math.max(z.confuse, z.target - carry.length);
  // 전체 리뷰에서 먼저 본 단어가 곧 새 단어로 나올 수 있으니 그 구간도 뺀다 (한 세트에 두 번 들어가지 않게)
  const upcoming = deck.order.slice(deck.next, deck.next + z.target);
  const confuse = pickConfusing(state, idx, nConfuse, new Set([...carry, ...upcoming]), key);
  const nFresh = Math.min(left, Math.max(z.minNew, z.target - carry.length - confuse.length));
  const fresh = deck.order.slice(deck.next, deck.next + nFresh);
  return { carry, fresh, confuse };
}

export function startSet(state, idx, rng = Math.random, key = null) {
  const t = trackOf(state, key);
  const plan = planNextSet(state, idx, key);
  const tags = {};
  for (const id of plan.fresh) tags[id] = 'new';
  for (const id of plan.confuse) tags[id] = 'confuse';
  for (const id of plan.carry) tags[id] = 'carry';
  const ids = Object.keys(tags);
  t.deck.next += plan.fresh.length;
  t.carry = [];
  t.set = {
    no: t.setsDone + 1,
    ids,
    tags,
    comp: { carry: plan.carry.length, fresh: plan.fresh.length, confuse: plan.confuse.length },
    missed: [], // 첫눈에 모른 단어 → 다음 세트로
    ...newLoop(ids, rng),
  };
  return t.set;
}

export function answerSet(state, idx, known, { rng = Math.random, now = new Date(), key = null } = {}) {
  const t = trackOf(state, key);
  const s = t.set;
  const got = s && take(s, known);
  if (!got) return null;
  let events = [];
  if (got.first) {
    events = record(state, got.id, known, 'set');
    if (!known) s.missed.push(got.id);
  }
  const day = countDay(state, known, now);
  let complete = null;
  if (advance(s, rng)) {
    complete = { no: s.no, firstKnown: s.firstKnown, firstStudy: s.firstStudy, missed: s.missed.slice(), comp: s.comp };
    t.carry = [...t.carry, ...s.missed];
    t.prevSet = s.ids;
    t.missLog = [...t.missLog, s.missed.length].slice(-5);
    t.setsDone += 1;
    t.set = null;
    day.sets += 1;
  }
  return { id: got.id, first: got.first, events, complete };
}

// ── 약점 책 ─────────────────────────────────────────────

export function weakIds(state, idx) {
  const only = focusOn(state, idx) ? idx.focus.set : null; // 집중 모드면 두 책 단어만
  return idx.order.filter((id) => state.words[id]?.weak && (!only || only.has(id)));
}

/** 약점 책을 열 때 진행 상태를 만들거나, 들어오고 나간 단어만큼 맞춘다. */
export function openWeak(state, idx, rng = Math.random) {
  const ids = weakIds(state, idx);
  let p = state.weak;
  if (!p) {
    p = state.weak = { round: 1, done: 0, ...newLoop(ids, rng) };
    return p;
  }
  const valid = new Set(ids);
  p.pending = p.pending.filter((id) => valid.has(id));
  p.retry = p.retry.filter((id) => valid.has(id));
  const placed = new Set([...p.pending, ...p.retry, ...Object.keys(p.seen)]);
  const added = ids.filter((id) => !placed.has(id));
  if (added.length) p.pending.push(...shuffle(added, rng));
  advance(p, rng);
  return p;
}

export function answerWeak(state, idx, known, { rng = Math.random, now = new Date() } = {}) {
  const p = state.weak;
  const got = p && take(p, known);
  if (!got) return null;
  const events = got.first ? record(state, got.id, known, 'weak') : [];
  countDay(state, known, now);
  let complete = null;
  if (advance(p, rng)) {
    complete = { round: p.round, firstKnown: p.firstKnown, firstStudy: p.firstStudy };
    state.weak = { round: p.round + 1, done: p.done + 1, ...newLoop(weakIds(state, idx), rng) };
  }
  return { id: got.id, first: got.first, events, complete };
}

// ── 전체 리뷰 (한 바퀴) ──────────────────────────────────

export function reviewIds(state, idx, scope) {
  if (scope === 'all') return idx.order;
  if (scope === 'seen') return idx.order.filter((id) => state.words[id]?.last);
  if (scope === 'weak') return weakIds(state, idx);
  if (scope === 'gichul') return idx.order.filter((id) => idx.tags.has(id));
  if (scope === 'gr') return idx.grammar?.ids ?? [];
  if (scope.startsWith('hw-')) return focusBook(idx, scope.slice(3))?.ids ?? [];
  return idx.order.filter((id) => idx.levelOf.get(id) === scope);
}

export function startReview(state, idx, scope, rng = Math.random) {
  state.review = { scope, order: shuffle(reviewIds(state, idx, scope), rng), pos: 0, known: 0, study: 0 };
  return state.review;
}

/** 지금 볼 리뷰 단어. 단어장에서 사라진 단어는 건너뛴다. */
export function reviewCurrent(state, idx) {
  const r = state.review;
  if (!r) return null;
  while (r.pos < r.order.length && !idx.byId.has(r.order[r.pos])) r.pos += 1;
  return r.order[r.pos] ?? null;
}

export function answerReview(state, idx, known, { now = new Date() } = {}) {
  const r = state.review;
  const id = reviewCurrent(state, idx);
  if (!id) return null;
  r.pos += 1;
  if (known) r.known += 1;
  else r.study += 1;
  const events = record(state, id, known, 'review');
  countDay(state, known, now);
  let complete = null;
  if (!reviewCurrent(state, idx)) {
    complete = { scope: r.scope, known: r.known, study: r.study };
    state.review = null;
  }
  return { id, first: true, events, complete };
}

// ── 요약 ────────────────────────────────────────────────

export function stats(state, idx, key = null) {
  let seen = 0;
  let weak = 0;
  const gram = idx.grammar?.set;
  for (const [id, w] of Object.entries(state.words)) {
    if (!idx.byId.has(id) || gram?.has(id)) continue; // 문법은 단어 수에 넣지 않는다
    if (w.last) seen += 1;
    if (w.weak) weak += 1;
  }
  const deck = trackOf(state, key).deck;
  return { total: idx.byId.size - (gram?.size ?? 0), seen, weak, newLeft: deck.order.length - deck.next };
}

/**
 * 하루 SETS_PER_DAY세트씩 하면 새 단어를 언제 다 꺼내는지. 이미 다 꺼냈으면 null.
 * 세트당 새 단어 = 100 − 헷갈림 10 − 넘어오는 단어(최근 세트 평균, 기록이 없으면 ASSUMED_MISS로 가정).
 */
export function finishDate(state, idx, now = new Date(), key = null) {
  const t = trackOf(state, key);
  const left = t.deck.order.length - t.deck.next;
  if (left <= 0) return null;
  const log = t.missLog ?? [];
  const z = sizeOf(idx, key);
  const miss = log.length ? log.reduce((a, b) => a + b, 0) / log.length : z.assumedMiss;
  const perSet = Math.max(z.minNew, Math.round(z.target - z.confuse - miss));
  const sets = Math.ceil(left / perSet);
  const doneToday = state.daily[today(now)]?.sets ?? 0;
  const todaySlots = Math.max(0, SETS_PER_DAY - doneToday - (t.set ? 1 : 0));
  const days = sets <= todaySlots ? 0 : Math.ceil((sets - todaySlots) / SETS_PER_DAY);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return { date: d, sets, perSet, assumed: !log.length };
}

// ── 기기 간 동기화 ──────────────────────────────────────
//
// base = 마지막으로 동기화가 끝났을 때의 updatedAt (양쪽이 같은 값). 이걸 기준으로 누가 바뀌었는지 본다.

/** 'none' | 'pull'(원격으로 바꿈) | 'push'(원격에 올림) | 'merge'(둘 다 바뀜 → 합쳐서 올림) */
export function syncPlan(local, remote, base) {
  if (!remote) return 'push';
  const lu = local.updatedAt ?? 0;
  const ru = remote.updatedAt ?? 0;
  if (base == null) {
    // 처음 연결: 한쪽이 빈 진도면 다른 쪽을 그대로 쓴다
    if (!local.tick) return remote.tick ? 'pull' : lu === ru ? 'none' : 'push';
    if (!remote.tick) return 'push';
    return lu === ru ? 'none' : 'merge';
  }
  const lc = lu !== base;
  const rc = ru !== base;
  if (lc && rc) return 'merge';
  if (rc) return 'pull';
  if (lc) return 'push';
  return 'none';
}

// 덱 하나(전체 덱 또는 tracks.N2 등)가 얼마나 나아갔나 — 끝낸 세트 수, 덱 위치, 세트 안 진행 순으로 비교
const DECK_FIELDS = ['deck', 'set', 'carry', 'prevSet', 'missLog', 'setsDone'];
function deckRank(t) {
  if (!t) return [-1];
  return [t.setsDone ?? 0, t.deck?.next ?? 0, t.set ? 1 : 0, t.set?.pass ?? 0, Object.keys(t.set?.seen ?? {}).length];
}
function rankGreater(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

/**
 * 두 기기 진도 합치기. 리뷰·약점 책 진행은 나중에 바뀐 쪽을 쓰고,
 * 덱 진행(전체 덱과 N3·N2·문법 덱 각각)은 더 나아간 쪽을 쓴다 — 오래 안 연 기기가 앱을 열기만 해도
 * updatedAt이 새것이 되어 다른 기기 진도를 통째로 되돌린 일이 있었다 (2026-12-04 01:26, N2 1125→602).
 * 단어 기록은 단어마다 나중 기록(at)을, 날짜별 기록은 칸마다 큰 값을 쓴다.
 */
export function mergeStates(local, remote) {
  const L = restoreState(local);
  const R = restoreState(remote);
  const [base, other] = (R.updatedAt ?? 0) > (L.updatedAt ?? 0) ? [R, L] : [L, R];
  const out = structuredClone(base);
  if (rankGreater(deckRank(other), deckRank(out))) {
    for (const f of DECK_FIELDS) if (f in other) out[f] = structuredClone(other[f]);
  }
  for (const [k, t] of Object.entries(other.tracks ?? {})) {
    out.tracks ??= {};
    if (rankGreater(deckRank(t), deckRank(out.tracks[k]))) out.tracks[k] = structuredClone(t);
  }
  for (const [id, w] of Object.entries(other.words)) {
    const mine = out.words[id];
    if (!mine || (w.at ?? 0) > (mine.at ?? 0)) out.words[id] = { ...w };
  }
  for (const [day, v] of Object.entries(other.daily)) {
    const d = out.daily[day];
    out.daily[day] = d ? { k: Math.max(d.k, v.k), s: Math.max(d.s, v.s), sets: Math.max(d.sets, v.sets) } : { ...v };
  }
  out.tick = Math.max(L.tick, R.tick);
  out.setsDone = Math.max(L.setsDone, R.setsDone);
  out.updatedAt = Math.max(L.updatedAt ?? 0, R.updatedAt ?? 0);
  return out;
}

/** 이 기기 단어장에 없는 단어가 덱에 몇 개 있나 — 기출 파일을 한쪽에만 불러온 경우 */
export function unknownDeckIds(state, idx) {
  const ids = [...(state?.deck?.order ?? []), ...Object.values(state?.tracks ?? {}).flatMap((t) => t.deck?.order ?? [])];
  return ids.filter((id) => !idx.byId.has(id)).length;
}

// ── 문법 빈칸 문제 (2026-12-04) ──
// 예문 「返したあげく: 반복한 끝에 · …」에서 문법 부분을 （　）로 비우고, 다른 문법 3개를 섞어 4지선다를 만든다.
// 같은 문법이면 매번 같은 문제가 나오도록 id로 시드를 잡는다 (뒤집거나 다시 그려도 보기가 안 바뀐다).
const stripTilde = (s) => String(s ?? '').replace(/[～〜~]/g, '').trim();

/** 문법 표제어에서 예문 안에 나올 수 있는 모양들 — 「~うえ(で)」→ うえで·うえ, 「~ものか/もんか」→ ものか·もんか */
export function grammarSurfaces(g) {
  const out = new Set();
  const addVariants = (raw) => {
    const s = stripTilde(raw).replace(/\s/g, '');
    if (!s) return;
    for (const part of s.split(/[\/／・、,]/)) {
      if (!part) continue;
      // 괄호: 넣은 것 · 뺀 것 둘 다
      const withP = part.replace(/[()（）]/g, '');
      const noP = part.replace(/[(（][^)）]*[)）]/g, '');
      for (const v of [withP, noP]) if (v) out.add(v);
    }
  };
  addVariants(g.word);
  addVariants(g.reading);
  // 끝의 だ·です는 예문에서 활용되어 빠지기 쉽다 (一方だ → 一方です·一方で)
  for (const v of [...out]) if (/[だ]$/.test(v) && v.length > 2) out.add(v.slice(0, -1));
  return [...out].sort((a, b) => b.length - a.length);
}

/** 「漢字{よみ}」 후리가나 표기를 뺀 글자만 */
export function stripRuby(s) {
  return String(s ?? '').replace(/\{[^}]*\}/g, '');
}

/** 「漢字{よみ}」를 [{base, rt?}] 조각으로 — rt가 있으면 base 위에 읽기를 단다 */
export function rubySegments(s) {
  const out = [];
  const re = /([一-鿿々〆ヶ]+)\{([^}]*)\}/g;
  let last = 0;
  let m;
  s = String(s ?? '');
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ base: s.slice(last, m.index) });
    out.push({ base: m[1], rt: m[2] });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ base: s.slice(last) });
  return out;
}

/** 「…【さえ】…【ば】…」를 [{t, blank?}] 조각으로 */
export function quizParts(s) {
  const out = [];
  const re = /【([^】]*)】/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ t: s.slice(last, m.index) });
    out.push({ t: m[1], blank: true });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ t: s.slice(last) });
  return out;
}

/** 예문 문자열을 [{ja, ko}] 로 */
export function grammarExamples(g) {
  return String(g.example ?? '')
    .split(/\s*·\s*/)
    .map((seg) => {
      const i = seg.search(/[:：]/);
      return i < 0 ? { ja: seg.trim(), ko: '' } : { ja: seg.slice(0, i).trim(), ko: seg.slice(i + 1).trim() };
    })
    .filter((e) => e.ja);
}

function seeded(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 예문에서 문법을 찾는 정규식들 — 앞에 있을수록 우선. 활용 어미(かけ→かけた)·한자 표기(はじめて→初めて)·앞 조사(はともかく→ならともかく)를 허용 */
export function grammarPatterns(g) {
  const pats = [];
  const seen = new Set();
  const push = (src, tail) => {
    const k = src + tail;
    if (!seen.has(k)) { seen.add(k); pats.push(new RegExp(src + tail)); }
  };
  const surfaces = grammarSurfaces(g);
  for (const s of surfaces) push(reEsc(s), '');
  const loose = [];
  for (const s of surfaces) {
    const vs = new Set([s]);
    if (/^[てで]/.test(s)) vs.add((s[0] === 'て' ? 'で' : 'て') + s.slice(1));
    if (/^(という|[はがをにとてで])/.test(s)) vs.add(s.replace(/^(という|[はがをにとてで])/, ''));
    for (const v of vs) {
      const [c] = [...v];
      for (let cut = 0; cut <= 2; cut++) {
        const t = v.slice(0, v.length - cut);
        if (t.length < (cut ? 2 : 1)) continue;
        loose.push([reEsc(t), cut]);
        // 앞 1~2글자가 한자로 쓰인 경우 (はじめて→初めて, すむ→済む)
        for (const h of [1, 2]) if (t.length > h && /^[ぁ-ゖ]+$/.test(t.slice(0, h))) loose.push(['[一-鿿]' + reEsc(t.slice(h)), cut]);
      }
      void c;
    }
  }
  for (const [src] of loose.sort((a, b) => b[0].length - a[0].length)) push(src, '[ぁ-ゖ]*');
  return pats;
}

/** 보기에 보일 모양 — 표제어 첫 번째 꼴, 괄호는 뺀다 (「~うえ(で)」→ うえで) */
export function grammarLabel(g) {
  return grammarParts(g)[0];
}

/** 표제어의 꼴들 — 앞 ~는 빼고 가운데 ~는 ～로 남긴다 (「~さえ~ば」→ さえ～ば), 괄호는 뺀다 */
function grammarParts(g) {
  return String(g.word ?? '')
    .split(/\s*[\/／]\s*/)
    .map((p) => p.trim().replace(/^[～〜~]+/, '').replace(/[～〜~]/g, '～').replace(/[()（）]/g, ''))
    .filter(Boolean);
}

/**
 * 문제용 예문(sentence)의 정답 보기 — 빈칸 글자와 가장 잘 맞는 표제어 꼴.
 * 후보: 각 꼴 × 괄호 넣음/뺌 × 앞 た·て 붙임/뗌(동사 활용 쪽에 붙은 글자). 점수 = 2×공통 부분수열 − 후보 길이.
 * 같은 행 가나(す↔し, る↔れ)는 활용으로 바뀐 글자라 0.6만큼 맞은 것으로 친다.
 * 예) 빈칸 ことにした → ことにする (ことになる 아님) · 빈칸 として → として (としては 아님)
 */
const KANA_ROWS = ['あいうえお', 'かきくけこ', 'がぎぐげご', 'さしすせそ', 'ざじずぜぞ', 'たちつてと', 'だぢづでど',
  'なにぬねの', 'はひふへほ', 'ばびぶべぼ', 'ぱぴぷぺぽ', 'まみむめも', 'らりるれろ', 'わを'];
const rowOf = (c) => KANA_ROWS.findIndex((r) => r.includes(c));
function sentenceLabel(g, blank) {
  const eq = (x, y) => (x === y ? 1 : rowOf(x) >= 0 && rowOf(x) === rowOf(y) ? 0.6 : 0);
  const lcs = (a, b) => {
    const dp = Array(b.length + 1).fill(0);
    for (const ca of a) {
      let prev = 0;
      for (let j = 1; j <= b.length; j++) {
        const t = dp[j];
        const e = eq(ca, b[j - 1]);
        dp[j] = Math.max(dp[j], dp[j - 1], e ? prev + e : 0);
        prev = t;
      }
    }
    return dp[b.length];
  };
  const raws = String(g.word ?? '').split(/\s*[\/／]\s*/)
    .map((p) => p.trim().replace(/^[～〜~]+/, '').replace(/[～〜~]/g, '～')).filter(Boolean);
  let best = grammarParts(g)[0];
  let bestS = -Infinity;
  for (const raw of raws) {
    const forms = new Set([raw.replace(/[()（）]/g, ''), raw.replace(/[(（][^)）]*[)）]/g, '')]);
    for (const f of [...forms]) if (/^[たて]./.test(f)) forms.add(f.slice(1));
    for (const f of forms) {
      if (!f) continue;
      const s = 2 * lcs(f.replace(/～/g, ''), blank) - f.replace(/～/g, '').length;
      if (s > bestS) { bestS = s; best = f; }
    }
  }
  return best;
}

/** 정답 보기 — 예문에 실제로 쓰인 꼴과 가장 많이 겹치는 표제어 꼴 (「~うちに / ~ないうちに」+ないうちに → ないうちに) */
function bestPart(g, blank) {
  const norm = (t) => t.replace(/^[てで]/, 'て');
  const b = norm(blank);
  let best = grammarParts(g)[0];
  let bestN = -1;
  for (const p of grammarParts(g)) {
    const last = norm(p.split('～').at(-1));
    for (const q of [last, last.replace(/^(という|[はがをにと])/, '')]) {
      let n = 0;
      // 앞에서부터 겹치는 길이, 없으면 blank 안에 들어 있는 길이
      while (n < q.length && n < b.length && q[n] === b[n]) n++;
      if (!n && b.includes(q)) n = q.length - 0.5;
      if (n > bestN) { bestN = n; best = p; }
    }
  }
  return best;
}

/**
 * 한 문법 → 빈칸 문제. items는 같은 섹션의 문법 전체(보기 후보).
 * 반환: { before, after, ko, blank, choices: [id×4], answer: id } — 빈칸을 못 찾으면 null.
 */
export function grammarQuiz(g, items, salt = '') {
  const rnd = seeded(g.id + salt);
  let pick;
  if (/【[^】]+】/.test(g.sentence ?? '')) {
    // 문제용 예문이 따로 있으면 그것 — 【】가 빈칸, 漢字{よみ}가 후리가나
    const parts = quizParts(g.sentence);
    pick = { parts, s: parts.filter((p) => p.blank).map((p) => stripRuby(p.t)).join(''), ko: g.sentenceKo ?? '', fromSentence: true };
  } else {
    const exs = grammarExamples(g);
    const pats = grammarPatterns(g);
    const found = [];
    for (let p = 0; p < pats.length && !found.length; p++) {
      for (const e of exs) {
        const m = pats[p].exec(e.ja);
        if (m && m[0]) found.push({ e, s: m[0], at: m.index });
      }
    }
    if (!found.length) return null;
    const f = found[Math.floor(rnd() * found.length)];
    const parts = [{ t: f.e.ja.slice(0, f.at) }, { t: f.s, blank: true }, { t: f.e.ja.slice(f.at + f.s.length) }]
      .filter((p) => p.t);
    pick = { parts, s: f.s, ko: f.e.ko };
  }
  // 보기 — 같은 첫 글자(から~ · もの~처럼 헷갈리기 쉬운 것)나 같은 끝 글자를 먼저, 모자라면 아무거나
  const key = stripTilde(g.reading);
  const others = items.filter((o) => o.id !== g.id && stripTilde(o.word) !== stripTilde(g.word));
  const score = (o) => {
    const r = stripTilde(o.reading);
    return (r[0] === key[0] ? 2 : 0) + (r.at(-1) === key.at(-1) ? 1 : 0) + rnd();
  };
  const near = others.map((o) => ({ o, s: score(o) })).sort((a, b) => b.s - a.s);
  const answerLabel = pick.fromSentence ? sentenceLabel(g, pick.s) : bestPart(g, pick.s);
  const labels = new Set([answerLabel]);
  const choices = [g];
  for (const { o } of near) {
    if (choices.length === 4) break;
    const l = grammarLabel(o);
    if (labels.has(l)) continue;
    labels.add(l);
    choices.push(o);
  }
  for (let i = choices.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [choices[i], choices[j]] = [choices[j], choices[i]];
  }
  const first = pick.parts.findIndex((p) => p.blank);
  const last = pick.parts.findLastIndex((p) => p.blank);
  const plain = (ps) => ps.map((p) => stripRuby(p.t)).join('');
  return {
    parts: pick.parts,
    before: plain(pick.parts.slice(0, first)),
    after: plain(pick.parts.slice(last + 1)),
    blank: pick.s,
    ko: pick.ko,
    choices: choices.map((c) => c.id),
    labels: choices.map((c) => (c === g ? answerLabel : grammarLabel(c))),
    answer: g.id,
  };
}
