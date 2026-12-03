// BattleTale party-combat engine. Pure functions over plain JSON state, so the
// same input + seed always gives the same result (swipes never reroll).
//
// Strategy layer (Slay the Spire / Darkest Dungeon style):
//  - enemies announce their next action ("intents") before the player commits
//  - big skills need a wind-up turn and can be broken by heavy damage or stuns
//  - front/back rows: melee only reaches the front line while it stands
//  - terrain, initiative (ambush) and intel (how much you know) come from the story
// Physical layer: optional timing grades for the player's attacks and defenses.
import { STATUS, DERIVED, TRAITS, derive, inferItem, elementId, stageKey, typeIn, typesFor } from './catalog.js';
import { kwDef, normalizeKeywords } from './keywords.js';
import { normalizeAwakenings } from './growth.js';
import { normalizeField, tideOf, thingOf, spotOf, thingBlocked, helpsSelf, TIDE_UP, TIDE_DOWN } from './field.js';
import { KEYWORD_HOOKS, evalPassive, SKILL_FX_HOOKS } from './passive.js';
import { makeRng, clamp, clone, norm, pct, num } from './util.js';

const STAGE_MIN = -4, STAGE_MAX = 4;
const stageMul = (s = 0) => (s >= 0 ? (3 + s) / 3 : 3 / (3 - s));
const accMul = (s = 0) => (s >= 0 ? (3 + s) / 3 : 3 / (3 - s));
const DIFF_BASE = { trivial: 95, easy: 80, normal: 60, hard: 40, extreme: 20, impossible: 5 };
const DIFF_POWER = { trivial: 30, easy: 45, normal: 65, hard: 90, extreme: 130, impossible: 160 };
export const DIFF_KO = { trivial: '매우 쉬움', easy: '쉬움', normal: '보통', hard: '어려움', extreme: '매우 어려움', impossible: '불가능' };
export const GRADE_ATTACK = { perfect: 1.0, good: 1, miss: 0.75 };       // perfect also forces a critical
export const GRADE_DEFENSE = { perfect: 0, good: 0.6, miss: 1.1 };

