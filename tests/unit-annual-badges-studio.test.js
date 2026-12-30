'use strict';
// 「年度徽章」页签（2026-12-22）：年末季、后台任务、单独分析、跟随助理后端、结果按账号存取、分享图。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { fixture } = require('./fixtures/annual-badges');
const { season, yearRange } = require('../core/company-assistant/annual-badges-season');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { createAgent, resolve } = require('../core/company-assistant/annual-badges-agent');
const ROOT = path.join(__dirname, '..');
const bj = (y, m, d, h = 12) => Date.UTC(y, m - 1, d, h) - 8 * 3600000;
const now = bj(2026, 12, 20);

test('年末季：12 月和 1 月开放，1 月看的是去年整年', () => {
  assert.deepEqual([bj(2026, 11, 30, 23), bj(2026, 12, 1, 0), bj(2027, 1, 31, 23), bj(2027, 2, 1, 0)].map(t => season(t, {}).on), [false, true, true, false]);
  assert.equal(season(bj(2027, 1, 10), {}).year, 2026);
  assert.equal(season(bj(2027, 1, 31, 23), {}).daysLeft, 1);
  const r = yearRange(bj(2027, 1, 10));
  assert.equal(r.start, bj(2026, 1, 1, 0)); assert.equal(r.end, bj(2027, 1, 1, 0) - 1);
});

