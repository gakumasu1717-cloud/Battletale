// Growth of the player's character.
//  - experience: after real fights, computed by the engine; levels give points to raise numbers INSIDE the current rank
//  - insight:    from how fights were fought (deeds); enough of it opens an awakening: three offers, pick one
//  - awakening:  changes how the character fights (a keyword, a skill, a trait, a new skill, or a small coded effect)
// Rank itself is never raised here: the story does that, and the caps move with it.
import { clamp, clone } from './util.js';
import { KW_ON, KW_BURST, kwDef, kwName, normalizeSkillKw, KW_EFFECT } from './keywords.js';
import { normalizeSkill, auditSheet, tierOf, STATUS, useAwakeningCleaner } from './catalog.js';

export const MAX_AWAKENINGS = 8, POINTS_PER_LEVEL = 2, MAX_SKILLS = 8;
const text = (v, max) => String(v ?? '').replace(/[<>\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, d, lo, hi) => { const n = Math.round(Number(v)); return clamp(v != null && v !== '' && Number.isFinite(n) ? n : d, lo, hi); };

export const newGrowth = () => ({ level: 1, xp: 0, points: 0, spent: {}, insight: 0, offers: null, rerolled: false, log: {}, undo: null });
/** The chat's growth record, always the same object (missing fields filled in). */
export const growthOf = s => { if (!s.growth || typeof s.growth !== 'object') s.growth = {}; for (const [k, v] of Object.entries(newGrowth())) s.growth[k] ??= v; return s.growth; };
export const xpNeed = level => 60 + 20 * (Math.max(1, level) - 1);
export const insightNeed = n => 9 + 2 * n;

/* ---------- Experience ---------- */
const WEIGHT = { minion: 3, normal: 10, elite: 30, boss: 50 };
/** Small fry barely counts; a named or equal opponent does. Losing teaches half, running a quarter. */
export function battleXp({ enemies = [], ratio = 1, status }) {
  const each = enemies.map(f => Math.max(WEIGHT[f.threat] ?? 10, f.codexId ? 30 : 0));
  const small = Math.min(12, each.filter(x => x < 10).reduce((a, x) => a + x, 0));
  const base = small + each.filter(x => x >= 10).reduce((a, x) => a + x, 0);
  const part = status === 'win' || status === 'success' ? 1 : status === 'lose' ? 0.5 : status === 'fled' ? 0.25 : 0;
  return Math.round(Math.min(150, base * clamp(ratio, 0.3, 2)) * part);
}
const INSIGHT = { comeback: 3, upset: 3, flawless: 2, fieldwin: 2, defeat: 2, breaker: 1, steal: 1, variety: 1, react: 1, endure: 1, burst: 0.5, spend: 0.5, field: 0.5, weather: 0.5 };
export const deedInsight = marks => Math.min(5, Object.entries(marks ?? {}).reduce((a, [k, n]) => a + (INSIGHT[k] ?? 0) * Math.min(2, n), 0));

/* ---------- Numbers inside the rank ---------- */
/** What can still be raised: [{ key, label, now, max, step }]. Empty when the rank is full or unknown. */
export function raisable(sheet, profile) {
  const t = sheet && tierOf(profile, sheet.tier);
  if (!t) return [];
  const out = (profile.stats ?? []).map(s => ({ key: s.key, label: s.label || s.key, now: Number(sheet.stats?.[s.key]) || 0, max: t.stat[1], step: Math.max(1, Math.round((t.stat[1] - t.stat[0]) * 0.05)) }));
  out.push({ key: 'maxHp', label: profile.hpLabel ?? 'HP', now: sheet.maxHp, max: t.hp[1], step: Math.max(1, Math.round((t.hp[1] - t.hp[0]) * 0.06)) });
  if (sheet.maxSp > 0) out.push({ key: 'maxSp', label: profile.spLabel ?? 'SP', now: sheet.maxSp, max: t.sp[1], step: Math.max(1, Math.round((t.sp[1] - t.sp[0]) * 0.06)) });
  return out.filter(x => x.now < x.max);
}
/** Spend one point. Returns the amount added (0 = not possible). Mutates. */
export function raiseOne(s, profile, key) {
  const g = growthOf(s);
  const r = g.points > 0 && s.player ? raisable(s.player, profile).find(x => x.key === key) : null;
  if (!r) return 0;
  const add = Math.min(r.step, r.max - r.now);
  if (key === 'maxHp') { s.player.maxHp += add; s.player.hp += add; }
  else if (key === 'maxSp') { s.player.maxSp += add; s.player.sp += add; }
  else s.player.stats[key] = r.now + add;
  g.points -= 1;
  g.spent[key] = (g.spent[key] ?? 0) + 1;
  return add;
}
/** Book one finished battle (once per battle id). Returns what was gained, or null. */
export function bookBattle(s, profile, { id, xp, marks, big }) {
  const g = growthOf(s);
  if (!s.player || g.log[id]) return null;
  const full = !raisable(s.player, profile).length;
  const got = { xp, insight: big ? deedInsight(marks) : 0, levels: 0 };
  // A rank with no room left turns experience into insight.
  if (full && xp) { got.insight += xp / 30; got.xpToInsight = true; } else {
    g.xp += xp;
    while (g.xp >= xpNeed(g.level)) { g.xp -= xpNeed(g.level); g.level += 1; g.points += POINTS_PER_LEVEL; got.levels += 1; }
  }
  got.insight = Math.round(got.insight * 2) / 2;
  if ((s.player.awakenings ?? []).length < MAX_AWAKENINGS) g.insight += got.insight; else got.insight = 0;
  g.undo = null;
  g.log = Object.fromEntries([...Object.entries(g.log), [id, got]].slice(-30));
  return got;
}
export const canAwaken = s => !!s.player && (s.player.awakenings ?? []).length < MAX_AWAKENINGS && growthOf(s).insight >= insightNeed((s.player.awakenings ?? []).length);

/* ---------- Awakenings ---------- */
export const COND_KO = { always: '항상', lowHp: '내 HP 40% 이하일 때', highHp: '내 HP 80% 이상일 때', tide: '흐름이 내 공격에 유리할 때', spot: '자리를 차지했을 때', afterField: '전장을 이용한 다음 턴까지', variety: '직전과 다른 기술을 쓸 때', opening: '처음 2턴 동안', foeStatus: '상대가 상태이상일 때', foeKw: '상대에게 키워드가 쌓였을 때', selfKw: '내게 키워드가 쌓였을 때' };
export const ON_KO = { kill: '적을 쓰러뜨리면', hurt: '피해를 받으면', fielduse: '전장을 이용하면', spend: '키워드를 소비하면' };
const TYPES = ['kw', 'skill', 'trait', 'learn', 'code'];

/** Sanitize an awakening; null when it says nothing the engine can do. */
export function normalizeAwakening(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = text(raw.name, 20), type = TYPES.includes(raw.type) ? raw.type : null;
  if (!name || !type) return null;
  const out = { name, type, desc: text(raw.desc, 160), why: text(raw.why, 120) };
  if (type === 'kw') {
    const kw = kwName(raw.kw), s = raw.set && typeof raw.set === 'object' ? raw.set : {}, set = {};
    if (Object.hasOwn(KW_ON, s.on)) set.on = s.on;
    if (s.max != null) set.max = int(s.max, 4, 2, 8);
    if (Object.hasOwn(KW_BURST, s.burst)) set.burst = s.burst;
    if (s.amount != null) set.amount = int(s.amount, 8, 2, 14);
    if (s.at === 'full' || s.at === 'spend') set.at = s.at;
    if (s.decay != null) set.decay = int(s.decay, 0, 0, 2);
    if (!kw || !Object.keys(set).length) return null;
    Object.assign(out, { kw, set });
  } else if (type === 'skill') {
    const c = raw.change && typeof raw.change === 'object' ? raw.change : {}, ch = {};
    if (Object.hasOwn(KW_EFFECT, c.effect)) ch.effect = c.effect;
    if (c.power != null) ch.power = int(c.power, 0, -30, 15);
    if (c.drain != null) ch.drain = clamp(Number(c.drain) || 0, 0, 0.25);
    if (Number(c.priority) > 0) ch.priority = 1;
    if (c.cost != null) ch.cost = int(c.cost, 0, -8, 12);
    if (c.cooldown != null) ch.cooldown = int(c.cooldown, 0, -1, 2);
    if (c.recoil != null) ch.recoil = clamp(Number(c.recoil) || 0, 0, 0.3);
    if (c.hpCost != null) ch.hpCost = int(c.hpCost, 0, 0, 15);
    if (c.status && Object.hasOwn(STATUS, c.status.id)) ch.status = { id: c.status.id, chance: int(c.status.chance, 25, 5, 40) };
    const skill = text(raw.skill, 40);
    if (!skill || !Object.keys(ch).length) return null;
    Object.assign(out, { skill, change: ch });
  } else if (type === 'trait') {
    const when = Object.hasOwn(COND_KO, raw.when) ? raw.when : 'always', on = Object.hasOwn(ON_KO, raw.on) ? raw.on : null;
    const gain = raw.gain && typeof raw.gain === 'object' ? raw.gain : {}, cost = raw.cost && typeof raw.cost === 'object' ? raw.cost : {};
    const g = {};
    if (on) { for (const [k, hi] of [['heal', 6], ['sp', 10]]) if (gain[k]) g[k] = int(gain[k], 0, 1, hi); if (gain.kw) g.kw = kwName(gain.kw); }
    else for (const k of ['dmg', 'ward']) if (gain[k]) g[k] = int(gain[k], 0, 1, when === 'always' ? 8 : k === 'dmg' ? 25 : 20);
    if (!Object.keys(g).length) return null;
    Object.assign(out, { when, ...(on ? { on } : {}), gain: g, cost: { take: int(cost.take, 0, 0, 15), give: int(cost.give, 0, 0, 15) } });
    if (['foeKw', 'selfKw'].includes(when)) { out.kw = kwName(raw.kw); out.n = int(raw.n, 2, 1, 5); if (!out.kw) return null; }
  } else if (type === 'learn') {
    const line = text(raw.line, 200);
    if (!/[:：]/.test(line)) return null;
    Object.assign(out, { line, from: text(raw.from, 30) });
  } else {
    out.idea = text(raw.idea, 300);
    if (!out.idea && !raw.code) return null;
    if (raw.code) out.code = String(raw.code).slice(0, 1500);
  }
  return out;
}
export const normalizeAwakenings = raw => (Array.isArray(raw) ? raw : []).map(normalizeAwakening).filter(Boolean).slice(0, MAX_AWAKENINGS);

useAwakeningCleaner(normalizeAwakenings);

/** Readable rules of an awakening. */
export function awakeningText(a) {
  if (a.type === 'kw') return `「${a.kw}」: ${[a.set.on ? `${KW_ON[a.set.on]} 쌓임` : '', a.set.max ? `최대 ${a.set.max}개` : '', a.set.at ? (a.set.at === 'full' ? '가득 차면 저절로 터짐' : '내가 원할 때 소비') : '', a.set.burst ? `터지면 ${KW_BURST[a.set.burst]}` : '', a.set.amount ? `효과 ${a.set.amount}%` : '', a.set.decay != null ? `턴마다 -${a.set.decay}` : ''].filter(Boolean).join(' · ')} (나에게만)`;
  if (a.type === 'skill') { const c = a.change; return `「${a.skill}」: ${[c.effect ? `키워드 소비 → ${KW_EFFECT[c.effect]}` : '', c.power ? `위력 ${c.power > 0 ? '+' : ''}${c.power}` : '', c.drain ? `피해 흡수 ${Math.round(c.drain * 100)}%` : '', c.priority ? '선공' : '', c.status ? `${STATUS[c.status.id].ko} ${c.status.chance}%` : '', c.cost ? `소모 ${c.cost > 0 ? '+' : ''}${c.cost}` : '', c.cooldown ? `재사용 ${c.cooldown > 0 ? '+' : ''}${c.cooldown}턴` : '', c.recoil ? `반동 ${Math.round(c.recoil * 100)}%` : '', c.hpCost ? `HP ${c.hpCost}% 소모` : ''].filter(Boolean).join(' · ')}`; }
  if (a.type === 'trait') {
    const when = a.on ? ON_KO[a.on] : ['foeKw', 'selfKw'].includes(a.when) ? `${a.when === 'foeKw' ? '상대' : '내'} ${a.kw} ${a.n}개 이상일 때` : COND_KO[a.when];
    return `${when} ${[a.gain.dmg ? `주는 피해 +${a.gain.dmg}%` : '', a.gain.ward ? `받는 피해 -${a.gain.ward}%` : '', a.gain.heal ? `HP ${a.gain.heal}% 회복` : '', a.gain.sp ? `기력 ${a.gain.sp}% 회복` : '', a.gain.kw ? `${a.gain.kw} +1` : ''].filter(Boolean).join(' · ')}${a.on ? ' (턴당 1번)' : ''}${a.cost.take ? ` / 대가: 받는 피해 +${a.cost.take}%` : ''}${a.cost.give ? ` / 대가: 주는 피해 -${a.cost.give}%` : ''}`;
  }
  if (a.type === 'learn') return `새 기술 ${a.line}${a.from ? ` (${a.from}에게서)` : ''}`;
  return `특별한 효과: ${a.idea || a.desc}`;
}

/**
 * Put an awakening on a sheet. Returns the changed copy, or null when it changes nothing (the rank budget ate it, the
 * skill or keyword does not exist, …). Coded ones need their checked code first.
 */
export function applyAwakening(sheet, a, profile) {
  const sh = clone(sheet);
  const have = sh.awakenings ?? [];
  if (have.length >= MAX_AWAKENINGS || have.some(x => x.name === a.name)) return null;
  if (a.type === 'kw') { if (!kwDef(profile.keywords, a.kw) || !sh.skills.some(k => k.kw?.key === a.kw)) return null; }
  else if (a.type === 'trait') {
    if (a.kw && !kwDef(profile.keywords, a.kw)) return null;
    if (a.gain.kw && !kwDef(profile.keywords, a.gain.kw)) return null;
  } else if (a.type === 'skill') {
    const i = sh.skills.findIndex(k => k.name === a.skill);
    if (i < 0) return null;
    const k = sh.skills[i], c = a.change, before = JSON.stringify(k);
    if (c.effect) { if (k.kw?.role !== 'spend') return null; k.kw = normalizeSkillKw({ ...k.kw, effect: c.effect }); }
    if (c.power && ['physical', 'magic'].includes(k.kind)) k.power = clamp(k.power + c.power, 10, 200);
    if (c.drain) k.drain = Math.max(k.drain ?? 0, c.drain);
    if (c.priority) k.priority = Math.max(1, k.priority ?? 0);
    if (c.status) k.status = { id: c.status.id, chance: c.status.chance, turns: STATUS[c.status.id].turns };
    if (c.cost) k.cost = Math.max(0, k.cost + c.cost);
    if (c.cooldown) k.cooldown = clamp((k.cooldown ?? 0) + c.cooldown, 0, 9);
    if (c.recoil) k.recoil = c.recoil;
    if (c.hpCost) k.hpCost = c.hpCost;
    const probe = { ...sh, skills: sh.skills.map(x => clone(x)) };
    auditSheet(probe, profile, { maxSkills: 12 });
    sh.skills[i] = probe.skills[i] ?? k;
    if (JSON.stringify(sh.skills[i]) === before) return null;
  } else if (a.type === 'learn') {
    if (sh.skills.length >= MAX_SKILLS) return null;
    const k = normalizeSkill(a.line, { maxSp: sh.maxSp });
    if (!k || sh.skills.some(x => x.name === k.name)) return null;
    const probe = { ...sh, skills: [...sh.skills.map(x => clone(x)), k] };
    auditSheet(probe, profile, { maxSkills: 12 });
    sh.skills = [...sh.skills, probe.skills.at(-1)];
  } else if (!a.code) return null;
  sh.awakenings = [...have, a];
  return sh;
}

/* ---------- Offers without a model ---------- */
/** Offers made from the deeds alone; used when there is no aux model and to fill up what it got wrong. */
export function plainOffers(sheet, profile, marks = {}) {
  const spend = (sheet.skills ?? []).find(k => k.kw?.role === 'spend');
  const main = spend?.kw.key ?? (sheet.skills ?? []).find(k => k.kw)?.kw.key;
  const d = kwDef(profile.keywords, main);
  const T = (deeds, a) => ({ w: deeds.reduce((x, k) => x + (marks[k] ?? 0), 0), a });
  const list = [
    T(['comeback', 'endure', 'defeat'], { type: 'trait', name: '벼랑 끝의 힘', when: 'lowHp', gain: { dmg: 20 }, desc: '몰릴수록 강해진다.' }),
    T(['defeat'], { type: 'trait', name: '꺾이지 않는 몸', when: 'lowHp', gain: { ward: 18 }, desc: '진 싸움에서 버티는 법을 배웠다.' }),
    T(['flawless'], { type: 'trait', name: '흐트러짐 없는 자세', when: 'highHp', gain: { ward: 14 }, desc: '틈을 내주지 않는다.' }),
    T(['field', 'fieldwin', 'react'], { type: 'trait', name: '지형을 읽는 눈', when: 'afterField', gain: { dmg: 20 }, desc: '주변을 쓴 뒤의 빈틈을 노린다.' }),
    T(['weather', 'field'], { type: 'trait', name: '자리 잡기', when: 'spot', gain: { dmg: 14, ward: 8 }, desc: '잡은 자리를 놓치지 않는다.' }),
    T(['variety'], { type: 'trait', name: '읽히지 않는 손', when: 'variety', gain: { dmg: 14 }, desc: '같은 수를 되풀이하지 않는다.' }),
    T(['spend', 'steal', 'burst'], d ? { type: 'trait', name: '되감기', on: 'spend', gain: { sp: 8 }, desc: '쓴 만큼 숨을 되찾는다.' } : null),
    T(['breaker', 'upset'], { type: 'trait', name: '기선 제압', when: 'opening', gain: { dmg: 22 }, cost: { take: 5 }, desc: '먼저 몰아붙인다.' }),
    T(['burst', 'spend'], d ? { type: 'kw', name: `깊어진 ${d.name}`, kw: d.name, set: { max: Math.min(8, d.max + 1), amount: Math.min(14, d.amount + 3) }, desc: '더 많이 쌓아 더 크게 쓴다.' } : null),
  ];
  return list.filter(x => x.a).sort((x, y) => y.w - x.w).map(x => normalizeAwakening(x.a)).filter(a => a && applyAwakening(sheet, a, profile));
}
/** Keep the offers that really do something, then fill up to three. */
export function cleanOffers(raw, sheet, profile, marks) {
  const out = [];
  for (const r of [...(Array.isArray(raw) ? raw : []).map(normalizeAwakening), ...plainOffers(sheet, profile, marks)]) {
    if (!r || out.length >= 3 || out.some(x => x.name === r.name)) continue;
    if (r.type === 'code' ? out.some(x => x.type === 'code') || (sheet.awakenings ?? []).some(x => x.name === r.name) : !applyAwakening(sheet, r, profile)) continue;
    out.push(r);
  }
  return out;
}
