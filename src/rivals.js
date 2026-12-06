// Rivals: what each fight with a registered character left behind, and how they come back for the next one.
// Everything here is read from the battle records in s.deeds, so a retry or a rollback takes it away by itself.
import { clamp } from './util.js';

/** A real element, not a plain kind of hit. */
export const realElement = el => (!el || ['none', 'physical', 'magic', 'normal', '무속성'].includes(String(el).trim().toLowerCase()) ? '' : String(el));

/**
 * For one finished battle: each registered foe, the move of the player that hurt them most, and who fell.
 * Pure: the same history gives the same notes.
 */
export function foeNotes({ history = [], fighters = [], name = '' }) {
  const ev = history.flatMap(h => h.events ?? []);
  const out = [];
  for (const f of fighters) {
    if (f.side !== 'enemy' || !f.codexId) continue;
    const dmg = {};
    let cur = null;
    for (const e of ev) {
      if (e.t === 'use') cur = e.who === name ? e : null;
      else if (e.t === 'hit' && cur && e.who === name && e.target === f.name && e.dmg > 0) {
        const k = cur.skill;
        (dmg[k] ??= { skill: k, element: realElement(cur.element), basic: !!cur.basic, n: 0 }).n += e.dmg;
      }
    }
    const top = Object.values(dmg).sort((a, b) => b.n - a.n)[0] ?? null;
    out.push({
      id: f.codexId, name: f.name,
      top: top && !top.basic ? { skill: top.skill, element: top.element } : null,
      fell: ev.some(e => e.t === 'down' && e.who === f.name),
      felled: ev.some(e => e.t === 'down' && e.who === name),
    });
  }
  return out;
}

/** Every recorded battle with this registered character, oldest first. */
export function boutsWith(s, id) {
  return (s?.deeds ?? []).filter(d => (d.foes ?? []).some(f => f.id === id)).map(d => ({ ...d.foes.find(f => f.id === id), result: d.result, at: d.at, battle: d.id }));
}

/** Wins and losses of {{user}} against this character. */
export function recordOf(s, id) {
  const list = boutsWith(s, id);
  const r = { met: list.length, win: 0, lose: 0, fled: 0, last: list.at(-1) ?? null, list };
  for (const x of list) { if (x.result === 'win') r.win++; else if (x.result === 'lose') r.lose++; else if (x.result === 'fled') r.fled++; }
  return r;
}
export const recordText = r => !r?.met ? '' : [r.win ? `${r.win}승` : '', r.lose ? `${r.lose}패` : '', r.fled ? `도주 ${r.fled}` : ''].filter(Boolean).join(' ') || `${r.met}번 만남`;

/**
 * A character {{user}} has beaten comes back ready for what beat them: less damage from that move (and its element).
 * Grows a little with every loss and stays small. Null when they never lost or nothing stood out.
 */
export function counterFor(s, id) {
  const lost = boutsWith(s, id).filter(x => x.result === 'win');
  const last = lost.at(-1);
  if (!last?.top?.skill) return null;
  return { skill: last.top.skill, element: last.top.element || '', ward: clamp(10 + 6 * (lost.length - 1), 10, 22), n: lost.length };
}
export const counterText = c => !c ? '' : `지난번 「${c.skill}」에 대비함 · 그 기술${c.element ? `과 ${c.element} 속성` : ''} 피해 -${c.ward}%`;

/** One line per character for the story model: how things stand between them and {{user}}. */
export function rivalLines(s, entries = [], max = 5) {
  const rows = entries.map(e => ({ e, r: recordOf(s, e.id) })).filter(x => x.r.met).sort((a, b) => (b.r.last?.at ?? 0) - (a.r.last?.at ?? 0)).slice(0, max);
  return rows.map(({ e, r }) => {
    const last = r.last;
    const how = last.result === 'win' ? `{{user}} won last time${last.top ? ` with ${last.top.skill}` : ''}; they will come back prepared for it`
      : last.result === 'lose' ? 'they beat {{user}} last time' : last.result === 'fled' ? '{{user}} got away last time' : 'the last fight was broken off';
    return `${e.name}: ${r.win} win(s), ${r.lose} loss(es) for {{user}} against them — ${how}`;
  });
}
