// Shared world keywords: named stacks every fighter of one world uses (made once at setup, then fixed).
// A keyword is a set of knobs the engine understands, plus optional sandboxed code. Skills say what they do with it:
// gain (build stacks), amp (grow stacks that are already there) or spend (use them up). The spending effect belongs to
// the skill, so two characters on the same keyword still play differently. No imports from catalog/passive here.
import { clamp, hashStr } from './util.js';

export const KW_ON = { skill: '기술로만', hit: '공격이 맞을 때', crit: '치명타일 때', hurt: '피해를 받을 때', guard: '방어할 때', dodge: '공격을 피할 때', variety: '직전과 다른 기술을 쓸 때' };
export const KW_BURST = { none: '터지지 않음', damage: '피해', heal: '회복', sp: '기력 회복', shield: '보호막', vulnerable: '취약', haste: '속도 상승', slow: '속도 하락' };
export const KW_ROLE = { gain: '생성', amp: '증폭', spend: '소비' };
export const KW_EFFECT = { power: '위력', burst: '폭발', heal: '회복', sp: '기력', shield: '보호막', haste: '속도' };
const ROLE_WORD = { 생성: 'gain', 쌓기: 'gain', build: 'gain', 증폭: 'amp', amplify: 'amp', 소비: 'spend', 소모: 'spend', consume: 'spend' };
const EFFECT_WORD = Object.fromEntries(Object.entries(KW_EFFECT).map(([k, v]) => [v, k]));
const RESERVED = /^(constructor|prototype|__proto__|toString|valueOf|hasOwnProperty)$/;