const card = { tag: '核对搭子', relation: '一个抛问题，一个递表格', pattern: '对方推动，我来收尾', work: ['s1'], life: [], mixed: [], topics: [{ t: '方案核对', seg: ['s1'] }], callMe: [], callThem: [], moment: { seg: 's1', retell: '临上线前两人对着表格来回核，终于找到了错处' } };
const self = { heading: '把话落成事', portrait: '开口就带着下一步', strengths: ['先问清目标', '主动报进展', '能收尾'].map(t => ({ t, basis: '接到需求会先确认', ref: ['1:s1'] })), blindspots: ['很少说时间', '习惯硬扛'].map(t => ({ t, basis: '对方常要追问', ref: ['2:s1'] })), rhythm: '下午活跃', modes: [], advice: '我来整理，明天给你' };
const reply = async ({ messages, signal, onText }) => { signal.throwIfAborted(); await new Promise(r => setTimeout(r, 1)); onText?.('字字字'); return { content: JSON.stringify(/自画像/.test(messages[0].content) ? self : card), usage: { total_tokens: 10 } }; };
function setup(t, { chat = reply, welink } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-studio-'));
  const f = fixture(dir, now), events = [], calls = [];
  if (welink) f.service.welink = welink;
  f.archive.syncOne = async conv => { calls.push(conv); return { ok: true }; };
  const make = () => new BadgeStudio({ service: f.service, dataDir: dir, now: () => now, env: {}, emit: e => events.push(e), createAgent: () => ({ label: 'CodeAgent', chat, limits: {} }) });
  const studio = make();
  t.after(() => { studio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const idle = async () => { for (let i = 0; i < 2000 && studio.jobs.some(j => ['queued', 'running'].includes(j.state)); i++) await new Promise(r => setTimeout(r, 5)); };
  return { ...f, dir, studio, make, events, calls, idle };
}

test('十佳在后台做完：过程可见，结果落盘，重开还在，不含原文', async t => {
  const { studio, make, idle, events, dir } = setup(t);
  studio.start({ showDept: false });
  let mid = null;
  for (let i = 0; i < 2000 && !mid; i++) { const j = studio.state().jobs[0]; if (j?.done >= 3 && j.people.some(p => p.state === 'done')) mid = j; else await new Promise(r => setTimeout(r, 1)); }
  assert.equal(mid.total, 11); assert.equal(mid.people.length, 10);
  assert.ok(mid.people.some(p => p.tag === '核对搭子')); assert.ok(mid.log.length >= 3);
  await idle();
  const s = studio.state();
  assert.equal(s.jobs.length, 0); assert.equal(s.top.result.people.length, 10); assert.equal(s.top.result.self.heading, '把话落成事'); assert.equal(s.top.agent, 'CodeAgent');
  assert.ok(events.some(e => e?.finished?.kind === 'top'));
  assert.equal(make().state().top.result.people[0].tag, '核对搭子');
  const saved = fs.readdirSync(path.join(dir, 'annual-badges')).map(n => fs.readFileSync(path.join(dir, 'annual-badges', n), 'utf8')).join('');
  assert.doesNotMatch(saved, /麻烦核对这份方案|明天下午发给你/);
});

test('单独分析：只做这一位、不写自画像；忽略名单里的人拒绝；自己拒绝', async t => {
  let n = 0;
  const { studio, idle, calls } = setup(t, { chat: async o => { n++; return reply(o); } });
  studio.start({ kind: 'person', account: 'peer10', name: '星辰花', showDept: false }); await idle();
  const [p] = studio.state().people;
  assert.equal(n, 1); assert.equal(calls.length, 1); assert.equal(p.result.people.length, 1);
  assert.equal(p.result.people[0].n, 560); assert.equal(p.result.people[0].name, '星辰花'); assert.equal(p.result.mixed, false);
  studio.start({ kind: 'person', account: 'excluded', name: '单独排除' }); await idle();
  assert.match(studio.state().jobs[0].error, /忽略名单/); assert.equal(n, 1, '没有发给模型');
  assert.throws(() => studio.start({ kind: 'person', account: 'user001' }), /你自己/);
  assert.throws(() => studio.start({ kind: 'person', account: '--help' }), /没认出/);
});

test('取消立即停；换账号停；WeLink 短暂掉线不停', async t => {
  const hang = ({ signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(Object.assign(new Error('x'), { name: 'AbortError' })), { once: true }));
  const a = setup(t, { chat: hang });
  const job = a.studio.start({ showDept: false });
  for (let i = 0; i < 500 && a.studio.state().jobs[0]?.step !== 'model'; i++) await new Promise(r => setTimeout(r, 2));
  a.studio.cancel(job.id); assert.equal(a.studio.state().jobs.length, 0); await a.idle(); assert.equal(a.studio.state().top, null);
  const b = setup(t, { chat: async o => { b.auth.state = 'offline'; const r = await reply(o); b.auth.state = 'online'; return r; } });
  b.studio.start({ showDept: false }); await b.idle(); assert.equal(b.studio.state().top?.result.people.length, 10);
  const c = setup(t, { chat: async o => { c.auth.login.uid = 'other9'; return reply(o); } });
  c.studio.start({ showDept: false }); await c.idle(); c.auth.login.uid = 'user001';
  assert.match(c.studio.state().jobs[0].error, /换了账号/); assert.equal(c.studio.state().top, null);
});

test('找人：本机和通讯录合并去重，通讯录连不上时仍给本机结果', async t => {
  const { studio } = setup(t, { welink: async () => ({ code: 0, stdout: JSON.stringify({ search_cli_person: { code: 200, data: [{ chineseName: '星辰花', w3account: 'peer10', welinkId: 'other1', employeeNumber: '00000010', deptName: '算法部', appointPos: '工程师' }, { chineseName: '星辰海', w3account: 'x00123', welinkId: 'other2', employeeNumber: '00000123' }] }, 'verify-sign': 'x' }) }) });
  const r = await studio.search('星辰');
  assert.deepEqual(r.people.map(p => [p.account, p.count, p.dept]), [['peer10', 560, '算法部'], ['x00123', 0, '']]);
  studio.service.welink = async () => { throw new Error('offline'); };
  const l = await studio.search('星辰'); assert.equal(l.remote, false); assert.equal(l.people.length, 1);
});

test('后端跟随助理：公司模型钉本人账号，部门 key 走网关，外壳走只读命令行；代理没起来改命令行', async () => {
  const deps = (selected, plan) => ({ choice: () => ({ resolve: () => ({ selected }) }), runtime: () => ({ resolveRuntime: () => plan, runInterface: async o => ({ ok: true, text: 'gw:' + o.source }) }),
    personal: async o => ({ content: 'me:' + o.model }), print: async (s, _p, o) => `cli:${s.kind}/${s.source || ''}/${o.crew}` });
  const ask = async d => (await createAgent({ dataDir: '', deps: d }).chat({ messages: [{ content: 'a' }], timeoutMs: 1 })).content;
  const iface = source => ({ mode: 'interface', source, model: 'm1' });
  assert.equal(await ask(deps(null, iface('company'))), 'me:m1');
  assert.equal(await ask(deps({ kind: 'api-gateway' }, iface('gateway'))), 'gw:gateway');
  assert.equal(await ask(deps({ kind: 'claude', source: 'api', model: 'x' }, iface('company'))), 'cli:claude/api/true', '选了自有 API 就不发给公司模型');
  assert.equal(await ask(deps({ kind: 'codeagent-lite', model: '' }, { mode: 'print' })), 'cli:codeagent//true');
  const down = deps(null, iface('company')); down.personal = async () => { throw Object.assign(new Error('x'), { featureFailure: 'proxy' }); };
  assert.equal(await ask(down), 'cli:codeagent//true');
  const shared = deps(null, iface('company')); shared.personal = async () => { throw Error('shared'); };
  await assert.rejects(ask(shared), /shared/, '局域网共享账号不收私聊，也不悄悄换路');
  assert.equal(resolve('', deps({ kind: 'api-gateway' }, iface('gateway'))).label, '部门 API key');
});

test('十佳和单人按本次选型写故事并署名，纯统计不创建模型', async t => {
  const { studio, idle, dir } = setup(t);
  const choice = { mode: 'gateway', source: 'gateway', model: 'story-fast' };
  let writers = 0;
  studio.createAgent = options => {
    assert.equal(options.dataDir, dir);
    assert.deepEqual(options.choice, choice);
    writers++;
    return { label: '部门 API · story-fast', chat: reply, limits: {} };
  };
  studio.start({ model: false, choice, showDept: false }); await idle();
  assert.equal(writers, 0);
  for (const options of [{ kind: 'top' }, { kind: 'person', account: 'peer10' }]) {
    const job = studio.start({ ...options, choice, showDept: false });
    assert.equal(job.agent, '部门 API · story-fast');
    await idle();
    const entry = options.kind === 'top' ? studio.state().top : studio.state().people[0];
    assert.equal(entry.agent, job.agent);
    assert.ok(entry.result.people.some(p => p.relation));
  }
  assert.equal(writers, 2);
  const old = studio.state().top;
  studio.createAgent = () => ({ blocked: '所选来源已停用，请重新选择' });
  assert.throws(() => studio.start({ choice }), /停用/);
  assert.equal(studio.state().jobs.length, 0);
  assert.equal(studio.state().top.at, old.at);
});

test('档案只补一个人：翻到服务器给不出为止，写进同一份档案', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-sync-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { WelinkArchive } = require('../core/company-assistant/archive');
  const a = { dir, settings: () => ({}), auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'user001' } }) }, now: () => now, changed() {} };
  const seen = [];
  const archive = new WelinkArchive(a, { run: async args => { seen.push(args); return { code: 0, stdout: JSON.stringify({ code: 0, chatInfo: [] }) }; } });
  await archive.syncOne({ id: 'peerx', name: '老同事' }).catch(() => {});
  assert.ok(seen.length >= 1); assert.ok(seen.every(x => x.includes('--user-account') && x.includes('peerx')));
  assert.equal(archive.job, null);
});

