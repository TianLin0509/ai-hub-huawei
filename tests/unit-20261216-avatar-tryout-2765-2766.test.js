'use strict';
// #2765：CodeAgent 个人号读到空模型清单（没有模型权限）时，分身预检判它不可用并给人话原因，试答不开会话空等 5 分钟。
// #2766：试答进行中能点「停止试答」，真的取消在途试答（关会话、清在途），其他试答按钮随即解锁。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');
const F = require('../core/avatar/fleet-rules');
const probe = require('../core/codeagent-model-probe'), pool = require('../core/codeagent-pool');
const { listAvatarBackends } = require('../main/ipc/avatar-handlers');
const NOW = Date.now();

function personalFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-2765-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data'), personal = path.join(root, 'personal');
  fs.mkdirSync(personal); fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(personal, '.credentials.json'), JSON.stringify({ idaasOAuth: { accountId: 'me', xAuthToken: 'fixture-secret', expiresAt: NOW + 3600000 } }));
  const env = { AI_HUB_CODEAGENT_CONFIG_DIR: personal };
  return { dataDir, env, list: () => listAvatarBackends({ dataDir, sessionManager: {}, env }) };
}

function fleet(t, { listBackends, never = false, featureRuntime, closeFails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-2766-'));
  const world = { owner: 'owner-test', sessions: new Map(), creates: [], closed: [], finals: new Map() };
  const assistant = { settings: () => ({ myName: '合成用户' }),
    snapshot: () => ({ at: NOW, login: { ok: true, uid: world.owner }, conversations: [], messages: {} }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: world.owner } }) },
    archive: { owner: () => world.owner, loadIndex: () => ({ names: {} }), read: () => [] } };
  const f = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, pollMs: 10, now: () => Date.now(),
    listBackends: listBackends || (() => ({ rows: [{ id: 'personal', usable: true, label: '个人账号', models: ['m'], defaultModel: 'm' }] })),
    createSession: async (kind, opts) => { world.creates.push(opts.id); world.sessions.set(opts.id, { ...opts, kind, status: 'idle' }); return { id: opts.id }; },
    getSession: id => world.sessions.get(id), closeSession: async id => { world.closed.push(id); if (!closeFails) world.sessions.delete(id); },
    ...(featureRuntime ? { featureRuntime } : {}),
    sendPrompt: async () => ({ ok: true }), // 模型一直不回（never）：lastFinal 永远没有回执标记
    lastFinal: id => (never ? null : world.finals.get(id)) });
  f.owner();
  const av = F.newAvatar({ id: 'avatar-test', tpl: 'blank', now: NOW }, { kind: 'all', atOnly: false });
  f.saveFleet(world.owner, { avatars: [av], paused: false });
  t.after(() => { f.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { f, world, av };
}

test('#2765 个人号模型清单为空：分身后端判不可用并写原因；读到非空清单后恢复可用', { timeout: 10000 }, t => {
  const { dataDir, list } = personalFixture(t);
  probe.writeEmptyCatalog(pool.personalModelsFile(dataDir));
  const empty = list().rows.find(r => r.id === 'personal');
  assert.equal(empty.usable, false);
  assert.match(empty.reason, /读不到任何可用模型/);
  probe.writeProbed(pool.personalModelsFile(dataDir), { models: ['GLM-5.2'], defaultModel: 'GLM-5.2', source: 'serve' });
  assert.equal(list().rows.find(r => r.id === 'personal').usable, true, '有模型的号不误伤');
});

test('#2765 没有模型权限时试答立即失败给人话原因，不开 CodeAgent 会话', { timeout: 5000 }, async t => {
  const { dataDir, list } = personalFixture(t);
  probe.writeEmptyCatalog(pool.personalModelsFile(dataDir));
  // 本机装了 CodeAgent（测试机 PATH 里未必有）：只看模型清单这一条。
  const { f, world, av } = fleet(t, { listBackends: () => ({ ...list(), codeagentAvailable: true }) });
  const started = Date.now(), r = await f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  assert.equal(r.ok, false);
  assert.match(r.error, /读不到任何可用模型/);
  assert.equal(world.creates.length, 0, '不开会话');
  assert.ok(Date.now() - started < 3000);
});

test('#2765 补：功能模型显式选了 CodeAgent、个人号清单为空 → 预检提示带上原因', { timeout: 5000 }, t => {
  const { dataDir, list } = personalFixture(t);
  probe.writeEmptyCatalog(pool.personalModelsFile(dataDir));
  const { f, world } = fleet(t, { featureRuntime: () => null });
  const backends = { ...list(), codeagentAvailable: true, featureChoice: { choice: { kind: 'codeagent' }, selected: { kind: 'codeagent' } } };
  const { agent } = f.preflight(world.owner, backends);
  assert.equal(agent.ok, false);
  assert.match(agent.label, /读不到任何可用模型/);
});

test('#2766 在途试答可取消：run 很快结束、会话关掉、在途位立即让出', { timeout: 5000 }, async t => {
  const { f, world, av } = fleet(t, { never: true });
  const running = f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  for (let i = 0; i < 200 && !world.creates.length; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(world.creates.length, 1);
  const c = await f.cancelTryout(av.id);
  assert.equal(c.ok, true);
  const r = await running;
  assert.equal(r.ok, false); assert.equal(r.failure.code, 'tryout_cancelled');
  assert.ok(world.closed.includes(world.creates[0])); assert.equal(f.tryouts.running.size, 0);
});

test('#2765 复审：个人号有过模型配置报错的避让记录、当前读到的清单非空 → 仍可用，不误报空清单', t => {
  const { dataDir, list } = personalFixture(t), Q = require('../core/codeagent-quota');
  probe.writeEmptyCatalog(pool.personalModelsFile(dataDir), { now: NOW - 86400000 }); // 更早读到过空清单
  probe.writeProbed(pool.personalModelsFile(dataDir), { models: ['GLM-5.2'], defaultModel: 'GLM-5.2', source: 'serve' });
  Q.markModelAvoid(dataDir, 'personal', { model: 'GLM-5.2', have: ['GLM-5.2'], reason: 'model-config' }, NOW - 7 * 3600000);
  const me = list().rows.find(r => r.id === 'personal');
  assert.equal(me.usable, true);
  assert.equal(me.reason, undefined);
});

test('#2766 复审：接口路线等待中停止 → 请求的 signal 被中止，不记全局降级，也不开会话', { timeout: 5000 }, async t => {
  const rt = { calls: [], downgrades: 0, resolveRuntime: () => ({ mode: 'interface', source: 'company', model: 'm' }),
    runInterface: o => { rt.calls.push(o); return new Promise(resolve => o.signal?.addEventListener('abort', () => resolve({ ok: false, failure: { kind: 'timeout', fallback: true, message: '接口超时' } }))); },
    noteDowngrade: () => { rt.downgrades++; }, noteFallback: () => { rt.downgrades++; } };
  const { f, world, av } = fleet(t, { featureRuntime: rt });
  const running = f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  for (let i = 0; i < 200 && !rt.calls.length; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(rt.calls.length, 1);
  assert.equal((await f.cancelTryout(av.id)).ok, true);
  const r = await running;
  assert.equal(rt.calls[0].signal.aborted, true);
  assert.equal(r.failure.code, 'tryout_cancelled');
  assert.equal(rt.downgrades, 0, '不记降级');
  assert.equal(world.creates.length, 0, '不改开会话');
});

test('#2766 复审：后台会话没能关闭时，停止结果如实返回失败原因', { timeout: 5000 }, async t => {
  const { f, world, av } = fleet(t, { never: true, closeFails: true });
  const running = f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
  for (let i = 0; i < 200 && !world.creates.length; i++) await new Promise(r => setTimeout(r, 5));
  const c = await f.cancelTryout(av.id);
  assert.equal(c.ok, false); assert.match(c.error, /后台会话没能关闭/);
  assert.equal((await running).failure.code, 'tryout_cancelled');
});

// ---- 界面：假 DOM 里真实点击（写法同 unit-avatar-b2-tryout-ui.test.js）----
function fakeDom() {
  const el = tag => {
    const node = { tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); }, querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false };
    Object.defineProperty(node, 'innerHTML', { get: () => node.html, set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); } });
    return node;
  };
  const body = el('body');
  return { document: { body, createElement: el, getElementById: () => null, activeElement: null }, window: { innerHeight: 900, addEventListener() {}, removeEventListener() {} }, body };
}
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)); };

