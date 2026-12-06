// Pokémon-style battle screen pieces: scene, info boxes, HP bars, sprites, menu grid.
import { escapeHtml as h, clamp } from './util.js';
import { kwText, kwSkillText } from './keywords.js';
import { STATUS, typeName, typeIn, typesFor, skillLine, POKE_TYPES, ELEMENT_KO, bonusText, toPoke } from './catalog.js';
import * as E from './engine.js';

const hpCls = p => (p > 50 ? 'g' : p > 20 ? 'y' : 'r');
const STAGE_SHORT = { pow: '공격', mag: '특공', def: '방어', res: '특방', spd: '스피드', acc: '명중', eva: '회피', luk: '운' };
const STAT_NAME = { pow: '공격', mag: '특수공격', def: '방어', res: '특수방어', spd: '스피드', acc: '명중', luk: '운' };
const stageX = (k, v = 0) => (k === 'acc' || k === 'eva' ? (v >= 0 ? (3 + v) / 3 : 3 / (3 - v)) : (v >= 0 ? (3 + v) / 3 : 3 / (3 - v)));
const STATUS_SHORT = { burn: '화상', poison: '독', bleed: '출혈', regen: '재생', stun: '기절', freeze: '얼음', sleep: '잠듦', blind: '실명', silence: '침묵', confuse: '혼란', shield: '보호막', taunt: '도발', fear: '공포' };


/* ---------- Pixel silhouettes (16×16). # = body, o = eye/highlight ---------- */
const PIX = {
  male: ['......####......', '.....######.....', '.....######.....', '.....#o##o#.....', '.....######.....', '......####......', '....########....', '...##########...', '..############..', '..##.######.##..', '..##.######.##..', '..##.######.##..', '.....######.....', '.....##..##.....', '.....##..##.....', '....###..###....'],
  female: ['.....######.....', '....########....', '....##o##o##....', '....########....', '...##########...', '...##.####.##...', '...#.######.#...', '..##.######.##..', '..#..######..#..', '.....######.....', '....########....', '...##########...', '..############..', '.....##..##.....', '.....##..##.....', '....###..###....'],
  monster: ['................', '..#..........#..', '..##........##..', '...##########...', '...#o######o#...', '...##########...', '....##.##.##....', '..############..', '.##############.', '.##############.', '.##############.', '..############..', '..##..####..##..', '..##..####..##..', '..##........##..', '.###........###.'],
  geometric: ['.......##.......', '......####......', '.....######.....', '....########....', '...####oo####...', '..############..', '.##############.', '################', '.##############.', '..############..', '...##########...', '....########....', '.....######.....', '......####......', '.......##.......', '................'],
  kaiju: ['.........#.#.#..', '........#######.', '.......####o###.', '.......#########', '..#....######...', '.##...#######...', '.##..#########..', '..############..', '..#############.', '...############.', '...###########..', '....##########..', '....###...###...', '....###...###...', '...####..####...', '................'],
  unknown: ['.....######.....', '....########....', '...##########...', '..############..', '..############..', '.##############.', '.##############.', '.##############.', '.##############.', '.##############.', '..############..', '..############..', '...##########...', '...##.####.##...', '...#...##...#...', '................'],
  fairy: ['................', '..##........##..', '.####......####.', '.#####.##.#####.', '.####.####.####.', '..###.#oo#.###..', '...##.####.##...', '......####......', '.....######.....', '....##.##.##....', '.......##.......', '......#..#......', '......#..#......', '................', '................', '................'],
};
export const SHAPE_KO = { male: '남자', female: '여자', monster: '몬스터', geometric: '도형', kaiju: '괴수', unknown: '미지', fairy: '요정' };
const svgCache = {};
export function pixelSvg(shape, color) {
  const key = `${shape}|${color}`;
  if (svgCache[key]) return svgCache[key];
  const rows = PIX[shape] ?? PIX.unknown;
  let rects = '';
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c === '#') rects += `<rect x="${x}" y="${y}" width="1" height="1" fill="${color}"/>`;
    else if (c === 'o') rects += `<rect x="${x}" y="${y}" width="1" height="1" fill="#fff"/>`;
  }));
  // A 1px dark outline makes the silhouette pop on any background.
  return (svgCache[key] = `<svg class="pk-pix" viewBox="-1 -1 18 18" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg"><g filter="url(#o)">${rects}</g>${shape === 'unknown' ? '<text x="8" y="11.5" font-size="8" text-anchor="middle" fill="#fff" font-weight="900" font-family="monospace">?</text>' : ''}</svg>`);
}

/* ---------- Type colours ----------
 * A fixed set of usable colours (SWATCHES). Each rule set decides which colour a type gets:
 *  - Pokémon rules: the 18 types keep their own colours (POKE_HEX).
 *  - World rules: the world's rule set picks a swatch per element (profile.colors, chosen by the setup / rule analysis
 *    and editable in the rule editor); an element without a pick gets one by what its name means.
 * Skill chips, skill cards, fighter cards and the battlefield mood all read the colour from here, so every screen
 * shows the same colour for the same type under the active rules. */
