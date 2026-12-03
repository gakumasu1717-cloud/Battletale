// Mock fights for world keywords: AI against AI, the same kit with and without a keyword, sides swapped.
// Used before a set is accepted: code must not fail, stacks must really be used, and nobody should win by keyword alone.
import { createBattle, resolveTurn } from './engine.js';
import { normalizeProfile, normalizeSheet, DEFAULT_PROFILE } from './catalog.js';
import { fitKeywords, normalizeKeywords } from './keywords.js';

const KIT = [
  { name: '베기', kind: 'physical', power: 55, cost: 10 }, { name: '강타', kind: 'physical', power: 85, cost: 24, cooldown: 1 },
  { name: '흔들기', kind: 'debuff', target: 'enemy', stages: { def: -1 }, cost: 12 }, { name: '가다듬기', kind: 'buff', target: 'self', stages: { pow: 1 }, cost: 12 },
];
const simProfile = () => normalizeProfile({ ...DEFAULT_PROFILE, stats: ['STR', 'INT', 'AGI', 'END', 'SEN', 'LUK'], keywords: [], chart: undefined, elements: undefined });
function fighter(name, side, profile, defs) {
  const el = defs?.[0]?.element;
  const sh = normalizeSheet({ name, hp: 500, sp: 120, tier: profile.tiers[1]?.name, archetype: 'burst', threat: 'elite', stats: { STR: 55, INT: 30, AGI: 50, END: 50, SEN: 45, LUK: 30 }, skills: KIT.map(k => ({ ...k, ...(el && k.kind === 'physical' ? { element: el } : {}) })) }, profile, { side, seed: name });
  sh.id = side === 'ally' ? 'a' : 'e';
  if (defs) fitKeywords(sh, defs);
  return sh;
}
/** One AI-vs-AI fight; returns { winner: 'ally'|'enemy'|null, turns, events, err }. */
export function mockFight(ally, enemy, defs, profile, seed) {
  let b = createBattle({ party: [ally], enemies: [enemy], profile: { ...profile, keywords: defs }, seed, format: 'singles', aiLevel: 'hard', flee: false, initiative: 'normal' });
  const events = [];
  for (let i = 0; i < 24 && b.status === 'active'; i++) { const r = resolveTurn(b, []); b = r.battle; events.push(...r.events); }
  const err = b.fighters.map(f => f.pstate?.__err).find(Boolean) ?? null;
  const pct = s => { const f = b.fighters.find(x => x.side === s); return f.down ? 0 : f.hp / f.maxHp; };
  const a = pct('ally'), e = pct('enemy');
  return { winner: Math.abs(a - e) < 0.02 ? null : a > e ? 'ally' : 'enemy', turns: b.turn - 1, events, err };
}
export function measureKeyword(def, { fights = 40 } = {}) {
  const profile = simProfile();
  const defs = normalizeKeywords([def]);
  if (!defs.length) return { ok: false, rate: 0.5, gained: 0, used: 0, turns: 0, error: '이름이 없어요' };
  let win = 0, gained = 0, used = 0, turns = 0, error = '';
  for (let i = 0; i < fights; i++) {
    const side = i % 2 ? 'enemy' : 'ally';
    const r = mockFight(fighter('가', 'ally', profile, side === 'ally' ? defs : null), fighter('나', 'enemy', profile, side === 'enemy' ? defs : null), defs, profile, `kw:${defs[0].name}:${i >> 1}`);
    win += r.winner === side ? 1 : r.winner === null ? 0.5 : 0;
    gained += r.events.filter(e => e.t === 'kw' && e.delta > 0).length;
    used += r.events.filter(e => e.t === 'kwburst' || e.t === 'kwspend').length;
    turns += r.turns;
    if (r.err && !error) error = `${r.err.hook}: ${r.err.msg}`;
  }
  return { rate: win / fights, gained: gained / fights, used: used / fights, turns: turns / fights, error, ok: !error && gained > 0 && used > 0 };
}
/**
 * Accept, weaken or reject one keyword. Returns { def, notes, m }: def is null when it never works.
 * A keyword should help (that is the point) without deciding the fight by itself.
 */
export function tuneKeyword(def, { top = 0.82 } = {}) {
  const notes = [];
  let d = { ...def };
  let m = measureKeyword(d);
  if (m.error && d.code) { notes.push(`코드 오류라 기본 효과로 바꿈 (${m.error})`); d = { ...d }; delete d.code; m = measureKeyword(d); }
  if (!m.used && d.on !== 'skill') { notes.push('자동으로 쌓일 일이 없어 기술로 쌓도록 바꿈'); d = { ...d, on: 'skill' }; m = measureKeyword(d); }
  for (const p of [0.75, 0.5, 0.35]) {
    if (m.rate <= top || d.power <= p) continue;
    d = { ...d, power: p };
    m = measureKeyword(d);
    notes.push(`너무 세서 효과를 ${Math.round(p * 100)}%로 낮춤`);
  }
  if (m.rate > top && d.code) { notes.push('그래도 너무 세서 코드 대신 기본 효과를 씀'); d = { ...d }; delete d.code; m = measureKeyword(d); }
  if (!m.ok) return { def: null, notes: [...notes, m.error || '모의전에서 한 번도 쓰이지 않음'], m };
  return { def: d, notes, m };
}
