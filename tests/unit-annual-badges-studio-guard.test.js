'use strict';
// 「年度徽章」页签的权限与隔离（2026-12-22 审查补）：私聊只进本人选的后端、忽略名单先于取数、退出和换号立即停、旧结果随范围收回。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { fixture } = require('./fixtures/annual-badges');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { createAgent } = require('../core/company-assistant/annual-badges-agent');
const now = Date.UTC(2026, 11, 20, 4);
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const wait = async (ok, n = 1000) => { for (let i = 0; i < n && !ok(); i++) await new Promise(r => setTimeout(r, 3)); assert.ok(ok(), '等到超时'); };
const idleChat = async () => ({ content: '{}' });
function setup(t, { chat = idleChat, clock = { now }, agent } = {}) {
  const dir = tmp(t, 'badge-guard-'), f = fixture(dir, now), events = [];
  f.archive.syncOne = async () => ({ ok: true });
  const studio = new BadgeStudio({ service: f.service, dataDir: dir, now: () => clock.now, env: {}, watchMs: 5, emit: e => events.push(e), resolveAgent: () => ({ label: 'CodeAgent' }), createAgent: () => agent || { label: 'CodeAgent', chat, limits: {} } });
  t.after(() => studio.close());
  const idle = () => wait(() => !studio.jobs.some(j => ['queued', 'running'].includes(j.state)));
  return { ...f, dir, studio, events, idle, clock };
}
const local = async x => { x.studio.start({ model: false, showDept: false }); await x.idle(); };

test('自有接口暂时用不了：不改发公司模型，只给本机统计并说明', async t => {
  let sent = 0;
  const deps = { choice: () => ({ resolve: () => ({ choice: { kind: 'claude', source: 'api', profileId: 'p' }, selected: null }) }), runtime: () => ({ resolveRuntime: () => ({ mode: 'interface', source: 'company' }) }),
    personal: async () => { sent++; return { content: '' }; }, print: async () => { sent++; return ''; } };
  const agent = createAgent({ dataDir: '', deps });
  assert.match(agent.blocked, /没有改用别的模型/);
  await assert.rejects(agent.chat({ messages: [{ content: 'x' }], timeoutMs: 1 }));
  assert.ok(createAgent({ dataDir: '', deps: { ...deps, choice: () => { throw Error('坏了'); } } }).blocked, '读不到设置也不猜');
  const x = setup(t, { agent }); x.studio.start({ showDept: false }); await x.idle();
  assert.equal(sent, 0); assert.equal(x.studio.state().top.result.people.length, 10); assert.match(x.studio.state().top.result.fallback, /没有改用/);
});

test('Claude Code 外壳 + 公司模型：钉本人账号；开着局域网共享就不发', async t => {
  const dir = tmp(t, 'badge-route-'), key = 'k'.repeat(40);
  fs.mkdirSync(path.join(dir, 'company-model-proxy')); fs.writeFileSync(path.join(dir, 'company-model-proxy', 'endpoint.json'), JSON.stringify({ port: 45678, key }));
  const { run } = require('../core/feature-agent-run'), seen = [];
  const opts = { dataDir: dir, crew: true, personal: true, env: { PATH: '' }, findCommand: () => 'claude', runOnce: async s => {
    if (s.args.includes('--help')) return { code: 0, stdout: '--tools --settings --permission-mode --strict-mcp-config --no-session-persistence', stderr: '' };
    seen.push([s.env.ANTHROPIC_BASE_URL, s.env.ANTHROPIC_AUTH_TOKEN, JSON.parse(fs.readFileSync(s.args[s.args.indexOf('--settings') + 1], 'utf8')).env.ANTHROPIC_AUTH_TOKEN]);
    return { code: 0, stdout: '好', stderr: '' };
  } };
  const sel = { kind: 'claude', source: 'company', model: '' };
  assert.equal(await run(sel, '私聊', opts), '好');
  assert.equal(seen[0][0], 'http://127.0.0.1:45678'); assert.match(seen[0][1], /__pin_personal$/); assert.equal(seen[0][2], seen[0][1]);
  const pool = require('../core/lan-pool');
  pool.write(dir, { ...pool.read(dir), client: { enabled: true, address: '192.168.1.9:3456', key } });
  await assert.rejects(run(sel, '私聊', opts), /shared/); assert.equal(seen.length, 1, '共享主机没有收到任何内容');
});