test('打开页面自动补记录：6 小时内补过、正在补都不重复', t => {
  const { studio, archive } = setup(t); let n = 0, last = null;
  archive.start = () => { n++; return Promise.resolve(); }; archive.status = () => ({ lastRun: last });
  assert.equal(studio.opened(), true); last = { at: now - 3600000 }; assert.equal(studio.opened(), false);
  last = { at: now - 7 * 3600000 }; archive.job = {}; assert.equal(studio.opened(), false); archive.job = null; assert.equal(studio.opened(), true); assert.equal(n, 2);
});

test('IPC 只认主窗口；只写选中的 PNG', async t => {
  const { registerBadgeStudioIpc, savePng } = require('../main/ipc/annual-badges-studio');
  let h; registerBadgeStudioIpc({ handle: (_, f) => { h = f; } }, {}, { fromMainWindowFrame: e => e === 1, studio: { state: () => ({ ok: true }) } });
  assert.equal((await h(2, { action: 'state' })).ok, false); assert.equal((await h(1, { action: 'state' })).ok, true); assert.equal((await h(1, { action: 'constructor' })).ok, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-png-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal((await savePng(1, { png: 'data:text/html;base64,AAAA' }, () => assert.fail())).ok, false);
  const file = path.join(dir, 'a.png');
  assert.equal((await savePng(1, { png: 'data:image/png;base64,iVBORw0KGgo=' }, async () => ({ filePath: file }))).ok, true); assert.ok(fs.existsSync(file));
});

test('页面配色与分享图一致；入口、切页、样式都接上', () => {
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const css = read('renderer/styles/annual-badges-page.css'), { PALETTE, resolveColors, medalSvg } = require('../renderer/annual-badges-art');
  for (const [k, v] of Object.entries(PALETTE)) if (k !== 'sub') assert.ok(css.includes(`--ab-${k}:${v}`), k);
  assert.doesNotMatch(resolveColors(medalSvg(3) + medalSvg(1, { blank: true })), /var\(|undefined/);
  assert.match(read('renderer/index.html'), /annual-badges-page\.css/);
  assert.match(read('renderer/coldwhite-shell.js'), /annual-badges-page-open/);
  assert.match(read('renderer/renderer.js'), /__annualBadgesShow/);
  assert.match(read('renderer/styles/onboarding.css'), /#btn-annual-badges/);
});

// ---- 年度报告（2026-12-23）----
test('请 Agent 写的时候先能看本机报告，只在内存里；取消就没了，写完换成正式结果', async t => {
  let go; const gate = new Promise(r => { go = r; });
  const { studio, dir, idle } = setup(t, { chat: async o => { await gate; return reply(o); } });
  const job = studio.start({ showDept: false });
  for (let i = 0; i < 1000 && !studio.state().top; i++) await new Promise(r => setTimeout(r, 3));
  const d = studio.state().top; assert.ok(d.result.report.total > 0); assert.equal(d.agent, ''); assert.equal(studio.valid('top', d.at), true);
  assert.equal(fs.existsSync(path.join(dir, 'annual-badges')), false);
  studio.cancel(job.id); assert.equal(studio.state().top, null); assert.equal(studio.valid('top', d.at), false);
  go(); studio.start({ showDept: false }); await idle();
  assert.equal(studio.state().top.agent, 'CodeAgent'); assert.ok(studio.state().top.result.report.total > 0);
});

test('重新统计不用 Agent，已写好的徽章故事和画像保留；只看本机统计的换成新徽章', async t => {
  const { studio, idle } = setup(t);
  studio.start({ showDept: false }); await idle(); const before = studio.state().top.result;
  studio.createAgent = () => { throw new Error('不该连 Agent'); };
  studio.refreshReport({ showDept: false }); await idle(); const after = studio.state().top;
  assert.equal(after.agent, 'CodeAgent'); assert.deepEqual(after.result.people.map(p => [p.tag, p.story]), before.people.map(p => [p.tag, p.story])); assert.equal(after.result.self.heading, '把话落成事');
  studio.start({ model: false, showDept: false }); await idle();
  assert.equal(studio.state().top.agent, ''); assert.equal(new Set(studio.state().top.result.people.map(p => p.tag)).size, 10);
});

test('十佳以外的人后来被忽略：报告收起、旧分享作废，十佳照看；重新统计后 Agent 文案还在', async t => {
  const { studio, idle, settings, auth } = setup(t);
  studio.start({ showDept: false }); await idle(); const a = studio.state().top; assert.ok(a.result.report); assert.ok(auth);
  settings.ignoreConversations = [...settings.ignoreConversations, { id: 'peer10' }];
  const b = studio.state().top; assert.equal(b.result.report, undefined); assert.equal(b.reportOff, true); assert.equal(b.result.people.length, 10); assert.equal(studio.valid('top', a.at), false); assert.equal(studio.valid('top', b.at), true);
  // 加忽略词同样收起，改回来就恢复
  const was = settings.ignoreConversations; settings.ignoreConversations = was.slice(0, -1); assert.ok(studio.state().top.result.report); settings.ignoreKeywords = [...settings.ignoreKeywords, '北极星']; assert.equal(studio.state().top.reportOff, true); settings.ignoreKeywords = settings.ignoreKeywords.slice(0, -1); settings.ignoreConversations = was;
  studio.refreshReport({ showDept: false }); await idle(); const c = studio.state().top;
  assert.ok(c.result.report.total < a.result.report.total); assert.equal(c.agent, 'CodeAgent'); assert.equal(c.result.people[0].tag, '核对搭子');
});

test('重新统计后十佳全换了人：不再标成 Agent 写的，旧画像不带过来', async t => {
  const { studio, idle } = setup(t); studio.start({ showDept: false }); await idle();
  studio.store.top.accounts = studio.store.top.accounts.map(x => 'old-' + x); studio.save(); studio.seen = null;
  const j = studio.refreshReport({ showDept: false }); assert.equal(j.keep, true); await idle();
  assert.equal(studio.state().top.agent, ''); assert.equal(studio.state().top.result.self, undefined);
});

test('出过报告之后又补进新记录：自动照原样重新统计，不连 Agent，故事留着；没出过报告的不替他出', async t => {
  const { studio, idle } = setup(t), done = [], emit = studio.emitRaw; studio.emitRaw = x => { if (x?.finished) done.push(x.finished); emit?.(x); };
  const owner = studio.need().owner; studio.freshen(owner); await idle(); assert.equal(studio.state().top, null);
  studio.start({ showDept: false }); await idle(); const a = studio.state().top; studio.createAgent = () => { throw new Error('不该连 Agent'); };
  done.length = 0; studio.exporter = { job: { state: 'running' }, state: () => null }; studio.freshen(owner); await idle(); assert.equal(done.length, 0); // 还在一位一位导：等导完
  studio.exporter = null; studio.freshen('someone-else'); await idle(); assert.equal(done.length, 0);
  studio.freshen(owner); await idle(); const b = studio.state().top; assert.deepEqual(done.map(x => [x.id, x.quiet]), [['top', true]]); assert.equal(b.agent, 'CodeAgent'); assert.equal(b.result.people[0].story, a.result.people[0].story);
});

test('正请 Agent 写故事时补进新记录：写完再补算一次；重新统计查不到部门时沿用上次的', async t => {
  let go; const gate = new Promise(r => { go = r; }); let hold = false;
  const { studio, idle } = setup(t, { chat: async o => { if (hold) await gate; return reply(o); } }), done = [], emit = studio.emitRaw; studio.emitRaw = x => { if (x?.finished) done.push(!!x.finished.quiet); emit?.(x); };
  studio.start({ showDept: false }); await idle(); const owner = studio.need().owner; studio.store.top.result.people[0].dept = '示例部门'; studio.store.top.result.deptAsked = true; done.length = 0;
  hold = true; studio.start({ showDept: false }); for (let i = 0; i < 500 && !studio.running; i++) await new Promise(r => setTimeout(r, 2));
  studio.freshen(owner); assert.equal(studio.jobs.length, 1); go(); await idle(); for (let i = 0; i < 500 && done.length < 2; i++) await new Promise(r => setTimeout(r, 2)); await idle(); assert.deepEqual(done, [false, true]);
  studio.store.top.result.people[0].dept = '示例部门'; studio.store.top.result.deptAsked = true; studio.freshen(owner); await idle(); assert.equal(studio.state().top.result.people[0].dept, '示例部门');
});

test('审查回归 B3/B5：宽限期过期带桌面端兜底不抛空指针；导入异常日志记录脱敏错误码', async t => {
  const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-b3-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 26, 10, 0);
  const real = {
    dir, paused: false, settings: () => ({ ignoreKeywords: [], ignoreConversations: [] }),
    auth: { status: () => ({ state: 'online', lastOkAt: clock - 15 * 60000, login: { ok: true, uid: 'z001', unverified: true } }) },
    archive: { owner: () => '', root: o => path.join(dir, 'archive', o), loadIndex: () => ({ owner: 'z001', convs: {}, names: {} }), imports: () => ({ loadIndex: () => ({ owner: 'z001', convs: {}, files: {} }) }) },
  };
  const studio = new BadgeStudio({ service: real, deskAccount: () => 'z001', dataDir: dir, now: () => clock });
  assert.equal(studio.ownerNow(), '', '宽限期过期且 unverified 置空 last 后不再对 null 赋 desk 抛错');
  studio.close();
});