/* ---------- Battle creation ---------- */
export function createBattle({ party = [], allies = [], enemies = [], profile, seed, place = '', flee = true, length = 1, title = '', terrain = [], initiative = 'normal', format = 'multi', aiLevel = 'hard', costScale = 1, dealMul = 1, takeMul = 1, customPassives = true, field = null }) {
  const fighters = [];
  const add = (sheet, side, persistent) => {
    const f = clone(sheet);
    delete f.sprites; // stage art is looked up by the panel, never copied into the saved battle
    // Registered characters have no fixed part to play: friend today, foe tomorrow, under the same rules either way.
    if (f.codexId) f.threat = 'normal';
    if (f.awakenings) f.awakenings = normalizeAwakenings(f.awakenings);
    f.side = side;
    f.persistent = !!persistent;
    f.derived = derive(f, profile);
    f.stages = {};
    f.cds = {};
    f.pstate = {};
    f.kw = {};
    f.guard = false;
    f.down = f.hp <= 0;
    f.out = null;
    f.statuses = (f.statuses ?? []).filter(s => STATUS[s.id]);
    f.taunter = null;
    f.enraged = false;
    f.charging = null;
    f.staggered = false;
    f.used = {};
    f.protectChain = 0;
    f.row = f.row === 'back' ? 'back' : 'front';
    // Resource: rank-and-file enemies fight without one (free skills, cooldowns still apply);
    // the player's side and major enemies (elite/boss/registered) pay scaled costs.
    f.noSp = side === 'enemy' && !['elite', 'boss'].includes(f.threat) && !f.codexId;
    const scale = Math.max(0.25, Math.min(3, Number(costScale) || 1));
    f.skills = (f.skills ?? []).map(k => { const base = k.baseCost ?? k.cost ?? 0; return { ...k, baseCost: base, cost: f.noSp ? 0 : Math.round(base * scale) }; });
    f.intel = side === 'ally' ? 2 : (f.intel ?? 1);
    f.revealed = [];
    if (fighters.some(o => o.id === f.id)) f.id = `${f.id}_${fighters.length}`;
    fighters.push(f);
  };
  party.forEach(s => add(s, 'ally', true));
  allies.forEach(s => add(s, 'ally', false));
  enemies.forEach(s => add(s, 'enemy', false));
  disambiguate(fighters);
  // Singles: one fighter per side on the field, the rest wait on the bench.
  if (format === 'singles') for (const side of ['ally', 'enemy']) {
    let lead = false;
    for (const f of fighters.filter(x => x.side === side)) { if (!lead && !f.down) { lead = true; f.bench = false; } else f.bench = true; f.row = 'front'; }
  }
  // Nobody stands alone in the back row.
  for (const side of ['ally', 'enemy']) {
    const team = fighters.filter(f => f.side === side);
    if (team.length && !team.some(f => f.row === 'front')) team.sort((a, b) => b.derived.def - a.derived.def)[0].row = 'front';
  }

  const ref = list => {
    const xs = list.filter(f => f.maxHp > 0);
    const hp = xs.reduce((a, f) => a + f.maxHp, 0) / Math.max(1, xs.length);
    const st = xs.reduce((a, f) => a + avgDerived(f), 0) / Math.max(1, xs.length);
    return { hp, st };
  };
  const allyList = fighters.filter(f => f.side === 'ally');
  const basis = ref(allyList.length ? allyList : fighters);
  const hpPerStat = profile.hpPerStat ?? clamp(basis.hp / Math.max(1, basis.st), 2, 80);
  const b = {
    id: `b${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
    seed: String(seed ?? Math.random()),
    turn: 1, status: 'active', title, place, flee: flee !== false, fleeTries: 0, aiLevel,
    // Type effectiveness itself is compressed (×2→×1.5, ×4→×2, ×0.5→×0.75, ×0.25→×0.5),
    // so both world and Pokémon rules share the clean full base damage scale.
    scale: (hpPerStat / 3.5) * clamp(num(length, 1), 0.3, 3),
    dealMul: clamp(num(dealMul, 1), 0.1, 10),
    takeMul: clamp(num(takeMul, 1), 0, 10),
    refStat: Math.max(1, ref(fighters).st),
    initiative: ['player', 'enemy'].includes(initiative) ? initiative : 'normal',
    chart: profile.chart ?? null, stab: profile.stab ?? 1.2, typeSystem: profile.typeSystem ?? 'world',
    terrain: [],
    fighters,
    intents: {},
    format: format === 'singles' ? 'singles' : 'multi',
    customPassives: customPassives !== false,
    keywords: normalizeKeywords(profile.keywords),
    field: field ? { ...normalizeField(field), since: 1 } : null,
  };
  if (b.field && !b.field.things) b.field = null;
  for (const t of (terrain ?? []).slice(0, 4)) applyTerrain(b, t);
  b.startEvents = [];
  for (const f of b.fighters.filter(onField)) entryTrait(b, f, b.startEvents);
  planIntents(b);
  return b;
}

/* ---------- World keywords (src/keywords.js): stacks on a fighter, f.kw = { name: count } ---------- */
/** Keywords a fighter actually plays with: those its skills mention. Only they build by themselves. */
export const kwOwned = (b, f) => (b?.keywords ?? []).filter(d => (f?.skills ?? []).some(k => k.kw?.key === d.name)).map(d => kwTuned(f, d));
/** A keyword as this fighter uses it: an awakening may change its knobs for them alone. */
export function kwTuned(f, d) {
  const tune = (f?.awakenings ?? []).filter(a => a.type === 'kw' && a.kw === d?.name);
  return tune.length ? { ...d, ...(tune.some(a => a.set.burst) ? { code: undefined } : {}), ...Object.assign({}, ...tune.map(a => a.set)) } : d;
}
export const kwCount = (f, name) => Number(f?.kw?.[name] ?? 0) || 0;
/** Whose stacks a spending skill uses: the keyword's usual holder unless the skill says otherwise. */
const kwFrom = (d, kw) => kw.from ?? (d.holder === 'self' ? 'self' : 'target');
/** Power a spending skill gets from the stacks it is about to use. */
export function kwPowerMul(b, a, t, skill) {
  const kw = skill?.kw;
  if (kw?.role !== 'spend' || kw.effect !== 'power') return 1;
  const d = kwDef(b?.keywords, kw.key);
  if (!d) return 1;
  return Math.min(1.8, 1 + kwCount(kwFrom(d, kw) === 'self' ? a : t, d.name) * 0.18 * d.power);
}
function kwChange(b, holder, d, delta, src, ev) {
  if (!active(holder) || !d || !delta) return 0;
  d = kwTuned(d.holder === 'self' ? holder : src ?? holder, d);
  holder.kw ??= {};
  const before = kwCount(holder, d.name);
  const now = clamp(before + delta, 0, d.max);
  if (now === before) return 0;
  if (now) holder.kw[d.name] = now; else delete holder.kw[d.name];
  ev.push({ t: 'kw', who: holder.name, name: d.name, delta: now - before, now, max: d.max, src: src?.name ?? holder.name });
  if (d.at === 'full' && delta > 0 && now >= d.max && !b._kwBusy) kwBurst(b, holder, d, src, ev);
  return now - before;
}
/** Automatic build-up: once per turn for each keyword and holder, so multi-hits and area moves cannot flood it. */
function kwAuto(b, owner, on, ev, { target = null, element = null } = {}) {
  if (!b.keywords?.length || !active(owner)) return;
  for (const d of kwOwned(b, owner)) {
    if (d.on !== on) continue;
    if (d.element && on === 'hit' && norm(elementId(d.element)) !== norm(elementId(element ?? 'none'))) continue;
    const holder = d.holder === 'self' ? owner : target;
    if (!holder || (d.holder === 'target' && holder.side === owner.side)) continue;
    const mark = (owner._kwAuto ??= {});
    const key = d.name + '>' + holder.id;
    if (mark[key]) continue;
    mark[key] = 1;
    kwChange(b, holder, d, 1, owner, ev);
  }
}
/** A keyword going off. The stacks are used up; its own code decides what happens, else its template effect. */
function kwBurst(b, holder, d, src, ev) {
  d = kwTuned(d.holder === 'self' ? holder : src ?? holder, d);
  const n = kwCount(holder, d.name);
  if (!n || b._kwBusy) return;
  b._kwBusy = true;
  try {
    delete holder.kw[d.name];
    ev.push({ t: 'kwburst', who: holder.name, name: d.name, n, src: src?.name ?? holder.name });
    const foe = src && src !== holder ? src : foesOf(b, holder)[0] ?? null;
    if (d.code && b.customPassives !== false) {
      const rng = makeRng(`${b.seed}:kw:${b.turn}:${holder.id}:${d.name}:${ev.length}`);
      const r = runCoded('onBurst', b, holder, { target: foe, stacks: n, spent: n }, rng, ev, { name: d.name, code: d.code, enabled: true, keyword: d });
      if (r) return;
    }
    const part = (n / d.max) * d.power;
    const winner = d.holder === 'self' ? holder : src ?? holder;   // who profits from it
    if (d.burst === 'damage') kwHurt(b, d.holder === 'self' ? foe : holder, winner, d.amount * part, d.name, ev);
    else if (d.burst === 'heal') kwHeal(b, winner, d.amount * part, ev);
    else if (d.burst === 'sp') winner.sp = Math.min(winner.maxSp, winner.sp + Math.round(winner.maxSp * d.amount * part / 100));
    else if (d.burst === 'shield') addStatus(winner, { id: 'shield', turns: 2 }, ev, winner);
    else if (d.burst === 'vulnerable') addStatus(d.holder === 'self' ? foe : holder, { id: 'vulnerable', turns: 2 }, ev, winner);
    else if (d.burst === 'haste') kwStage(winner, 'spd', 1, ev);
    else if (d.burst === 'slow') kwStage(d.holder === 'self' ? foe : holder, 'spd', -1, ev);
  } finally { b._kwBusy = false; }
}
function kwHurt(b, t, src, pctHp, label, ev) {
  if (!active(t)) return;
  const cap = t.isBoss || t.threat === 'boss' ? 7 : 14;
  const use = Math.min(pctHp, Math.max(0, cap - (t._kwHurtTurn ?? 0)));
  if (use <= 0) return;
  t._kwHurtTurn = (t._kwHurtTurn ?? 0) + use;
  const mul = (t.side === 'enemy' ? b.dealMul : b.takeMul) ?? 1;
  const dmg = Math.round(t.maxHp * use / 100 * mul);
  if (dmg > 0) applyDamage(b, src ?? t, t, dmg, ev, { label, _fromPassive: true });
}
function kwHeal(b, f, pctHp, ev) {
  const use = Math.min(pctHp, Math.max(0, 25 - (f._pHealTurn ?? 0)));
  if (use <= 0 || !active(f)) return;
  f._pHealTurn = (f._pHealTurn ?? 0) + use;
  heal(f, Math.max(1, Math.round(f.maxHp * use / 100)), ev);
}
function kwStage(f, key, delta, ev) {
  if (!active(f)) return;
  const before = f.stages[key] ?? 0;
  f.stages[key] = clamp(before + delta, STAGE_MIN, STAGE_MAX);
  if (f.stages[key] !== before) ev.push({ t: 'stage', who: f.name, stat: key, delta: f.stages[key] - before });
}
/** What a used skill does with its keyword, after it resolved. `landed`: targets an attack connected with (or a non-attack reached). */
function kwSkill(b, f, skill, landed, ev) {
  const kw = skill.kw;
  const d = kw && kwDef(b.keywords, kw.key);
  if (!d || !active(f)) return;
  const attack = ['physical', 'magic'].includes(skill.kind);
  if (attack && !landed.length) return;
  const foes = landed.filter(t => t.side !== f.side);
  if (kw.role === 'gain' || kw.role === 'amp') {
    const holders = d.holder === 'self' ? [f] : foes.length ? foes : attack ? [] : foesOf(b, f).slice(0, 1);
    for (const h of holders) if (kw.role === 'gain' || kwCount(h, d.name) > 0) kwChange(b, h, d, kw.n, f, ev);
    return;
  }
  const from = kwFrom(d, kw);
  const pool = from === 'self' ? [f] : foes.length ? foes : attack ? [] : foesOf(b, f).slice(0, 1);
  let total = 0;
  for (const h of pool) {
    const n = kwCount(h, d.name);
    if (!n) continue;
    total += n;
    ev.push({ t: 'kwspend', who: f.name, target: h.name, name: d.name, n, effect: kw.effect, ...(from === 'self' && d.holder === 'target' ? { steal: true } : {}) });
    if (kw.effect === 'burst') kwBurst(b, h, d, f, ev); else delete h.kw[d.name];
  }
  if (!total) return;
  awakenOn(b, f, 'spend', ev);
  if (kw.effect === 'heal') kwHeal(b, f, total * 3 * d.power, ev);
  else if (kw.effect === 'sp') { const g = Math.round(f.maxSp * Math.min(30, total * 5) * d.power / 100); f.sp = Math.min(f.maxSp, f.sp + g); if (g) ev.push({ t: 'sp', who: f.name, amount: g }); }
  else if (kw.effect === 'shield' && total >= 2) addStatus(f, { id: 'shield', turns: 2 }, ev, f);
  else if (kw.effect === 'haste' && total >= 2) kwStage(f, 'spd', 1, ev);
}

/* ---------- Awakened traits (src/growth.js) ---------- */
function traitMet(b, f, foe, a, skill) {
  switch (a.when) {
    case 'lowHp': return f.hp <= f.maxHp * 0.4;
    case 'highHp': return f.hp >= f.maxHp * 0.8;
    case 'tide': return !!skill && tideHit(tideOf(b)?.up, skill);
    case 'spot': return !!spotOf(b, f);
    case 'afterField': return f.fieldTurn != null && b.turn - f.fieldTurn <= 1;
    case 'variety': return !!skill && !skill.basic && !!f.lastSkill && f.lastSkill !== skill.name;
    case 'opening': return b.turn <= 2;
    case 'foeStatus': return (foe?.statuses ?? []).some(s => !STATUS[s.id]?.good);
    case 'foeKw': return kwCount(foe, a.kw) >= a.n;
    case 'selfKw': return kwCount(f, a.kw) >= a.n;
    default: return true;
  }
}
/** Damage multiplier from both sides' traits, kept in a narrow band however many there are. */
export function traitMul(b, a, t, skill) {
  let out = 0, inn = 0;
  for (const x of a?.awakenings ?? []) if (x.type === 'trait') { if (!x.on && x.gain.dmg && traitMet(b, a, t, x, skill)) out += x.gain.dmg; out -= x.cost.give; }
  if (t !== a) for (const x of t?.awakenings ?? []) if (x.type === 'trait') { if (!x.on && x.gain.ward && traitMet(b, t, a, x, skill)) inn -= x.gain.ward; inn += x.cost.take; }
  return (1 + clamp(out, -25, 40) / 100) * (1 + clamp(inn, -30, 30) / 100);
}
/** Traits that answer to something happening: once per turn each. */
function awakenOn(b, f, on, ev) {
  if (!active(f)) return;
  for (const x of f.awakenings ?? []) {
    if (x.type !== 'trait' || x.on !== on) continue;
    const used = (f._awTurn ??= {});
    if (used[x.name]) continue;
    used[x.name] = 1;
    ev.push({ t: 'awaken', who: f.name, name: x.name });
    if (x.gain.heal) kwHeal(b, f, x.gain.heal, ev);
    if (x.gain.sp && f.maxSp) { const g = Math.min(f.maxSp - f.sp, Math.round(f.maxSp * x.gain.sp / 100)); if (g > 0) { f.sp += g; ev.push({ t: 'sp', who: f.name, amount: g }); } }
    if (x.gain.kw) { const d = kwDef(b.keywords, x.gain.kw); const h = d && (d.holder === 'self' ? f : foesOf(b, f)[0]); if (h) kwChange(b, h, d, 1, f, ev); }
  }
}

/* ---------- Battlefield (src/field.js) ---------- */
const tideHit = (key, skill) => {
  if (!key) return false;
  const pow = (skill.power ?? 0) * (skill.hits ?? 1);
  if (key === 'light') return pow <= 60;
  if (key === 'heavy') return pow >= 75;
  if (key === 'melee' || key === 'ranged') return (skill.range ?? 'melee') === key;
  if (key === 'physical' || key === 'magic') return skill.kind === key;
  return key.startsWith('el:') && norm(elementId(key.slice(3))) === norm(elementId(skill.element ?? 'none'));
};
/** What the field does to this attack right now: the turn's tide, and the spots both sides hold. */
export function fieldMul(b, a, t, skill) {
  if (!b?.field) return 1;
  const tide = tideOf(b);
  let m = tide ? (tideHit(tide.up, skill) ? TIDE_UP : 1) * (tideHit(tide.down, skill) ? TIDE_DOWN : 1) : 1;
  const mine = spotOf(b, a), theirs = spotOf(b, t);
  if (mine) m *= 1 + mine.out / 100;
  if (theirs && t !== a) m *= 1 - theirs.in / 100;
  return m;
}
function useField(b, f, a, rng, ev) {
  const t = thingOf(b, a.thing);
  const why = thingBlocked(b, f, t);
  if (why) {
    // Someone was faster: the turn is not lost, the fighter falls back on a plain attack.
    ev.push({ t: 'fieldlate', who: f.name, name: String(a.thing ?? '').slice(0, 14), why });
    return useSkill(b, f, basicAttack(f, b.attackName), a.target, rng, ev, a);
  }
  f.fieldTurn = b.turn;
  awakenOn(b, f, 'fielduse', ev);
  if (t.kind === 'spot') {
    const old = spotOf(b, f);
    if (old) old.owner = null;
    t.owner = f.id;
    f.guard = true;
    ev.push({ t: 'fielduse', who: f.name, name: t.name, kind: 'spot', side: f.side });
    return;
  }
  t.used = true;
  const pool = foesOf(b, f);
  const want = findFighter(b, a.target, { side: f.side === 'ally' ? 'enemy' : 'ally' });
  const list = helpsSelf(t) ? [f] : t.area ? pool : [pool.includes(want) ? want : pool.slice().sort((x, y) => x.hp - y.hp)[0]].filter(Boolean);
  ev.push({ t: 'fielduse', who: f.name, name: t.name, kind: 'object', side: f.side, effect: t.effect, targets: list.map(x => x.name) });
  for (const r of list) {
    if (!active(r)) continue;
    if (t.effect === 'heal') { heal(r, Math.round(r.maxHp * t.amount / 100), ev); continue; }
    if (t.effect === 'shield') { addStatus(r, { id: 'shield', turns: 2 }, ev, f); continue; }
    if (t.effect === 'slow') { kwStage(r, 'spd', -1, ev); applyDamage(b, f, r, fieldDamage(b, f, r, 4, t), ev, { label: t.name, rng }); continue; }
    if (t.effect !== 'damage') { applyDamage(b, f, r, fieldDamage(b, f, r, 5, t), ev, { label: t.name, rng }); if (active(r) && (t.effect !== 'stun' || rng.chance(0.5))) addStatus(r, { id: t.effect, turns: t.effect === 'stun' ? 1 : 2 }, ev, f); continue; }
    let pctHp = t.area && list.length > 1 ? t.amount * 0.75 : t.amount;
    const d = t.react ? kwDef(b.keywords, t.react) : null;
    const n = d ? kwCount(r, d.name) : 0;
    if (n >= 2) { delete r.kw[d.name]; pctHp *= 1.5; ev.push({ t: 'react', who: r.name, name: t.name, kw: d.name, n, src: f.name }); }
    applyDamage(b, f, r, fieldDamage(b, f, r, pctHp, t), ev, { label: t.name, element: t.element ?? null, rng });
  }
}
/**
 * Worth about as much as a good move of the one using it (free of cost, once), kept within a band of the target's max HP
 * so it fits short and long fights alike; less on bosses and against clearly stronger foes.
 */
function fieldDamage(b, f, t, pctHp) {
  const gap = avgDerived(f) < avgDerived(t) * 0.6 ? 0.6 : 1;
  const mul = (t.side === 'enemy' ? b.dealMul : b.takeMul) ?? 1;
  if (!mul) return 0;
  const band = t.maxHp * pctHp / 100 * mul;
  const base = clamp(estimate({ ...b, field: null }, f, t, basicAttack(f)) * pctHp / 6.5, band * 0.6, band * 2);
  return Math.max(1, Math.round(base * (t.threat === 'boss' ? 0.6 : 1) * gap));
}
/** A heavy blow throws the one holding a spot off it. */
function knockOff(b, src, t, dmg, ev) {
  const s = b.field && src && src.side !== t.side && dmg >= t.maxHp * 0.24 ? spotOf(b, t) : null;
  if (s) { s.owner = null; ev.push({ t: 'spotlost', who: t.name, name: s.name, by: src.name }); }
}
function fieldTurnEnd(b, ev, rng) {
  const fd = b.field;
  if (!fd || b.status !== 'active') return;
  for (const s of fd.things) if (s.kind === 'spot' && s.owner && !onField(byId(b, s.owner))) s.owner = null;
  let shift = !fd.shifted && !!fd.next && b.fighters.some(f => f.threat !== 'minion' && !f.down && f.hp <= f.maxHp * 0.5);
  if (fd.timer) {
    fd.timer.left -= 1;
    if (fd.timer.left > 0) ev.push({ t: 'timer', name: fd.timer.name, left: fd.timer.left });
    else {
      const tm = fd.timer;
      fd.timer = null;
      ev.push({ t: 'blast', name: tm.name });
      if (tm.amount) for (const f of b.fighters.filter(onField)) {
        if (f.guard || (tm.safe && spotOf(b, f)?.name === tm.safe)) { ev.push({ t: 'blastsafe', who: f.name, name: tm.name }); continue; }
        const mul = (f.side === 'enemy' ? b.dealMul : b.takeMul) ?? 1;
        // The field never finishes anyone off by itself.
        const dmg = Math.min(f.hp - 1, Math.round(f.maxHp * tm.amount / 100 * mul * (f.threat === 'boss' ? 0.7 : 1)));
        if (dmg > 0) applyDamage(b, f, f, dmg, ev, { label: tm.name, rng });
      }
      if (fd.next && !fd.shifted) shift = true;
    }
  }
  if (shift) {
    Object.assign(fd, fd.next, { next: null, shifted: true, since: b.turn + 1 });
    ev.push({ t: 'shift', desc: fd.desc });
  }
}
const FIELD_STATUS = { blind: 5, stun: 20, burn: 8, bleed: 8, vulnerable: 12 };
/** The AI's view of the field: what each thing is worth this turn, and whether something is about to hit everyone. */
function fieldOptions(b, f, hard) {
  const out = [];
  const foes = foesOf(b, f), hpRate = f.hp / f.maxHp;
  const tm = b.field.timer;
  const soon = tm && tm.left === 1 && tm.amount;
  // How many more exchanges this fight is likely to last: holding ground only pays off when there are some.
  const top = (x, y) => Math.max(1, estimate(b, x, y, basicAttack(x)), ...x.skills.filter(k => ['physical', 'magic'].includes(k.kind) && k.cost <= x.sp).map(k => estimate(b, x, y, k)));
  const left = foes.length ? Math.min(Math.max(...foes.map(x => x.hp / top(f, x))), f.hp / Math.max(1, ...foes.map(x => top(x, f)))) : 1;
  for (const t of b.field.things) {
    if (thingBlocked(b, f, t)) continue;
    // One of us going for it is enough.
    if (Object.entries(b.intents ?? {}).some(([id, it]) => id !== f.id && it.type === 'field' && it.thing === t.name && byId(b, id)?.side === f.side)) continue;
    let score = 0, target = null;
    if (t.kind === 'spot') {
      if (spotOf(b, f)) continue;
      score = 22 + t.out + (hpRate > 0.3 ? 6 : -10) + (soon && tm.safe === t.name ? tm.amount * 2.5 : 0) - (b.turn > 6 ? 8 : 0);
      if (foes.some(x => x.charging)) score += 14;
      score *= clamp((left - 2) / 3, 0, 1.2);
    } else if (t.effect === 'heal') score = hpRate < 0.6 ? (1 - hpRate) * 70 : 0;
    else if (t.effect === 'shield') score = foes.some(x => x.charging) ? 40 : hpRate < 0.6 ? 26 : 8;
    else {
      const list = t.area ? foes : [foes.slice().sort((x, y) => x.hp - y.hp)[0]].filter(Boolean);
      target = list[0]?.id ?? null;
      for (const x of list) {
        const n = t.react ? kwCount(x, t.react) : 0;
        const dmg = fieldDamage(b, f, x, t.effect === 'damage' ? t.amount * (n >= 2 ? 1.5 : 1) : 5);
        score += Math.min(1, dmg / Math.max(1, x.hp)) * 100 + (dmg >= x.hp ? 35 : 0) + (FIELD_STATUS[t.effect] ?? 0) + (t.effect === 'slow' && stat(x, 'spd') > stat(f, 'spd') ? 6 : 0) + (x.charging && t.effect === 'stun' ? 25 : 0);
      }
      if (!t.area) score += 4;
    }
    if (score > 0) out.push({ type: 'field', thing: t.name, target, score: hard ? score : score * 0.7 });
  }
  if (soon && !f.guard && !(tm.safe && spotOf(b, f)?.name === tm.safe) && left > 2.5) out.push({ type: 'defend', score: tm.amount * 1.6 + (hpRate < 0.4 ? 14 : 0) + (foes.some(x => x.charging) ? 15 : 0) });
  return out;
}

export const POKEMON_DAMAGE = 0.68;

/** Traits & custom passives that fire when a fighter enters the field (battle start, switch-in, send-out). */
function entryTrait(b, f, ev) {
  if (f.trait === 'intimidate') {
    for (const o of b.fighters.filter(x => x.side !== f.side && onField(x))) {
      const before = o.stages.pow ?? 0;
      o.stages.pow = clamp(before - 1, STAGE_MIN, STAGE_MAX);
      if (o.stages.pow !== before) ev.push({ t: 'stage', who: o.name, stat: 'pow', delta: -1, trait: 'intimidate', src: f.name });
    }
  }
  const rng = makeRng(`${b.seed}:entry:${b.turn}:${f.id}`);
  triggerPassive('battleStart', b, f, {}, rng, ev);
}

/**
 * Run a fighter's LLM-coded effects for a hook: the signature passive, plus the extra effect of the skill being used
 * (onUse / beforeAttack / afterAttack only, and only the attacker's own skill). Per-turn caps are shared by all of a
 * fighter's code, so stacking several coded skills can't break them. Damage modifiers combine.
 */
function triggerPassive(hook, b, f, extra, rng, ev) {
  if (extra?._fromPassive || b?.customPassives === false || !f) return null;
  if (!active(f) && hook !== 'beforeHit' && hook !== 'onAllyDown') return null;
  const sources = [];
  if (f.customPassive?.enabled) sources.push(f.customPassive);
  for (const a of f.awakenings ?? []) if (a.type === 'code' && a.code) sources.push({ name: a.name, code: a.code, enabled: true });
  const sk = extra?.skill;
  if (sk?.customFx?.enabled && SKILL_FX_HOOKS.includes(hook) && (f.skills ?? []).some(k => k.name === sk.name)) sources.push({ ...sk.customFx, name: sk.customFx.name || sk.name });
  // World keywords with code of their own act through whoever holds the stacks.
  if (f.kw && KEYWORD_HOOKS.includes(hook)) for (const d of b.keywords ?? []) if (d.code && kwCount(f, d.name)) sources.push({ name: d.name, code: d.code, enabled: true, keyword: d, stacks: kwCount(f, d.name) });
  let out = null;
  for (const cp of sources) {
    const r = runCoded(hook, b, f, cp.keyword ? { ...extra, stacks: cp.stacks } : extra, rng, ev, cp);
    if (!r) continue;
    out = out ? { ops: { ...r.ops, dmgMul: out.ops.dmgMul * r.ops.dmgMul, dmgFlatPct: out.ops.dmgFlatPct + r.ops.dmgFlatPct }, willEndure: out.willEndure || r.willEndure } : r;
  }
  if (out) out.ops.dmgMul = clamp(out.ops.dmgMul, 0.6, 1.5);
  return out;
}

function runCoded(hook, b, f, extra, rng, ev, cp) {
  const res = evalPassive(hook, b, f, extra, rng, cp);
  if (res?.error) {
    // Remember the first runtime error per fighter; the host reports it once (trace + badge on the sheet).
    f.pstate ??= {};
    if (!f.pstate.__err) f.pstate.__err = { hook, msg: String(res.error).slice(0, 160), turn: b.turn ?? 0, source: cp === f.customPassive ? 'passive' : cp.name, code: cp.code };
    return null;
  }
  if (!res || !res.ops) return null;
  const ops = res.ops;

  const hasDmgMod = (hook === 'beforeAttack' || hook === 'beforeHit') && (Math.abs(ops.dmgMul - 1) >= 0.005 || (hook === 'beforeAttack' && ops.dmgFlatPct !== 0));
  const willEndure = hook === 'beforeHit' && ops.endure && !!extra?.fatal && !f.pstate?.__endured;
  const willHeal = ops.healPct > 0 && active(f) && (f._pHealTurn ?? 0) < 25;
  const willSp = ops.spPct !== 0 && active(f) && f.maxSp > 0 && (f._pSpTurn ?? 0) < 30;
  const willStage = ops.stages.length > 0 && (f._pStageTurn ?? 0) < 2;
  const willStatus = ops.statuses.length > 0 && (f._pStatusTurn ?? 0) < 2;
  const willCounter = hook === 'afterHit' && ops.counterPct > 0 && (f._pCounterTurn ?? 0) < 20 && extra?.attacker && extra.attacker !== f && active(extra.attacker);
  const willLog = ops.logs.length > 0;
  const willKw = ops.kws.length > 0 && !b._kwBusyCode;
  const willHurt = ops.hurtPct > 0 && !!cp.keyword;

  if (hasDmgMod || willEndure || willHeal || willSp || willStage || willStatus || willCounter || willLog || willHurt) {
    ev.push({ t: 'passive', who: f.name, name: cp.name || '고유 특성', msg: ops.logs.join(' · ') });
  }

  if (willHeal && !willEndure) {
    const capLeft = Math.max(0, 25 - (f._pHealTurn ?? 0));
    const usePct = Math.min(ops.healPct, capLeft);
    if (usePct > 0) {
      f._pHealTurn = (f._pHealTurn ?? 0) + usePct;
      heal(f, Math.max(1, Math.round(f.maxHp * usePct / 100)), ev);
    }
  }
  if (willSp) {
    const capLeft = Math.max(0, 30 - (f._pSpTurn ?? 0));
    const useAbs = Math.min(Math.abs(ops.spPct), capLeft);
    const signed = Math.sign(ops.spPct) * useAbs;
    if (signed !== 0) {
      f._pSpTurn = (f._pSpTurn ?? 0) + useAbs;
      const delta = Math.round(f.maxSp * signed / 100);
      if (delta !== 0) f.sp = clamp(f.sp + delta, 0, f.maxSp);
    }
  }
  if (willStage) {
    for (const st of ops.stages) {
      if ((f._pStageTurn ?? 0) >= 2) break;
      const list = st.who === 'self' ? [f]
        : st.who === 'target' ? [extra?.target ?? extra?.attacker].filter(Boolean)
        : st.who === 'foes' ? foesOf(b, f)
        : st.who === 'allies' ? alliesOf(b, f) : [];
      let applied = false;
      for (const r of list) {
        if (!active(r)) continue;
        const before = r.stages[st.stat] ?? 0;
        r.stages[st.stat] = clamp(before + st.delta, STAGE_MIN, STAGE_MAX);
        if (r.stages[st.stat] !== before) {
          ev.push({ t: 'stage', who: r.name, stat: st.stat, delta: r.stages[st.stat] - before });
          applied = true;
        }
      }
      if (applied) f._pStageTurn = (f._pStageTurn ?? 0) + 1;
    }
  }
  if (willStatus) {
    for (const st of ops.statuses) {
      if ((f._pStatusTurn ?? 0) >= 2) break;
      const r = st.who === 'self' ? f : (extra?.target ?? extra?.attacker);
      if (active(r)) {
        f._pStatusTurn = (f._pStatusTurn ?? 0) + 1;
        if (rng.chance(st.chance / 100)) addStatus(r, { id: st.id, turns: st.turns }, ev, f);
      }
    }
  }
  if (willCounter) {
    const capLeft = Math.max(0, 20 - (f._pCounterTurn ?? 0));
    const usePct = Math.min(ops.counterPct, capLeft);
    if (usePct > 0) {
      f._pCounterTurn = (f._pCounterTurn ?? 0) + usePct;
      const cdmg = Math.max(1, Math.round(extra.attacker.maxHp * usePct / 100));
      applyDamage(b, f, extra.attacker, cdmg, ev, { label: cp.name || '반격', _fromPassive: true, rng });
    }
  }
  // Coded changes to world keywords: at most 4 stacks moved per fighter and turn, and never a chain of bursts from code.
  if (willKw) {
    for (const k of ops.kws) {
      const d = kwDef(b.keywords, k.name);
      const r = k.who === 'self' ? f : extra?.target ?? extra?.attacker ?? null;
      const left = 4 - (f._pKwTurn ?? 0);
      if (!d || !r || left <= 0) continue;
      const delta = clamp(k.delta, -left, left);
      f._pKwTurn = (f._pKwTurn ?? 0) + Math.abs(delta);
      b._kwBusyCode = true;
      try { kwChange(b, r, d, delta, f, ev); } finally { delete b._kwBusyCode; }
    }
  }
  if (willHurt) {
    const foe = extra?.target ?? extra?.attacker ?? foesOf(b, f)[0] ?? null;
    if (cp.keyword.holder === 'self') kwHurt(b, foe, f, ops.hurtPct * cp.keyword.power, cp.name, ev);
    else kwHurt(b, f, foe, ops.hurtPct * cp.keyword.power, cp.name, ev);
  }
  return { ops, willEndure };
}

function applyTerrain(b, t) {
  if (!t) return;
  const side = ['ally', 'enemy'].includes(t.side) ? t.side : 'all';
  const stages = {};
  for (const [k, v] of Object.entries(t.stages ?? {})) { const key = stageKey(k) ?? k; const n = clamp(Math.round(num(v)), -1, 1); if (n && (DERIVED.includes(key) || key === 'eva')) stages[key] = n; }
  for (const f of b.fighters) if (side === 'all' || f.side === side) for (const [k, v] of Object.entries(stages)) f.stages[k] = clamp((f.stages[k] ?? 0) + v, STAGE_MIN, STAGE_MAX);
  b.terrain.push({ side, stages, desc: String(t.desc ?? t.name ?? '').slice(0, 80) });
}

function disambiguate(fighters) {
  const counts = {};
  for (const f of fighters) counts[f.name] = (counts[f.name] ?? 0) + 1;
  const seen = {};
  for (const f of fighters) {
    if (counts[f.name] > 1) { seen[f.name] = (seen[f.name] ?? 0) + 1; f.name = `${f.name} ${String.fromCharCode(64 + seen[f.name])}`; }
  }
}

const avgDerived = f => ['pow', 'mag', 'def', 'res', 'spd'].reduce((a, k) => a + (f.derived?.[k] ?? 0), 0) / 5;
export const active = f => f && !f.down && !f.out;            // still in the fight (field or bench)
export const onField = f => active(f) && !f.bench;              // can act and be targeted
export const foesOf = (b, f) => b.fighters.filter(o => o.side !== f.side && onField(o));
export const alliesOf = (b, f) => b.fighters.filter(o => o.side === f.side && onField(o));
export const benchOf = (b, side) => b.fighters.filter(o => o.side === side && active(o) && o.bench);
const downedAllies = (b, f) => b.fighters.filter(o => o.side === f.side && o.down && !o.out);
export const byId = (b, id) => b.fighters.find(f => f.id === id);

export function findFighter(b, raw, { side = null, includeDown = false, bench = false } = {}) {
  if (!raw) return null;
  const k = norm(raw);
  const pool = b.fighters.filter(f => (!side || f.side === side) && (includeDown || (bench ? active(f) && f.bench : onField(f))));
  return pool.find(f => f.id === raw) ?? pool.find(f => norm(f.name) === k)
    ?? pool.find(f => norm(f.name).includes(k) || (k.length >= 2 && k.includes(norm(f.name)))) ?? null;
}

export function findSkill(f, raw) {
  if (!raw) return null;
  const k = norm(raw);
  return f.skills.find(s => norm(s.name) === k) ?? f.skills.find(s => norm(s.name).includes(k) || (k.length >= 2 && k.includes(norm(s.name)))) ?? null;
}

export const stat = (f, key) => {
  if (key === 'eva') return f.derived.spd * accMul(f.stages.eva ?? 0);
  const base = f.derived[key] ?? 1;
  return base * (key === 'acc' ? accMul(f.stages.acc ?? 0) : stageMul(f.stages[key] ?? 0));
};

export function basicAttack(f, name = '기본 공격') {
  const magic = (f.derived?.mag ?? 0) > (f.derived?.pow ?? 0) * 1.2;
  return { name, kind: magic ? 'magic' : 'physical', power: 40, target: 'enemy', hits: 1, acc: 95, element: magic ? 'none' : 'physical', status: null, stages: null, priority: 0, drain: 0, crit: 0, cooldown: 0, cost: 0, basic: true, range: magic ? 'ranged' : 'melee', charge: false };
}

/* ---------- Power estimate (honest threat label) ---------- */
export function sidePower(b, side) {
  return b.fighters.filter(f => f.side === side && active(f)).reduce((a, f) => a + Math.sqrt(f.hp) * Math.max(stat(f, 'pow'), stat(f, 'mag')) * (0.6 + 0.4 * stat(f, 'def') / b.refStat) * (f.actions ?? 1), 0);
}
export function threatOf(b) {
  const r = sidePower(b, 'enemy') / Math.max(1, sidePower(b, 'ally'));
  const level = r > 2.5 ? 'overwhelming' : r > 1.35 ? 'dangerous' : r > 0.75 ? 'even' : r > 0.35 ? 'favorable' : 'trivial';
  return { ratio: r, level };
}
export const THREAT_LABEL = { overwhelming: '압도적', dangerous: '위험', even: '대등', favorable: '우세', trivial: '쉬움' };

/* ---------- Damage math (scale-free) ---------- */
/** Type effectiveness: chart (attacker element × each defender element) × personal weak/resist/immune. */
/** Defending types. In the Pokémon rule set an untyped fighter is Normal. */
export function typesOf(f, sys) { return typesFor(f, sys); }

/** Compress raw stacked chart multipliers so matchups matter without one-shotting: ×2→×1.5, ×3→×1.75, ×4→×2, ×0.5→×0.75, ×0.25→×0.5. */
export function compressTypeMul(raw) {
  if (raw === 0) return 0;
  if (raw >= 3.5) return 2;
  if (raw >= 2.5) return 1.75;
  if (raw >= 1.75) return 1.5;
  if (raw > 1.01) return 1.25;
  if (raw < 0.35) return 0.5;
  if (raw < 0.99) return 0.75;
  return 1;
}

export function elementMul(target, element, b = null) {
  const sys = b?.typeSystem;
  let raw = elementId(element);
  // Pokémon rules: every move has a type; untyped moves are Normal.
  if (sys === 'pokemon' && (!raw || raw === 'none' || raw === 'physical')) raw = 'normal';
  if (!raw || raw === 'none' || raw === 'physical') return { mul: 1, eff: null };
  const e = typeIn(raw, sys);
  let rawMul = 1;
  const row = b?.chart?.[e];
  if (row) for (const d of typesOf(target, sys)) if (row[d] != null) rawMul *= row[d];
  if (sys !== 'pokemon') {
    // World rules only: per-character weaknesses written in the lore.
    if (target.immune?.includes(raw)) rawMul = 0;
    else { if (target.weak?.includes(e)) rawMul *= 1.5; if (target.resist?.includes(e)) rawMul *= 0.5; }
  }
  const mul = compressTypeMul(clamp(rawMul, 0, 4));
  return { mul, eff: mul === 0 ? 'immune' : mul >= 1.5 ? 'super' : mul > 1.01 ? 'weak' : mul < 0.99 ? 'resist' : null };
}
const stabOf = (b, a, skill) => {
  const sys = b?.typeSystem;
  let e = typeIn(elementId(skill.element), sys);
  if (sys === 'pokemon' && (!e || ['none', 'physical'].includes(e))) e = 'normal';
  if (!b?.stab || !e || ['none', 'physical'].includes(e)) return 1;
  return typesOf(a, sys).includes(e) ? b.stab : 1;
};

/** Buff/debuff count scaling (Stored Power / Punishment / Team synergy style), capped for balance. */
export function stageScaleMul(b, a, t, skill) {
  const mode = skill?.scaleStages;
  if (!mode || !a) return 1;
  if (mode === 'self') {
    const pos = Object.values(a.stages ?? {}).reduce((sum, v) => sum + (v > 0 ? v : 0), 0);
    return 1 + Math.min(8, pos) * 0.12;
  }
  if (mode === 'target' && t) {
    const neg = Object.values(t.stages ?? {}).reduce((sum, v) => sum + (v < 0 ? -v : 0), 0);
    const badSt = (t.statuses ?? []).filter(s => !STATUS[s.id]?.good).length;
    return 1 + Math.min(8, neg + badSt) * 0.12;
  }
  if (mode === 'ally' && b) {
    const team = b.fighters.filter(x => x.side === a.side && onField(x));
    const pos = team.reduce((sum, x) => sum + Object.values(x.stages ?? {}).reduce((s, v) => s + (v > 0 ? v : 0), 0), 0);
    return 1 + Math.min(10, pos) * 0.08;
  }
  return 1;
}

export function rawDamage(b, a, t, skill, { rand = 0.925, crit = false, aoe = false } = {}) {
  const magic = skill.kind === 'magic';
  // Coefficients: which of the attacker's stats hit (weighted) and which of the target's stats block.
  const sc = skill.scale;
  const A = sc?.atk ? Object.entries(sc.atk).reduce((sum, [k, w]) => sum + stat(a, k) * w, 0) : stat(a, magic ? 'mag' : 'pow');
  const D = stat(t, sc?.def ?? (magic ? 'res' : 'def'));
  let dmg = (skill.power / 100) * A * b.scale * Math.sqrt(clamp(A / Math.max(1, D), 0.05, 20));
  dmg *= elementMul(t, skill.element, b).mul * stabOf(b, a, skill);
  if (crit) dmg *= 1.5;
  dmg *= rand;
  if (!magic && a.statuses.some(s => s.id === 'burn')) dmg *= STATUS.burn.physOut ?? 0.8;
  if (t.guard) dmg *= 0.5;
  if (t.staggered) dmg *= 1.25;
  if (t.statuses.some(s => s.id === 'shield')) dmg *= STATUS.shield.dmgMul;
  if (t.statuses.some(s => s.id === 'vulnerable')) dmg *= STATUS.vulnerable.dmgIn;
  if (a.statuses.some(s => s.id === 'fear')) dmg *= STATUS.fear.dmgOut;
  if (bonusMet(a, t, skill)) dmg *= skill.bonusIf.mul;
  if (b.field) dmg *= fieldMul(b, a, t, skill);
  if (a.awakenings?.length || t.awakenings?.length) dmg *= traitMul(b, a, t, skill);
  if (b.keywords?.length) {
    dmg *= kwPowerMul(b, a, t, skill);
    let kwMul = 0;
    for (const d of b.keywords) kwMul += (kwCount(t, d.name) * d.dmgIn + kwCount(a, d.name) * d.dmgOut) / 100 * d.power;
    dmg *= 1 + clamp(kwMul, -0.25, 0.3);
  }
  if (skill.scaleStages) dmg *= stageScaleMul(b, a, t, skill);
  if (t.trait === 'vanguard' && t.row === 'front') dmg *= 0.8;
  if (a.trait === 'opportunist' && t.statuses.some(s => !STATUS[s.id]?.good && s.id !== 'mark')) dmg *= 1.25;
  if (skill.range === 'melee' && a.row === 'back') dmg *= 0.6;
  if (aoe) dmg *= 0.75;
  if (a.side === 'ally' && t.side === 'enemy' && b?.dealMul != null) dmg *= b.dealMul;
  if (a.side === 'enemy' && t.side === 'ally' && b?.takeMul != null) dmg *= b.takeMul;
  return dmg;
}

/** Is a skill's conditional bonus (bonusIf) active against this target right now? */
export function bonusMet(a, t, skill) {
  const c = skill?.bonusIf;
  if (!c || !a || !t) return false;
  if (c.selfHpBelow) return a.hp / Math.max(1, a.maxHp) <= c.selfHpBelow;
  if (c.targetFullHp) return t.hp >= t.maxHp;
  if (c.targetCharging) return !!t.charging;
  if (c.status === 'any') return t.statuses.some(s => !STATUS[s.id]?.good);
  if (c.status) return t.statuses.some(s => s.id === c.status);
  return false;
}

export function hitChance(a, t, skill) {
  if (skill.acc >= 100 && !a.statuses.some(s => s.id === 'blind')) return 1;
  const eva = stat(t, 'eva') * (t.statuses.some(s => s.id === 'mark') ? (STATUS.mark.evaMul ?? 0.7) : 1);
  const ratio = stat(a, 'acc') / Math.max(1, eva);
  let p = (skill.acc / 100) * (1 + 0.15 * Math.log2(clamp(ratio, 0.05, 20)));
  if (a.statuses.some(s => s.id === 'blind')) p *= STATUS.blind.accMul;
  if (t.statuses.some(s => STATUS[s.id].skip) || t.charging || t.staggered) p = Math.max(p, 0.98);
  return clamp(p, 0.05, 1);
}

/** Luck tilts status infliction: ×0.7 … ×1.3 by the attacker's luck against the target's. */
const luckMul = (a, t) => clamp(1 + 0.3 * Math.log2(Math.max(1, stat(a, 'luk')) / Math.max(1, stat(t, 'luk'))), 0.7, 1.3);
const critChance = (a, t, skill) => clamp(0.05 + 0.1 * clamp(Math.log2(Math.max(1, stat(a, 'luk')) / Math.max(1, stat(t, 'luk'))), -1, 1) + (skill.crit ?? 0), 0.02, 0.5);

export function estimate(b, a, t, skill) {
  if (!['physical', 'magic'].includes(skill.kind)) return 0;
  return rawDamage(b, a, t, skill, { aoe: skill.target === 'enemies' }) * skill.hits * hitChance(a, t, skill);
}

/* ---------- Targeting with rows ---------- */
export function reachable(b, f, skill) {
  const foes = foesOf(b, f);
  if (skill.range !== 'melee') return foes;
  const front = foes.filter(o => o.row === 'front');
  return front.length ? front : foes;
}

/* ---------- Intents ---------- */
/** Decide what every enemy (and guest ally) will do next turn. Enemies' intents are shown to the player. */
export function planIntents(b) {
  b.intents = {};
  if (b.status !== 'active') return;
  const rng = makeRng(`${b.seed}:intent:${b.turn}`);
  for (const f of b.fighters.filter(x => onField(x) && !x.persistent)) {
    if (b.turn === 1 && b.initiative === 'player' && f.side === 'enemy') { b.intents[f.id] = { type: 'surprised' }; continue; }
    if (f.staggered) { b.intents[f.id] = { type: 'stagger' }; continue; }
    if (f.charging) { b.intents[f.id] = { type: 'release', skill: f.charging.skill, target: f.charging.target }; continue; }
    const a = aiChoose(b, f, rng);
    const sk = a.type === 'skill' ? findSkill(f, a.skill) : null;
    b.intents[f.id] = sk?.charge ? { type: 'charge', skill: sk.name, target: a.target } : a;
  }
}

/* ---------- Turn resolution ---------- */
/**
 * commands: [{ actor, type: 'skill'|'attack'|'defend'|'item'|'flee'|'improvise'|'wait'|'scan'|'swap',
 *              skill, target, item, improv, grades?: ['perfect'|'good'|'miss'], defense?: {enemyId: grade} }]
 * Returns { battle, events, inventory }. Inputs are not mutated.
 */
export function resolveTurn(input, commands = [], { inventory = [], attackName = '기본 공격', ambush = false } = {}) {
  const b = clone(input);
  const inv = clone(inventory) ?? [];
  if (b.status !== 'active') return { battle: b, events: [], inventory: inv };
  const rng = makeRng(`${b.seed}:turn:${b.turn}${ambush ? ':ambush' : ''}`);
  // Singles: after a faint the player picks who comes out next; that costs no turn.
  if (b.needSwitch) {
    const c = (commands ?? []).find(x => x.type === 'switch');
    const pick = (c && findFighter(b, c.target, { side: 'ally', bench: true })) || benchOf(b, 'ally')[0];
    const ev0 = [];
    if (pick) { pick.bench = false; ev0.push({ t: 'sendout', who: pick.name, side: 'ally' }); entryTrait(b, pick, ev0); }
    b.needSwitch = null;
    planIntents(b);
    return { battle: b, events: ev0, inventory: inv };
  }
  const ev = [{ t: 'turn', n: b.turn, ambush }];
  if (b.startEvents?.length) { ev.push(...b.startEvents); b.startEvents = []; }
  const cmds = clone(commands) ?? [];
  for (const c of cmds) { const f = byId(b, c.actor); if (f && c.defense) f.defense = c.defense; }

  // 0. Start-of-turn custom passives.
  for (const f of b.fighters) { f._pHealTurn = 0; f._pSpTurn = 0; f._pStageTurn = 0; f._pStatusTurn = 0; f._pCounterTurn = 0; f._pFlatTurn = 0; }
  for (const f of b.fighters.filter(onField)) triggerPassive('turnStart', b, f, {}, rng, ev);

  // 1. One action per action-slot. Enemies follow their announced intents.
  const acts = [];
  for (const f of b.fighters.filter(onField)) {
    for (let k = 0; k < (f.actions ?? 1); k++) {
      let a;
      if (ambush && f.side === 'ally') a = { type: 'surprised' };
      else if (k === 0 && f.staggered) {
        const i = cmds.findIndex(c => c.actor === f.id);
        if (i >= 0) cmds.splice(i, 1);
        f.staggered = false;
        a = { type: 'stagger' };
      } else if (k === 0 && f.charging) {
        // A charged move goes off this turn no matter who controls the fighter.
        const i = cmds.findIndex(c => c.actor === f.id);
        if (i >= 0) cmds.splice(i, 1);
        a = { type: 'release', skill: f.charging.skill, target: f.charging.target };
      } else if (f.persistent) {
        const i = cmds.findIndex(c => c.actor === f.id);
        if (i >= 0) a = cmds.splice(i, 1)[0];
        else if (f.isPlayer && k === 0 && commands.length) a = { type: 'defend', auto: true };
        else a = aiChoose(b, f, rng, attackName);
        // Player-side charge moves wind up first, exactly like the enemy's.
        if (a?.type === 'skill') { const sk = findSkill(f, a.skill); if (sk?.charge && sk.cost <= f.sp && !(f.cds[sk.name] > 0)) a = { ...a, type: 'charge' }; }
      } else if (k === 0 && b.intents?.[f.id]) a = { ...b.intents[f.id] };
      else a = aiChoose(b, f, rng, attackName);
      acts.push({ ...a, actor: f.id, slot: k });
    }
  }

  // 2. Order: guard > flee > priority > speed. Releases of charged moves go at normal speed.
  const prio = a => (a.type === 'switch' ? 11 : a.type === 'defend' || a.type === 'rest' ? 10 : a.type === 'flee' ? 9 : a.type === 'swap' ? 8 : a.type === 'item' ? 2 : ['surprised', 'charge'].includes(a.type) ? -9 : skillOf(byId(b, a.actor), a, attackName)?.protect ? 10 : skillOf(byId(b, a.actor), a, attackName)?.priority ?? 0);
  const keyed = acts.map(a => ({ a, p: prio(a), s: stat(byId(b, a.actor), 'spd') * (a.slot ? 0.5 : 1), r: rng.next() }));
  keyed.sort((x, y) => y.p - x.p || y.s - x.s || y.r - x.r);

  // 3. Execute.
  for (const { a } of keyed) {
    if (b.status !== 'active') break;
    const f = byId(b, a.actor);
    if (!onField(f)) continue;
    act(b, f, a, rng, ev, inv, attackName);
    morale(b, rng, ev);
    checkEnd(b, ev);
  }

  // 4. End of turn upkeep.
  if (b.status === 'active') {
    for (const f of b.fighters.filter(onField)) upkeep(b, f, ev, rng);
    fieldTurnEnd(b, ev, rng);
    // Benched fighters catch their breath too.
    for (const f of b.fighters.filter(x => x.bench && !x.down)) f.sp = Math.min(f.maxSp, f.sp + Math.round(f.maxSp * 0.05) + 1);
    checkEnd(b, ev);
  }
  if (b.status === 'active' && b.format === 'singles') replaceFainted(b, ev);
  for (const f of b.fighters) {
    f.guard = false; delete f.defense; delete f._pHealTurn; delete f._pSpTurn; delete f._pStageTurn; delete f._pStatusTurn; delete f._pCounterTurn; delete f._pFlatTurn; delete f._pKwTurn; delete f._kwHurtTurn; delete f._kwAuto; delete f._awTurn; if (f.stunnedThisTurn) delete f.stunnedThisTurn;
    if (!f.protectedNow) f.protectChain = 0;
    delete f.protectedNow; delete f.protect;
  }
  b.turn += 1;
  planIntents(b);
  return { battle: b, events: ev, inventory: inv };
}

function skillOf(f, a, attackName) {
  if (!f) return null;
  if (a.type === 'attack') return basicAttack(f, attackName);
  if (a.type === 'skill' || a.type === 'release') return findSkill(f, a.skill) ?? null;
  return null;
}

function act(b, f, a, rng, ev, inv, attackName) {
  if (a.type === 'switch') return actSwitch(b, f, a, ev);
  if (a.type === 'surprised') { ev.push({ t: 'surprised', who: f.name, side: f.side }); return; }
  if (a.type === 'stagger' || f.staggered) { f.staggered = false; ev.push({ t: 'staggered', who: f.name }); return; }
  const skip = f.statuses.find(s => STATUS[s.id]?.skip);
  if (skip) {
    if (skip.id === 'freeze' && rng.chance(STATUS.freeze.thawChance ?? 0.25)) {
      f.statuses = f.statuses.filter(s => s.id !== 'freeze');
      ev.push({ t: 'thaw', who: f.name });
    } else {
      ev.push({ t: 'skip', who: f.name, status: skip.id }); if (f.charging) breakCharge(f, ev); return;
    }
  }
  if (f.statuses.some(s => s.id === 'confuse') && !['defend', 'swap'].includes(a.type) && rng.chance(STATUS.confuse.selfHit)) {
    const dmg = Math.max(1, Math.round(rawDamage(b, f, f, basicAttack(f), { rand: 0.9 })));
    ev.push({ t: 'confused', who: f.name });
    applyDamage(b, f, f, dmg, ev, { label: '혼란' });
    return;
  }
  switch (a.type) {
    case 'field': return useField(b, f, a, rng, ev);
    case 'rest': {
      const gain = Math.round(f.maxSp * 0.15);
      f.sp = Math.min(f.maxSp, f.sp + gain);
      ev.push({ t: 'rest', who: f.name, sp: gain });
      return;
    }
    case 'defend': {
      f.guard = true;
      const gain = Math.round(f.maxSp * 0.05);
      f.sp = Math.min(f.maxSp, f.sp + gain);
      ev.push({ t: 'defend', who: f.name, sp: gain, auto: !!a.auto });
      kwAuto(b, f, 'guard', ev);
      return;
    }
    case 'wait': ev.push({ t: 'wait', who: f.name, why: a.why ?? '' }); return;
    case 'swap': return swapRow(b, f, a, ev);
    case 'scan': return scan(b, f, a, rng, ev);
    case 'flee': return flee(b, f, rng, ev);
    case 'item': return useItem(b, f, a, rng, ev, inv);
    case 'improvise': return improvise(b, f, a, rng, ev);
    case 'charge': {
      const sk = findSkill(f, a.skill);
      if (!sk || sk.cost > f.sp || (sk.once && f.used?.[sk.name])) { return useSkill(b, f, basicAttack(f, attackName), a.target, rng, ev, a); }
      if (sk.once) (f.used ??= {})[sk.name] = true;
      f.sp = Math.max(0, f.sp - sk.cost);
      f.charging = { skill: sk.name, target: a.target ?? null, threshold: Math.max(1, Math.round(f.maxHp * (f.threat === 'boss' ? 0.15 : 0.25))), taken: 0 };
      reveal(f, sk.name);
      ev.push({ t: 'charge', who: f.name, skill: sk.name });
      return;
    }
    case 'release': {
      const sk = findSkill(f, a.skill);
      f.charging = null;
      if (!sk) return;
      if (sk.cooldown) f.cds[sk.name] = sk.cooldown + 1;
      return useSkill(b, f, { ...sk, cost: 0 }, a.target, rng, ev, a, { released: true });
    }
    case 'attack': case 'skill': default: {
      let skill = skillOf(f, a.type === 'skill' ? a : { type: 'attack' }, attackName);
      let fallback = null;
      if (!skill) { fallback = 'unknown'; skill = basicAttack(f, attackName); }
      else if (skill.once && f.used?.[skill.name]) fallback = 'used';
      else if (skill.cost > f.sp) {
        // Overexertion (Temtem): the move still happens; the missing resource is paid in HP and the next turn is lost.
        const deficit = skill.cost - f.sp;
        const loss = Math.max(1, Math.round((deficit / Math.max(1, f.maxSp)) * f.maxHp * 0.5));
        f.sp = 0;
        ev.push({ t: 'overexert', who: f.name, skill: skill.name, dmg: Math.min(loss, f.hp) });
        applyDamage(b, f, f, loss, ev);
        if (!active(f)) return;
        addStatus(f, { id: 'exhausted', turns: 2 }, ev, f);
        skill = { ...skill, cost: 0 };
      }
      else if ((f.cds[skill.name] ?? 0) > 0) fallback = 'cooldown';
      else if (skill.kind === 'magic' && f.statuses.some(s => s.id === 'silence')) fallback = 'silence';
      if (fallback && !skill.basic) {
        ev.push({ t: 'fallback', who: f.name, skill: skill.name ?? a.skill, why: fallback });
        skill = basicAttack(f, attackName);
      } else if (fallback === 'unknown') ev.push({ t: 'fallback', who: f.name, skill: a.skill, why: 'unknown' });
      return useSkill(b, f, skill, a.target, rng, ev, a);
    }
  }
}

/** Clear volatile statuses and stat stages when switching out; persistent ailments (burn/poison/bleed/freeze/sleep/regen) stay. */
export function clearVolatileOnSwitch(f) {
  f.stages = {};
  f.charging = null;
  f.guard = false;
  f.taunter = null;
  f.statuses = (f.statuses ?? []).filter(s => !STATUS[s.id]?.clearOnSwitch);
}

function actSwitch(b, f, a, ev) {
  const to = findFighter(b, a.target, { side: f.side, bench: true }) ?? benchOf(b, f.side)[0];
  if (!to) { ev.push({ t: 'wait', who: f.name }); return; }
  f.bench = true; clearVolatileOnSwitch(f);
  to.bench = false;
  b.lastSwitch = { ...(b.lastSwitch ?? {}), [f.side]: b.turn };
  ev.push({ t: 'switch', who: f.name, to: to.name, side: f.side });
  entryTrait(b, to, ev);
}

/** Singles: refill empty field slots at the end of the turn. */
function replaceFainted(b, ev) {
  for (const side of ['enemy', 'ally']) {
    if (b.fighters.some(f => f.side === side && onField(f))) continue;
    const bench = benchOf(b, side);
    if (!bench.length) continue;
    if (side === 'ally') { b.needSwitch = 'ally'; ev.push({ t: 'choose' }); continue; }
    // The opponent sends whoever fares best against the current foe.
    const foe = b.fighters.find(f => f.side === 'ally' && onField(f));
    const pick = foe ? bench.slice().sort((x, y) => sendScore(b, y, foe) - sendScore(b, x, foe))[0] : bench[0];
    pick.bench = false;
    ev.push({ t: 'sendout', who: pick.name, side });
    entryTrait(b, pick, ev);
  }
}
const sendScore = (b, f, foe) => Math.max(0, ...f.skills.filter(s => ['physical', 'magic'].includes(s.kind)).map(s => estimate(b, f, foe, s)), estimate(b, f, foe, basicAttack(f))) / Math.max(1, foe.hp) - Math.max(0, ...foe.skills.filter(s => ['physical', 'magic'].includes(s.kind)).map(s => estimate(b, foe, f, s))) / Math.max(1, f.hp);

function reveal(f, name) { if (f.side === 'enemy' && name && !f.revealed.includes(name)) f.revealed.push(name); }

function pickTargets(b, f, skill, wanted, rng, ev) {
  const friends = alliesOf(b, f);
  switch (skill.target) {
    case 'enemies': return reachable(b, f, skill);
    case 'allies': return skill.kind === 'revive' ? downedAllies(b, f) : friends;
    case 'self': return [f];
    case 'ally': {
      if (skill.kind === 'revive') {
        const want = findFighter(b, wanted, { side: f.side, includeDown: true });
        return [want?.down ? want : downedAllies(b, f)[0]].filter(Boolean);
      }
      const want = findFighter(b, wanted, { side: f.side });
      if (want) return [want];
      return [friends.slice().sort((x, y) => x.hp / x.maxHp - y.hp / y.maxHp)[0]].filter(Boolean);
    }
    case 'enemy': default: {
      const pool = reachable(b, f, skill);
      if (f.taunter) { const t = byId(b, f.taunter); if (active(t) && pool.includes(t)) return [t]; }
      const want = findFighter(b, wanted, { side: f.side === 'ally' ? 'enemy' : 'ally' });
      if (want && pool.includes(want)) return [want];
      if (want && !pool.includes(want) && ev) ev.push({ t: 'blocked', who: f.name, target: want.name });
      if (!pool.length) return [];
      return [pool.slice().sort((x, y) => estimate(b, f, y, skill) / y.hp - estimate(b, f, x, skill) / x.hp || x.hp - y.hp)[0]];
    }
  }
}

function useSkill(b, f, skill, wanted, rng, ev, cmd = {}, { released = false } = {}) {
  const targets = pickTargets(b, f, skill, wanted, rng, ev);
  if (!released) f.sp = Math.max(0, f.sp - (skill.cost ?? 0));
  if (skill.cooldown && !released) f.cds[skill.name] = skill.cooldown + 1;
  if (skill.once) (f.used ??= {})[skill.name] = true;
  if (!skill.basic) reveal(f, skill.name);
  const bigMove = !skill.basic && (released || skill.once || (skill.cooldown ?? 0) >= 2 || (skill.power ?? 0) >= 85);
  const line = bigMove ? (f.lines?.attack || null) : null;
  ev.push({ t: 'use', who: f.name, side: f.side, skill: skill.name, kind: skill.kind, element: skill.element, basic: !!skill.basic, cost: skill.cost ?? 0, targets: targets.map(t => t.name), released, grade: cmd.grades?.[0] ?? null, ...(line ? { line } : {}) });
  // Blood price: paid up front, never lethal on its own.
  if (skill.hpCost && !released) {
    const pay = Math.min(f.hp - 1, Math.round(f.maxHp * skill.hpCost / 100));
    if (pay > 0) { f.hp -= pay; ev.push({ t: 'hpcost', who: f.name, skill: skill.name, dmg: pay, from: pct(f.hp + pay, f.maxHp), to: pct(f.hp, f.maxHp) }); }
  }
  if (!targets.length) { ev.push({ t: 'notarget', who: f.name }); return; }
  const aoe = ['enemies', 'allies'].includes(skill.target);
  const landedOn = [];
  try { targetsLoop(b, f, skill, targets, rng, ev, cmd, aoe, landedOn); }
  finally {
    if (b.keywords?.length && b.status === 'active') {
      if (!skill.basic && f.lastSkill && f.lastSkill !== skill.name) kwAuto(b, f, 'variety', ev);
      if (!skill.basic) f.lastSkill = skill.name;
      kwSkill(b, f, skill, landedOn, ev);
    }
    if (active(f) && skill.selfStages) applyStages(b, f, f, skill.selfStages, ev, { force: true });
    if (active(f) && skill.selfHeal) heal(f, Math.round(f.maxHp * skill.selfHeal / 100), ev);
    if (active(f) && skill.move && b.format !== 'singles' && f.row !== skill.move) {
      f.row = skill.move;
      if (!b.fighters.some(x => x.side === f.side && active(x) && x.row === 'front')) f.row = 'front';
      else ev.push({ t: 'swap', who: f.name, row: f.row, fromSkill: true });
    }
    if (active(f) && skill.pivot) pivotOut(b, f, ev);
    if (active(f)) triggerPassive('onUse', b, f, { skill, target: targets[0] ?? null }, rng, ev);
  }
}

/** U-turn / Volt Switch: in singles swaps with a bench teammate; in party mode steps back to the rear row if safe. */
function pivotOut(b, f, ev) {
  if (b.status !== 'active') return;
  if (b.format !== 'singles') {
    if (f.row === 'front' && b.fighters.some(x => x !== f && x.side === f.side && active(x) && x.row === 'front')) {
      f.row = 'back';
      ev.push({ t: 'swap', who: f.name, row: 'back', fromSkill: true });
    }
    return;
  }
  const bench = benchOf(b, f.side).filter(m => m.hp > 0);
  if (!bench.length) return;
  const foe = b.fighters.find(x => x.side !== f.side && onField(x));
  const to = foe ? bench.slice().sort((x, y) => sendScore(b, y, foe) - sendScore(b, x, foe))[0] : bench[0];
  f.bench = true; clearVolatileOnSwitch(f);
  to.bench = false;
  ev.push({ t: 'switch', who: f.name, to: to.name, side: f.side, pivot: true });
  entryTrait(b, to, ev);
}

function targetsLoop(b, f, skill, targets, rng, ev, cmd, aoe, landedOn = []) {

  for (const t of targets) {
    if (!active(f)) break;
    if (!['physical', 'magic'].includes(skill.kind)) landedOn.push(t);
    switch (skill.kind) {
      case 'physical': case 'magic': {
        let landed = 0, dealt = 0;
        if (t.protect && t !== f) { ev.push({ t: 'protected', who: t.name, attacker: f.name, skill: skill.name }); break; }
        const comboHit = bonusMet(f, t, skill);
        if (comboHit) ev.push({ t: 'combo', who: f.name, target: t.name, skill: skill.name, cond: skill.bonusIf, mul: skill.bonusIf.mul });
        for (let h = 0; h < skill.hits && active(t) && active(f); h++) {
          const grade = cmd.grades?.[h] ?? cmd.grades?.[0] ?? null;
          if (grade !== 'perfect' && !rng.chance(hitChance(f, t, skill))) { ev.push({ t: 'miss', who: f.name, target: t.name }); kwAuto(b, t, 'dodge', ev, { target: f }); continue; }
          const crit = grade === 'perfect' || (grade !== 'miss' && rng.chance(critChance(f, t, skill)));
          const { eff, mul: effMul } = elementMul(t, skill.element, b);
          let dmg = eff === 'immune' ? 0 : rawDamage(b, f, t, skill, { rand: rng.range(0.85, 1), crit, aoe: skill.target === 'enemies' }) * (GRADE_ATTACK[grade] ?? 1);
          // Custom passive: beforeAttack (attacker) & beforeHit (defender)
          let passiveEndured = false, endureHealPct = 0;
          if (dmg > 0) {
            const pAtk = triggerPassive('beforeAttack', b, f, { target: t, skill, dmg, crit, eff, effMul, hit: h }, rng, ev);
            if (pAtk?.ops) {
              if (pAtk.ops.dmgMul !== 1) dmg *= pAtk.ops.dmgMul;
              if (pAtk.ops.dmgFlatPct !== 0) {
                // Bonus damage is a share of the TARGET's max HP: cap it per turn (multi-hit / area skills), halve it on bosses.
                const cap = t.isBoss || t.threat === 'boss' ? 6 : 12;
                const use = pAtk.ops.dmgFlatPct > 0 ? Math.min(pAtk.ops.dmgFlatPct, Math.max(0, cap - (f._pFlatTurn ?? 0))) : pAtk.ops.dmgFlatPct;
                if (use > 0) f._pFlatTurn = (f._pFlatTurn ?? 0) + use;
                dmg += t.maxHp * (use / 100);
              }
              dmg = Math.max(1, dmg);
            }
            const pDef = triggerPassive('beforeHit', b, t, { attacker: f, target: f, skill, dmg, crit, eff, effMul, fatal: dmg >= t.hp, hit: h }, rng, ev);
            if (pDef?.ops) {
              if (pDef.ops.dmgMul !== 1) dmg = Math.max(1, dmg * pDef.ops.dmgMul);
              if (pDef.willEndure && dmg >= t.hp) {
                t.pstate ??= {};
                t.pstate.__endured = true;
                dmg = Math.max(0, t.hp - 1);
                passiveEndured = true;
                endureHealPct = pDef.ops.healPct || 0;
              }
            }
          }
          // Nobody near full health drops to one blow from an opponent of about their own strength
          // (Focus Sash rule). Real power gaps — or minions — still go down at once.
          const endure = !passiveEndured && dmg > 0 && t.side !== f.side && t.threat !== 'minion' && t.hp >= t.maxHp * 0.9 && avgDerived(f) < avgDerived(t) * 1.3 && dmg >= t.hp;
          if (endure) dmg = Math.max(1, t.hp - Math.max(1, Math.round(t.maxHp * 0.1)));
          // The target's own timing against this attacker.
          const dg = t.defense?.[f.id] ?? t.defense?.all ?? null;
          let guarded = null;
          if (dg && dmg > 0) {
            dmg *= GRADE_DEFENSE[dg] ?? 1;
            guarded = { perfect: 'parry', good: 'block', miss: 'flinch' }[dg];
          }
          const zeroDmg = guarded === 'parry' || eff === 'immune' || (b.takeMul === 0 && f.side === 'enemy' && t.side === 'ally') || (passiveEndured && dmg <= 0);
          dmg = zeroDmg ? 0 : Math.max(1, Math.round(dmg));
          if (guarded === 'parry') {
            ev.push({ t: 'parry', who: t.name, attacker: f.name });
            const back = Math.max(1, Math.round(rawDamage(b, t, f, basicAttack(t), { rand: 0.9 }) * 0.6));
            applyDamage(b, t, f, back, ev, { label: '반격', rng });
            if (f.charging) breakCharge(f, ev);
            break;
          }
          applyDamage(b, f, t, dmg, ev, { crit, eff, guarded, grade, element: skill.element, rng });
          if ((endure || passiveEndured) && active(t)) {
            ev.push({ t: 'endure', who: t.name });
            if (passiveEndured && endureHealPct > 0) {
              const capLeft = Math.max(0, 25 - (t._pHealTurn ?? 0));
              const usePct = Math.min(endureHealPct, capLeft);
              if (usePct > 0) {
                t._pHealTurn = (t._pHealTurn ?? 0) + usePct;
                heal(t, Math.max(1, Math.round(t.maxHp * usePct / 100)), ev);
              }
            }
          }
          landed++; dealt += dmg;
          if (dmg > 0 && t.side !== f.side) {
            kwAuto(b, f, 'hit', ev, { target: t, element: skill.element });
            if (crit) kwAuto(b, f, 'crit', ev, { target: t });
            kwAuto(b, t, 'hurt', ev, { target: f });
            awakenOn(b, t, 'hurt', ev);
          }
          if (skill.drain && dmg) heal(f, Math.round(dmg * skill.drain), ev, { drain: true });
          if (active(f)) triggerPassive('afterAttack', b, f, { target: t, skill, dmg, crit, eff, effMul, ko: !active(t), hit: h }, rng, ev);
          if (dmg > 0 && active(t)) triggerPassive('afterHit', b, t, { attacker: f, target: f, skill, dmg, crit, eff, effMul, ko: false, hit: h }, rng, ev);
        }
        if (landed) landedOn.push(t);
        if (landed && comboHit && skill.bonusIf.consume) {
          const i = skill.bonusIf.status === 'any' ? t.statuses.findIndex(s => !STATUS[s.id]?.good) : t.statuses.findIndex(s => s.id === skill.bonusIf.status);
          if (i >= 0) { const [gone] = t.statuses.splice(i, 1); ev.push({ t: 'consume', who: t.name, status: gone.id }); }
        }
        if (skill.recoil && dealt > 0 && active(f)) {
          const back = Math.max(1, Math.round(dealt * skill.recoil));
          applyDamage(b, f, f, back, ev, { label: '반동' });
        }
        if (skill.pull && landed && active(t) && t.row === 'back' && b.format !== 'singles') { t.row = 'front'; ev.push({ t: 'swap', who: t.name, row: 'front', pulled: true }); }
        if (landed && active(t)) {
          if (skill.status && rng.chance(clamp(skill.status.chance / 100 * (t.side !== f.side ? luckMul(f, t) : 1), 0, 1))) addStatus(t, skill.status, ev, f);
          if (skill.stages) applyStages(b, f, t, skill.stages, ev);
        } else if (landed && skill.stages) applyStages(b, f, t, skill.stages, ev, { selfOnly: true });
        break;
      }
      case 'heal': {
        const factor = clamp(0.75 + 0.2 * (stat(f, 'mag') / b.refStat), 0.7, 1.3) * (f.trait === 'medic' ? 1.3 : 1);
        heal(t, Math.round(t.maxHp * (skill.power / 100) * factor), ev);
        if (skill.status) addStatus(t, skill.status, ev, f);
        break;
      }
      case 'revive': {
        if (!t.down) break;
        t.down = false;
        t.hp = Math.max(1, Math.round(t.maxHp * Math.max(10, skill.power) / 100));
        t.statuses = [];
        ev.push({ t: 'revive', who: t.name, hp: pct(t.hp, t.maxHp), hpVal: t.hp });
        break;
      }
      case 'cleanse': {
        const bad = t.statuses.filter(s => !STATUS[s.id].good);
        t.statuses = t.statuses.filter(s => STATUS[s.id].good);
        for (const k of Object.keys(t.stages)) if (t.stages[k] < 0) delete t.stages[k];
        ev.push({ t: 'cleanse', who: t.name, removed: bad.map(s => s.id) });
        break;
      }
      case 'guard': {
        if (skill.protect) {
          // Protect / Detect: blocks every hit this turn; each repeat in a row halves the odds.
          const p = 1 / Math.pow(2, f.protectChain ?? 0);
          f.protectedNow = true;
          f.protectChain = (f.protectChain ?? 0) + 1;
          if (rng.chance(p)) { t.protect = true; ev.push({ t: 'protect', who: t.name, ok: true }); }
          else ev.push({ t: 'protect', who: t.name, ok: false, chance: Math.round(p * 100) });
          break;
        }
        t.guard = true;
        ev.push({ t: 'defend', who: t.name, sp: 0 });
        if (skill.stages) applyStages(b, f, t, skill.stages, ev, { force: true });
        if (skill.status) addStatus(t, skill.status, ev, f);
        break;
      }
      case 'buff': {
        if (skill.stages) applyStages(b, f, t, skill.stages, ev, { force: true });
        if (skill.status) addStatus(t, skill.status, ev, f);
        if (!skill.stages && !skill.status) applyStages(b, f, t, { pow: 1, mag: 1 }, ev, { force: true });
        break;
      }
      case 'debuff': {
        if (t.protect && t.side !== f.side) { ev.push({ t: 'protected', who: t.name, attacker: f.name, skill: skill.name }); break; }
        if (t.side !== f.side && !rng.chance(hitChance(f, t, skill))) { ev.push({ t: 'miss', who: f.name, target: t.name }); break; }
        if (skill.stages) applyStages(b, f, t, skill.stages, ev, { force: true });
        if (skill.status && rng.chance(clamp(skill.status.chance / 100 * (t.side !== f.side ? luckMul(f, t) : 1), 0, 1))) addStatus(t, skill.status, ev, f);
        else if (skill.status) ev.push({ t: 'resist', who: t.name, status: skill.status.id });
        if (skill.power > 0) applyDamage(b, f, t, Math.max(1, Math.round(rawDamage(b, f, t, { ...skill, kind: 'magic' }, { rand: rng.range(0.85, 1), aoe }))), ev, {});
        break;
      }
    }
  }
}

function breakCharge(f, ev) {
  if (!f.charging) return;
  ev.push({ t: 'break', who: f.name, skill: f.charging.skill });
  f.charging = null;
  f.staggered = true;
}

/** Breaking a wind-up is a team win: everyone on the breaker's side catches their breath. */
function breakReward(b, src, ev) {
  if (!src) return;
  const team = b.fighters.filter(x => x.side === src.side && onField(x));
  let total = 0;
  for (const x of team) { const g = Math.round(x.maxSp * 0.1); x.sp = Math.min(x.maxSp, x.sp + g); total += g; }
  if (total) ev.push({ t: 'breakbonus', side: src.side, who: src.name, sp: 10 });
}

function applyDamage(b, src, t, dmg, ev, { crit = false, eff = null, label = null, guarded = null, grade = null, element = null, _fromPassive = false, rng = null } = {}) {
  const before = t.hp;
  t.hp = Math.max(0, t.hp - dmg);
  ev.push({ t: 'hit', who: src.name, target: t.name, dmg, crit, eff, from: pct(before, t.maxHp), to: pct(t.hp, t.maxHp), hp: t.hp, maxHp: t.maxHp, label, guarded, grade });
  if (dmg > 0) knockOff(b, src, t, dmg, ev);
  if (dmg > 0) {
    const sl = t.statuses.findIndex(s => s.id === 'sleep');
    if (sl >= 0 && t.hp > 0) { t.statuses.splice(sl, 1); ev.push({ t: 'wake', who: t.name }); }
    if (elementId(element) === 'fire' && t.hp > 0) {
      const fr = t.statuses.findIndex(s => s.id === 'freeze');
      if (fr >= 0) { t.statuses.splice(fr, 1); ev.push({ t: 'thaw', who: t.name, byFire: true }); }
    }
    if (t.charging && t.hp > 0 && src !== t) {
      t.charging.taken += dmg;
      if (t.charging.taken >= t.charging.threshold) { breakCharge(t, ev); breakReward(b, src, ev); }
    }
  }
  if (t.hp <= 0) {
    t.down = true; t.statuses = []; t.stages = {}; t.charging = null; t.kw = {};
    ev.push({ t: 'down', who: t.name, side: t.side, ...(t.lines?.ko ? { line: t.lines.ko } : {}) });
    if (src && src !== t && src.side !== t.side) awakenOn(b, src, 'kill', ev);
    const pRng = rng ?? makeRng(`${b.seed}:ko:${b.turn}:${t.id}`);
    // Avenger: the first fall on their side fires them up.
    for (const o of b.fighters.filter(x => x.side === t.side && onField(x))) {
      if (o.trait === 'avenger' && !o.avenged) {
        o.avenged = true; o.stages.pow = clamp((o.stages.pow ?? 0) + 1, STAGE_MIN, STAGE_MAX); o.stages.mag = clamp((o.stages.mag ?? 0) + 1, STAGE_MIN, STAGE_MAX);
        ev.push({ t: 'stage', who: o.name, stat: 'pow', delta: 1, trait: 'avenger' });
      }
      if (!_fromPassive) triggerPassive('onAllyDown', b, o, { fallen: t, _fromPassive: false }, pRng, ev);
    }
    if (!_fromPassive && src && src !== t && active(src)) {
      triggerPassive('onKill', b, src, { victim: t, target: t }, pRng, ev);
    }
  }
  else if (t.threat === 'boss' && !t.enraged && t.hp / t.maxHp <= 0.5) {
    t.enraged = true;
    t.stages.pow = clamp((t.stages.pow ?? 0) + 1, STAGE_MIN, STAGE_MAX);
    t.stages.mag = clamp((t.stages.mag ?? 0) + 1, STAGE_MIN, STAGE_MAX);
    ev.push({ t: 'enrage', who: t.name });
  }
}

function heal(t, amount, ev, { drain = false } = {}) {
  if (!active(t)) return;
  const before = t.hp;
  t.hp = Math.min(t.maxHp, t.hp + Math.max(0, amount));
  ev.push({ t: 'heal', who: t.name, amount: t.hp - before, from: pct(before, t.maxHp), to: pct(t.hp, t.maxHp), hp: t.hp, maxHp: t.maxHp, drain });
}

function addStatus(t, st, ev, src) {
  if (!active(t) || !STATUS[st.id]) return;
  const have = t.statuses.find(s => s.id === st.id);
  const turns = t.threat === 'boss' && STATUS[st.id].skip ? 1 : st.turns ?? STATUS[st.id].turns;
  if (have) have.turns = Math.max(have.turns, turns);
  else t.statuses.push({ id: st.id, turns });
  if (st.id === 'taunt' && src) t.taunter = src.id;
  ev.push({ t: 'status', who: t.name, status: st.id, turns });
  if (STATUS[st.id].skip && t.charging) breakCharge(t, ev);
}

function applyStages(b, src, t, stages, ev, { force = false, selfOnly = false } = {}) {
  for (const [rawKey, delta] of Object.entries(stages)) {
    const k = stageKey(rawKey) ?? rawKey;
    const who = force ? t : delta > 0 ? src : t;
    if (selfOnly && who !== src) continue;
    if (!active(who)) continue;
    const before = who.stages[k] ?? 0;
    who.stages[k] = clamp(before + delta, STAGE_MIN, STAGE_MAX);
    if (who.stages[k] !== before) ev.push({ t: 'stage', who: who.name, stat: k, delta: who.stages[k] - before });
  }
}

function swapRow(b, f, a, ev) {
  const other = a.target ? findFighter(b, a.target, { side: f.side }) : null;
  if (other && other !== f) { [f.row, other.row] = [other.row, f.row]; ev.push({ t: 'swap', who: f.name, with: other.name, row: f.row }); return; }
  f.row = f.row === 'front' ? 'back' : 'front';
  const team = b.fighters.filter(x => x.side === f.side && active(x));
  if (!team.some(x => x.row === 'front')) { f.row = 'front'; ev.push({ t: 'swap', who: f.name, row: 'front', forced: true }); return; }
  ev.push({ t: 'swap', who: f.name, row: f.row });
}

function scan(b, f, a, rng, ev) {
  const t = findFighter(b, a.target, { side: f.side === 'ally' ? 'enemy' : 'ally' }) ?? foesOf(b, f).find(x => x.intel < 2) ?? foesOf(b, f)[0];
  if (!t) return;
  const ratio = Math.max(stat(f, 'acc'), stat(f, 'mag')) / Math.max(1, (stat(t, 'luk') + stat(t, 'res')) / 2);
  const p = clamp(0.65 * (1 + 0.35 * Math.log2(clamp(ratio, 0.05, 20))), 0.15, 0.97);
  const roll = rng.next();
  const ok = roll < p;
  if (ok) { const before = t.intel; t.intel = Math.min(2, t.intel + (roll < p * 0.3 ? 2 : 1)); for (const s of t.skills) reveal(t, s.name); ev.push({ t: 'scan', who: f.name, target: t.name, ok, from: before, to: t.intel }); }
  else ev.push({ t: 'scan', who: f.name, target: t.name, ok });
}

function flee(b, f, rng, ev) {
  if (!b.flee) { ev.push({ t: 'flee', who: f.name, ok: false, blocked: true }); return; }
  const mine = alliesOf(b, f), theirs = foesOf(b, f);
  const ms = mine.reduce((a, x) => a + stat(x, 'spd'), 0) / Math.max(1, mine.length);
  const ts = Math.max(1, ...theirs.map(x => stat(x, 'spd')));
  let p = clamp(0.4 + 0.3 * Math.log2(ms / ts) + 0.12 * b.fleeTries, 0.08, 0.95);
  if (theirs.some(x => x.threat === 'boss')) p *= 0.5;
  b.fleeTries += 1;
  const ok = rng.chance(p);
  ev.push({ t: 'flee', who: f.name, ok, chance: Math.round(p * 100) });
  if (ok) { if (f.side === 'ally') b.status = 'fled'; else f.out = 'fled'; }
}

function useItem(b, f, a, rng, ev, inv) {
  const k = norm(a.item);
  let idx = inv.findIndex(i => norm(i.name) === k);
  if (idx < 0) idx = inv.findIndex(i => k && (norm(i.name).includes(k) || k.includes(norm(i.name))));
  const item = inv[idx];
  if (!item || item.count <= 0) { ev.push({ t: 'noitem', who: f.name, item: a.item }); return; }
  const spec = item.spec ?? inferItem(item.name);
  if (!spec) { ev.push({ t: 'noitem', who: f.name, item: item.name, unusable: true }); return; }
  item.count -= 1;
  if (item.count <= 0) inv.splice(idx, 1);
  ev.push({ t: 'item', who: f.name, item: item.name, kind: spec.kind });
  const friendly = ['heal', 'sp', 'full', 'cure', 'revive', 'buff'].includes(spec.kind);
  let target = friendly ? findFighter(b, a.target, { side: f.side, includeDown: spec.kind === 'revive' }) : findFighter(b, a.target, { side: f.side === 'ally' ? 'enemy' : 'ally' });
  if (!target) target = friendly ? (spec.kind === 'revive' ? downedAllies(b, f)[0] : f) : foesOf(b, f)[0];
  if (!target) return;
  switch (spec.kind) {
    case 'heal': heal(target, Math.round(target.maxHp * spec.amount / 100), ev); break;
    case 'full': heal(target, target.maxHp, ev); target.sp = target.maxSp; target.statuses = target.statuses.filter(s => STATUS[s.id].good); break;
    case 'sp': { const g = Math.round(target.maxSp * spec.amount / 100); target.sp = Math.min(target.maxSp, target.sp + g); ev.push({ t: 'sp', who: target.name, amount: g }); break; }
    case 'cure': target.statuses = target.statuses.filter(s => STATUS[s.id].good); ev.push({ t: 'cleanse', who: target.name, removed: [] }); break;
    case 'revive': if (target.down) { target.down = false; target.hp = Math.max(1, Math.round(target.maxHp * spec.amount / 100)); ev.push({ t: 'revive', who: target.name, hp: pct(target.hp, target.maxHp), hpVal: target.hp }); } break;
    case 'buff': applyStages(b, f, target, spec.stages ?? { pow: spec.amount ?? 1, mag: spec.amount ?? 1 }, ev, { force: true }); break;
    case 'damage': {
      const list = spec.target === 'enemies' ? foesOf(b, f) : [target];
      for (const t of list) {
        const A = b.refStat, D = Math.max(1, (stat(t, 'def') + stat(t, 'res')) / 2);
        let dmg = ((spec.amount ?? 60) / 100) * A * b.scale * Math.sqrt(clamp(A / D, 0.05, 20)) * elementMul(t, spec.element ?? 'none', b).mul * rng.range(0.85, 1);
        if (list.length > 1) dmg *= 0.75;
        if (t.guard) dmg *= 0.5;
        applyDamage(b, f, t, Math.max(1, Math.round(dmg)), ev, {});
      }
      break;
    }
  }
}

/**
 * Free-form action ("throw sand", "drop the pillar on it", "talk it down").
 * The aux model proposes the mechanics; the engine bounds them and rolls.
 */
function improvise(b, f, a, rng, ev) {
  const im = a.improv ?? {};
  const effect = im.effect ?? {};
  const kind = String(effect.kind ?? 'none');
  const friendly = ['heal', 'buff', 'cleanse'].includes(kind);
  let diff = DIFF_BASE[im.difficulty] != null ? im.difficulty : 'normal';
  const target = friendly ? findFighter(b, a.target ?? effect.target, { side: f.side }) ?? f
    : ['escape', 'none', 'advantage'].includes(kind) ? null : findFighter(b, a.target ?? effect.target, { side: f.side === 'ally' ? 'enemy' : 'ally' }) ?? foesOf(b, f)[0];

  let blocked = null;
  if (kind === 'yield' && target) {
    const hpRate = target.hp / target.maxHp;
    if (target.threat === 'boss') { if (hpRate > 0.3) blocked = 'bossYield'; else diff = 'extreme'; }
    else if ((target.threat === 'elite' || target.codexId) && ['trivial', 'easy', 'normal'].includes(diff)) diff = 'hard';
    if (!blocked && hpRate > 0.75 && ['trivial', 'easy'].includes(diff)) diff = 'normal';
  }
  if (kind === 'escape' && !b.flee) diff = 'impossible';
  if (kind === 'instakill') blocked = 'instakill';

  const statKey = DERIVED.includes(im.stat) ? im.stat : 'pow';
  const vsKey = DERIVED.includes(im.vs) || im.vs === 'eva' ? im.vs : { pow: 'def', mag: 'res', spd: 'eva', acc: 'eva', def: 'pow', res: 'mag', luk: 'luk' }[statKey];
  const mine = stat(f, statKey);
  const theirs = target && target.side !== f.side ? stat(target, vsKey) : b.refStat;
  const ratio = clamp(mine / Math.max(1, theirs), 0.05, 20);
  const gradeBonus = { perfect: 15, good: 0, miss: -15 }[a.grades?.[0]] ?? 0;
  const chance = blocked ? 0 : clamp(Math.round(DIFF_BASE[diff] * (1 + 0.35 * Math.log2(ratio))) + gradeBonus, 3, 97);
  f.sp = Math.max(0, f.sp - Math.round(f.maxSp * 0.05));
  const roll = rng.d100();
  const crit = !blocked && roll <= Math.max(1, Math.floor(chance * 0.1));
  const ok = !blocked && roll <= chance;
  const fumble = !ok && roll >= 98;
  ev.push({ t: 'improv', who: f.name, desc: String(im.desc ?? '').slice(0, 160), difficulty: diff, chance, roll, result: crit ? 'crit' : ok ? 'success' : fumble ? 'fumble' : 'fail', blocked, target: target?.name ?? null, kind });
  if (fumble) { applyDamage(b, f, f, Math.max(1, Math.round(f.maxHp * 0.05)), ev, { label: '역효과' }); return; }
  if (!ok) return;

  const power = Math.min(num(effect.power, DIFF_POWER[diff] * 0.8), DIFF_POWER[diff]) * (crit ? 1.5 : 1);
  switch (kind) {
    case 'damage': {
      if (!target) break;
      const skill = { kind: statKey === 'mag' ? 'magic' : 'physical', power, element: elementId(effect.element ?? 'none'), hits: 1, range: 'ranged' };
      const dmg = Math.max(1, Math.round(rawDamage(b, f, target, skill, { rand: rng.range(0.9, 1) })));
      applyDamage(b, f, target, dmg, ev, { crit, eff: elementMul(target, skill.element, b).eff });
      if (effect.status) addStatus(target, { id: effect.status.id ?? effect.status, turns: (effect.status.turns ?? 2) + (crit ? 1 : 0) }, ev, f);
      break;
    }
    case 'status': case 'debuff': {
      if (!target) break;
      if (effect.status) addStatus(target, { id: effect.status.id ?? effect.status, turns: Math.min(3, (effect.status.turns ?? 2)) + (crit ? 1 : 0) }, ev, f);
      if (effect.stages) applyStages(b, f, target, capStages(effect.stages, crit ? 2 : 1, -1), ev, { force: true });
      if (!effect.status && !effect.stages) applyStages(b, f, target, { eva: -1 }, ev, { force: true });
      break;
    }
    case 'buff': case 'advantage': {
      const list = kind === 'advantage' ? alliesOf(b, f) : [target ?? f];
      for (const t of list) applyStages(b, f, t, capStages(effect.stages ?? { acc: 1 }, crit ? 2 : 1, 1), ev, { force: true });
      if (effect.status && ['shield', 'regen'].includes(effect.status.id ?? effect.status)) addStatus(target ?? f, { id: effect.status.id ?? effect.status, turns: 2 }, ev, f);
      break;
    }
    case 'heal': if (target) heal(target, Math.round(target.maxHp * Math.min(30, power / 3) / 100), ev); break;
    case 'cleanse': if (target) { target.statuses = target.statuses.filter(s => STATUS[s.id].good); ev.push({ t: 'cleanse', who: target.name, removed: [] }); } break;
    case 'yield': if (target) { target.out = 'yield'; ev.push({ t: 'yield', who: target.name }); } break;
    case 'escape': b.status = 'fled'; ev.push({ t: 'flee', who: f.name, ok: true, chance }); break;
    case 'interrupt': if (target?.charging) breakCharge(target, ev); break;
    default: break;
  }
}

function capStages(stages, cap, sign) {
  const out = {};
  for (const [k, v] of Object.entries(stages ?? {})) {
    const key = stageKey(k) ?? k;
    const n = clamp(Math.round(num(v)), -cap, cap);
    if (n && Math.sign(n) === sign) out[key] = n;
  }
  return Object.keys(out).length ? out : sign > 0 ? { acc: 1 } : { eva: -1 };
}

/** When the leader falls, rank-and-file may break and run. */
function morale(b, rng, ev) {
  const enemies = b.fighters.filter(f => f.side === 'enemy');
  const leaders = enemies.filter(f => ['boss', 'elite'].includes(f.threat) || f.codexId);
  if (!leaders.length || leaders.some(active) || b.moraleBroken) return;
  const rest = enemies.filter(f => active(f) && f.threat === 'minion');
  if (!rest.length) return;
  b.moraleBroken = true;
  for (const f of rest) if (rng.chance(0.5)) { f.out = 'fled'; ev.push({ t: 'rout', who: f.name }); }
}

function upkeep(b, f, ev, rng) {
  for (const s of [...f.statuses]) {
    const def = STATUS[s.id];
    const bossCut = f.threat === 'boss' ? 0.5 : 1;
    if (def.dot) {
      const dmg = Math.max(1, Math.round(f.maxHp * def.dot * bossCut));
      ev.push({ t: 'dot', who: f.name, status: s.id, dmg });
      applyDamage(b, f, f, dmg, ev, { label: def.ko, rng });
      if (!active(f)) return;
    }
    if (def.hot) heal(f, Math.round(f.maxHp * def.hot), ev);
    s.turns -= 1;
    if (s.turns <= 0) {
      f.statuses.splice(f.statuses.indexOf(s), 1);
      if (s.id === 'taunt') f.taunter = null;
      ev.push({ t: 'expire', who: f.name, status: s.id });
    }
  }
  if (active(f)) triggerPassive('turnEnd', b, f, {}, rng, ev);
  for (const d of b.keywords ?? []) if (d.decay && kwCount(f, d.name)) { const n = Math.max(0, kwCount(f, d.name) - d.decay); if (n) f.kw[d.name] = n; else delete f.kw[d.name]; ev.push({ t: 'kw', who: f.name, name: d.name, delta: -d.decay, now: n, max: d.max, src: f.name, fade: true }); }
  for (const k of Object.keys(f.cds)) { f.cds[k] -= 1; if (f.cds[k] <= 0) delete f.cds[k]; }
  f.sp = Math.min(f.maxSp, f.sp + Math.round(f.maxSp * 0.05) + 1);
}

function checkEnd(b, ev) {
  if (b.status !== 'active') { if (!ev.some(e => e.t === 'end')) ev.push({ t: 'end', result: b.status }); return; }
  const allies = b.fighters.filter(f => f.side === 'ally' && active(f));
  const enemies = b.fighters.filter(f => f.side === 'enemy' && active(f));
  if (!enemies.length) b.status = 'win';
  else if (!allies.length) b.status = 'lose';
  if (b.status !== 'active') ev.push({ t: 'end', result: b.status });
}

/* ---------- AI ---------- */
/**
 * Enemy (and AI ally) decision making.
 * Levels: normal = loose; hard (default) = focus fire, finish kills, set up when safe, play type matchups;
 * brutal = always the best option, swaps out of bad matchups, saves resources for kills.
 */
export function aiChoose(b, f, rng, attackName = '기본 공격') {
  const level = b.aiLevel ?? 'hard';
  const hard = level !== 'normal', brutal = level === 'brutal';
  const foes = foesOf(b, f), friends = alliesOf(b, f), downed = downedAllies(b, f);
  if (!foes.length) return { type: 'wait' };
  const options = [];
  const hpRate = x => x.hp / x.maxHp;
  // What allies already plan this turn (intents are planned in order).
  const planned = Object.entries(b.intents ?? {}).filter(([id]) => id !== f.id && byId(b, id)?.side === f.side).map(([, it]) => it);
  const incoming = t => planned.filter(it => it.target === t.id).reduce((a, it) => a + (it.est ?? 0), 0);
  // How dangerous each foe is to us: their best single hit on our side.
  const danger = t => {
    let top = estimate(b, t, f, basicAttack(t, attackName));
    for (const k of t.skills) if (['physical', 'magic'].includes(k.kind) && k.cost <= t.sp) top = Math.max(top, estimate(b, t, f, k));
    return top;
  };
  const dangers = new Map(foes.map(t => [t.id, danger(t)]));
  const maxDanger = Math.max(1, ...dangers.values());
  const dmgScore = (skill, t) => {
    const e = estimate(b, f, t, skill);
    if (e <= 0) return -50; // immune or useless
    const left = Math.max(1, t.hp);
    let sc = Math.min(1, e / left) * 100;
    if (e >= left) sc += 35;                                              // secure the kill
    else if (hard && e >= left * 0.5) sc += 10;
    if (t.charging) sc += 15;
    if (hard && incoming(t) > 0 && incoming(t) < t.hp && incoming(t) + e >= t.hp) sc += 30; // finish what an ally starts
    if (hard && incoming(t) >= t.hp) sc -= 60;                             // already dead this turn
    if (hard && skill.priority > 0 && e >= t.hp && stat(t, 'spd') > stat(f, 'spd')) sc += 25; // priority finisher
    return sc;
  };
  const best = skill => {
    const pool = reachable(b, f, skill);
    if (f.taunter && skill.target === 'enemy') { const t = byId(b, f.taunter); if (active(t) && pool.includes(t)) return { score: dmgScore(skill, t), target: t.id, est: estimate(b, f, t, skill) }; }
    if (skill.target === 'enemies') return { score: pool.reduce((a, t) => a + Math.max(0, dmgScore(skill, t)), 0) * 0.85, target: null, est: 0 };
    let top = { score: -999, target: null, est: 0 };
    for (const t of pool) { const sc = dmgScore(skill, t); if (sc > top.score) top = { score: sc, target: t.id, est: estimate(b, f, t, skill) }; }
    return top;
  };
  options.push({ type: 'attack', ...best(basicAttack(f, attackName)) });
  // Can any foe kill me within two of their turns?
  const threatened = foes.some(t => dangers.get(t.id) * 2 >= f.hp);
  for (const s of f.skills) {
    if (s.cost > f.sp || (f.cds[s.name] ?? 0) > 0) continue;
    if (s.once && f.used?.[s.name]) continue;
    if (s.hpCost && f.hp <= f.maxHp * (s.hpCost / 100) * 1.5) continue;
    if (s.kind === 'magic' && f.statuses.some(x => x.id === 'silence')) continue;
    let o = null;
    switch (s.kind) {
      case 'physical': case 'magic': {
        const r = best(s);
        let bonus = s.status ? (s.status.chance / 100) * (hard ? 18 : 12) : 0;
        if (f.side === 'enemy') bonus += 10; // enemies fight with their techniques, not just plain hits
        if (s.selfStages) bonus += Object.values(s.selfStages).reduce((a, v) => a + v, 0) * 4;
        if (s.charge) bonus -= hard ? 4 : 10;
        if (s.status && ['mark', 'vulnerable'].includes(s.status.id) && f.skills.some(k => k.bonusIf && (k.bonusIf.status === s.status.id || k.bonusIf.status === 'any'))) bonus += 12; // set up own combo
        if (s.once) bonus -= r.score < 80 ? 25 : 0;                                   // save the trump card for a kill
        if (s.recoil) bonus -= s.recoil * (hpRate(f) < 0.35 ? 60 : 20);
        if (s.hpCost) bonus -= s.hpCost * (hpRate(f) < 0.5 ? 1.5 : 0.5);
        if (s.pivot && b.format === 'singles' && benchOf(b, f.side).length) {
          const foe0 = foes[0];
          const bad = foe0 && Math.max(0, ...foe0.skills.filter(k => ['physical', 'magic'].includes(k.kind)).map(k => elementMul(f, k.element, b).mul)) >= 1.5;
          bonus += bad ? 25 : 4;
        }
        const costW = brutal && f.sp - s.cost < (f.skills.find(k => k.power >= 90)?.cost ?? 0) && r.score < 150 ? 30 : 15;
        o = { score: r.score + bonus - s.cost / Math.max(1, f.maxSp) * costW, target: r.target, est: r.est };
        break;
      }
      case 'heal': {
        const pool = s.target === 'self' ? [f] : friends;
        const worst = pool.slice().sort((x, y) => hpRate(x) - hpRate(y))[0];
        const line = hard ? 0.62 : 0.55;
        if (worst && hpRate(worst) < line) o = { score: (1 - hpRate(worst)) * (hard ? 140 : 120) + (worst.threat === 'boss' ? 20 : 0), target: worst.id };
        break;
      }
      case 'revive': if (downed.length) o = { score: 115, target: downed[0].id }; break;
      case 'cleanse': { const sick = friends.find(x => x.statuses.some(st => !STATUS[st.id].good)); if (sick) o = { score: hard ? 55 : 40, target: sick.id }; break; }
      case 'buff': case 'guard': {
        const t = s.target === 'self' ? f : (friends.slice().sort((x, y) => (y.derived?.pow ?? 0) - (x.derived?.pow ?? 0))[0] ?? f);
        const total = Object.values(t.stages ?? {}).reduce((a, v) => a + Math.max(0, v), 0);
        const already = s.stages ? Object.entries(s.stages).every(([k, v]) => (t.stages[k] ?? 0) >= (hard && s.target === 'allies' ? v : Math.min(4, v * 2))) : s.status ? t.statuses.some(x => x.id === s.status.id) : false;
        if (s.kind === 'guard' && s.protect) {
          // Protect when a big hit is coming (a charge about to land, or a lethal threat) — never twice in a row on purpose.
          const big = foes.some(t => t.charging || (b.intents?.[t.id]?.type === 'charge')) || foes.some(t => dangers.get(t.id) >= f.hp);
          o = { score: (f.protectChain ?? 0) > 0 ? 2 : big ? (hard ? 70 : 45) : 6, target: f.id };
        } else if (s.kind === 'guard') o = { score: hpRate(f) < 0.3 ? 30 : 4, target: f.id };
        else if (!already) {
          // Set up when nobody can punish it; stop stacking once strong.
          const safe = !threatened && hpRate(t) > 0.55;
          const team = s.target === 'allies' ? friends.filter(x => x.id !== f.id && active(x)).length + 1 : 1;
          const offense = Object.keys(s.stages ?? {}).some(k => ['pow', 'mag', 'spd'].includes(k));
          o = { score: hard
            ? (team >= 2 && offense && b.turn <= 3 ? 26 + team * 10 : safe ? (total >= 3 ? 12 : 58) : 10)
            : (b.turn <= 2 ? 34 : 16), target: t?.id };
        }
        break;
      }
      case 'debuff': {
        // Cripple the most dangerous foe that isn't already afflicted.
        const pool = foes.filter(x => !(s.status && x.statuses.some(st => st.id === s.status.id))).sort((x, y) => dangers.get(y.id) - dangers.get(x.id));
        const t = hard ? pool[0] : pool.find(() => true);
        if (t) o = { score: (hard ? 26 + (dangers.get(t.id) / maxDanger) * 12 : 22) + (s.status ? s.status.chance / 5 : 6), target: t.id };
        break;
      }
    }
    if (o) { o.score += kwScore(b, f, s, o.target ? byId(b, o.target) : foes[0]); options.push({ type: 'skill', skill: s.name, ...o }); }
  }
  // Resource play: when the move that matters is just out of reach, take a breath instead of poking.
  {
    const basicScore = options[0]?.score ?? 0;
    let want = null;
    for (const k of f.skills) {
      if (!['physical', 'magic'].includes(k.kind) || k.cost <= f.sp || (f.cds[k.name] ?? 0) > 1) continue;
      const r = best(k);
      if (!want || r.score > want.score) want = { score: r.score, cost: k.cost };
    }
    const gain = Math.round(f.maxSp * 0.2) + 1;
    if (want && f.sp + gain >= want.cost && want.score > basicScore * (hard ? 1.5 : 2.2) && !(threatened && hpRate(f) < 0.4)) {
      options.push({ type: 'rest', score: Math.max(basicScore + 1, want.score * (hard ? 0.55 : 0.4)) });
    }
  }
  if (hpRate(f) < 0.25 && !options.some(o => o.score > 50)) options.push({ type: 'defend', score: 26 });
  if (f.row === 'back' && !options.some(o => o.score > 20) && f.skills.every(s => s.range === 'melee' || !['physical', 'magic'].includes(s.kind))) options.push({ type: 'swap', score: 22 });
  // Singles: switch out only of a clearly losing type matchup, rarely (never turn 1, once per 3 turns per side).
  if (b.format === 'singles' && hard && !f.trapped && b.turn > 1 && (b.turn - (b.lastSwitch?.[f.side] ?? -9)) >= 3 && hpRate(f) > 0.3) {
    const foe = foes[0];
    const typed = (a, d) => Math.max(0, ...[basicAttack(a, attackName), ...a.skills].filter(k => ['physical', 'magic'].includes(k.kind)).map(k => elementMul(d, k.element, b).mul));
    const myBest = typed(f, foe), theirBest = typed(foe, f);
    if (myBest <= 0.5 && theirBest >= 2) {
      const pick = benchOf(b, f.side).filter(m => m.hp / m.maxHp > 0.4)
        .map(m => ({ m, safe: typed(foe, m), hit: typed(m, foe) }))
        .filter(x => x.safe <= (brutal ? 1 : 0.5) && x.hit >= 1)
        .sort((x, y) => (y.hit - y.safe) - (x.hit - x.safe))[0];
      if (pick) options.push({ type: 'switch', target: pick.m.name, score: 999 });
    }
  }
  if (b.field) options.push(...fieldOptions(b, f, hard));
  for (const o of options) {
    if (o.type !== 'skill') continue;
    const s = f.skills.find(x => x.name === o.skill);
    if (s && ['buff', 'debuff', 'heal', 'revive', 'cleanse'].includes(s.kind) && planned.some(it => it.skill === s.name)) o.score *= 0.2;
  }
  options.sort((x, y) => y.score - x.score);
  const major = f.threat === 'boss' || f.threat === 'elite' || !!f.codexId;
  const sharp = brutal ? 1 : hard ? (major ? 0.95 : 0.85) : (major ? 0.8 : 0.55);
  const top = options[0];
  const near = options.filter(o => o.score >= top.score - Math.abs(top.score) * 0.3);
  const pick = rng.chance(sharp) || near.length < 2 ? top : rng.pick(near) ?? top;
  return pick;
}

/** How much the AI values what a skill does with its keyword right now (spent power is already in the damage estimate). */
function kwScore(b, f, s, t) {
  const kw = s.kw;
  const d = kw && kwDef(b.keywords, kw.key);
  if (!d) return 0;
  const foe = t && t.side !== f.side ? t : foesOf(b, f)[0];
  if (kw.role !== 'spend') {
    const n = kwCount(d.holder === 'self' ? f : foe, d.name);
    if (kw.role === 'amp' && !n) return -8;
    if (n >= d.max) return -4;
    const set = d.at === 'full' && n + kw.n >= d.max ? 26 : 8 + kw.n * 4;
    return ['physical', 'magic'].includes(s.kind) ? set : Math.min(6, set);   // a whole turn spent only on setting up is dear
  }
  const n = kwCount(kwFrom(d, kw) === 'self' ? f : foe, d.name);
  const full = n / d.max;
  if (kw.effect === 'power') return n >= d.max - 1 ? 10 : n === 1 ? -6 : 0;   // let it grow before cashing in
  if (!n) return -2;
  return { burst: 22 * full, heal: (1 - f.hp / f.maxHp) * 45 * full, sp: f.sp < f.maxSp * 0.4 ? 18 * full : 2, shield: n >= 2 ? 16 : 0, haste: n >= 2 ? 10 : 0 }[kw.effect] ?? 0;
}

/* ---------- Results ---------- */
export function rewardsOf(b) {
  if (b.status !== 'win') return { exp: 0 };
  const w = { minion: 0.5, normal: 1, elite: 2, boss: 4 };
  return { exp: b.fighters.filter(f => f.side === 'enemy').reduce((a, f) => a + (w[f.threat] ?? 1), 0) };
}

export function snapshot(b) {
  return b.fighters.map(f => ({ id: f.id, name: f.name, side: f.side, hp: f.hp, maxHp: f.maxHp, sp: f.sp, maxSp: f.maxSp, down: f.down, out: f.out, statuses: f.statuses.map(s => ({ ...s })), stages: { ...f.stages } }));
}