test('忽略名单先于取数：一条不拉、一个字不落盘；排队时换号也不写进新账号', async t => {
  const dir = tmp(t, 'badge-ignore-'), auth = { state: 'online', login: { ok: true, uid: 'user001' } }; let n = 0;
  const archive = new WelinkArchive({ dir, settings: () => ({ ignoreKeywords: ['忽略'] }), auth: { status: () => auth }, now: () => now, changed() {} }, { run: async () => { n++; return { code: 0, stdout: '{"code":0,"chatInfo":[]}' }; } });
  await assert.rejects(archive.syncOne({ id: 'peerx', name: '忽略伙伴' }), /忽略名单/);
  await assert.rejects(archive.syncOne({ id: 'peery', name: '同事' }, { expect: 'other9' }), /换了账号/);
  assert.equal(n, 0); assert.equal(fs.existsSync(path.join(dir, 'archive')), false);
  const x = setup(t); let asked = 0; x.archive.syncOne = async () => { asked++; };
  x.studio.start({ kind: 'person', account: 'excluded', name: '单独排除' }); await x.idle();
  assert.equal(asked, 0); assert.match(x.studio.state().jobs[0].error, /忽略名单/);
});

test('本人退出 WeLink：正在发的请求立刻中断，之后不再发、不落盘', async t => {
  let sent = 0, cut = 0;
  const x = setup(t, { chat: ({ signal }) => { sent++; return new Promise((_, no) => signal.addEventListener('abort', () => { cut++; no(signal.reason); }, { once: true })); } });
  x.studio.start({ showDept: false }); await wait(() => sent > 0);
  const before = sent; x.auth.state = 'signed-out'; x.auth.login = { ok: false };
  await x.idle(); assert.equal(sent, before); assert.equal(cut, before);
  assert.match(x.studio.jobs[0].error, /退出了 WeLink/); assert.equal(x.studio.state().ready, false);
  assert.equal(fs.existsSync(path.join(x.dir, 'annual-badges')), false);
});

test('改了忽略名单：旧十佳和旧单人结果收回、不能再分享；取消忽略恢复；续期空档照常看', async t => {
  const x = setup(t); await local(x);
  x.studio.start({ kind: 'person', account: 'peer10', name: '星辰花', model: false, showDept: false }); await x.idle();
  const s = x.studio.state(), at = s.top.at, [p] = s.people; assert.equal(x.studio.valid('top', at), true); assert.equal(x.studio.valid(p.id, p.at), true); assert.equal(x.studio.valid('top', at - 1), false);
  x.settings.ignoreConversations = [{ id: 'excluded' }, { id: 'peer3' }];
  const off = x.studio.state(); assert.equal(off.top, null); assert.equal(off.topOff, true); assert.equal(off.people.length, 1, '无关的人不受影响'); assert.equal(x.studio.valid('top', at), false);
  x.settings.ignoreConversations = [{ id: 'excluded' }]; assert.ok(x.studio.state().top);
  x.auth.state = 'unknown'; assert.ok(x.studio.state().top, '登录续期的空档不收页面');
  x.clock.now += 11 * 60000; assert.equal(x.studio.state().top, null, '一直连不上就不再展示'); assert.equal(x.studio.valid('top', at), false);
  x.auth.state = 'online'; assert.ok(x.studio.state().top); x.clock.now -= 11 * 60000;
  x.auth.state = 'signed-out'; assert.equal(x.studio.state().top, null); assert.equal(x.studio.valid('top', at), false);
});

