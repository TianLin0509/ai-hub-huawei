'use strict';
// 数字分身「试答」走正式起草同一条运行时分支（2026-12-06 黄区实机诊断：试答固定开 CodeAgent 会话，测不出正式起草的效果和速度）：
// 无资料 → 纯接口、不开会话；有资料 → 只读两工具；可降级失败 → 开分身会话并在路线里写原因；登录失效 / 手动指定方式失败 → 报错不开会话。
// 结果里 route 如实写这次走的路线（界面在试答结果下方小字显示）。运行时用假实现，不打网络。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');
const F = require('../core/avatar/fleet-rules');
const NOW = Date.UTC(2026, 11, 6), GROUP = { id: 'group-test', name: '合成群', group: true };

function setup(t, { rt, patch = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-try-iface-'));
  const world = { owner: 'owner-test', sessions: new Map(), creates: [], sends: [], finals: new Map() };
  const assistant = { settings: () => ({ myName: '合成用户' }),
    snapshot: () => ({ at: NOW, login: { ok: true, uid: world.owner }, conversations: [GROUP], messages: {} }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: world.owner } }) },
    archive: { owner: () => world.owner, loadIndex: () => ({ names: {} }), read: () => [] },
    welink: async () => { throw new Error('试答不能调用 WeLink'); } };
  const f = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, pollMs: 1, now: () => NOW, featureRuntime: rt,
    listBackends: () => ({ rows: [{ id: 'personal', usable: true, label: '个人账号', models: ['actual-model'], defaultModel: 'actual-model' }] }),
    createSession: async (kind, opts) => { world.creates.push({ kind, opts }); world.sessions.set(opts.id, { ...opts, kind, status: 'idle', fixedModel: 'actual-model' }); return { id: opts.id }; },
    getSession: id => world.sessions.get(id), closeSession: async id => { world.sessions.delete(id); },
    sendPrompt: async (id, prompt) => {
      const meta = world.sessions.get(id), file = /再处理 (task-[\w-]+\.json)/.exec(prompt)[1];
      const material = JSON.parse(fs.readFileSync(path.join(meta.cwd, file), 'utf8')), marker = /\[分身回执:[^\]]+\]/.exec(prompt)[0];
      world.sends.push({ id });
      world.finals.set(id, { text: JSON.stringify([{ id: material.items[0].id, action: 'draft', reply: '会话答的', confidence: 80, basis: '说明' }]) + '\n' + marker });
      return { ok: true };
    },
    lastFinal: id => world.finals.get(id) });
  f.owner();
  const av = F.newAvatar({ id: 'avatar-test', tpl: 'blank', now: NOW }, { kind: 'all', atOnly: false, ...patch });
  f.saveFleet(world.owner, { avatars: [av], paused: false });
  t.after(() => { f.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { f, world, av };
}
function runtime({ reply, mode = 'interface', manual = false, source = 'company' } = {}) {
  const seen = { iface: [], loop: [] };
  const answer = o => { const id = JSON.parse(o.messages[0].content.slice(o.messages[0].content.indexOf('{'))).items[0].id;
    return typeof reply === 'function' ? reply(id) : reply || { ok: true, model: 'GLM-5.2-WX', text: JSON.stringify([{ id, action: 'draft', reply: '接口答的', confidence: 82, basis: '说明' }]) }; };
  return { seen, resolveRuntime: (feature, o = {}) => ({ feature, mode: o.prefer === 'toolloop' && !manual ? 'toolloop' : mode, source, model: 'GLM-5.2-WX', chain: ['card', 'pty'], manual }),
    runInterface: async o => { seen.iface.push(o); return answer(o); }, runToolLoop: async o => { seen.loop.push(o); seen.listed = await o.tools[0].run({}); return answer(o); }, noteDowngrade() {}, noteFallback() {} };
}

test('无资料：试答走纯接口，不开分身会话；路线写「接口（公司模型 · 模型名，未启动 CodeAgent）」', async t => {
  const rt = runtime(), { f, world, av } = setup(t, { rt });
  const r = await f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r.ok, true, r.error); assert.equal(r.result.answer, '接口答的');
  assert.equal(world.creates.length, 0, '不开 CodeAgent 会话'); assert.equal(rt.seen.iface.length, 1);
  assert.match(r.result.route, /^接口（公司模型 · GLM-5\.2-WX，未启动 CodeAgent）$/);
  assert.match(rt.seen.iface[0].system, /试答，不发送/, '用试答目录的规则');
  assert.match(rt.seen.iface[0].messages[0].content, /"tryout": true/);});

test('有资料：只读两工具的工具循环，只能读试答目录的 memory/examples；路线写「接口 + 只读资料工具」', async t => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-try-src-')); t.after(() => fs.rmSync(src, { recursive: true, force: true }));
  fs.writeFileSync(path.join(src, '手册.md'), '导出：文件菜单', 'utf8');
  const rt = runtime({ source: 'gateway' }), { f, world, av } = setup(t, { rt, patch: { sources: [{ path: src, type: 'dir', name: '手册' }] } });
  const r = await f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r.ok, true, r.error); assert.equal(world.creates.length, 0);
  const loop = rt.seen.loop[0];
  assert.deepEqual(loop.tools.map(x => x.name), ['list_sources', 'open_source']); assert.equal(loop.readOnly, true);
  const listed = rt.seen.listed;
  assert.ok(listed.sources.some(s => s.path.includes('tryout-')), 'memory/examples 指向隔离的试答目录');
  assert.match(r.result.route, /^接口 \+ 只读资料工具（部门 API key · GLM-5\.2-WX，未启动 CodeAgent）$/);
});

test('接口可降级失败：改开分身会话作答，路线写会话与原因', async t => {
  const rt = runtime({ reply: { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } } });
  const { f, world, av } = setup(t, { rt });
  const r = await f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r.ok, true, r.error); assert.equal(r.result.answer, '会话答的'); assert.equal(world.creates.length, 1);
  assert.match(r.result.route, /^分身会话（CodeAgent），已改用分身会话，原因：本机模型代理暂时连不上$/);
});

test('登录失效、手动指定接口失败：报错，不开会话', async t => {
  const auth = runtime({ reply: { ok: false, failure: { kind: 'auth', fallback: false, message: 'CodeAgent 登录已失效，请重新登录 CodeAgent 后再试' } } });
  const a = setup(t, { rt: auth });
  const r1 = await a.f.runTryout(a.av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r1.ok, false); assert.equal(a.world.creates.length, 0);
  const manual = runtime({ manual: true, reply: { ok: false, failure: { kind: 'timeout', fallback: true, message: '模型响应超时' } } });
  const b = setup(t, { rt: manual });
  const r2 = await b.f.runTryout(b.av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r2.ok, false); assert.match(r2.error + JSON.stringify(r2.failure), /指定了「接口」/); assert.equal(b.world.creates.length, 0);
});

test('没注入运行时（旧包）：照旧开分身会话，路线写分身会话', async t => {
  const { f, world, av } = setup(t, { rt: null });
  const r = await f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r.ok, true, r.error); assert.equal(world.creates.length, 1); assert.match(r.result.route, /^分身会话（CodeAgent）$/);
});

test('界面：试答结果下方小字显示路线', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'avatar-page.js'), 'utf8');
  assert.match(src, /路线：\$\{esc\(shown\.route\)\}/);
});
