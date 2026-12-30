'use strict';
// 单独看一个群；年度只补最常聊的前 30 位；分享图不写聊工作还是聊生活，发给本人时换称呼
const test = require('node:test'), assert = require('node:assert/strict');
const { tilesOf, toTa, selfTiles } = require('../renderer/annual-badges-page'), Report = require('../renderer/annual-badges-report');
const P = { i: 0, n: 900, d: 80, tag: '你的优先', story: 'TA 来找你，你一半的回话在 3 分钟内就发出。', split: { sampled: 100, work: 28, life: 72, mixed: 0 }, hours: Array(24).fill(0).map((_, h) => (h === 10 ? 9 : 0)), fun: { replyThem: 180000 }, callMe: [{ word: '老师', n: 9 }] };
test('分享图上不写聊工作还是聊生活；页面里照常有', () => {
  assert.ok(tilesOf(P).some(([k]) => k === '在聊生活')); const poster = tilesOf(P, { poster: true }); assert.ok(!poster.some(([k]) => /聊生活|聊工作/.test(k))); assert.equal(poster.length, 4);
  assert.ok(selfTiles([P]).some(([k]) => k === '在聊生活')); assert.ok(!selfTiles([P], null, { poster: true, reply: 60000 }).some(([k]) => /生活/.test(k)));
});
test('发给 TA 本人：你和 TA 换过来；Agent 写的故事不动', () => {
  const t = toTa(P); assert.equal(t.tag, '我的优先'); assert.equal(t.story, '你来找我，我一半的回话在 3 分钟内就发出。'); assert.ok(tilesOf(t, { poster: true, to: true }).some(([k]) => k === '你叫我「老师」'));
  assert.equal(tilesOf({ ...P, callMe: [] }, { poster: true, to: true }).at(-1)[0], '你一半的回话在'); const w = { ...P, relation: '搭档' }; assert.equal(toTa(w), w);
});
// ---- 审查后补的 ----
const { ExportRunner } = require('../core/company-assistant/welink-export-runner'), { BadgeStudio } = require('../core/company-assistant/annual-badges-studio'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { fixture } = require('./fixtures/annual-badges'), wait = async f => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(f()); };
function studio(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-six-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); const at = Date.UTC(2026, 11, 22, 4), f = fixture(dir, at); f.archive.syncOne = async () => ({ ok: true }); const s = new BadgeStudio({ service: f.service, dataDir: dir, now: () => at, env: {}, emit: () => {}, createAgent: () => { throw new Error('不该找模型'); }, resolveAgent: () => ({ label: 'CodeAgent' }) }); t.after(() => s.close()); return { ...f, s, dir }; }
test('只在本机算的那份标出来：重试、再取一次时照样只在本机算', async t => {
  const { s, archive, service } = studio(t), owner = archive.owner(), [id, m] = Object.entries(archive.loadIndex(owner).convs).find(([, x]) => x.group === false && x.count > 100);
  s.start({ kind: 'person', account: id, name: m.name, model: false }); await wait(() => !s.jobs.some(j => ['queued', 'running'].includes(j.state))); assert.equal(s.load(owner).people[0]?.local, true, s.jobs[0]?.error); assert.ok(service);
});
test('只存进群聊时不算有记录；补档一结束，补到一半时出的报告重算一次，名单跟着重排', async t => {
  const { s, archive } = studio(t), owner = archive.owner(); assert.equal(s.state().cover.privates, true);
  const load = archive.loadIndex.bind(archive); archive.loadIndex = o => { const x = load(o); return { ...x, convs: Object.fromEntries(Object.entries(x.convs).filter(([, m]) => m.group)) }; }; assert.equal(s.privates(owner), false); archive.loadIndex = load;
  s.start({ kind: 'top', model: false }); await wait(() => !!s.load(owner).top && !s.jobs.length);
  let again = 0; s.freshen = () => { again++; }; s.todoCache = { owner };
  s.settle({ job: { phase: 'x' } }); s.settle({ job: null, lastRun: { added: 5 } }); await wait(() => again === 1); assert.equal(s.todoCache, null); s.settle({ job: null, lastRun: { added: 5 } }); await new Promise(r => setTimeout(r, 20)); assert.equal(again, 1);
});
test('开始导出只导页面上列出来的几位：后台刚重排过名单也不多导一个', () => {
  const all = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id })), r = new ExportRunner({ studio: { need: () => ({ owner: 'me' }), cliDown: () => false, emit: () => {}, service: {} }, drive: async () => ({}), idle: () => ({}) }); r.targets = () => [all[3], all[0], all[1], all[2]]; r.schedule = () => {};
  r.start({ limit: 2, only: ['A', 'b'], visible: true }); assert.deepEqual(r.job.list.map(c => c.id), ['a', 'b']);
});
test('不带姓名的图：常聊话题里提到人的也不画', () => {
  const p = { i: 0, name: '张小满', tag: '搭档', story: '聊得多', topics: [{ t: '版本节奏' }, { t: '小满的绩效' }, { t: '李星辰离职' }] }; assert.deepEqual(Report.unnamed(p, [{ name: '李星辰' }]).topics, [{ t: '版本节奏' }]);
});

