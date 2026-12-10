'use strict';
// 2026-12-11 用户群反馈「新建分身搜索群名搜不到，是要我发过消息才行吗」：选群名单只有当天快照里 WeLink「最近会话」的前 50 个，
// 不活跃的群搜不到。现在把长期档案里同步过的群补在后面（按群号去重），搜不到时说清原因和下一步。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');

const ME = 'a00000001';
function service(t, assistant) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-synced-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, now: () => Date.parse('2026-12-11T08:00:00Z'), pollMs: 1,
    listBackends: () => ({ rows: [] }), createSession: async () => ({}), getSession: () => null, closeSession: async () => {}, sendPrompt: async () => ({}), lastFinal: () => null });
}
const archive = convs => ({ owner: () => ME, read: () => [], loadIndex: () => ({ names: {}, convs }) });
const online = { status: () => ({ state: 'online', login: { ok: true, uid: ME } }) };
const base = over => ({ settings: () => ({ myName: '测试员' }), welink: async () => ({ code: 0, stdout: '{}', stderr: '' }), auth: online, ...over });
const CONVS = {
  g1: { name: '用户群', group: true, count: 30 },
  g9: { name: '冷门技术讨论群', group: true, count: 2 }, // 最近没消息，不在最近会话里
  u7: { name: '李四', group: false, count: 5 }, // 私聊不补
  '0': { name: '坏数据', group: true },
};

test('不活跃但已同步过的群也在名单里，排在最近的群后面，不重复，不进「替你先选」', t => {
  const s = service(t, base({ snapshot: () => ({ at: 1, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '用户群', group: true }, { id: 'u1', name: '张三' }], messages: {} }), archive: archive(CONVS) }));
  const r = s.targets();
  assert.equal(r.ready, true);
  assert.deepEqual(r.groups.map(g => g.name), ['用户群', '冷门技术讨论群']);
  assert.equal(r.groups[1].synced, true);
  assert.equal(r.groups[1].type, 'group');
  assert.ok(!r.groups[0].synced);
  assert.deepEqual(r.people.map(p => p.name), ['张三']);
  assert.ok(!(r.suggested || []).some(x => x.id === 'g9'));
});

test('当天快照和缓存都还没有时，先给已同步过的群（stale），仍带原因', t => {
  const s = service(t, base({ snapshot: () => ({ at: 1, login: { ok: true, uid: ME }, conversations: [], messages: {} }), archive: archive(CONVS) }));
  const r = s.targets();
  assert.equal(r.ready, true); assert.equal(r.stale, true);
  assert.deepEqual(r.groups.map(g => g.id).sort(), ['g1', 'g9']);
  assert.match(r.reason, /助理还没取到 WeLink 会话列表/);
});

test('长期档案读不了或没有：名单与原来一致', t => {
  const snap = () => ({ at: 1, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '用户群', group: true }], messages: {} });
  const broken = { owner: () => ME, read: () => [], loadIndex: () => { throw new Error('坏了'); } };
  assert.deepEqual(service(t, base({ snapshot: snap, archive: broken })).targets().groups.map(g => g.id), ['g1']);
  assert.deepEqual(service(t, base({ snapshot: snap, archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) } })).targets().groups.map(g => g.id), ['g1']);
});

test('选群搜索支持群号，搜不到时说明「不需要发过消息、该群还没同步到本机」并给重新读取', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'avatar-page.js'), 'utf8');
  assert.match(src, /const pickRows = st => \{[^\n]*String\(x\.id \|\| ''\)\.toLowerCase\(\)\.includes\(q\)\) : st\.rows; \};/);
  assert.match(src, /不需要你在群里发过消息；该群可能还没同步到本机/);
  assert.match(src, /data-pick-miss[^\n]*正在重新读取…[^\n]*data-av="targets-retry" data-force="1">\$\{targetsNote\.startsWith\('重新读取没成功'\) \? '重试' : '重新读取'\}[^\n]*data-pick-note/);
  assert.match(src, /op === 'targets-retry'\) \{ void loadTargets\(false, \{ force: b\.dataset\.force === '1' \}\)/);
  assert.match(src, /if \(force\) targetsNote = `已重新读取（/);
  assert.match(src, /if \(force\) targetsNote = `重新读取没成功：/);
  // 只选群的地方不写「群和人」；标题与输入框提示写明可搜群号
  assert.match(src, /本机已同步过的\$\{withPeople \? '群和人' : '群'\}/);
  assert.match(src, /'已同步的群' : '已同步的群和人'/);
  assert.match(src, /'搜索群名或群号' : '搜索群名、群号或人名'/);
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'avatar-handlers.js'), 'utf8');
  assert.match(ipc, /targets: \(s, r\) => s\.targets\(\{ refresh: true, force: r\?\.force === true \}\)/);
  // 「最近的 N 个群都在内」只数最近会话里的群
  assert.match(src, /inG = groups\.filter\(x => !x\.synced && /);
  // 群蒸馏页只在成员版里（公开版裁掉），公开树里没有这个文件就不查这一句
  const gdPath = path.join(__dirname, '..', 'renderer', 'group-distill.js');
  if (fs.existsSync(gdPath)) assert.match(fs.readFileSync(gdPath, 'utf8'), /该群可能还没同步到本机：群里有新消息后点「刷新群列表」/);
});