export const kwName = v => { const s = String(v ?? '').replace(/[\s<>"'`&\\:：=,/·()[\]{}+@]/g, '').slice(0, 24); return RESERVED.test(s) ? '' : s.slice(0, 10); };
const pick = (v, table, d) => (Object.hasOwn(table, v) ? v : d);
const int = (v, d, lo, hi) => { const n = Math.round(Number(v)); return clamp(Number.isFinite(n) && v != null && v !== '' ? n : d, lo, hi); };
const text = (v, max) => String(v ?? '').replace(/[<>\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export function normalizeKeyword(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = kwName(raw.name);
  if (!name) return null;
  const holder = raw.holder === 'self' ? 'self' : 'target';
  let on = pick(raw.on, KW_ON, 'skill');
  // Being hurt, guarding, dodging and chaining are things the owner does: those stacks sit on the owner.
  if (holder === 'target' && ['hurt', 'guard', 'dodge', 'variety'].includes(on)) on = 'skill';
  const code = String(raw.code ?? '').trim().slice(0, 1500);
  const power = Number(raw.power);
  return {
    name, holder, on, desc: text(raw.desc, 120), color: text(raw.color, 12), element: text(raw.element, 20),
    max: int(raw.max, 4, 2, 6), decay: int(raw.decay, 0, 0, 3),
    at: raw.at === 'spend' ? 'spend' : 'full',
    burst: pick(raw.burst, KW_BURST, 'damage'), amount: int(raw.amount, 8, 2, 12),
    dmgIn: holder === 'target' ? int(raw.dmgIn, 0, 0, 5) : 0, dmgOut: holder === 'self' ? int(raw.dmgOut, 0, 0, 5) : int(raw.dmgOut, 0, -4, 0),
    power: power >= 0.3 && power <= 1 ? power : 1,
    ...(code ? { code } : {}),
  };
}
export function normalizeKeywords(raw) {
  const out = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    const k = normalizeKeyword(r);
    if (k && !out.some(x => x.name === k.name) && out.length < 6) out.push(k);
  }
  return out;
}
export const kwDef = (defs, name) => (defs ?? []).find(k => k.name === name) ?? null;

/** Stand-ins when the aux model cannot make a usable set. */
export const DEFAULT_KEYWORDS = normalizeKeywords([
  { name: '잔상', holder: 'target', max: 3, burst: 'damage', amount: 9, desc: '상처가 쌓이고, 가득 차면 한꺼번에 벌어져요.', color: '홍염' },
  { name: '균열', holder: 'target', max: 4, at: 'spend', burst: 'vulnerable', dmgIn: 4, desc: '방어가 갈라져 받는 피해가 늘어요. 큰 공격으로 거둬요.', color: '황금' },
  { name: '투지', holder: 'self', on: 'hurt', max: 4, at: 'spend', burst: 'heal', amount: 10, desc: '맞을수록 오르고, 기술에 실어 써요.', color: '파랑' },
  { name: '흐름', holder: 'self', on: 'variety', max: 4, at: 'spend', burst: 'sp', amount: 10, decay: 0, desc: '직전과 다른 기술을 이어 쓰면 올라가요.', color: '초록' },
]);

/* ---------- What a skill does with a keyword ---------- */
export function normalizeSkillKw(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const m = /^([^:：]+)[:：]\s*(생성|쌓기|증폭|소비|소모|gain|amp|spend)\s*(\d)?\s*(?:[(（]([^)）]+)[)）])?(@나)?$/.exec(raw.trim());
    if (!m) return null;
    raw = { name: m[1], role: m[2], n: m[3], effect: m[4], from: m[5] ? 'self' : undefined };
  }
  const key = kwName(raw.name ?? raw.key);
  const role = ROLE_WORD[raw.role] ?? (Object.hasOwn(KW_ROLE, raw.role) ? raw.role : null);
  if (!key || !role) return null;
  const out = { key, role };
  if (role === 'spend') {
    out.effect = EFFECT_WORD[raw.effect] ?? (Object.hasOwn(KW_EFFECT, raw.effect) ? raw.effect : 'power');
    if (raw.from === 'self' || raw.from === 'target') out.from = raw.from;
  } else out.n = int(raw.n, 1, 1, 3);
  return out;
}
/** "잔불:생성2" · "잔불:소비(회복)" — the token in the skill text editor and the label on screen. */
export const kwToken = k => (k ? `${k.key}:${KW_ROLE[k.role]}${k.role === 'spend' ? `(${KW_EFFECT[k.effect]})` : k.n}${k.from === 'self' ? '@나' : ''}` : '');
export function kwSkillText(k, defs = null) {
  if (!k) return '';
  const d = kwDef(defs, k.key);
  if (k.role === 'gain') return `${d?.holder === 'self' ? '내' : '상대'} ${k.key} +${k.n}`;
  if (k.role === 'amp') return `쌓인 ${k.key}이(가) 있으면 +${k.n}`;
  const whose = (k.from ?? d?.holder ?? 'target') === 'self' ? '내' : '상대';
  return `${whose} ${k.key} 모두 소비 → ${{ power: '1개당 위력 +18%', burst: '바로 터뜨림', heal: '1개당 HP 3% 회복', sp: '1개당 기력 5% 회복', shield: '2개 이상이면 보호막', haste: '2개 이상이면 속도 상승' }[k.effect]}`;
}
/** One readable line of the rules of a keyword. */
export function kwRule(d) {
  const at = d.at === 'full' ? `${d.max}개가 되면 저절로 터짐` : `최대 ${d.max}개 · 소비 기술로만 씀`;
  return [`${d.holder === 'self' ? '내게' : '상대에게'} 쌓임`, d.on !== 'skill' ? `${KW_ON[d.on]}${d.element && d.on === 'hit' ? ` (${d.element})` : ''} +1` : '기술로 쌓음', at,
    d.burst !== 'none' ? `터지면 ${d.code ? '특수 효과' : `${KW_BURST[d.burst]}${['damage', 'heal', 'sp'].includes(d.burst) ? ` 최대 ${Math.round(d.amount * d.power)}%` : ''}`}` : '',
    d.dmgIn ? `1개당 받는 피해 +${d.dmgIn}%` : '', d.dmgOut ? `1개당 주는 피해 ${d.dmgOut > 0 ? '+' : ''}${d.dmgOut}%` : '', d.decay ? `턴이 끝나면 -${d.decay}` : ''].filter(Boolean).join(' · ');
}
export const kwText = d => `${d.name} — ${d.desc ? `${d.desc} ` : ''}(${kwRule(d)})`;

/* ---------- A kit that closes its own loop ---------- */
const damaging = k => ['physical', 'magic'].includes(k?.kind);
/**
 * Make sure a sheet's skills use this world's keywords and that whatever is spent is also built (and the other way
 * round). Valid choices made by the sheet builder are kept; the gaps are filled the same way every time. Mutates.
 */
export function fitKeywords(sheet, defs) {
  const skills = sheet?.skills ?? [];
  for (const k of skills) if (k.kw && !kwDef(defs, k.kw.key)) delete k.kw;
  if (!defs?.length || skills.length < 2) return sheet;
  const seed = `${sheet.name ?? ''}`;
  const rank = d => {
    const used = skills.filter(k => k.kw?.key === d.name).length;
    const els = [...(sheet.elements ?? []), sheet.element].filter(Boolean).map(String);
    const fit = d.element && els.some(e => e === d.element || e.includes(d.element)) ? 2 : 0;
    const arch = sheet.archetype === 'tank' && ['hurt', 'guard'].includes(d.on) ? 1 : sheet.archetype === 'trickster' && ['dodge', 'variety'].includes(d.on) ? 1 : 0;
    return used * 4 + fit + arch + (parseInt(hashStr(`${seed}:${d.name}`).slice(0, 4), 36) % 100) / 100;
  };
  const order = defs.slice().sort((a, b) => rank(b) - rank(a));
  const own = order.slice(0, skills.length >= 5 ? 2 : 1);
  // Two keywords at most: a kit spread over everything never gets anywhere.
  for (const k of skills) if (k.kw && !own.some(d => d.name === k.kw.key)) delete k.kw;
  own.forEach((d, i) => {
    const mine = () => skills.filter(k => k.kw?.key === d.name);
    const free = () => skills.filter(k => !k.kw && !['revive', 'cleanse'].includes(k.kind));
    const auto = d.on !== 'skill';
    const atk = () => free().filter(damaging).sort((a, b) => a.power * (a.hits ?? 1) - b.power * (b.hits ?? 1) || a.name.localeCompare(b.name));
    if (!mine().some(k => k.kw.role === 'spend')) {
      const k = atk().at(-1) ?? mine().filter(x => x.kw.role === 'gain' && damaging(x)).slice(1).at(-1);
      if (k && (i === 0 || atk().length > 1 || auto)) k.kw = { key: d.name, role: 'spend', effect: spendFor(sheet, d, seed) };
    }
    if (!mine().some(k => k.kw.role === 'gain') && !(auto && mine().length)) {
      const k = atk()[0] ?? free().find(x => x.kind === 'debuff') ?? free()[0];
      if (k) k.kw = { key: d.name, role: 'gain', n: (k.hits ?? 1) > 1 || k.power >= 75 ? 1 : 2 };
    }
    // A second way to build, on a set-up move, so the loop does not hang on one weak attack.
    if (skills.length >= 3 && mine().filter(k => k.kw.role === 'gain').length < 2) {
      const k = free().find(x => x.kind === 'buff') ?? free().find(x => x.kind === 'guard' || x.kind === 'debuff') ?? (atk().length > 1 ? atk()[0] : null);
      if (k) k.kw = { key: d.name, role: 'gain', n: 1 };
    }
    if (skills.length >= 4 && !mine().some(k => k.kw.role === 'amp')) {
      const k = free().find(x => !damaging(x) && x.kind !== 'heal');
      if (k && mine().length) k.kw = { key: d.name, role: 'amp', n: 2 };
    }
    // Nothing to spend it with, or nothing that builds it: leave the keyword alone.
    const gains = auto || mine().some(k => k.kw.role === 'gain');
    const uses = d.at === 'full' || mine().some(k => k.kw.role === 'spend');
    if (!gains || !uses) for (const k of mine()) delete k.kw;
  });
  return sheet;
}
function spendFor(sheet, d, seed) {
  const by = { tank: ['shield', 'heal'], support: ['heal', 'sp'], burst: ['power', 'burst'], combo: ['burst', 'power'], trickster: ['haste', 'sp'] }[sheet.archetype] ?? ['power', 'burst', 'heal', 'haste'];
  const list = d.at === 'full' ? by.filter(x => x !== 'burst') : by;
  return (list.length ? list : ['power'])[parseInt(hashStr(`${seed}/${d.name}`).slice(0, 4), 36) % Math.max(1, list.length)] ?? 'power';
}
/** "잔불: 생성 2 · 증폭 1 · 소비 1" */
export function kitSummary(sheet, defs) {
  const out = [];
  for (const d of defs ?? []) {
    const n = r => (sheet?.skills ?? []).filter(k => k.kw?.key === d.name && k.kw.role === r).length;
    const parts = Object.entries(KW_ROLE).map(([r, ko]) => (n(r) ? `${ko} ${n(r)}` : '')).filter(Boolean);
    if (parts.length) out.push({ name: d.name, text: parts.join(' · '), auto: d.on !== 'skill' ? KW_ON[d.on] : '' });
  }
  return out;
}

/* ---------- Deeds: how a fight was fought (the material for later growth) ---------- */
export const DEED_KO = { comeback: '빈사에서 역전', flawless: '거의 다치지 않고 승리', breaker: '충전을 끊음', endure: '죽을 고비를 버팀', burst: '키워드를 터뜨림', spend: '키워드를 소비', steal: '상대가 쌓은 것을 되받음', variety: '여러 기술을 섞어 씀', oneTrick: '한 기술만 되풀이', field: '전장을 이용', fieldwin: '전장으로 승부를 냄', react: '키워드와 전장을 엮음', weather: '닥쳐온 위험을 버텨냄', upset: '더 강한 상대를 꺾음', defeat: '패배를 겪음' };
/** Count one finished battle for the player. Pure: same history in, same deeds out. */
export function deedsOf({ history = [], status, name, fighters = [], ratio = 1 }) {
  const ev = history.flatMap(h => h.events ?? []);
  const won = status === 'win' || status === 'success';
  const marks = {};
  const add = (k, n = 1) => { if (n > 0) marks[k] = (marks[k] ?? 0) + n; };
  const me = fighters.find(f => f.name === name);
  const mine = ev.filter(e => e.t === 'use' && e.who === name);
  const hurt = ev.filter(e => e.t === 'hit' && e.target === name);
  const low = Math.min(100, ...hurt.map(e => e.to ?? 100));
  if (won && hurt.length && low <= 20 && !me?.down) add('comeback');
  if (won && mine.length >= 2 && low >= 90) add('flawless');
  if (won && ratio >= 1.35) add('upset');
  if (status === 'lose') add('defeat');
  ev.forEach((e, i) => { if (e.t === 'break' && ev.slice(Math.max(0, i - 3), i).some(x => x.t === 'hit' && x.who === name)) add('breaker'); });
  add('endure', ev.filter(e => e.t === 'endure' && e.who === name).length);
  add('burst', ev.filter(e => e.t === 'kwburst' && e.src === name).length);
  add('spend', ev.filter(e => e.t === 'kwspend' && e.who === name).length);
  add('steal', ev.filter(e => e.t === 'kwspend' && e.who === name && e.steal).length);
  add('field', ev.filter(e => e.t === 'fielduse' && e.who === name).length);
  add('react', ev.filter(e => e.t === 'react' && e.src === name).length);
  add('weather', ev.filter(e => e.t === 'blastsafe' && e.who === name).length);
  const lastHit = ev.filter(e => e.t === 'hit' && e.who === name && e.target !== name).at(-1);
  if (won && lastHit?.label && ev.some(e => e.t === 'fielduse' && e.who === name && e.name === lastHit.label)) add('fieldwin');
  const names = mine.map(e => e.skill);
  if (new Set(names).size >= 4) add('variety');
  if (names.length >= 4 && new Set(names).size === 1) add('oneTrick');
  const keywords = {};
  for (const e of ev) if ((e.t === 'kwburst' && e.src === name) || (e.t === 'kwspend' && e.who === name)) keywords[e.name] = (keywords[e.name] ?? 0) + 1;
  return { marks, keywords };
}
export function deedTotals(list) {
  const marks = {}, keywords = {};
  for (const d of list ?? []) {
    for (const [k, n] of Object.entries(d.marks ?? {})) marks[k] = (marks[k] ?? 0) + n;
    for (const [k, n] of Object.entries(d.keywords ?? {})) keywords[k] = (keywords[k] ?? 0) + n;
  }
  return { marks, keywords, battles: (list ?? []).length };
}