// ---- 单独看一个群（2026-12-25 用户定：1 对 1 直接输姓名、工号或群号）----
const idle = s => wait(() => !s.jobs.some(j => ['queued', 'running'].includes(j.state)));
test('找群：群名、群号都能找到；没见过的群号也给一条；忽略的群不给；短数字不当群号', async t => {
  const { s, archive, settings } = studio(t), owner = archive.owner(), idx = archive.loadIndex(owner);
  idx.convs['888800001111'] = { ...idx.convs.group, name: '专项攻关组' }; archive.saveIndex(owner, idx); s.service.welink = async () => ({ code: 0, stdout: '{"data":[]}' });
  const find = async q => (await s.search(q)).people.filter(p => p.group);
  assert.deepEqual((await find('攻关')).map(p => p.account), ['888800001111']); assert.deepEqual((await find('888800001111')).map(p => p.name), ['专项攻关组']);
  assert.deepEqual(await find('777700002222'), [{ account: '777700002222', name: '', group: true, count: 0 }]); assert.deepEqual(await find('00123456'), []);
  settings.ignoreConversations.push({ id: '888800001111' }); assert.deepEqual(await find('888800001111'), []);
});
test('看一个群：只在本机数，不找模型；我说了多少、排第几、谁说得多都数得出来；结果和同号的人分开存', async t => {
  const { s, archive } = studio(t), owner = archive.owner(), idx = archive.loadIndex(owner), id = '888800001111', at = Date.UTC(2026, 10, 3, 2);
  const say = (a, n, k) => Array.from({ length: n }, (_, i) => ({ id: `${k}${i}`, at: at + i * 60000, a, t: a === 'z1' ? '哈哈 版本节奏' : '版本节奏', ct: 'TEXT_MSG' }));
  archive.append(owner, { id, name: '专项攻关组', group: true }, [...say('z1', 30, 'a'), ...say(owner, 20, 'b'), ...say('z2', 5, 'c'), { id: 'r', at, a: 'z2', t: '撤回了一条消息', ct: 'RECALL' }]);
  idx.convs[id] = { name: '专项攻关组', group: true, count: 55, backfill: 'done' }; idx.names.z1 = '云小朵'; archive.saveIndex(owner, idx);
  s.start({ kind: 'person', group: true, account: id, name: '专项攻关组', model: true }); await idle(s);
  const p = s.load(owner).people[0], g = p?.result.group; assert.ok(g, s.jobs[0]?.error); assert.equal(p.group, true); assert.equal(p.local, true);
  assert.deepEqual([g.n, g.m, g.rank, g.speakers, g.haha], [55, 20, 2, 3, 30]); assert.deepEqual(g.others[0], { name: '云小朵', n: 30 }); assert.equal(g.months[10], 55); assert.equal(g.words[0].w, '版本'); assert.ok(!g.words.some(w => w.w === '哈哈'));
  assert.equal(s.state().people[0].group, true); assert.ok(!JSON.stringify(p.result).includes('哈哈 版本节奏'));
});
test('不是群号的不当群看；群被忽略时说清楚', async t => {
  const { s, archive, settings } = studio(t), owner = archive.owner();
  s.start({ kind: 'person', group: true, account: 'peer0', name: 'x' }); await idle(s); assert.match(s.jobs[0].error, /不是群号/); s.jobs.length = 0;
  settings.ignoreConversations.push({ id: 'group' }); s.start({ kind: 'person', group: true, account: 'group', name: '项目群' }); await idle(s); assert.match(s.jobs[0].error, /忽略范围/); assert.equal(s.load(owner).people.length, 0);
});
test('年度只补最常聊的前 30 位：已经有全年的占着名次，不往后递补', t => {
  const { s, archive } = studio(t), owner = archive.owner(), idx = archive.loadIndex(owner);
  for (let i = 0; i < 40; i++) idx.convs['q' + i] = { name: '同事' + String.fromCharCode(0x4e00 + i), group: false, count: 9000 - i, backfill: 'done', ...(i < 4 ? { oldestAt: Date.UTC(2025, 11, 1) } : {}) };
  archive.saveIndex(owner, idx); s.autoExportOn = () => true; s.cliDown = () => false; const v = s.todo(owner);
  assert.equal(v.top, 30); assert.equal(v.n, 26); assert.equal(v.list[0].id, 'q4'); assert.equal(v.list.at(-1).id, 'q29');
});
test('关掉群聊收集后，群找不到、不统计、旧结果也不显示；群名带「助手」照常能看', async t => {
  const { s, archive, settings } = studio(t), owner = archive.owner(), idx = archive.loadIndex(owner), id = '888800001111'; s.service.welink = async () => ({ code: 0, stdout: '{"data":[]}' });
  archive.append(owner, { id, name: 'AI助手交流群', group: true }, Array.from({ length: 9 }, (_, i) => ({ id: 'k' + i, at: Date.UTC(2026, 10, 3, 2, i), a: 'z1', t: '早', ct: 'TEXT_MSG' }))); idx.convs[id] = { name: 'AI助手交流群', group: true, count: 9, backfill: 'done' }; archive.saveIndex(owner, idx);
  assert.deepEqual((await s.search('助手')).people.map(p => p.account), [id]); const see = async () => { s.jobs.length = 0; s.start({ kind: 'person', group: true, account: id, name: 'AI助手交流群' }); await idle(s); return s.jobs[0]?.error; };
  assert.equal(await see(), undefined); assert.equal(s.state().people.length, 1);
  settings.collectGroups = false; // 助理设置里关掉「收集 WeLink 群聊」：不重启、不清缓存也要立刻生效
  assert.deepEqual((await s.search('助手')).people, []); assert.deepEqual((await s.search(id)).people, []); assert.match(await see(), /忽略范围/); assert.equal(s.state().people.length, 0); assert.ok(settings);
});
test('通讯录没连上：带字母的完整工号给一条直达，光有数字的不猜', async t => {
  const { s } = studio(t); s.service.welink = async () => { throw new Error('down'); };
  const a = await s.search('z00999888'); assert.equal(a.remote, false); assert.deepEqual(a.people.map(p => p.account), ['z00999888']); assert.deepEqual((await s.search('00999888')).people, []);
});
test('公开版打不开群：按群名、群号都不列群，免得把几个月当成全年', async t => {
  const { s } = studio(t); s.service.welink = async () => ({ code: 0, stdout: '{"data":[]}' }); s.groupOn = () => false;
  for (const q of ['项目群', '888800001111']) assert.deepEqual((await s.search(q)).people, []);
});