test('未登录时页面数据也完整；跨年换报告年份，不覆盖去年的', async t => {
  const x = setup(t); await local(x); assert.ok(x.studio.state().top);
  x.clock.now = Date.UTC(2027, 1, 2, 4); const s = x.studio.state();
  assert.equal(s.season.year, 2027); assert.equal(s.season.on, false); assert.equal(s.top, null);
  assert.equal(fs.readdirSync(path.join(x.dir, 'annual-badges')).filter(n => n.endsWith('-2026.json')).length, 1);
  x.auth.state = 'signed-out'; const o = x.studio.state(); assert.deepEqual([o.ready, o.people, o.jobs, o.top], [false, [], [], null]);
});

test('补一个人时点补全部：等那一位做完就开始；聊得多的分几次补完', async t => {
  const x = setup(t); let started = 0, done;
  x.archive.runJob = async () => { started++; };
  x.archive.job = { trigger: 'person', promise: new Promise(r => { done = r; }) };
  assert.equal(x.studio.backfill(), true); void x.archive.start(); assert.equal(started, 0);
  x.archive.job = null; done(); await wait(() => started > 0); assert.equal(started, 1);
  let round = 0; const idx = x.archive.loadIndex(x.owner); idx.convs.peer10.backfill = ''; x.archive.saveIndex(x.owner, idx);
  x.archive.syncOne = async () => { round++; const i = x.archive.loadIndex(x.owner); if (round === 3) i.convs.peer10.backfill = 'done'; x.archive.saveIndex(x.owner, i); return { ok: true, added: 8000 }; };
  x.studio.start({ kind: 'person', account: 'peer10', name: '星辰花', model: false, showDept: false }); await x.idle(); assert.equal(round, 3);
});

test('显示用的后端探测有缓存：连续刷进展不反复扫磁盘', t => {
  const x = setup(t); let n = 0; x.studio.resolveAgent = () => { n++; return { label: 'CodeAgent' }; };
  for (let i = 0; i < 20; i++) x.studio.state();
  assert.equal(n, 1); x.studio.opened(); x.studio.state(); assert.equal(n, 2);
});

test('保存前后都核对；旧弹窗的默认保存框能打开；回主页、切会话会收起页签', async t => {
  const { savePng } = require('../main/ipc/annual-badges-studio'), png = 'data:image/png;base64,iVBORw0KGgo=', file = path.join(tmp(t, 'badge-save-'), 'a.png');
  let ok = false; assert.equal((await savePng(1, { png }, () => assert.fail('不该弹保存框'), () => ok)).ok, false);
  ok = true; assert.equal((await savePng(1, { png }, async () => { ok = false; return { filePath: file }; }, () => ok)).ok, false); assert.equal(fs.existsSync(file), false);
  const old = fs.readFileSync(path.join(__dirname, '../main/ipc/annual-badges.js'), 'utf8');
  assert.match(old, /path = require\('node:path'\)/);
  const main = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8'), home = main.slice(main.indexOf('function escapeToHome()'));
  assert.match(home.slice(0, home.indexOf('\n}')), /__annualBadgesHide\?\.\(\)/);
  const pick = main.slice(main.indexOf('async function selectSession(')); assert.match(pick.slice(0, 9000), /__annualBadgesHide\?\.\(\)/);
});

test('没开过助理页也能用：打开时自己核对一次登录，核对中不误报没连上', async t => {
  const x = setup(t); let n = 0, go; x.auth.state = 'unknown'; const online = { ...x.auth };
  x.service.auth.check = () => { n++; return new Promise(r => { go = () => { x.auth.state = 'online'; r(online); }; }); };
  x.archive.start = () => Promise.resolve();
  x.studio.opened(); x.studio.opened(); await wait(() => go);
  assert.equal(n, 1); assert.equal(x.studio.state().checking, true); assert.match(x.studio.state().reason, /正在确认/);
  go(); await wait(() => !x.studio.checking); assert.equal(x.studio.state().ready, true);
});