async function uiStop(cancelReply) {
  const { createAvatarPage } = require('../renderer/avatar-page');
  const { document, window, body } = fakeDom(), calls = [];
  const av = { id: 'av1', name: '甲', kind: 'pick', action: 'draft', targets: [], owners: {}, only: [], skip: [], state: { code: 'on', text: '运行中' }, pending: 0, stats: { model: 0 }, enabled: true,
    backend: { account: 'auto', model: '', effort: '' }, prefix: 'p', hideModel: false, persona: '', notes: '', authorities: [], sources: [], examples: 2, memoryLines: 0, session: { alive: false, questions: 0 }, log: [] };
  const ipcRenderer = { on() {}, removeListener() {}, invoke: async (name, payload) => {
    calls.push([name, payload]);
    if (name === 'avatar:tryout-samples') return { ok: true, samples: [{ id: 's1', kind: 'group', convName: '群', question: '怎么导出？' }], history: [] };
    if (name === 'avatar:tryout-run') return new Promise(() => {}); // 模型一直不回
    if (name === 'avatar:tryout-cancel') return cancelReply;
    if (name === 'avatar:targets') return { groups: [], people: [], ready: true };
    return { ok: true, available: true, login: { ok: true }, paused: false, avatars: [av], items: [], backends: { rows: [] } };
  } };
  const page = createAvatarPage({ document, window, ipcRenderer, legacyUi: true });
  const section = () => body.children[0], html = () => section().firstChild.innerHTML;
  const click = async dataset => { for (const fn of section().listeners.click) fn({ target: { closest: () => ({ dataset, disabled: false, closest: () => null }) } }); await settle(); };
  page.open(); await settle();
  await click({ av: 'sel', id: 'av1' }); await click({ av: 'tab', k: 'try' }); await click({ av: 'try-run', id: 's1' });
  assert.match(html(), /data-av="try-stop"[^>]*>停止试答</);
  assert.match(html(), /data-av="try-run" data-id="s1" disabled/);
  await click({ av: 'try-stop' });
  assert.deepEqual(calls.filter(c => c[0] === 'avatar:tryout-cancel').map(c => c[1]), [{ avatarId: 'av1' }]);
  assert.doesNotMatch(html(), /data-av="try-stop"/);
  assert.doesNotMatch(html(), /data-av="try-run" data-id="s1" disabled/, '其他试答按钮解锁');
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../core/i18n/locales/en/residual.json'), 'utf8'));
  return { html, calls, page };
}

test('#2766 试答进行中有「停止试答」按钮，点了调取消通道并解锁试答按钮', { timeout: 5000 }, async () => {
  const { html, page } = await uiStop({ ok: true, cancelled: true });
  assert.match(html(), /已停止这次试答。/);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../core/i18n/locales/en/residual.json'), 'utf8'));
  assert.ok(en['停止试答'] && en['已停止这次试答。'] && en['已停止这次试答，但后台会话没能关闭'], '新文案有英文');
  page.destroy();
});

test('#2766 复审：后台会话没关掉时页面如实提示，不说已停止就完事', { timeout: 5000 }, async () => {
  const { html, page } = await uiStop({ ok: false, cancelled: true, error: '已停止这次试答，但后台会话没能关闭' });
  assert.match(html(), /后台会话没能关闭/);
  page.destroy();
});
