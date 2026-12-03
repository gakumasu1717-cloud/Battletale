// The battlefield as a third party in a fight. Everything is open to both sides and visible to both:
//  - tides:  the field changes every turn in a known cycle and favours a kind of attack (the next one is shown too)
//  - object: one use, whoever gets to it first
//  - spot:   a place to hold (deal more, take less) until a solid hit knocks you off it
//  - timer:  something about to happen; guard or hold the safe spot when it does
//  - next:   what the field turns into when the timer runs out or someone important drops to half
// Definitions only (plain JSON); the engine plays them.
import { clamp } from './util.js';

export const TIDE_KO = { light: '가벼운 공격(위력 60 이하)', heavy: '큰 공격(위력 75 이상)', melee: '근접 공격', ranged: '원거리 공격', physical: '물리 공격', magic: '마법 공격' };
export const THING_KO = { damage: '피해', slow: '속도 하락', blind: '실명', stun: '기절', burn: '화상', bleed: '출혈', vulnerable: '취약', shield: '보호막', heal: '회복' };
const ON_SELF = ['shield', 'heal'];
export const TIDE_UP = 1.3, TIDE_DOWN = 0.85;

const text = (v, max) => String(v ?? '').replace(/[<>"`\r\n\t[\]→]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, d, lo, hi) => { const n = Math.round(Number(v)); return clamp(v != null && v !== '' && Number.isFinite(n) ? n : d, lo, hi); };
const tideKey = v => (Object.hasOwn(TIDE_KO, v) ? v : v ? `el:${text(String(v).replace(/^el:/, ''), 16)}` : '');

function stage(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const things = [];
  for (const t of Array.isArray(r.things) ? r.things : []) {
    const name = text(t?.name, 14);
    if (!name || things.some(x => x.name === name) || things.length >= 3) continue;
    if (t.kind === 'spot') things.push({ kind: 'spot', name, desc: text(t.desc, 60), out: int(t.out, 20, 0, 25), in: int(t.in, 20, 0, 25) });
    else {
      const effect = Object.hasOwn(THING_KO, t.effect) ? t.effect : 'damage';
      const react = t.react && typeof t.react === 'object' ? text(t.react.kw ?? t.react.name, 10) : text(t.react, 10);
      things.push({ kind: 'object', name, desc: text(t.desc, 60), effect, amount: int(t.amount, 11, 5, 14), area: !!t.area, ...(t.element ? { element: text(t.element, 16) } : {}), ...(react ? { react } : {}) });
    }
  }
  const tides = (Array.isArray(r.tides) ? r.tides : []).map(t => ({ name: text(t?.name, 20), up: tideKey(t?.up), down: tideKey(t?.down) })).filter(t => t.name).slice(0, 4);
  return { desc: text(r.desc, 80), things, tides };
}
/** Sanitize a battlefield from a model or a template; null when there is nothing in it. */
export function normalizeField(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const s = stage(raw);
  if (!s.things.length && !s.tides.length) return null;
  const t = raw.timer && typeof raw.timer === 'object' && text(raw.timer.name, 20) ? { name: text(raw.timer.name, 20), left: int(raw.timer.turns ?? raw.timer.left, 4, 2, 8), amount: int(raw.timer.amount, 14, 0, 20) } : null;
  if (t) { const safe = s.things.find(x => x.kind === 'spot' && x.name === text(raw.timer.safe, 14)); if (safe) t.safe = safe.name; }
  const n = raw.next ? stage(raw.next) : null;
  return { ...s, timer: t, next: n && (n.things.length || n.tides.length) ? n : null };
}

/* ---------- Reading it during a fight ---------- */
export const tideOf = (b, ahead = 0) => { const f = b?.field; return f?.tides?.length ? f.tides[(Math.max(0, (b.turn ?? 1) - (f.since ?? 1)) + ahead) % f.tides.length] : null; };
export const tideText = t => (t ? [t.up ? `${TIDE_KO[t.up] ?? t.up.slice(3)} ▲` : '', t.down ? `${TIDE_KO[t.down] ?? t.down.slice(3)} ▼` : ''].filter(Boolean).join(' ') : '');
export const thingOf = (b, name) => b?.field?.things?.find(t => t.name === name) ?? null;
export const spotOf = (b, f) => b?.field?.things?.find(t => t.kind === 'spot' && t.owner === f?.id) ?? null;
export const helpsSelf = t => ON_SELF.includes(t.effect);
export function thingText(t) {
  if (t.kind === 'spot') return `차지하면 주는 피해 +${t.out}% · 받는 피해 -${t.in}% · 큰 공격을 맞으면 밀려남`;
  const eff = t.effect === 'damage' ? `${t.area ? '적 전체' : '적 하나'}에게 큰 피해 (일반 공격의 약 ${(t.amount / 6.5).toFixed(1)}배)` : t.effect === 'heal' ? `내 HP ${t.amount}% 회복` : t.effect === 'shield' ? '내게 보호막' : `적 ${t.area ? '전체' : '하나'} ${THING_KO[t.effect]}`;
  return `한 번 쓰면 사라짐 · ${eff}${t.react ? ` · 상대 「${t.react}」 2개 이상이면 터뜨려 1.5배` : ''}`;
}
/** Can this fighter use this thing now? Returns '' or the reason it cannot. */
export function thingBlocked(b, f, t) {
  if (!t) return '없음';
  if (t.kind === 'object') return t.used ? '이미 사용됨' : '';
  if (!t.owner) return '';
  if (t.owner === f.id) return '차지하고 있음';
  return `${b.fighters.find(x => x.id === t.owner)?.name ?? '누군가'}이(가) 차지`;
}
/** One block for the storyteller and for the rules shown to a model. */
export function fieldStatus(b, lang = 'en') {
  const f = b?.field;
  if (!f) return '';
  const ko = lang === 'ko', who = id => b.fighters.find(x => x.id === id)?.name;
  const t = tideOf(b);
  return [`${ko ? '[전장]' : '[Battlefield]'} ${f.desc || ''}${t ? ` — ${t.name}` : ''}`.trim(),
    ...f.things.filter(x => !x.used).map(x => `- ${x.name}${x.kind === 'spot' ? (x.owner ? (ko ? ` (차지: ${who(x.owner)})` : ` (held by ${who(x.owner)})`) : ko ? ' (비어 있음)' : ' (free)') : ko ? ' (쓸 수 있음)' : ' (usable once)'}`),
    f.timer ? (ko ? `- ${f.timer.name}까지 ${f.timer.left}턴` : `- ${f.timer.name} in ${f.timer.left} turn(s)`) : ''].filter(Boolean).join('\n');
}

/* ---------- Battlefields by place, when the model gave none ---------- */
const T = (name, up, down = '') => ({ name, up, down });
const TEMPLATES = [
  [/바다|해변|부두|항구|배 위|선상|갑판|섬|호수|강가|물가|sea|beach|dock|ship|lake|river/i, { desc: '물결이 드나드는 물가', tides: [T('물결이 밀려온다', 'ranged', 'melee'), T('물이 빠진다', 'melee', 'ranged'), T('물보라가 인다', 'light', 'heavy')], things: [{ kind: 'object', name: '젖은 밧줄', effect: 'slow', desc: '다리를 걸 수 있다' }, { kind: 'spot', name: '높은 난간', desc: '파도가 닿지 않는다' }, { kind: 'object', name: '쌓인 짐', effect: 'damage', amount: 11 }], timer: { name: '큰 파도', turns: 3, amount: 14, safe: '높은 난간' }, next: { desc: '무릎까지 물에 잠겼다', tides: [T('발이 무겁다', 'heavy', 'light'), T('물살이 바뀐다', 'ranged', 'melee')], things: [{ kind: 'object', name: '떠다니는 판자', effect: 'shield' }, { kind: 'object', name: '부러진 돛대', effect: 'damage', amount: 13, area: true }] } }],
  [/숲|(?<!광)산|정글|들판|평원|초원|언덕|계곡|forest|wood|mountain|jungle|field|plain|valley/i, { desc: '바람이 도는 트인 땅', tides: [T('맞바람이 분다', 'melee', 'ranged'), T('바람이 멎는다', 'ranged'), T('수풀이 흔들린다', 'light', 'heavy')], things: [{ kind: 'spot', name: '솟은 바위', desc: '내려다볼 수 있다' }, { kind: 'object', name: '썩은 나무', effect: 'damage', amount: 11 }, { kind: 'object', name: '흙먼지', effect: 'blind' }], timer: { name: '돌풍', turns: 4, amount: 13, safe: '솟은 바위' }, next: { desc: '꺾인 나무와 흙이 뒤엉켰다', tides: [T('발밑이 무르다', 'heavy', 'light'), T('시야가 트인다', 'ranged', 'melee')], things: [{ kind: 'object', name: '부러진 가지', effect: 'bleed' }, { kind: 'object', name: '구르는 바위', effect: 'damage', amount: 13 }] } }],
  [/성|궁|저택|연회|무도회|홀|신전|교회|사원|castle|palace|manor|hall|temple|church/i, { desc: '높은 천장의 넓은 홀', tides: [T('촛불이 흔들린다', 'light', 'heavy'), T('발소리가 울린다', 'heavy', 'light'), T('빛이 쏟아진다', 'magic', 'physical')], things: [{ kind: 'object', name: '샹들리에', effect: 'damage', amount: 13, area: true }, { kind: 'spot', name: '계단 위', desc: '한 단 높다' }, { kind: 'object', name: '두꺼운 장막', effect: 'blind' }], timer: { name: '천장 붕괴', turns: 4, amount: 15, safe: '계단 위' }, next: { desc: '잔해가 흩어진 홀', tides: [T('먼지가 자욱하다', 'melee', 'ranged'), T('먼지가 걷힌다', 'ranged', 'melee')], things: [{ kind: 'object', name: '무너진 기둥', effect: 'shield' }, { kind: 'object', name: '깨진 유리', effect: 'bleed' }] } }],
  [/동굴|던전|광산|지하|유적|하수도|cave|dungeon|mine|ruin|sewer|underground/i, { desc: '낮고 어두운 굴', tides: [T('어둠이 짙다', 'melee', 'ranged'), T('틈으로 빛이 든다', 'ranged', 'melee'), T('돌이 떨어진다', 'light', 'heavy')], things: [{ kind: 'object', name: '매달린 바위', effect: 'damage', amount: 13 }, { kind: 'spot', name: '좁은 길목', desc: '등을 지킬 수 있다' }, { kind: 'object', name: '고인 물', effect: 'slow' }], timer: { name: '낙반', turns: 3, amount: 15, safe: '좁은 길목' }, next: { desc: '길이 막힌 좁은 공간', tides: [T('숨이 막힌다', 'light', 'heavy'), T('흔들림이 멎는다', 'heavy')], things: [{ kind: 'object', name: '무너진 돌더미', effect: 'shield' }, { kind: 'object', name: '갈라진 벽', effect: 'damage', amount: 12 }] } }],
  [/도시|거리|골목|옥상|빌딩|시장|건물|방|복도|학교|사무실|창고|술집|city|street|alley|roof|market|room|office|school|warehouse|bar/i, { desc: '물건이 어지러운 좁은 공간', tides: [T('조명이 깜빡인다', 'light', 'heavy'), T('퇴로가 좁아진다', 'melee', 'ranged'), T('시야가 트인다', 'ranged', 'melee')], things: [{ kind: 'object', name: '무거운 선반', effect: 'damage', amount: 12 }, { kind: 'spot', name: '엄폐물', desc: '몸을 숨길 수 있다' }, { kind: 'object', name: '소화기', effect: 'blind' }], timer: { name: '구조물 붕괴', turns: 4, amount: 14, safe: '엄폐물' }, next: { desc: '부서진 잔해 사이', tides: [T('먼지가 자욱하다', 'melee', 'ranged'), T('발밑이 불안하다', 'heavy', 'light')], things: [{ kind: 'object', name: '끊어진 전선', effect: 'stun' }, { kind: 'object', name: '날카로운 파편', effect: 'bleed' }] } }],
];
const OPEN = { desc: '서로를 마주 본 공터', tides: [T('거리를 잰다', 'ranged', 'melee'), T('거리가 좁혀진다', 'melee', 'ranged'), T('호흡이 엇갈린다', 'light', 'heavy'), T('기세가 부딪친다', 'heavy', 'light')], things: [{ kind: 'spot', name: '유리한 자리', desc: '먼저 잡은 쪽이 앞선다' }, { kind: 'object', name: '발밑의 돌', effect: 'blind' }, { kind: 'object', name: '무너질 담벼락', effect: 'damage', amount: 11 }], next: { desc: '자욱한 먼지 속', tides: [T('먼지가 걷힌다', 'ranged', 'melee'), T('다시 엉겨 붙는다', 'melee', 'ranged')], things: [{ kind: 'object', name: '깨진 잔해', effect: 'damage', amount: 12 }] } };
export function defaultField(place = '', keywords = []) {
  const raw = structuredClone(TEMPLATES.find(([re]) => re.test(String(place ?? '')))?.[1] ?? OPEN);
  const kw = (keywords ?? []).find(k => k.holder === 'target');
  const hit = raw.things.find(t => t.kind === 'object' && t.effect === 'damage');
  if (kw && hit) hit.react = kw.name;
  return normalizeField(raw);
}