test('部门 API key 暂时用不了也不改发公司模型；改走命令行后每次都给足时间', async () => {
  const deps = { choice: () => ({ resolve: () => ({ choice: { kind: 'api-gateway' }, selected: null }) }), runtime: () => ({ resolveRuntime: () => ({ mode: 'interface', source: 'company' }) }) };
  assert.match(createAgent({ dataDir: '', deps }).blocked, /部门 API key/);
  const times = [], down = { choice: () => ({ resolve: () => ({ choice: null, selected: null }) }), runtime: deps.runtime, personal: async () => { throw Object.assign(new Error('x'), { featureFailure: 'proxy' }); }, print: async (_s, _p, o) => { times.push(o.timeoutMs); return '好'; } };
  const agent = createAgent({ dataDir: '', deps: down }); for (let i = 0; i < 2; i++) await agent.chat({ messages: [{ content: 'a' }], timeoutMs: 45000 });
  assert.deepEqual(times, [240000, 240000]);
});

test('单独补档不给夜间整库补档留包袱：没取到的不留空条目，大小写写法不同不另建一份', async t => {
  const dir = tmp(t, 'badge-index-'), auth = { state: 'online', login: { ok: true, uid: 'user001' } }; let fail = false;
  const archive = new WelinkArchive({ dir, settings: () => ({}), auth: { status: () => auth }, now: () => now, changed() {} }, { run: async () => { if (fail) throw Error('断网'); return { code: 0, stdout: '{"code":0,"chatInfo":[]}' }; } });
  await archive.syncOne({ id: 'nobody', name: '没聊过' }).catch(() => {}); assert.equal(archive.loadIndex('user001').convs.nobody, undefined);
  fail = true; await archive.syncOne({ id: 'broken', name: '断网' }).catch(() => {}); assert.deepEqual(Object.keys(archive.loadIndex('user001').convs), []);
  const idx = archive.loadIndex('user001'); idx.convs.a00123456 = { name: '老同事', group: false, count: 1 }; idx.convs.g1 = { name: '群', group: true }; archive.saveIndex('user001', idx);
  await archive.syncOne({ id: 'A00123456', name: '老同事' }).catch(() => {}); assert.deepEqual(Object.keys(archive.loadIndex('user001').convs), ['a00123456', 'g1']);
  await assert.rejects(archive.syncOne({ id: 'g1' }), /群/);
});

test('收起的入口真的看不见，页面压得住会话；打开时收起所有整页', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), css = read('renderer/styles/annual-badges-page.css');
  assert.match(css, /\.ab-nav\[hidden\] \{ display:none !important; \}/);
  assert.match(css, /\.annual-badges-page \{[^}]*z-index:880;/); assert.match(read('renderer/styles/company-assistant-page.css'), /z-index:880/);
  assert.match(read('renderer/renderer.js'), /hideOtherFullPages\(window, '__annualBadgesHide'\)/);
});

test('登录模块自己的宽限和这里的不叠加：从真正确认成功起最多 10 分钟', async t => {
  const x = setup(t), t0 = x.clock.now; await local(x); assert.ok(x.studio.state().top);
  x.auth.lastOkAt = t0; x.auth.login.unverified = true; x.clock.now = t0 + 9 * 60000;
  assert.ok(x.studio.state().top); assert.equal(x.studio.state().expiresIn, 60000);
  x.auth.state = 'unknown'; x.clock.now = t0 + 11 * 60000; assert.equal(x.studio.state().top, null);
});

test('在设置里关掉助理：分析停下，排队的补全部也不再起；重新打开可以再做', async t => {
  let sent = 0; const x = setup(t, { chat: ({ signal }) => { sent++; return new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })); } });
  x.studio.start({ showDept: false }); await wait(() => sent > 0); x.service.paused = true; await x.idle();
  assert.match(x.studio.jobs[0].error, /助理已关闭/); assert.throws(() => x.studio.start({}), /助理已关闭/);
  let ran = 0, done; x.archive.runJob = async () => { ran++; }; x.service.paused = false;
  x.archive.job = { trigger: 'person', promise: new Promise(r => { done = r; }) }; const p = x.archive.start(); x.service.paused = true; x.archive.job = null; done();
  await assert.rejects(p, /已关闭/); assert.equal(ran, 0); x.service.paused = false; await local(x); assert.ok(x.studio.state().top);
});

