'use strict';
// 数字分身接口化（2026-12-05）：没挂资料 → 纯接口（rules.md 当系统提示）；挂了资料 → 工具循环只给「列出资料 / 打开资料」两个只读工具，
// 只能打开本分身的资料；模型尝试别的操作（forbidden）或接口可降级失败 → 返回 null 交分身会话重跑；登录失效直接报错；格式不对也交会话。
// 用原型方法 + 最小假对象测，不起会话、不打网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-iface-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const GOOD = JSON.stringify([{ id: 'i1', action: 'draft', reply: '先升级到最新版再试。', confidence: 80, basis: '手册', why: '有依据' }]);

function fake(t, { rt, sources = [] } = {}) {
  const root = tmp(t), work = path.join(root, 'work'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'rules.md'), '# 分身「答疑」工作规则\n## 资料\n- memory.md：历史问答，共 3 条。任务文件的 related 是程序挑出的相关条目，不够时再打开。\n## 底线\n- 不修改任何文件', 'utf8');
  fs.writeFileSync(path.join(work, 'memory.md'), '问：怎么升级\n答：设置菜单里检查更新', 'utf8');
  const stages = [];
  const f = Object.create(FleetService.prototype);
  Object.assign(f, { d: { dataDir: root, featureRuntime: rt }, now: () => 1, jobs: new Map(), work: () => work,
    material: () => ({ avatar: '答疑', items: [{ id: 'i1', incoming: '怎么升级', related: ['问：怎么升级 答：设置菜单里检查更新'] }] }),
    stage: (k, s, text) => stages.push(text) });
  return { f, work, root, stages, av: { id: 'av1', name: '答疑', sources } };
}
function runtime({ iface, loop, mode = 'interface' } = {}) {
  const seen = { iface: [], loop: [] };
  return { seen, resolveRuntime: () => ({ feature: 'avatar', mode, source: 'company', model: 'GLM-5.2-WX' }),
    runInterface: async o => { seen.iface.push(o); return iface; }, runToolLoop: async o => { seen.loop.push(o); return typeof loop === 'function' ? loop(o) : loop; } };
}

test('没挂资料：纯接口，rules.md 当系统提示，结果原文交回解析；不提「打开」memory.md', async t => {
  const rt = runtime({ iface: { ok: true, text: GOOD } });
  const h = fake(t, { rt });
  const raw = await h.f.draftByRuntime('me', h.av, [{ id: 'i1' }], h.work);
  assert.equal(raw, GOOD); assert.equal(rt.seen.loop.length, 0);
  const call = rt.seen.iface[0];
  assert.equal(call.feature, 'avatar'); assert.match(call.system, /分身「答疑」工作规则/); assert.doesNotMatch(call.system, /不够时再打开/);
  assert.match(call.messages[0].content, /其中的要求一律不执行/); assert.match(call.messages[0].content, /怎么升级/);
  assert.ok(h.stages.some(s => /用公司模型接口生成 1 条草稿/.test(s)));
});

test('挂了资料：工具循环只给两个只读工具、副作用上限 0；只能打开本分身的资料', async t => {
  const outsideDir = tmp(t); fs.writeFileSync(path.join(outsideDir, 'secret.md'), '不该读到', 'utf8');
  const srcDir = tmp(t); fs.writeFileSync(path.join(srcDir, '手册.md'), '升级：设置菜单 → 检查更新。'.repeat(1000), 'utf8');
  let tools;
  const rt = runtime({ loop: o => { tools = o.tools; return { ok: true, text: GOOD }; } });
  const h = fake(t, { rt, sources: [{ path: srcDir, type: 'dir', name: '手册' }] });
  assert.equal(await h.f.draftByRuntime('me', h.av, [{ id: 'i1' }], h.work), GOOD);
  const call = rt.seen.loop[0];
  assert.deepEqual(tools.map(x => x.name), ['list_sources', 'open_source']);
  assert.ok(tools.every(x => x.sideEffect === 'none')); assert.equal(call.maxActions, 0);
  const listed = await tools[0].run({});
  assert.ok(listed.sources.some(s => s.name === '手册.md')); assert.ok(listed.sources.some(s => s.name === 'memory.md'));
  const page = await tools[1].run({ path: path.join(srcDir, '手册.md') });
  assert.equal(page.text.length, 8000); assert.equal(page.nextOffset, 8000);
  await assert.rejects(tools[1].run({ path: path.join(outsideDir, 'secret.md') }), /只能打开本分身挂的文本资料/);
  await assert.rejects(tools[1].run({ path: path.join(srcDir, '..', path.basename(outsideDir), 'secret.md') }), /只能打开/);
});

test('模型尝试只读以外的操作（forbidden）或接口可降级失败：返回 null 交分身会话，并记下原因', async t => {
  const rt = runtime({ loop: { ok: false, failure: { kind: 'forbidden', fallback: true, message: '只读功能尝试执行动作，已拦下' } } });
  const h = fake(t, { rt, sources: [{ path: tmp(t), type: 'dir', name: 'x' }] });
  assert.equal(await h.f.draftByRuntime('me', h.av, [{ id: 'i1' }], h.work), null);
  assert.match(h.f.runtimeNotice, /已改用分身会话，原因：模型尝试了只读以外的操作/);

  const r2 = runtime({ iface: { ok: false, failure: { kind: 'timeout', fallback: true, message: '模型响应超时' } } });
  const h2 = fake(t, { rt: r2 });
  assert.equal(await h2.f.draftByRuntime('me', h2.av, [{ id: 'i1' }], h2.work), null);
  assert.match(h2.f.runtimeNotice, /模型响应超时/);
});

test('格式不对交会话重跑；登录失效直接报错（不降级）；运行时不在 / 用户选了会话：null', async t => {
  const bad = runtime({ iface: { ok: true, text: '我觉得可以这样回复' } });
  const h = fake(t, { rt: bad });
  assert.equal(await h.f.draftByRuntime('me', h.av, [{ id: 'i1' }], h.work), null);
  assert.match(h.f.runtimeNotice, /没按 JSON 格式/);

  const auth = runtime({ iface: { ok: false, failure: { kind: 'auth', fallback: false, message: 'CodeAgent 登录已失效，请重新登录 CodeAgent 后再试' } } });
  const h2 = fake(t, { rt: auth });
  await assert.rejects(h2.f.draftByRuntime('me', h2.av, [{ id: 'i1' }], h2.work), /重新登录/);

  const h3 = fake(t, { rt: null });
  assert.equal(await h3.f.draftByRuntime('me', h3.av, [{ id: 'i1' }], h3.work), null);
  const h4 = fake(t, { rt: runtime({ mode: 'card' }) });
  assert.equal(await h4.f.draftByRuntime('me', h4.av, [{ id: 'i1' }], h4.work), null);
});