export const SWATCHES = Object.freeze({
  홍염: '#d4442c', 주황: '#e07a1f', 황금: '#c9a227', 노랑: '#cbb51c', 연두: '#86ad2a', 초록: '#3f9a3c', 청록: '#1f9e8f',
  하늘: '#45a6d6', 파랑: '#2f6fd0', 남색: '#3b4aa8', 보라: '#7d4fc9', 자주: '#a63f9a', 분홍: '#d65f9e', 핏빛: '#9e2236',
  갈색: '#93642f', 모래: '#b39a62', 은색: '#7f98a3', 백광: '#c8b98a', 회색: '#8a8c8a', 먹색: '#4f4859',
});
const POKE_HEX = { normal: '#9fa19f', fire: '#e62829', water: '#2980ef', grass: '#3fa129', electric: '#c9a400', ice: '#3dcef3', fighting: '#ff8000', poison: '#9141cb', ground: '#915121', flying: '#81b9ef', psychic: '#ef4179', bug: '#91a119', rock: '#afa981', ghost: '#704170', dragon: '#5060e1', dark: '#624d4e', steel: '#60a1b8', fairy: '#ef70ef' };
// World elements with no pick from the rule set: a swatch by meaning.
const WORLD_DEFAULT = { normal: '회색', none: '회색', physical: '회색', fire: '홍염', water: '파랑', ice: '하늘', electric: '노랑', wind: '청록', earth: '갈색', rock: '모래', light: '백광', dark: '먹색', aether: '보라', poison: '자주', grass: '초록', fighting: '주황', bug: '연두', ghost: '남색', dragon: '핏빛', steel: '은색', ground: '갈색', flying: '청록', psychic: '분홍', fairy: '분홍' };
const WORLD_GUESS = [
  [/용암|화염|불|염|열|태양|fire|flame|heat|lava|sun/i, '홍염'], [/피|혈|blood/i, '핏빛'], [/얼음|빙|냉|설|서리|ice|frost|snow/i, '하늘'], [/물|수|해|파도|water|sea|tide/i, '파랑'],
  [/뇌|번개|전기|electr|thunder|lightning/i, '노랑'], [/바람|풍|하늘|공기|wind|air|sky/i, '청록'], [/바위|돌|암석|rock|stone/i, '모래'], [/수정|crystal/i, '하늘'],
  [/땅|대지|흙|모래|earth|sand|ground/i, '갈색'], [/금속|강철|철|기계|metal|steel|iron/i, '은색'], [/독|부식|산|toxic|poison|venom|acid/i, '자주'],
  [/풀|나무|숲|식물|생명|자연|plant|wood|forest|nature|life/i, '초록'], [/영혼|유령|망령|사령|죽음|저주|ghost|spirit|soul|death|curse/i, '남색'],
  [/용|drag/i, '핏빛'], [/어둠|암흑|그림자|혼돈|공허|악|dark|shadow|chaos|void/i, '먹색'], [/신성|성광|빛|광|천|holy|light|divine|radiant/i, '백광'],
  [/정신|마나|비전|에테르|시간|공간|환상|마법|mind|psy|arcane|aether|time|space|illusion|magic/i, '보라'], [/무|격|권|기공|fight|martial/i, '주황'], [/황금|금|gold/i, '황금'],
];
const SWATCH_LIST = Object.keys(SWATCHES).filter(k => k !== '회색');
let colorCtx = { sys: 'world', colors: {} };
/** Use this rule profile's colours (called before each render). */
let kwDefs = [];
export function setColorContext(p) { kwDefs = p?.keywords ?? [];  colorCtx = { sys: p?.typeSystem === 'pokemon' ? 'pokemon' : 'world', colors: p?.colors ?? {} }; }
const swatchHex = v => (SWATCHES[v] ?? (/^#[0-9a-f]{6}$/i.test(String(v ?? '')) ? v : null));
/** The colour of a type id under the active rules. */
export function typeHex(id, sys = colorCtx.sys) {
  const k = String(id ?? '').trim();
  if (sys === 'pokemon') return POKE_HEX[k] ?? POKE_HEX[toPoke(k)] ?? POKE_HEX.normal;
  if (!k) return SWATCHES.회색;
  const picked = swatchHex(colorCtx.colors[k]);
  if (picked) return picked;
  if (WORLD_DEFAULT[k]) return SWATCHES[WORLD_DEFAULT[k]];
  for (const [re, sw] of WORLD_GUESS) if (re.test(k)) return SWATCHES[sw];
  let x = 0;
  for (const ch of k) x = (x * 31 + ch.codePointAt(0)) >>> 0;
  return SWATCHES[SWATCH_LIST[x % SWATCH_LIST.length]];
}
/** Swatch name a world element shows with right now (for the rule editor). */
export function swatchOf(id) {
  const k = String(id ?? '').trim();
  if (colorCtx.colors[k] && SWATCHES[colorCtx.colors[k]]) return colorCtx.colors[k];
  if (WORLD_DEFAULT[k]) return WORLD_DEFAULT[k];
  for (const [re, sw] of WORLD_GUESS) if (re.test(k)) return sw;
  return '';
}
/** Kept for old call sites: TYPE_HEX[id] answers with the active rules' colour. */
export const TYPE_HEX = new Proxy(POKE_HEX, { get: (_, k) => (typeof k === 'string' ? typeHex(k) : undefined) });
export const tdot = (id, label, attrs = '') => `<span class="pk-tdot" style="background:${typeHex(id)}" ${attrs}>${h(label)}</span>`;

const SHAPE_WORDS = [
  ['fairy', /요정|정령|페어리|님프|fairy|sprite|pixie|nymph|wisp/i],
  ['geometric', /골렘|구조체|기계|로봇|슬라임|큐브|수정|크리스탈|드론|포탑|토템|golem|construct|robot|slime|crystal|cube|drone|turret|totem|machine/i],
  ['kaiju', /드래곤|비룡|와이번|거대|괴수|타이탄|히드라|베헤모스|용왕|dragon|wyvern|giant|titan|kaiju|behemoth|hydra|leviathan/i],
  ['monster', /고블린|오크|오우거|늑대|야수|몬스터|괴물|해골|언데드|좀비|거미|박쥐|쥐|곰|뱀|리자드|구울|트롤|beast|wolf|goblin|orc|ogre|skeleton|zombie|spider|bat|rat|bear|snake|ghoul|troll|monster/i],
  ['female', /그녀|여자|여성|소녀|아가씨|마녀|여왕|공주|누나|언니|여사|female|woman|girl|lady|queen|witch|princess|\bshe\b/i],
  ['male', /헌터|검객|기사|경비|병사|도적|남자|소년|아저씨|청년|무사|사수|건슬링거|hunter|knight|guard|soldier|thief|man|boy|swordsman|gunslinger/i],
];
export function shapeOf(f, { side, intel = 2 } = {}) {
  if (side === 'enemy' && intel === 0) return 'unknown';
  const set = String(f.shape ?? '').toLowerCase();
  if (PIX[set]) return set;
  const g = String(f.gender ?? '').toLowerCase();
  if (/^(f|female|여|여자|여성)$/.test(g)) return 'female';
  if (/^(m|male|남|남자|남성)$/.test(g)) return 'male';
  const text = `${f.name ?? ''} ${f.desc ?? ''} ${f.className ?? ''}`;
  for (const [k, re] of SHAPE_WORDS) if (re.test(text)) return k;
  if (f.isPlayer || f.persistent || f.codexId) return 'male';
  return f.threat === 'boss' ? 'kaiju' : 'monster';
}

export function mapOf(place = '', mode = '') {
  const t = String(place);
  if (/동굴|광산|폐광|갱도|cave|mine/i.test(t)) return 'cave';
  if (/숲|정글|forest|jungle|woods/i.test(t)) return 'forest';
  if (/던전|균열|폐허|성채|유적|왕좌|dungeon|rift|ruin|castle/i.test(t)) return 'dungeon';
  if (/투기장|훈련장|경기장|아레나|도장|arena|dojo|stadium/i.test(t)) return 'arena';
  if (/바다|해변|호수|강가|sea|beach|lake|river/i.test(t)) return 'water';
  if (/설원|빙하|눈|snow|glacier|ice/i.test(t)) return 'snow';
  if (/창고|실내|보관소|건물 안|사무실|warehouse|indoor|office|archive/i.test(t)) return 'indoor';
  if (/도시|거리|빌딩|옥상|골목|city|street|roof|alley/i.test(t)) return 'city';
  if (/화산|용암|volcano|lava/i.test(t)) return 'volcano';
  return mode === 'stealth' ? 'indoor' : 'field';
}

/**
 * View fighter: { name, tier, types[], hp, maxHp, hpUnknown, showNums, sp, maxSp, statuses[], note, noteCls,
 *                 down, side, selected, posture, sub, sprite }
 */
export function vf(f, { side, intel = 2, typeSystem = 'world', note = '', noteCls = '', selected = false, posture = null, sub = '', spLabel = 'SP' } = {}) {
  return {
    name: f.name, tier: f.tier, types: typesFor(f, typeSystem).map(t => ({ id: t, label: typeName(t, typeSystem) })),
    hp: f.hp, maxHp: f.maxHp, hpUnknown: side === 'enemy' && intel === 0, showNums: side !== 'enemy' || intel >= 2,
    sp: f.maxSp > 0 && (side === 'ally' || !f.noSp) ? f.sp : null, maxSp: f.maxSp, spLabel, statuses: f.statuses ?? [], note, noteCls,
    down: !!(f.down || f.out), out: f.out, side, selected, posture, sub, threat: f.threat,
    row: f.row === 'back' ? 'back' : 'front', shape: shapeOf(f, { side, intel }), portrait: f.portrait?.src ? f.portrait : null, hidden: side === 'enemy' && intel === 0,
    stages: f.stages ?? {}, kw: f.kw ?? {}, typeSystem, isPlayer: !!f.isPlayer, codexId: f.codexId ?? null,
  };
}

function hpBar(F, ctx) {
  const to = F.hpUnknown ? 100 : clamp(Math.round(F.hp / Math.max(1, F.maxHp) * 100), 0, 100);
  const prev = ctx?.ui?.prevHp?.[F.name];
  const from = F.hpUnknown || prev == null ? to : prev;
  return `<div class="pk-hp"><div class="pk-hp-track"><div class="pk-hp-fill ${F.hpUnknown ? 'u' : hpCls(to)}" style="width:${from}%" data-to="${to}"></div></div></div>`;
}

export function infoBox(F, ctx, { compact = false } = {}) {
  const chips = F.statuses.map(s => `<span class="pk-st st-${s.id}">${STATUS_SHORT[s.id] ?? STATUS[s.id]?.ko ?? s.id}</span>`).join('')
    + Object.entries(F.stages ?? {}).filter(([, v]) => v).map(([k, v]) => `<span class="pk-stage ${v > 0 ? 'up' : 'down'}">${STAGE_SHORT[k] ?? k}${v > 0 ? '▲' : '▼'}${Math.abs(v)}</span>`).join('');
  const state = F.out === 'yield' ? '항복' : F.out ? '이탈' : F.down ? '기절' : '';
  const tlist = F.types.length ? F.types : F.typeSystem === 'pokemon' ? [{ id: 'normal', label: '노말' }] : [];
  const types = tlist.map(t => `${tdot(t.id, t.label, `title="${h(t.label)}"`)}`).join('');
  const nums = F.showNums ? `<span class="pk-nums">${F.hp}/${F.maxHp}</span>` : '';
  const sp = F.sp != null && !compact ? `<div class="pk-spl"><div style="width:${clamp(Math.round(F.sp / Math.max(1, F.maxSp) * 100), 0, 100)}%"></div></div>` : '';
  return `<div class="pk-info ${F.side} ${F.selected ? 'sel' : ''} ${F.down ? 'down' : ''} ${compact ? 'compact' : ''}" data-act="pk:inspect" data-v="${h(F.name)}">
    <div class="pk-row1"><span class="pk-name">${h(F.name)}</span>${types}${F.threat === 'boss' ? '<span class="pk-boss">BOSS</span>' : F.threat === 'elite' ? '<span class="pk-elite">★</span>' : ''}<span class="pk-lv">${h(F.tier || '')}</span></div>
    <div class="pk-hprow">${hpBar(F, ctx)}${!compact ? nums : ''}</div>${sp}
    ${chips || state ? `<div class="pk-chips">${state ? `<span class="pk-st down">${state}</span>` : ''}${chips}</div>` : ''}
    ${F.note && !F.down ? `<div class="pk-note ${F.noteCls}" title="${h(F.noteTitle || F.note)}">${h(F.note)}</div>` : ''}
  </div>`;
}

/** A registered character's own picture instead of the silhouette (unknown enemies show as a shadow). */
export function portraitImg(p, { hidden = false, cls = 'pk-pix' } = {}) {
  return `<img class="${cls} pk-img ${p.pixel ? 'px' : ''} ${hidden ? 'shadow' : ''}" src="${h(p.src)}" alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer">`;
}

export function sprite(F, ctx) {
  const t = F.types[0]?.id ?? 'normal';
  const color = F.shape === 'unknown' ? '#16181f' : TYPE_HEX[t] ?? '#6b6e78';
  const fx = ctx?.ui?.fx?.[F.name];
  const pops = fx?.length ? `<div class="bt-fx-wrap">${fx.slice(0, 5).map((x, i) => `<span class="bt-fx ${x.cls}" style="animation-delay:${x.d ?? i * 0.18}s">${h(x.text)}</span>`).join('')}</div>` : '';
  const firstHit = fx?.find(x => ['dmg', 'crit', 'super', 'ko'].includes(x.cls));
  const hit = firstHit ? 'hit' : '';
  const bursts = (ctx?.ui?.anim?.[F.name] ?? []).slice(0, 4).map(a => `<div class="pk-hitfx k-${a.k} ${a.super ? 'super' : ''}" style="--c:${a.c};--d:${a.d}s"></div>`).join('');
  const atkD = ctx?.ui?.atk?.[F.name];
  const tgt = ctx?.ui?.targetable?.includes(F.name) ? 'tgt' : '';
  const sel = tgt && ctx.ui.target === F.name ? 'sel' : (!ctx?.ui?.targetable && F.selected ? 'sel' : '');
  return `<div class="pk-mon ${F.side} ${F.down ? 'down' : ''} ${sel} ${tgt} ${atkD != null ? 'atk' : ''}" style="${atkD != null ? `--d:${atkD}s;` : ''}${firstHit ? `--hd:${firstHit.d ?? 0}s` : ''}" ${!F.down || bursts ? `data-act="pk:pick" data-v="${h(F.name)}"` : ''}>
    <div class="pk-plat"></div><div class="pk-sprite ${hit} ${F.side === 'ally' ? 'back' : ''}" title="${h(SHAPE_KO[F.shape] ?? '')}">${F.portrait ? portraitImg(F.portrait, { hidden: F.hidden }) : pixelSvg(F.shape, color)}</div>${bursts}<div class="pk-tag">${h(F.name)}</div>${pops}</div>`;
}

const balls = list => (list?.length > 1 ? `<div class="pk-balls">${list.map(x => `<i class="b-${x === '*' ? 'on' : x === 'o' ? 'wait' : 'out'}"></i>`).join('')}</div>` : '');

/** Mirrored rows: the enemy front line stands nearest to us (lower), ours nearest to them (upper). */
function monRows(list, side, ctx) {
  const front = list.filter(F => F.row !== 'back'), back = list.filter(F => F.row === 'back');
  const line = (arr, cls) => (arr.length ? `<div class="pk-line ${cls}">${arr.map(F => sprite(F, ctx)).join('')}</div>` : '');
  return side === 'enemy' ? line(back, 'far') + line(front, 'near') : line(front, 'near') + line(back, 'far');
}

/* ---------- Battlefield: unified entity cards ----------
 * Enemies: one card per fighter (art + name + HP with a delayed trail + chips), intent badge on top,
 * back row (small) above the front row. Allies: a compact HUD strip under the message ticker.
 * Art is the character's own portrait as a full-bleed background, else an original vector emblem
 * on a type-coloured glow. */
const EMBLEM = {
  male: '<circle cx="12" cy="7.6" r="4"/><path d="M3.6 21.5c.6-4.7 4.1-7.7 8.4-7.7s7.8 3 8.4 7.7z"/>',
  female: '<path d="M12 3c-3.1 0-5.2 2.4-5.2 5.4 0 2.3.7 4-.9 5.8 1.5.7 3.4.5 4.4-.4h3.4c1 .9 2.9 1.1 4.4.4-1.6-1.8-.9-3.5-.9-5.8C17.2 5.4 15.1 3 12 3z"/><path d="M4 21.5c.7-4 4-6.5 8-6.5s7.3 2.5 8 6.5z"/>',
  monster: '<path d="M2.5 3.5 7 7.2h10l4.5-3.7-1.2 8.3c0 5.1-3.7 9.2-8.3 9.2s-8.3-4.1-8.3-9.2z"/><path fill="#0d0f14" d="M7.2 11.2l3.3 1.4-.6 1.6-3-1.2zM16.8 11.2l-3.3 1.4.6 1.6 3-1.2zM9 16.6h6l-1 2-1-1-1 1-1-1-1 1z"/>',
  kaiju: '<path d="M3.5 2 7 7.4h10L20.5 2l-.6 8 2.1 2.6-3.3 1-1.6 7.4H7l-1.6-7.4-3.3-1L4.1 10z"/><path fill="#0d0f14" d="M8 11.5l2.6.8-.4 1.3-2.4-.6zM16 11.5l-2.6.8.4 1.3 2.4-.6z"/>',
  geometric: '<path d="M12 1.8 19.5 8 12 22.2 4.5 8z"/><path fill="#0d0f14" opacity=".35" d="M12 1.8 4.5 8h15z"/>',
  fairy: '<path d="M12 10c-3.1-6.4-9.5-6.3-9.5-.9S7.8 14.2 12 12c4.2 2.2 9.5 2.5 9.5-2.9S15.1 3.6 12 10z"/><circle cx="12" cy="16.2" r="3.2"/>',
  unknown: '<circle cx="12" cy="12" r="9.5" opacity=".35"/><path d="M9.2 9.3c0-1.8 1.3-3 2.9-3s2.8 1.1 2.8 2.6c0 2.4-2.9 2.5-2.9 5.1" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17.6" r="1.4"/>',
};
const CROWN = '<svg class="en-crown" viewBox="0 0 24 12"><path d="M2 11 3.5 2l5 5L12 1l3.5 6 5-5L22 11z"/></svg>';
function artHtml(F, cls = 'en-art') {
  if (F.portrait) return `<div class="${cls} has-img">${portraitImg(F.portrait, { hidden: F.hidden, cls: 'en-bg' })}</div>`;
  return `<div class="${cls}"><svg class="en-emblem" viewBox="0 0 24 24" aria-hidden="true">${EMBLEM[F.shape] ?? EMBLEM.monster}</svg></div>`;
}
function hpTrail(F, ctx, cls) {
  const to = F.hpUnknown ? 100 : clamp(Math.round(F.hp / Math.max(1, F.maxHp) * 100), 0, 100);
  const prev = ctx?.ui?.prevHp?.[F.name];
  const from = F.hpUnknown || prev == null ? to : prev;
  const label = F.hpUnknown ? '???' : F.showNums ? `${F.hp}/${F.maxHp}` : `${to}%`;
  return `<div class="${cls}"><div class="en-trail" style="width:${Math.max(from, to)}%" data-to="${to}"></div><div class="pk-hp-fill ${F.hpUnknown ? 'u' : hpCls(to)}" style="width:${from}%" data-to="${to}"></div><span>${h(label)}</span></div>`;
}
function chipsHtml(F) {
  return F.statuses.map(s => `<span class="pk-st st-${s.id}">${STATUS_SHORT[s.id] ?? STATUS[s.id]?.ko ?? s.id}${s.turns ? ` ${s.turns}` : ''}</span>`).join('')
    + Object.entries(F.stages ?? {}).filter(([, v]) => v).map(([k, v]) => `<span class="pk-stage ${v > 0 ? 'up' : 'down'}">${STAGE_SHORT[k] ?? k}${v > 0 ? '▲' : '▼'}${Math.abs(v)}</span>`).join('');
}
function fxLayer(F, ctx) {
  const fx = ctx?.ui?.fx?.[F.name];
  const pops = fx?.length ? `<div class="bt-fx-wrap">${fx.slice(0, 5).map((x, i) => `<span class="bt-fx ${x.cls}" style="animation-delay:${x.d ?? i * 0.18}s">${h(x.text)}</span>`).join('')}</div>` : '';
  const bursts = (ctx?.ui?.anim?.[F.name] ?? []).slice(0, 4).map(a => `<div class="pk-hitfx k-${a.k} ${a.super ? 'super' : ''}" style="--c:${a.c};--d:${a.d}s"></div>`).join('');
  const firstHit = fx?.find(x => ['dmg', 'crit', 'super', 'ko'].includes(x.cls));
  return { html: bursts + pops, hit: firstHit ? `hit ${firstHit.cls === 'crit' || firstHit.cls === 'super' ? 'hard' : ''}` : '', hd: firstHit?.d ?? 0 };
}
function cardState(F, ctx) {
  const tgt = ctx?.ui?.targetable?.includes(F.name) ? 'tgt' : '';
  const sel = (tgt && ctx.ui.target === F.name) || (!ctx?.ui?.targetable && F.selected) ? 'sel' : '';
  const atkD = ctx?.ui?.atk?.[F.name];
  return { cls: `${F.down ? 'down' : ''} ${sel} ${tgt} ${atkD != null ? 'atk' : ''}`, style: atkD != null ? `--d:${atkD}s;` : '' };
}

export function enemyCard(F, ctx, { small = false } = {}) {
  const t = F.types[0]?.id ?? 'normal';
  const fx = fxLayer(F, ctx);
  const st = cardState(F, ctx);
  const state = F.out === 'yield' ? '항복' : F.out ? '이탈' : F.down ? '기절' : '';
  const intent = F.note && !F.down ? `<div class="en-intent ${F.noteCls ?? ''}" title="${h(F.noteTitle || F.note)}" data-act="pk:tip" data-v="${h(F.noteTitle || F.note)}">${h(F.note)}</div>` : '';
  const types = (F.types.length ? F.types : F.typeSystem === 'pokemon' ? [{ id: 'normal', label: '노말' }] : []).map(x => `${tdot(x.id, x.label)}`).join('');
  const spPct = F.sp != null && F.maxSp > 0 ? clamp(Math.round(F.sp / Math.max(1, F.maxSp) * 100), 0, 100) : null;
  const spBar = spPct != null ? `<div class="en-sp" title="${h(F.spLabel ?? 'SP')} ${F.showNums ? `${F.sp}/${F.maxSp}` : `${spPct}%`}"><div style="width:${spPct}%"></div><span>${h(F.spLabel ?? 'SP')} ${F.showNums ? `${F.sp}/${F.maxSp}` : `${spPct}%`}</span></div>` : '';
  return `<div class="en-card ${small ? 'small' : ''} ${st.cls} ${fx.hit}" style="--tc:${TYPE_HEX[t] ?? '#6b6e78'};${st.style}--hd:${fx.hd}s" ${!F.down || fx.html ? `data-act="pk:pick" data-v="${h(F.name)}"` : ''}>
    ${intent}${F.threat === 'boss' ? CROWN : ''}
    ${artHtml(F)}
    <button class="en-i" data-act="pk:inspect" data-v="${h(F.name)}" title="상세">ⓘ</button>
    <div class="en-overlay">
      <div class="en-top"><span class="en-name">${h(F.name)}</span>${F.threat === 'elite' ? '<span class="en-elite">★</span>' : ''}<span class="en-tier">${h(F.tier || '')}</span></div>
      <div class="en-types">${types}</div>
      ${hpTrail(F, ctx, 'en-hp')}${spBar}
      ${state || F.statuses.length || Object.values(F.stages ?? {}).some(Boolean) ? `<div class="en-chips">${state ? `<span class="pk-st down">${state}</span>` : ''}${chipsHtml(F)}</div>` : ''}
    </div>${fx.html}</div>`;
}

export function allyCard(F, ctx) {
  const t = F.types[0]?.id ?? 'normal';
  const fx = fxLayer(F, ctx);
  const st = cardState(F, ctx);
  const state = F.out ? '이탈' : F.down ? '기절' : '';
  const sp = F.sp != null ? `<div class="al-sp"><div style="width:${clamp(Math.round(F.sp / Math.max(1, F.maxSp) * 100), 0, 100)}%"></div></div>` : '';
  return `<div class="al-card ${st.cls} ${fx.hit}" style="--tc:${TYPE_HEX[t] ?? '#6b6e78'};${st.style}--hd:${fx.hd}s" data-act="pk:pick" data-v="${h(F.name)}">
    ${artHtml(F, 'al-art')}
    <div class="al-body">
      <div class="en-top"><span class="en-name">${h(F.name)}</span>${F.row === 'back' ? '<span class="al-row">후열</span>' : ''}${F.note && !F.down && F.note !== '후열' ? `<span class="al-note">${h(F.note)}</span>` : ''}<span class="en-tier">${h(F.tier || '')}</span></div>
      ${hpTrail(F, ctx, 'en-hp')}${sp}
      ${state || F.statuses.length || Object.values(F.stages ?? {}).some(Boolean) ? `<div class="en-chips">${state ? `<span class="pk-st down">${state}</span>` : ''}${chipsHtml(F)}</div>` : ''}
    </div>${fx.html}</div>`;
}

/* ---------- Battlefield: a quiet record sheet ----------
 * One row per fighter: a type-coloured edge, name / rank / type in text, a thin HP bar with numbers, statuses as words,
 * and the enemy's intent as a plain line under it. No art, glows or badges; the colour lives on the edge only.
 * Rows keep data-act="pk:pick" / "pk:inspect", so targeting, long-press details and the turn FX work as before. */
const STATE_KO = F => (F.out === 'yield' ? '항복' : F.out ? '이탈' : F.down ? '쓰러짐' : '');
/** Keyword stacks as small counters in the keyword's own colour (ctx.keywords = this world's set). */
export const kwColor = d => SWATCHES[d?.color] ?? Object.values(SWATCHES)[[...String(d?.name ?? '')].reduce((a, c) => a + c.charCodeAt(0), 0) % 20];
export function kwChips(kw, defs) {
  const on = (defs ?? []).filter(d => kw?.[d.name] > 0);
  return on.length ? `<div class="kw-row">${on.map(d => `<span class="kw-chip ${kw[d.name] >= d.max ? 'full' : ''}" style="--kc:${kwColor(d)}" title="${h(kwText(d))}">${h(d.name)} <b>${kw[d.name]}</b><i>/${d.max}</i></span>`).join('')}</div>` : '';
}
function statusText(F) {
  const st = F.statuses.map(s => `${STATUS_SHORT[s.id] ?? STATUS[s.id]?.ko ?? s.id}${s.turns ? ` ${s.turns}` : ''}`);
  const stg = Object.entries(F.stages ?? {}).filter(([, v]) => v).map(([k, v]) => `${STAGE_SHORT[k] ?? k} ${v > 0 ? '+' : ''}${v}`);
  return [...st, ...stg].join(' · ');
}
function unitRow(F, ctx, side) {
  const t = F.types[0]?.id ?? 'normal';
  const fx = fxLayer(F, ctx);
  const cs = cardState(F, ctx);
  const pct = F.hpUnknown ? 100 : clamp(Math.round(F.hp / Math.max(1, F.maxHp) * 100), 0, 100);
  const prev = ctx?.ui?.prevHp?.[F.name];
  const from = F.hpUnknown || prev == null ? pct : prev;
  const num = F.hpUnknown ? '???' : F.showNums ? `${F.hp}/${F.maxHp}` : `${pct}%`;
  const spPct = F.sp != null && F.maxSp > 0 ? clamp(Math.round(F.sp / Math.max(1, F.maxSp) * 100), 0, 100) : null;
  const types = (F.types.length ? F.types : F.typeSystem === 'pokemon' ? [{ id: 'normal', label: '노말' }] : []).map(x => h(x.label)).join('·');
  const rank = [F.threat === 'boss' ? '보스' : F.threat === 'elite' ? '정예' : '', F.tier || '', types].filter(Boolean).join(' · ');
  const state = STATE_KO(F);
  const sts = statusText(F);
  const intent = side === 'enemy' && F.note && !F.down ? `<div class="ur-intent ${F.noteCls ?? ''}" title="${h(F.noteTitle || F.note)}">${h(F.note)}</div>`
    : side === 'ally' && F.note && !F.down && F.note !== '후열' ? `<div class="ur-intent">${h(F.note)}</div>` : '';
  return `<div class="ur ${side} ${cs.cls} ${fx.hit}" style="--tc:${typeHex(t)};${cs.style}--hd:${fx.hd}s" ${!F.down || fx.html ? `data-act="pk:pick" data-v="${h(F.name)}"` : ''}>
    <div class="ur-l1"><b class="ur-name">${h(F.name)}</b><span class="ur-rank">${rank}</span>${side === 'ally' && F.row === 'back' ? '<span class="ur-row">후열</span>' : ''}<button class="ur-i" data-act="pk:inspect" data-v="${h(F.name)}" title="상세">상세</button></div>
    <div class="ur-bars"><div class="ur-hp"><div class="ur-trail" style="width:${Math.max(from, pct)}%" data-to="${pct}"></div><div class="pk-hp-fill ${F.hpUnknown ? 'u' : hpCls(pct)}" style="width:${from}%" data-to="${pct}"></div></div><span class="ur-num">${h(num)}</span></div>
    ${spPct != null ? `<div class="ur-bars sp"><div class="ur-sp"><div style="width:${spPct}%"></div></div><span class="ur-num">${h(F.spLabel ?? 'SP')} ${F.showNums ? `${F.sp}/${F.maxSp}` : `${spPct}%`}</span></div>` : ''}
    ${state || sts ? `<div class="ur-st">${state ? `<b>${state}</b>${sts ? ' · ' : ''}` : ''}${h(sts)}</div>` : ''}
    ${kwChips(F.kw, ctx?.keywords)}${intent}${fx.html}</div>`;
}

/** Field = enemies (front line, then back line) · allies · then the message box, right above the commands. */
export function scene(V, ctx, { box = '' } = {}) {
  const foes = V.foes ?? [], allies = V.allies ?? [];
  const back = foes.filter(F => F.row === 'back'), front = foes.filter(F => F.row !== 'back');
  const group = (list, label, side) => (list.length ? `<div class="ur-group">${label ? `<div class="ur-gl">${label}</div>` : ''}${list.map(F => unitRow(F, ctx, side)).join('')}</div>` : '');
  const lead = front[0] ?? back[0];
  const moodId = lead?.types?.[0]?.id;
  return `<div class="bf-sheet"${moodId ? ` style="--mt:${typeHex(moodId)}"` : ''}>
      <div class="bf-head"><span>적 ${foes.filter(F => !F.down).length}/${foes.length}</span>${V.place ? `<span class="bf-where">${h(V.place)}</span>` : ''}</div>
      ${group(front, back.length ? '전열' : '', 'enemy')}${group(back, '후열', 'enemy')}
    </div>
    <div class="bf-sheet ally">${allies.length ? `<div class="bf-head"><span>아군</span></div>${allies.map(F => unitRow(F, ctx, 'ally')).join('')}` : ''}</div>${box}${V.banner ?? ''}`;
}

/* ---------- Battle stage: side view with a camera ----------
 * Allies stand on the left facing right, enemies on the right facing left, front line nearest the middle.
 * While a turn plays back, each step moves the camera: in on the one acting (attack pose), a cut to whoever
 * it lands on (hit pose, damage), then back out. Pictures come from ctx.art(F) = {idle, attack?, hit?, down?, facing};
 * a missing pose is acted out by moving the standing picture, and a character with no art stands as its portrait
 * or emblem. Turn rules are untouched: this only draws what the steps already say. */
function stageLayout(list, side) {
  // Depth, not width: the line-up goes up the field (front line lowest and nearest, back line higher and smaller),
  // zig-zagging left and right so nobody stands straight behind someone else. Up to 4 rows; from 5 a side,
  // two to a row. Distances are in stage widths from the middle.
  const n = list.length;
  const ordered = [...list.filter(F => F.row !== 'back'), ...list.filter(F => F.row === 'back')];
  const rows = n <= 4 ? Math.max(1, n) : Math.ceil(n / 2);
  const per = n <= 4 ? 1 : 2;
  const gap = rows > 1 ? Math.min(19, 44 / (rows - 1)) : 0;
  const base = rows <= 1 ? 58 : rows === 2 ? 50 : rows === 3 ? 44 : 40;
  const out = {};
  ordered.forEach((F, i) => {
    const r = Math.floor(i / per), j = i % per;
    const y = 83 - r * gap;
    const zig = per === 1 ? (r % 2 ? 19 : 0) : (j ? 19 : 0) + (r % 2 ? 7 : 0);
    const d = (rows <= 1 ? 20 : 16) + zig + r * 1.5;
    out[F.name] = { d, side, y, h: base * (1 - r * 0.07), z: 1000 - r * 10 - j, rows };
  });
  return out;
}
/** How many stage widths the world needs so every column has room (1 = fits the view). */
function worldScale(pos) {
  const far = Math.max(0, ...Object.values(pos).map(p => p.d));
  return Math.max(1, Math.min(2.4, (far + 11) / 50));
}
/**
 * Camera: translate(x%, y%) scale(z) on a world k stage-widths wide (origin top-left), putting world point (u, v)
 * (percent of world width / height) at the middle of the view without showing past the world's edges.
 */
function camAt(u, v, z, k) {
  const fit = (want, lo, hi) => (lo > hi ? lo : Math.max(lo, Math.min(hi, want)));
  const x = fit((50 / k) - u * z, (100 / k) - 100 * z, 0);
  const y = fit(54 - v * z, 100 - 100 * z, 0);
  return { x: x.toFixed(2), y: y.toFixed(2), z: z.toFixed(3) };
}
function focusOn(names, pos, k) {
  const pts = names.map(n => pos[n]).filter(Boolean);
  if (!pts.length) return null;
  const xs = pts.map(p => p.x), tops = pts.map(p => p.y - p.h), bots = pts.map(p => p.y);
  const w = (Math.max(...xs) - Math.min(...xs)) * k + 18, hh = Math.max(...bots) - Math.min(...tops) + 10;
  const z = Math.max(1.1, Math.min(1.8, 88 / w, 92 / hh));
  return camAt((Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...bots) + Math.min(...tops)) / 2, z, k);
}
function stageUnit(F, ctx, side, p, cam) {
  const art = ctx?.art?.(F) ?? null;
  const t = F.types[0]?.id ?? 'normal';
  const cs = cardState(F, ctx);
  const role = cam?.actor === F.name ? (cam.cast ? 'p-cast' : 'p-atk') : '';
  const hitPose = cam?.targets?.find(x => x.name === F.name)?.pose;
  const ko = cam?.ko?.includes(F.name) ? 'p-ko' : '';
  const flip = (side === 'ally') === ((art?.facing ?? 'left') === 'left');
  const has = art ? ['attack', 'hit', 'down'].filter(k => art[k]).map(k => `has-${k}`).join(' ') : '';
  const img = (k, cls = '') => `<img class="su-img ${k} ${cls}" src="${h(art[k])}" alt="" draggable="false" referrerpolicy="no-referrer">`;
  const fig = art ? img('idle') + ['attack', 'hit', 'down'].filter(k => art[k]).map(k => img(k)).join('')
    : F.portrait ? `<div class="su-card">${portraitImg(F.portrait, { hidden: F.hidden, cls: 'su-pt' })}</div>`
    : `<div class="su-card emb"><svg viewBox="0 0 24 24" aria-hidden="true">${EMBLEM[F.shape] ?? EMBLEM.monster}</svg></div>`;
  const pct = F.hpUnknown ? 100 : clamp(Math.round(F.hp / Math.max(1, F.maxHp) * 100), 0, 100);
  const prev = ctx?.ui?.prevHp?.[F.name];
  const from = F.hpUnknown || prev == null ? pct : prev;
  const sts = statusText(F);
  const state = STATE_KO(F);
  const intent = side === 'enemy' && F.note && !F.down && !cam ? `<div class="su-intent ${F.noteCls ?? ''}" title="${h(F.noteTitle || F.note)}">${h(F.note)}</div>` : '';
  // Popups land when the camera gets there: the actor's cost at once, damage on the cut.
  const fx = ctx?.ui?.fx?.[F.name] ?? [];
  const base = hitPose ? 0.52 : 0.12;
  const pops = fx.length ? `<div class="bt-fx-wrap">${fx.slice(0, 4).map((x, i) => `<span class="bt-fx ${x.cls}" style="--pd:calc(var(--cd) * ${base} + ${i * 0.16}s)">${h(x.text)}</span>`).join('')}</div>` : '';
  const slash = hitPose === 'hit' ? `<div class="su-slash" style="--c:${cam.color ?? '#fff'}"></div>` : hitPose === 'aid' ? '<div class="su-aid"></div>' : '';
  const fill = Math.max(0.5, Math.min(1, Number(art?.fill) || 1));
  return `<div class="su ${side} ${has} ${role} ${hitPose ? `p-${hitPose}` : ''} ${ko} ${cs.cls}" style="left:${p.x.toFixed(2)}%;top:${p.y}%;--h:${(p.h / fill).toFixed(2)};z-index:${p.z};--tc:${typeHex(t)}" ${!F.down || fx.length ? `data-act="pk:pick" data-v="${h(F.name)}"` : ''}>
    <svg class="su-tile" viewBox="0 0 100 40" aria-hidden="true"><polygon points="22,1 78,1 99,20 78,39 22,39 1,20"/></svg><div class="su-shadow"></div>
    <div class="su-fig"><div class="su-flip ${flip ? 'flip' : ''}">${fig}</div>${slash}</div>${role === 'p-cast' ? `<div class="su-aura" style="--cc:${cam.color ?? '#ffd98a'}"><i></i><i></i><i></i></div>` : ''}
    <div class="su-plate"><div class="su-name"><b${ctx?.ink?.[h(F.name)] ? ` style="color:${ctx.ink[h(F.name)]}"` : ''}>${h(F.name)}</b>${F.threat === 'boss' ? '<em>보스</em>' : F.threat === 'elite' ? '<em>정예</em>' : ''}</div>
      <div class="su-hp"><div class="ur-trail" style="width:${Math.max(from, pct)}%" data-to="${pct}"></div><div class="pk-hp-fill ${F.hpUnknown ? 'u' : hpCls(pct)}" style="width:${from}%" data-to="${pct}"></div></div>
      ${F.sp != null && F.maxSp > 0 ? `<div class="su-sp"><div style="width:${clamp(Math.round(F.sp / Math.max(1, F.maxSp) * 100), 0, 100)}%"></div></div>` : ''}
      ${state || sts ? `<div class="su-st">${state ? `<b>${state}</b> ` : ''}${h(sts)}</div>` : ''}${kwChips(F.kw, ctx?.keywords)}${intent}</div>
    ${pops}</div>`;
}
/** Who uses what on whom, large over the stage while the camera is on it. */
function stageCall(cam, ctx) {
  if (!cam?.actor || !cam.move) return '';
  const ink = n => ctx?.ink?.[h(n)] ?? '#fff';
  const hits = (cam.targets ?? []).map(x => x.name);
  const to = hits.length ? `<i>▶</i><span class="sc-to">${hits.slice(0, 3).map(n => `<b style="color:${ink(n)}">${h(n)}</b>`).join(', ')}${hits.length > 3 ? ` 외 ${hits.length - 3}` : ''}</span>` : '';
  return `<div class="stg-call" style="--cc:${cam.color ?? '#ffd98a'}"><b class="sc-who" style="color:${ink(cam.actor)}">${h(cam.actor)}</b><span class="sc-move">${h(cam.move)}</span>${to}</div>`;
}
export function stageScene(V, ctx, { box = '' } = {}) {
  const foes = V.foes ?? [], allies = V.allies ?? [];
  const pos = { ...stageLayout(allies, 'ally'), ...stageLayout(foes, 'enemy') };
  const k = worldScale(pos);
  for (const p of Object.values(pos)) p.x = 50 + (p.side === 'enemy' ? 1 : -1) * p.d / k;
  const cam = ctx?.ui?.cam ?? null;
  // Resting view: the middle of the field; when picking a target (or with a crowd) it pulls back to show more.
  const picking = !!ctx?.ui?.targetable?.length;
  const rest = camAt(50, 50, picking ? 1 / k : Math.max(1 / k, 0.86), k);
  // More rows → a taller stage, so the depth has room.
  const rowsMax = Math.max(1, ...Object.values(pos).map(q => q.rows ?? 1));
  const aspect = rowsMax <= 1 ? '16 / 11' : rowsMax === 2 ? '4 / 3' : rowsMax === 3 ? '1 / 1' : '5 / 6';
  let camVars = `--ix:${rest.x}%;--iy:${rest.y}%;--iz:${rest.z};`, camCls = '';
  if (cam) {
    const a = cam.actor ? focusOn([cam.actor], pos, k) : null;
    const tg = cam.targets?.length ? focusOn(cam.targets.map(x => x.name), pos, k) : null;
    if (a && tg) { camCls = 'cam2'; camVars += `--ax:${a.x}%;--ay:${a.y}%;--az:${a.z};--tx:${tg.x}%;--ty:${tg.y}%;--tz:${tg.z}`; }
    else if (a || tg) { const f = a ?? tg; camCls = `cam1 ${cam.cast ? 'cast' : ''}`; camVars += `--ax:${f.x}%;--ay:${f.y}%;--az:${f.z}`; }
  }
  const lead = foes.find(F => !F.down) ?? foes[0];
  const moodId = lead?.types?.[0]?.id;
  const units = [...allies.map(F => stageUnit(F, ctx, 'ally', pos[F.name], cam)), ...foes.map(F => stageUnit(F, ctx, 'enemy', pos[F.name], cam))].join('');
  return `<div class="stg ${camCls}" style="aspect-ratio:${aspect};--el:${Math.max(0, ctx?.camEl ?? 0)}ms;--cd:${ctx?.camMs ?? 1300}ms;${moodId ? `--mt:${typeHex(moodId)};` : ''}">
      <div class="stg-world" style="width:${(k * 100).toFixed(1)}%;${camVars}"><div class="stg-hex"></div>${units}</div>${stageCall(cam, ctx)}
      <div class="stg-hud"><span>아군 ${allies.filter(F => !F.down).length}/${allies.length}</span>${V.place ? `<span class="stg-where">${h(V.place)}</span>` : ''}<span>적 ${foes.filter(F => !F.down).length}/${foes.length}</span></div>
    </div>${box}${V.banner ?? ''}`;
}

/** Skill details in the panel's own style (bottom sheet), from a skillCard() object. */
export function skillSheet(c) {
  if (!c) return '';
  const col = TYPE_HEX[c.type] ?? '#8a8c8a';
  const kind = KIND_NAME[c.kind] ?? c.kind ?? '';
  return `<div class="pk-inspect sk-sheet" data-act="pk:peek-close"><div class="pk-ins-box" style="--tc:${col}">
    <div class="pk-ins-head"><i class="sk-dot"></i><b>${h(c.name)}</b>${c.typeLabel ? `${tdot(c.type, c.typeLabel)}` : ''}<small>${h(c.kindLabel ?? kind)}</small><button class="pk-ins-x" data-act="pk:peek-close">✕</button></div>
    <div class="sk-sheet-nums">${c.power != null ? `<span><small>위력</small><b>${c.power}</b></span>` : ''}<span><small>${h(c.spLabel ?? 'SP')}</small><b>${c.cost ?? 0}</b></span>${c.est != null ? `<span><small>예상</small><b>≈${c.est}%</b></span>` : ''}</div>
    ${c.lines?.length ? `<div class="sk-sheet-fx">${c.lines.map(l => `<span>${h(l)}</span>`).join('')}</div>` : ''}
    ${c.desc ? `<div class="sk-sheet-desc">${h(c.desc)}</div>` : ''}
    ${c.disabled && c.why ? `<div class="sk-sheet-why">${h(c.why)}</div>` : ''}
  </div></div>`;
}

/** items: [{ label, sub, meta, cls, disabled, act, v, page, target: [names] }] */
/** Short effect summary for a skill button (the card shows everything on long-press). */
export function fxLine(k, sys = 'world') {
  const c = skillCard(k, { sys });
  return c.lines.filter(l => !/^(선공|후공|재사용|\d+회 공격)/.test(l)).slice(0, 2).join(' · ');
}

/**
 * Menu grid. Items with `tags` are skill buttons in two lines: [type dot] name · cost badge / 2-4 small tags,
 * on a dark card with a type-coloured left bar. Items with `bar: true` are left out here (see barRow).
 * Indices stay those of the full list, so clicks map back to ui.menuItems.
 */
export function menuGrid(items, { cols = 2, main = false } = {}) {
  const btn = (it, i) => {
    if (it.tags) {
      const col = TYPE_HEX[it.type] ?? '#8a8c8a';
      const cost = it.over ? '<em class="sk-cost over">과로</em>' : it.cost ? `<em class="sk-cost">${h(it.cost)}</em>` : '<em class="sk-cost free">무료</em>';
      return `<button class="pk-btn sk ${it.over ? 'over' : ''}" style="--tc:${col}" data-act="pk:item" data-i="${i}" ${it.disabled ? 'disabled' : ''} title="${h(it.title ?? '')}">
        <span class="sk-l1"><i class="sk-dot"></i><b>${h(it.label)}</b>${cost}</span>
        <span class="sk-l2">${it.tags.slice(0, 3).map(t => `<span class="sk-tag ${t.cls ?? ''}">${h(t.text ?? t)}</span>`).join('<i class="sk-sep">·</i>')}${it.why ? `<i class="sk-sep">·</i><span class="sk-tag why">${h(it.why)}</span>` : ''}</span>
        ${it.peek !== false ? `<span class="sk-info" data-act="pk:peekbtn" data-i="${i}" title="상세">?</span>` : ''}</button>`;
    }
    return `<button class="pk-btn ${it.cls ?? ''}" data-act="pk:item" data-i="${i}" ${it.disabled ? 'disabled' : ''}>
    <b>${h(it.label)}</b>${it.meta ? `<em>${h(it.meta)}</em>` : ''}${it.sub ? `<small>${h(it.sub)}</small>` : ''}${it.fx ? `<i class="pk-fx">${h(it.fx)}</i>` : ''}</button>`;
  };
  return `<div class="pk-menu c${cols} ${main ? 'main' : ''}">${items.map((it, i) => (it.bar ? '' : btn(it, i))).join('')}</div>`;
}

/** The fixed mini bar under the skills: basic attack / guard / rest | bag / party / run. */
export function barRow(items) {
  const bar = items.map((it, i) => [it, i]).filter(([it]) => it.bar);
  if (!bar.length) return '';
  return `<div class="pk-bar">${bar.map(([it, i]) => `${it.sep ? '<i class="pk-bar-sep"></i>' : ''}<button class="pk-bb ${it.icon ? 'ic' : ''} ${it.cls ?? ''}" data-act="pk:item" data-i="${i}" ${it.disabled ? 'disabled' : ''} title="${h(it.title ?? it.sub ?? '')}">${h(it.label)}</button>`).join('')}</div>`;
}

/** Two-line skill button data shared by the 1:1 and party menus. */
export function skillItem(k, { actor, b, sys, foe = null, cd = 0, used = false, target = null, act = 'm:skill' }) {
  const t = k.element && !['none', 'physical'].includes(k.element) ? typeIn(k.element, sys) : 'normal';
  const over = (k.cost ?? 0) > actor.sp;
  const tags = [];
  if (['physical', 'magic'].includes(k.kind)) tags.push({ text: `${k.kind === 'magic' ? '마법' : '물리'} ${k.power}${k.hits > 1 ? `×${k.hits}` : ''}` });
  else if (k.kind === 'heal') tags.push({ text: `회복 ${k.power}%` });
  else tags.push({ text: { buff: '강화', debuff: '방해', guard: k.protect ? '막기' : '방어', revive: '부활', cleanse: '정화' }[k.kind] ?? k.kind });
  if (k.kw) tags.push({ text: k.kw.role === 'spend' ? `${k.kw.key} 소비` : `${k.kw.key}+${k.kw.n}`, cls: 'kw' });
  if (k.priority > 0) tags.push({ text: '선공', cls: 'prio' });
  if (foe && ['physical', 'magic'].includes(k.kind)) {
    const mul = E.elementMul(foe, k.element, b).mul;
    if (mul === 0) tags.push({ text: '무효', cls: 'bad' });
    else {
      const est = Math.min(100, Math.round((E.estimate(b, actor, foe, k) / Math.max(1, foe.hp)) * 100));
      tags.push({ text: `≈${est}%`, cls: mul > 1.01 ? 'good' : mul < 0.99 ? 'weak' : '' });
      if (mul > 1.01) tags.push({ text: `×${mul}`, cls: 'good' }); else if (mul < 0.99) tags.push({ text: `×${mul}`, cls: 'weak' });
    }
  }
  const first = skillCard(k, { sys }).lines.find(l => !/^(선공|후공|재사용|\d+회 공격|적 전체|아군|자신|명중|HP \d+% 회복)/.test(l));
  if (first) tags.push({ text: first.length > 12 ? `${first.slice(0, 11)}…` : first, cls: 'fx' });
  const why = used ? '사용함' : cd ? `대기 ${cd}` : '';
  const title = `${k.name}${k.desc ? ` — ${k.desc}` : ''}${over ? `\n기력 부족 → 과로 (HP 소모·다음 턴 탈진)` : ''}`;
  return { label: k.name, type: t, cost: k.cost, over, tags, why, title, disabled: !!(cd || used), act, v: k.name, target };
}

/** After the HTML is in the page: slide HP bars from their old width to the new one. */
export function animateBars(root) {
  const bars = root?.querySelectorAll?.('.pk-hp-fill[data-to], .en-trail[data-to], .ur-trail[data-to]') ?? [];
  if (!bars.length) return;
  // The fill drops at once; the pale trail behind it follows a moment later (CSS delay) — the "delayed drain".
  const go = () => bars.forEach(b => { b.style.width = `${b.dataset.to}%`; if (b.classList.contains('pk-hp-fill')) b.className = b.className.replace(/\b[gyr]\b/, hpCls(+b.dataset.to)); });
  (globalThis.requestAnimationFrame ?? (f => setTimeout(f, 16)))(() => (globalThis.requestAnimationFrame ?? (f => setTimeout(f, 16)))(go));
}

/** Detail sheet for one fighter: stats with stage multipliers, status, type matchups, known skills. */
export function inspectHtml(f, { b, profile, intel = 2, side, intent = '' }) {
  if (!f) return '';
  const sys = b?.typeSystem ?? 'world';
  const known = side !== 'enemy' || intel >= 2;
  const types = typesFor(f, sys);
  const hp = side !== 'enemy' || intel >= 2 ? `${f.hp} / ${f.maxHp}` : intel === 1 ? `${Math.round(f.hp / f.maxHp * 100)}%` : '???';
  const SHORTN = { pow: '공격', mag: '특공', def: '방어', res: '특방', spd: '스피드', acc: '명중', luk: '운' };
  const rows = ['pow', 'mag', 'def', 'res', 'spd', 'acc', 'luk'].map(k => {
    const st = f.stages?.[k] ?? 0;
    const base = Math.round(f.derived?.[k] ?? 0);
    const eff = Math.round(base * stageX(k, st));
    return `<div class="ps"><small>${SHORTN[k]}</small><b>${known ? eff : '?'}</b><em class="${st > 0 ? 'up' : st < 0 ? 'down' : ''}">${st ? `${st > 0 ? '▲' : '▼'}${Math.abs(st)} ×${stageX(k, st).toFixed(2)}` : known ? `기본 ${base}` : ''}</em></div>`;
  }).join('') + (f.stages?.eva ? `<div class="ps"><small>회피</small><b>${f.stages.eva > 0 ? '▲' : '▼'}${Math.abs(f.stages.eva)}</b><em></em></div>` : '');
  // Matchups against every attacking type the rules know.
  const attackTypes = sys === 'pokemon' ? POKE_TYPES : Object.keys(b?.chart ?? {});
  const groups = {};
  for (const t of attackTypes) {
    const m = E.elementMul(f, t, b).mul;
    if (Math.abs(m - 1) < 0.01) continue;
    (groups[m] ??= []).push(typeName(t, sys));
  }
  const order = Object.keys(groups).map(Number).sort((a, c) => c - a);
  const match = order.map(m => `<div class="pk-mu"><b class="${m > 1 ? 'up' : m === 0 ? 'zero' : 'down'}">×${m === 0 ? '0' : m}</b> ${groups[m].map(t => `<span class="bt-type t-${typeIn(attackTypes.find(x => typeName(x, sys) === t) ?? '', sys)}">${h(t)}</span>`).join('')}</div>`).join('');
  const skills = side !== 'enemy' || intel >= 2 ? f.skills : f.skills.filter(k => f.revealed?.includes(k.name));
  const world = known && f.stats ? Object.entries(f.stats).map(([k, v]) => `<span>${h(k)} <b>${v}</b></span>`).join('') : '';
  const cp = f.customPassive;
  const pstateEntries = Object.entries(f.pstate ?? {}).filter(([k]) => !k.startsWith('__'));
  const cpHtml = cp && cp.enabled && b?.customPassives !== false && (side !== 'enemy' || intel >= 1)
    ? `<div class="pk-passive"><b>${h(cp.name)}</b>${cp.desc ? ` <small>${h(cp.desc)}</small>` : ''}${pstateEntries.length ? `<div class="pk-pstate">${pstateEntries.map(([k, v]) => `<span>${h(k)}: <b>${h(String(v))}</b></span>`).join('')}</div>` : ''}</div>`
    : '';
  return `<div class="pk-inspect"><div class="pk-ins-box">
    <div class="pk-ins-head"><b>${h(f.name)}</b> <small>${h(f.tier ?? '')}</small> ${types.map(t => `<span class="bt-type t-${typeIn(t, sys)}">${h(typeName(t, sys))}</span>`).join('')}<button class="pk-ins-x" data-act="pk:inspect-close">✕</button></div>
    <div class="pk-ins-hp">${h(profile.hpLabel)} <b>${hp}</b>${f.maxSp > 0 && (side !== 'enemy' || !f.noSp) ? ` · ${h(profile.spLabel)} <b>${side !== 'enemy' || intel >= 2 ? `${f.sp} / ${f.maxSp}` : `${Math.round(f.sp / Math.max(1, f.maxSp) * 100)}%`}</b>` : ''}${f.row && b?.format !== 'singles' ? ` · ${f.row === 'back' ? '후열' : '전열'}` : ''}</div>
    ${intent ? `<div class="pk-ins-intent">다음 행동: ${h(intent)}</div>` : ''}
    ${cpHtml}
    ${f.statuses?.length ? `<div class="pk-chips">${f.statuses.map(x => `<span class="pk-st st-${x.id}">${STATUS[x.id]?.ko} ${x.turns}턴</span>`).join('')}</div>` : ''}
    <div class="pk-stats">${rows}</div>
    ${world ? `<div class="pk-world">${world}</div>` : ''}
    ${match ? `<div class="pk-sub">받는 상성</div>${match}` : ''}
    <div class="pk-sub">기술${side === 'enemy' && intel < 2 ? ' (드러난 것만)' : ''}</div>
    ${skills.length ? skills.map(k => `<div class="pk-skl">${h(skillLine(k, sys))}</div>`).join('') : '<div class="pk-note">아직 알 수 없음</div>'}
  </div></div>`;
}

/* ---------- Library-of-Ruina style combat pages ---------- */
const KIND_ICON = { physical: '물', magic: '마', heal: '✚', buff: '▲', debuff: '▼', guard: '방', revive: '✚', cleanse: '❖' };
const KIND_NAME = { physical: '물리', magic: '특수', heal: '회복', buff: '강화', debuff: '방해', guard: '방어', revive: '부활', cleanse: '정화' };
const STG = { pow: '공격', mag: '특공', def: '방어', res: '특방', spd: '스피드', acc: '명중', eva: '회피', luk: '운' };

const SCALE_TEXT = {
  self: '자신 버프 수 비례 피해 (+12%/단계)',
  target: '적 디버프·상태이상 수 비례 피해 (+12%/개)',
  ally: '아군 전체 버프 수 비례 피해 (+8%/단계)',
};

/** Detailed human-readable mechanics lines for a skill (shared by combat cards & codex skill details). */
export function skillDetailLines(k, { verbose = false } = {}) {
  const lines = [];
  if (k.scale && ['physical', 'magic'].includes(k.kind)) {
    const ko = { pow: '물공', mag: '마공', def: '방어', res: '저항', spd: '속도', acc: '명중', luk: '행운' };
    lines.push(`계수 ${Object.entries(k.scale.atk).map(([s, w]) => `${ko[s]}${Object.keys(k.scale.atk).length > 1 ? ` ${Math.round(w * 100)}%` : ''}`).join('+')} → 상대 ${ko[k.scale.def]}`);
  }
  if (k.hits > 1) lines.push(`${k.hits}회 공격`);
  if (k.target === 'enemies') lines.push('적 전체');
  else if (k.target === 'allies') lines.push('아군 전체');
  else if (k.target === 'ally') lines.push('아군 1명');
  else if (k.target === 'self' && (verbose || (!['physical', 'magic'].includes(k.kind) && !Object.keys(k.stages ?? {}).length && k.kind !== 'heal'))) lines.push('대상: 자신');
  if (verbose && k.target === 'enemy') lines.push('대상: 적 1명');
  if (verbose && ['physical', 'magic'].includes(k.kind)) lines.push(`사거리: ${k.range === 'melee' ? '근접(전열)' : '원거리'}`);
  if (k.priority > 0) lines.push(`선공 +${k.priority}`); else if (k.priority < 0) lines.push(`후공 ${k.priority}`);
  if (k.acc && (verbose || k.acc !== 95)) lines.push(k.acc >= 100 ? '필중' : `명중 ${k.acc}%`);
  if (k.status) {
    const def = STATUS[k.status.id];
    const base = `${def?.ko ?? k.status.id}${k.status.chance < 100 ? ` ${k.status.chance}%` : ''}${k.status.turns ? ` (${k.status.turns}턴)` : ''}`;
    lines.push(verbose && def?.desc ? `${base} — ${def.desc}` : base);
  }
  for (const [s2, v2] of Object.entries(k.stages ?? {})) lines.push(`${k.kind === 'buff' && k.target === 'self' ? '자신' : k.kind === 'buff' ? '아군' : '대상'} ${STG[s2] ?? s2} ${v2 > 0 ? '▲' : '▼'}${Math.abs(v2)}`);
  for (const [s2, v2] of Object.entries(k.selfStages ?? {})) lines.push(`자신 ${STG[s2] ?? s2} ${v2 > 0 ? '▲' : '▼'}${Math.abs(v2)}`);
  if (k.kind === 'heal') lines.push(`HP ${k.power}% 회복`);
  if (k.selfHeal) lines.push(`자신 HP ${k.selfHeal}% 회복`);
  if (k.kw) lines.push(kwSkillText(k.kw, kwDefs));
  if (k.drain) lines.push(`피해 흡수 ${Math.round(k.drain * 100)}%`);
  if (k.crit) lines.push('급소율 상승');
  if (k.bonusIf) lines.push(bonusText(k.bonusIf));
  if (k.scaleStages && SCALE_TEXT[k.scaleStages]) lines.push(SCALE_TEXT[k.scaleStages]);
  if (k.recoil) lines.push(`반동 피해 ${Math.round(k.recoil * 100)}%`);
  if (k.hpCost) lines.push(`HP ${k.hpCost}% 소모`);
  if (k.protect) lines.push('이번 턴 공격 방어 (연속 사용 시 성공률 감소)');
  if (k.pivot) lines.push(verbose ? '쓴 뒤 교체 (1:1: 대기 동료와 교체 / 파티전: 후열 후퇴)' : '쓴 뒤 교체');
  if (k.move) lines.push(verbose ? (k.move === 'back' ? '쓴 뒤 후열로 이동 (파티전 전용)' : '쓴 뒤 전열로 이동 (파티전 전용)') : (k.move === 'back' ? '쓴 뒤 후열로' : '쓴 뒤 전열로'));
  if (k.pull) lines.push(verbose ? '후열 적을 전열로 끌어냄 (파티전 전용)' : '후열 적을 전열로 끌어냄');
  if (k.once) lines.push('전투당 1회');
  if (k.charge) lines.push('1턴 충전 후 발동');
  if (k.cooldown) lines.push(`재사용 ${k.cooldown}턴`);
  return lines;
}

export function skillCard(k, { sys = 'world', spLabel = 'SP', targets = null, disabled = false, why = '', act = 'm:skill', v = null, extra = [] } = {}) {
  const t = k.element && !['none', 'physical'].includes(k.element) ? typeIn(k.element, sys) : 'normal';
  const lines = [...skillDetailLines(k, { verbose: false }), ...extra];
  const fx = (k.status ? 1 : 0) + Object.keys(k.stages ?? {}).length + Object.keys(k.selfStages ?? {}).length + (k.selfHeal ? 1 : 0) + (k.drain ? 1 : 0) + (k.priority ? 1 : 0) + (k.bonusIf ? 1 : 0) + (k.scaleStages ? 1 : 0) + (k.pivot || k.protect ? 1 : 0);
  const rarity = k.basic ? 'paper' : k.cooldown >= 3 || k.power >= 110 || k.once ? 'art' : k.power >= 80 || fx >= 2 ? 'limited' : fx ? 'hard' : 'paper';
  return { name: k.name, cost: k.cost ?? 0, spLabel, type: t, typeLabel: typeName(t === 'normal' && k.element !== 'normal' ? 'normal' : k.element, sys), kind: k.kind, power: ['physical', 'magic'].includes(k.kind) ? k.power : null,
    lines, rarity, disabled, why, act, v: v ?? k.name, target: targets, desc: k.desc ?? '' };
}

export function handHtml(cards, sel) {
  return `<div class="lr-hand">${cards.map((c, i) => `<div style="--tc:${typeHex(c.type)}" class="lr-card r-${c.rarity} t-${c.type} ${i === sel ? 'sel' : ''} ${c.disabled ? 'off' : ''}" data-act="pk:card" data-i="${i}" title="${h(c.desc || c.name)}">
    <div class="lr-top"><span class="lr-cost">${c.cost ?? ''}</span><span class="lr-typ">${h(c.typeLabel ?? '')}</span></div>
    <div class="lr-art"><span class="lr-kind">${c.icon ?? KIND_ICON[c.kind] ?? '◆'}</span>${c.power != null ? `<b class="lr-pow">${c.power}</b>` : ''}<span class="lr-kn">${h(c.kindLabel ?? KIND_NAME[c.kind] ?? '')}</span></div>
    <div class="lr-name">${h(c.name)}</div>
    <ul class="lr-fx">${c.lines.slice(0, 6).map(l => `<li>${h(l)}</li>`).join('')}</ul>${c.desc ? `<div class="lr-desc">${h(c.desc)}</div>` : ''}
    ${c.disabled && c.why ? `<div class="lr-why">${h(c.why)}</div>` : ''}
  </div>`).join('')}</div>`;
}

/** Speed order strip ("speed dice"). */
export function orderHtml(order) {
  if (!order?.length) return '';
  return `<div class="lr-order"><span class="lr-ol">행동 순서</span>${order.map((o, i) => `<span class="lr-oc ${o.side} ${o.down ? 'down' : ''}"><i>${i + 1}</i>${h(o.name)}<em>${o.spd ?? '?'}</em></span>`).join('')}</div>`;
}