test('忽略名单和档案里的账号大小写不同：夜间补档也不拉这个人', async t => {
  const dir = tmp(t, 'badge-case-'), auth = { state: 'online', login: { ok: true, uid: 'user001' } }, asked = [];
  const archive = new WelinkArchive({ dir, settings: () => ({ ignoreConversations: [{ id: 'A00123456' }] }), auth: { status: () => auth }, now: () => now, changed() {} }, { run: async a => { asked.push(a.join(' ')); return { code: 0, stdout: '{"code":0,"chatInfo":[]}' }; } });
  const idx = archive.loadIndex('user001'); idx.convs.a00123456 = { name: '老同事', group: false }; idx.convs.b00000001 = { name: '同事', group: false }; archive.saveIndex('user001', idx);
  await archive.start().catch(() => {});
  assert.ok(asked.some(x => x.includes('b00000001')), '别人照常补'); assert.ok(!asked.some(x => /a00123456/i.test(x)));
});

test('页面刚读过也不延长宽限：已确认在线直接变成连不上，仍从最后一次确认算 10 分钟', async t => {
  const x = setup(t), t0 = x.clock.now; await local(x); x.auth.lastOkAt = t0;
  x.clock.now = t0 + 4 * 60000; assert.ok(x.studio.state().top);
  x.auth.state = 'unknown'; x.clock.now = t0 + 9 * 60000; assert.ok(x.studio.state().top); x.clock.now = t0 + 11 * 60000; assert.equal(x.studio.state().top, null);
});

test('重新打开：上次核对超过 5 分钟就先核对，核对完才给内容；核对失败不循环', async t => {
  const x = setup(t); await local(x); x.archive.start = () => Promise.resolve(); let n = 0, go;
  x.auth.lastCheckAt = x.clock.now; x.service.auth.check = () => { n++; return new Promise((_, no) => { go = () => no(Error('x')); }); };
  x.studio.opened(); assert.equal(n, 0); assert.ok(x.studio.state().top, '刚核对过就直接看');
  x.clock.now += 6 * 60000; x.studio.opened(); await wait(() => go); assert.equal(x.studio.state().top, null); assert.equal(x.studio.state().checking, true);
  go(); await wait(() => !x.studio.checking); await new Promise(r => setTimeout(r, 30)); assert.equal(n, 1); assert.ok(x.studio.state().top);
});

test('同事后来改了名：忽略结果里写着的旧名字，旧结果一样收起', async t => {
  const x = setup(t); await local(x); const top = x.studio.state().top, id = top.accounts[0], old = top.result.people[0].name;
  const idx = x.archive.loadIndex(x.archive.owner()); idx.convs[id].name = '改过的名字'; idx.names[id] = '改过的名字'; x.archive.saveIndex(x.archive.owner(), idx);
  x.studio.seen = null; assert.ok(x.studio.state().top); x.settings.ignoreKeywords = [old];
  assert.equal(x.studio.state().top, null); assert.equal(x.studio.valid('top', top.at), false);
});

test('撤销导入：算进了这些记录的结果一起收走，没用到的留着；换号后的删除确认不生效', async t => {
  const x = setup(t); await local(x); const top = x.studio.state().top, who = x.studio.state().who;
  assert.throws(() => x.studio.remove('all', 'someone-else'), /换了账号/); assert.ok(x.studio.state().top);
  x.studio.importUndo(who); assert.ok(x.studio.state().top, '没用到导入的结果不受影响');
  x.studio.load(x.archive.owner()).top.result.scope.imported = { convs: 1, messages: 3 }; x.studio.importUndo(who);
  assert.equal(x.studio.state().top, null); assert.equal(x.studio.valid('top', top.at), false);
});