const recentList = ids => ({ error: { error_code: 'IM.0000', error_msg: 'success' }, respData: { conversation_info: ids.map(([id, name]) => ({ recent_conversation_type: 'CHAT_TYPE_GROUP_MSG', group_id: id, group_name: name })) } });

test('点「重新读取」（force）时，已有当天快照也现查一次 WeLink，新查到的群合并进名单', async t => {
  let calls = 0;
  const snap = { at: 1, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '用户群', group: true }, { id: 'u1', name: '张三' }], messages: {} };
  const s = service(t, base({ snapshot: () => snap, archive: archive({}), welink: async () => { calls++; return { code: 0, stdout: JSON.stringify(recentList([['g5', '刚建的群']])), stderr: '' }; } }));
  const plain = await s.targets({ refresh: true });
  assert.equal(calls, 0, '普通加载有当天快照时不调 WeLink');
  assert.deepEqual(plain.groups.map(g => g.id), ['g1']);
  const r = await s.targets({ refresh: true, force: true });
  assert.equal(calls, 1);
  assert.deepEqual(r.groups.map(g => g.id), ['g5', 'g1']);
  assert.deepEqual(r.people.map(p => p.id), ['u1'], '快照里的私聊保留');
  await s.targets({ refresh: true, force: true });
  assert.equal(calls, 1, '5 秒内重复点只查一次');
});

test('补入的已同步群按最近消息时间排，最近聊过的在前', t => {
  const convs = { a: { name: '老群', group: true, newestAt: 100 }, b: { name: '近群', group: true, newestAt: 900 }, c: { name: '只见过', group: true, lastSeen: 500 } };
  const s = service(t, base({ snapshot: () => ({ at: 1, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '用户群', group: true }], messages: {} }), archive: archive(convs) }));
  assert.deepEqual(s.targets().groups.map(g => g.id), ['g1', 'b', 'c', 'a']);
});

// 复审 P1：已有当天快照时点「重新读取」，WeLink 现查失败或已掉登录，要如实带回 refreshError，不能被当成成功。
test('点「重新读取」时 WeLink 现查出错：照常返回已有名单，并带回 refreshError', async t => {
  const snap = { at: 1, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '用户群', group: true }], messages: {} };
  const s = service(t, base({ snapshot: () => snap, archive: archive({}), welink: async () => { throw new Error('接口超时'); } }));
  const r = await s.targets({ refresh: true, force: true });
  assert.deepEqual(r.groups.map(g => g.id), ['g1']);
  assert.match(r.refreshError || '', /^读 WeLink 消息出错：/);
  const again = await s.targets({ refresh: true, force: true });
  assert.ok(again.refreshError, '5 秒节流内再点仍报上一次的失败');
  const plain = await s.targets({ refresh: true });
  assert.equal(plain.refreshError, undefined, '普通加载不带 refreshError');
});

test('点「重新读取」时 WeLink 已掉登录：不调 WeLink，带回登录原因', async t => {
  let calls = 0;
  const snap = { at: 1, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '用户群', group: true }], messages: {} };
  const offline = { status: () => ({ state: 'offline', login: { ok: false }, error: 'WeLink 登录已过期' }) };
  const s = service(t, base({ snapshot: () => snap, archive: archive({}), auth: offline, welink: async () => { calls++; return { code: 0, stdout: '{}', stderr: '' }; } }));
  const r = await s.targets({ refresh: true, force: true });
  assert.equal(calls, 0);
  assert.deepEqual(r.groups.map(g => g.id), ['g1']);
  assert.match(r.refreshError || '', /WeLink 登录已过期（到左侧「助理」页重新登录）/);
});

test('界面：refreshError 时写「重新读取没成功」，不写「已重新读取」', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'avatar-page.js'), 'utf8');
  assert.match(src, /if \(force && next\?\.refreshError\) targetsNote = `重新读取没成功：\$\{next\.refreshError\}/);
  assert.match(src, /else if \(force\) targetsNote = `已重新读取（/);
});