test('退出登录后内存里不留上一位的结果', async t => {
  const x = setup(t); await local(x); assert.ok(x.studio.store); x.auth.state = 'signed-out'; x.auth.login = { ok: false };
  assert.equal(x.studio.state().ready, false); assert.equal(x.studio.store, null); assert.equal(x.studio.seen, null);
});

test('正请 Agent 写故事时撤销导入：先给看的那份立即收走，做完也不落盘', async t => {
  let sent = 0;
  const x = setup(t, { chat: ({ signal }) => { sent++; return new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })); } });
  x.studio.start({ showDept: false }); await wait(() => sent > 0 && x.studio.state().top);
  const { who, top } = x.studio.state(); x.studio.importUndo(who);
  assert.equal(x.studio.state().top, null); assert.equal(x.studio.valid('top', top.at), false);
  await x.idle(); assert.match(x.studio.jobs[0].error, /撤销/); assert.equal(x.studio.load(x.archive.owner()).top, null);
});

test('明确选了 CodeAgent 而它用不了：不改发部门 API；没选过的仍自动用部门 API', async () => {
  const { resolve } = require('../core/company-assistant/annual-badges-agent'), deps = (choice, selected) => ({ choice: () => ({ resolve: () => ({ choice, selected }) }), runtime: () => ({ resolveRuntime: () => ({ mode: 'interface', source: 'gateway', model: 'm' }) }) });
  assert.match(resolve('', deps({ kind: 'codeagent', model: '' }, null)).blocked, /CodeAgent 现在用不了，没有改用别的模型/);
  assert.match(resolve('', deps({ kind: 'claude', source: 'company' }, { kind: 'claude', source: 'company' })).blocked, /没有改用别的模型/);
  assert.equal(resolve('', deps(null, null)).mode, 'gateway'); assert.equal(resolve('', deps({ kind: 'api-gateway' }, { kind: 'api-gateway' })).mode, 'gateway');
});

// 设置页第三格「接口的来源和模型」（398）：用真实的存取和解析，只有「来源此刻可不可用」是注入的
test('第三格露着就以它为准、用不了就停；没露出来的旧值不影响发给谁', async t => {
  const { resolve } = require('../core/company-assistant/annual-badges-agent'), R = require('../core/feature-runtime/resolve'), routes = require('../core/codeagent-assistant-route');

  const run = ({ choice = null, pick = null, mode = '', company = true, gateway = true, ready = true }) => {
    const dir = tmp(t, 'badge-pick-'); routes.setFeatureInterface(dir, 'assistant', pick); if (mode) routes.setFeatureMode(dir, 'assistant', mode);
    R.configure({ detect: () => ({ company, gateway }), pickReady: () => ready, routes: () => ({ ...routes, featurePreference: () => choice }) });
    return resolve(dir, { choice: () => ({ resolve: () => ({ choice, selected: choice }) }), runtime: () => R, sourceName: (_, id) => id, prefs: d => ({ pick: routes.featureInterface(d, 'assistant'), mode: routes.featureMode(d, 'assistant') }) });
  };
  const G = { source: 'gateway', model: 'dept-m' }, C = { source: 'company', model: 'corp-m' }, shell = source => ({ kind: 'claude', source, model: 'x' });
  let r = run({ choice: shell('company'), pick: G }); assert.deepEqual([r.mode, r.model, r.label, r.blocked], ['gateway', 'dept-m', '部门 API key', undefined]); // 不误拦
  r = run({ pick: C, company: false, ready: false }); assert.match(r.blocked, /公司模型（corp-m）现在用不了，没有改用别的模型/); // 不改发部门 API
  r = run({ choice: { kind: 'api-gateway', model: 'dept-m' }, pick: C }); assert.deepEqual([r.mode, r.model], ['company', 'corp-m']); assert.deepEqual(r.run, { kind: 'codeagent', model: 'corp-m' }); // 照第三格，接口起不来也只用公司模型
  r = run({ pick: { ...G, gatewayId: 'src2' } }); assert.equal(r.label, 'src2');
  r = run({ choice: { kind: 'codeagent', model: '' }, pick: G }); assert.deepEqual([r.mode, r.model, r.blocked], ['company', '', undefined]); // 选了 CodeAgent，第三格藏着
  r = run({ choice: { kind: 'codeagent', model: '' }, pick: G, company: false }); assert.match(r.blocked, /CodeAgent 现在用不了/);
  r = run({ choice: shell('gateway'), pick: C, mode: 'print' }); assert.deepEqual([r.mode, r.source], ['print', 'gateway']); // 手选一问一答，第三格不适用
  for (const mode of ['card', 'pty']) { // 「方式」改成卡片、终端：第三格收起来了
    r = run({ choice: { kind: 'api-gateway', model: 'dept-m' }, pick: { ...G, gatewayId: 'src2' }, mode }); assert.deepEqual([r.mode, r.source, r.gatewayId, r.label], ['gateway', 'gateway', '', '部门 API key']);
    r = run({ pick: G, mode }); assert.deepEqual([r.mode, r.source], ['company', 'company']);
  }
  r = run({}); assert.equal(r.mode, 'company'); r = run({ company: false }); assert.equal(r.mode, 'gateway'); // 都没选：照旧自动挑
});

test('发送时照页面写的那个源：不按设置再推一次（同名模型也不会指到另加的 API）', async () => {
  const client = require('../core/feature-runtime/client'), asked = []; client.configure({ route: o => { asked.push(o); throw new Error('到这里就够了'); }, ensureProxy: async () => {}, log: () => {} });
  await client.runInterface({ feature: 'annualBadges', source: 'gateway', gatewayId: '', model: 'dept-m', messages: [{ role: 'user', content: 'x' }] });
  await client.runInterface({ feature: 'annualBadges', source: 'gateway', model: 'dept-m', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(asked[0].gatewayId, ''); assert.equal(asked[1].gatewayId, undefined); // 别的功能没传，照旧按设置取
  const sent = [], agent = createAgent({ dataDir: '', deps: { choice: () => ({ resolve: () => ({ choice: { kind: 'api-gateway' }, selected: { kind: 'api-gateway' } }) }), runtime: () => ({ resolveRuntime: () => ({ mode: 'interface', source: 'gateway', model: 'dept-m' }), runInterface: async o => { sent.push(o); return { ok: true, text: 'x' }; } }) } });
  await agent.chat({ messages: [] }); assert.equal(sent[0].gatewayId, '');
});

test('同一个人两个工号：开导前把第二个工号交给驱动；本人的另一个账号不算第三个人；忽略名单写的是第二个工号也不点开', async t => {
  const x = setup(t), owner = x.owner, old = 'a00123456', two = 'a00765432', seen = [], idx = x.archive.loadIndex(owner);
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: String(990000 + i), at: now - (9 - i) * 3600000, a: i === 7 ? 'mine002' : i % 2 ? owner : two, t: '第' + i + '次说', ct: 'TEXT_MSG' }));
  x.archive.append(owner, { id: old, name: '橙子', group: false }, rows); idx.convs[old] = { name: '橙子', group: false, count: 8, backfill: 'done' }; x.archive.saveIndex(owner, idx);
  x.studio.driveExport = async c => { seen.push(c.alt || ''); return { ok: false, reason: 'no-link' }; };
  const go = () => x.studio.driveOne({ id: old, name: '橙子', group: false, link: true }, { owner }), ctx = x.studio.importCtx.bind(x.studio);
  x.studio.importCtx = s => ({ ...ctx(s), isMine: a => a === owner || a === 'mine002' }); await go();
  await x.studio.driveOne({ id: '700100200', name: '群', group: true, link: true }, { owner });
  x.studio.importCtx = s => ({ ...ctx(s), isMine: a => a === owner || a === 'mine002', excluded: id => id === two });
  assert.deepEqual(await go(), { ok: false, reason: 'ignored' }); assert.deepEqual(seen, [two, ''], '忽略的那次没有调用驱动');
});
