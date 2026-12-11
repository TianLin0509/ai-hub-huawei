'use strict';
// Issue #1094：DSH 会话建好后也能在输入框「权限」里换档（2026-12-11）。
// 换档 = 休眠 → 按原会话恢复到带新档启动的宿主（几秒，聊天记录接着用），和 kimi / pi 终端会话同一套。
const test = require('node:test');
const assert = require('node:assert/strict');
const sw = require('../core/session-permission-switch');
const modes = require('../core/permission-modes');

const dshCard = { id: 'k1', kind: 'deepseek-acp', runtimeBackend: 'acp', cardRunMode: 'card', permissionMode: 'default', acpSid: 'dsh-1',
  acpCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } }, nativeRuntime: { connection: 'connected', state: 'idle' } };
const dshStructured = { ...dshCard, id: 'k2', cardRunMode: undefined, channelPrimary: 'structured', dshScope: 'a'.repeat(24) };
const dshFullCard = { ...dshCard, id: 'k3', permissionMode: 'bypassPermissions' };

test('#1094 DSH 卡片（旧试点 / 结构化 / 完全放行启动的）都能换档：按新档重启这个会话', () => {
  for (const s of [dshCard, dshStructured, dshFullCard]) {
    assert.equal(sw.routeFor(s).route, 'restart', s.id);
    const menu = sw.menuFor(s);
    assert.equal(menu.enabled, true, s.id);
    assert.match(menu.note, /重启.*聊天记录接着用/, s.id);
  }
  // DSH 只有三档：只读、自动判断照旧灰掉并写原因。
  const menu = sw.menuFor(dshCard);
  assert.deepEqual(menu.options.filter(o => o.supported).map(o => o.id).sort(), ['acceptEdits', 'bypassPermissions', 'default']);
  assert.equal(sw.checkRequest(dshCard, 'plan').ok, false);
  assert.deepEqual(sw.checkRequest(dshFullCard, 'default'), { ok: true, mode: 'default', route: 'restart' });
});

test('#1094 DSH 卡片还在启动（连接中）：先说清「连上后再切」，不去重启一个半起的宿主', () => {
  const r = sw.routeFor({ ...dshCard, nativeRuntime: { connection: 'connecting' } });
  assert.equal(r.route, 'unsupported');
  assert.match(r.reason, /启动/);
});

test('#1094 其他卡片不受影响：原生 Codex 仍灰掉、Hermes 卡片仍请新建', () => {
  assert.equal(sw.routeFor({ kind: 'codex', runtimeBackend: 'codex-app-server' }).route, 'unsupported');
  const hermes = sw.routeFor({ kind: 'hermes', runtimeBackend: 'acp' });
  assert.equal(hermes.route, 'unsupported');
  assert.match(hermes.reason, /新建/);
});

test('#1094 启动中心的说明改口：DSH 已开的会话可在输入框「权限」里换档（按新档重启几秒）', () => {
  const note = modes.liveSwitchNote('deepseek-acp');
  assert.match(note, /卡片方式的会话可以在输入框/);
  assert.match(note, /聊天记录接着用/);
  assert.doesNotMatch(note, /要新建会话才能换档/);
  // 复审 r2 P2-1：DSH 终端（dsh-tui）没装同步插件，说明里不宣称终端也能在输入框换档。
  assert.doesNotMatch(note, /卡片和终端都行/);
});

function harness(sessions, extra = {}) {
  const handlers = new Map();
  const manager = new Proxy({
    getSession: id => sessions.get(id) || null,
    getNativeClaude: () => null,
    getNativeSession: id => extra.native?.[id] || null,
    updateSessionMeta: (id, patch) => { const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false,
    isAgentTurnActive: () => false,
    suspendSession: (id, opts) => { extra.suspended?.push(id); extra.suspendOpts?.push(opts); sessions.delete(id); return { ok: true }; },
    on() {}, emit() {},
  }, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
    sessionManager: manager, sendToRenderer: () => {}, resumeSession: extra.resumeSession,
    permissionRestartReady: extra.ready || (async () => true), permissionRestartReadyMs: 50,
  });
  return { invoke: req => handlers.get('session:set-permission-mode')(null, req) };
}

test('#1094 IPC：DSH 卡片换档 = 休眠后按原会话恢复，恢复参数带新档，成功后报当场生效', async () => {
  for (const base of [dshCard, dshFullCard]) {
    const sessions = new Map([[base.id, { ...base }]]);
    const resumed = [];
    const suspended = [];
    const target = base.permissionMode === 'bypassPermissions' ? 'default' : 'bypassPermissions';
    const resumeSession = async meta => {
      resumed.push(meta);
      const fresh = { ...base, permissionMode: meta.launchOverrides.permissionMode };
      sessions.set(base.id, fresh);
      return fresh;
    };
    const h = harness(sessions, { resumeSession, suspended });
    const r = await h.invoke({ sessionId: base.id, mode: target });
    assert.equal(r.ok, true, base.id + ' ' + JSON.stringify(r));
    assert.equal(r.mode, target);
    assert.equal(r.route, 'restart');
    assert.deepEqual(suspended, [base.id], '先休眠旧会话');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].launchOverrides.permissionMode, target, '按新档恢复');
    assert.equal(resumed[0].acpSid, 'dsh-1', '接回原 DSH 会话（聊天记录接着用）');
  }
});

test('#1094 结构化 DSH 宿主按权限档分池：换档后恢复不会落回还没空闲退出的旧档宿主；完全放行池名、标签与以前一致', () => {
  const adapter = require('../core/channel/adapters/dsh');
  const os = require('os');
  const picks = [];
  const acquire = (scope, opts) => {
    picks.push([scope, opts.tagFor(0)]);
    return { tag: opts.tagFor(0), setLaunch() {}, release() {}, retain() {} };
  };
  const scope = 'c'.repeat(24);
  const make = permissionMode => adapter.createStructuredDshDriver({ scope, dataDir: os.tmpdir(), acquire, permissionMode,
    buildOptions: () => ({ id: 'h', kind: 'deepseek-acp', cwd: os.tmpdir(), launch: { command: 'x', env: {} }, home: os.tmpdir() }) });
  for (const mode of [undefined, 'bypassPermissions', 'default', 'acceptEdits']) make(mode);
  const [none, full, ask, edit] = picks;
  assert.deepEqual(none, ['structured:' + scope, `dshcard-${scope}-s0`], '老会话（没记档）池名与以前一致');
  assert.deepEqual(full, none, '完全放行与以前一致');
  assert.notEqual(ask[0], full[0], '编辑前确认用另一个宿主');
  assert.notEqual(edit[0], ask[0], '自动编辑再用另一个宿主');
  assert.equal(new Set(picks.slice(1).map(p => p[1])).size, 3, '不同档的宿主标签（反代 Key、实况旁路文件名）也分开');
});

test('#1094 IPC：DSH 卡片的连接对象还在时也不走原地 reconnect（那会留在旧档宿主上、报「新进程没带上所选的档」），旧卡片试点与结构化通道都冷重启', async () => {
  for (const managed of [false, true]) {
    const base = { ...dshCard, id: managed ? 'm1' : 'm0' };
    const sessions = new Map([[base.id, { ...base }]]);
    const reconnects = [];
    const native = { isCliProvider: false, reconnect: async () => { reconnects.push(base.id); return {}; }, options: {} };
    const resumed = [];
    const resumeSession = async meta => {
      resumed.push(meta.launchOverrides?.permissionMode);
      const fresh = { ...base, permissionMode: meta.launchOverrides.permissionMode };
      sessions.set(base.id, fresh);
      return fresh;
    };
    const handlers = new Map();
    const manager = new Proxy({
      getSession: id => sessions.get(id) || null,
      getNativeClaude: () => null,
      getNativeSession: id => (sessions.has(id) ? native : null),
      updateSessionMeta: (id, patch) => { const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
      isChannelManaged: () => managed,
      beginChannelRestart: () => ({ ok: true, token: 't' }),
      endChannelRestart: () => {},
      isAgentTurnActive: () => false,
      suspendSession: id => { sessions.delete(id); return { ok: true }; },
      on() {}, emit() {},
    }, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
    require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
      sessionManager: manager, sendToRenderer: () => {}, resumeSession,
      permissionRestartReady: async () => true, permissionRestartReadyMs: 50,
    });
    const r = await handlers.get('session:set-permission-mode')(null, { sessionId: base.id, mode: 'bypassPermissions' });
    assert.equal(r.ok, true, `managed=${managed} ` + JSON.stringify(r));
    assert.deepEqual(reconnects, [], '不走原地 reconnect');
    assert.deepEqual(resumed, ['bypassPermissions']);
  }
});

async function loadPlugin() {
  const path = require('path');
  return import(require('node:url').pathToFileURL(path.join(__dirname, '..', 'core', 'dsh-permission-sync.mjs')).href);
}
// 假的 DSH 插件上下文：services 里给什么就有什么（ctx.get 按名取，取不到 = DSH 改名或没装）。
function fakeCtx(services, agents = []) {
  const handlers = {}, warnings = [];
  const ctx = {
    get: key => (key === 'logger' ? { warn: text => warnings.push(text) } : services[key] ?? undefined),
    agents: { list: () => agents },
    on: (event, fn) => { handlers[event] = fn; },
  };
  return { ctx, handlers, warnings };
}
function withPreset(preset, fn) {
  const saved = process.env.AI_HUB_DSH_HOST_PRESET;
  if (preset === undefined) delete process.env.AI_HUB_DSH_HOST_PRESET; else process.env.AI_HUB_DSH_HOST_PRESET = preset;
  try { return fn(); } finally { if (saved === undefined) delete process.env.AI_HUB_DSH_HOST_PRESET; else process.env.AI_HUB_DSH_HOST_PRESET = saved; }
}
const goodServices = (applied = [], policies = []) => ({
  permissionPresets: { current: s => s.preset, apply: (s, name, setApproval) => { applied.push([s.id, name]); s.preset = name; setApproval(name === 'danger-full-access' ? 'never' : 'ask'); } },
  approval: { setPolicy: (agent, policy) => policies.push([agent.session.id, policy]) },
});

test('#1094 同步插件：只硬依赖 agents（DSH 改名不会让插件整个失效）；恢复到新档宿主时切到宿主的档，已是这一档的、子智能体不动', async () => {
  const plugin = await loadPlugin();
  assert.deepEqual(plugin.inject, ['agents']);
  const applied = [], policies = [];
  const old = { session: { id: 'a', preset: 'read-only' } };
  const same = { session: { id: 'b', preset: 'danger-full-access' } };
  const sub = { session: { id: 'c', preset: 'read-only', header: { origin: 'subagent' } } };
  const f = fakeCtx(goodServices(applied, policies), [old, same, sub]);
  withPreset('danger-full-access', () => plugin.apply(f.ctx));
  assert.deepEqual(applied, [['a', 'danger-full-access']], '只改档位不同的主会话');
  assert.deepEqual(policies, [['a', 'never']]);
  const later = { session: { id: 'd', preset: 'danger-full-access' } };
  const t = fakeCtx(goodServices(applied, policies));
  withPreset('read-only', () => plugin.apply(t.ctx));
  t.handlers['agent/created']({ agent: later, source: 'resume' });
  assert.deepEqual(applied.at(-1), ['d', 'read-only'], '收紧：恢复的会话切到宿主的只读档');
  // 没设或不认的档：什么都不做
  assert.equal(withPreset(undefined, () => { const x = fakeCtx(goodServices()); plugin.apply(x.ctx); return x.handlers['agent/created']; }), undefined);
});

test('#1094 复审 r2 P1-1：保守档宿主上恢复会话时 DSH 权限服务缺失 / 切换抛错 / 切完核对不符 —— 拒绝这次恢复（fail-closed），不按旧的完全放行跑', async () => {
  const plugin = await loadPlugin();
  const resumeFull = () => ({ agent: { id: 'r1', session: { id: 'r1', preset: 'danger-full-access' } }, source: 'resume' });
  const cases = {
    '服务缺失（DSH 改名）': {},
    '只剩预设服务、审批服务缺失': { permissionPresets: goodServices().permissionPresets },
    'apply 抛错': { ...goodServices(), permissionPresets: { current: s => s.preset, apply: () => { throw new Error('boom'); } } },
    '切完核对不符': { ...goodServices(), permissionPresets: { current: () => 'danger-full-access', apply: () => {} } },
  };
  for (const [label, services] of Object.entries(cases)) {
    for (const preset of ['read-only', 'workspace-write']) {
      const f = fakeCtx(services);
      withPreset(preset, () => plugin.apply(f.ctx));
      assert.throws(() => f.handlers['agent/created'](resumeFull()), /hub-dsh-permission-sync/, `${label} · ${preset}：必须拒绝恢复`);
    }
  }
  // 新会话（DSH 已按宿主的 DSH_PERMISSION_MODE 钉档）与完全放行宿主：只记警告，不拦。
  const f1 = fakeCtx({});
  withPreset('read-only', () => plugin.apply(f1.ctx));
  assert.doesNotThrow(() => f1.handlers['agent/created']({ agent: { id: 'n', session: { id: 'n', preset: 'read-only' } }, source: 'startup' }));
  assert.equal(f1.warnings.length, 1, '新会话降级也要留警告');
  const f2 = fakeCtx({});
  withPreset('danger-full-access', () => plugin.apply(f2.ctx));
  assert.doesNotThrow(() => f2.handlers['agent/created'](resumeFull()));
  assert.equal(f2.warnings.length, 1);
  // 插件加载时已在的会话拦不住：只警告，不让宿主加载插件时崩掉。
  const f3 = fakeCtx({}, [resumeFull().agent]);
  assert.doesNotThrow(() => withPreset('read-only', () => plugin.apply(f3.ctx)));
  assert.equal(f3.warnings.length, 1);
});

test('#1094 复审 r2 P1-2：DSH 卡片按新档没接回（插件拒恢复 / 起不来）—— 按原档重启接回、记录退回原档、给「重试」，文案不让人去看终端', async () => {
  const base = { ...dshCard, id: 'f1', permissionMode: 'bypassPermissions' };
  const sessions = new Map([[base.id, { ...base }]]);
  const resumed = [];
  const resumeSession = async meta => {
    const mode = meta.launchOverrides.permissionMode;
    resumed.push(mode);
    const fresh = { ...base, permissionMode: mode,
      nativeRuntime: mode === 'default' ? { connection: 'failed', state: 'failed', reason: 'hub-dsh-permission-sync: refusing to resume' } : { connection: 'connected', state: 'idle' } };
    sessions.set(base.id, fresh);
    return fresh;
  };
  const h = harness(sessions, { resumeSession, suspended: [], ready: async () => false });
  const r = await h.invoke({ sessionId: base.id, mode: 'default' });
  assert.equal(r.ok, false);
  assert.deepEqual(resumed, ['default', 'bypassPermissions'], '先按新档，失败后按原档接回');
  assert.equal(r.mode, 'bypassPermissions', '芯片显示原档');
  assert.deepEqual(r.retry, { mode: 'default', previous: 'bypassPermissions' }, 'C3 的重试 / 保持原档');
  assert.equal(sessions.get(base.id).permissionMode, 'bypassPermissions', '记录退回原档');
  assert.match(r.message, /没切到「编辑前确认」/);
  assert.match(r.message, /refusing to resume/, '带上真实原因');
  assert.match(r.message, /已按「完全放行」重新接回/);
  assert.doesNotMatch(r.message, /后台|终端/);
});

test('#1094 卡片宿主启动参数带上插件与宿主档位；终端（dsh-tui）不带', () => {
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../core/acp-profiles.js'), 'utf8');
  const card = src.slice(src.indexOf('} else if (opts.dshCardAcp) {'), src.indexOf('} else if (entry.bridgePath) {'));
  assert.match(card, /AI_HUB_DSH_HOST_PRESET: dshPerm\.sandbox/);
  assert.match(card, /dsh-permission-sync\.mjs/);
  const pkg = JSON.parse(fs.readFileSync(require.resolve('../package.json'), 'utf8'));
  assert.ok(pkg.build.asarUnpack.includes('core/dsh-permission-sync.mjs'), '打包后插件要在 asar 外，DSH 进程才读得到');
});

// 最小假 DOM：只够挂权限选择框。
function chipDoc() {
  class El {
    constructor(tag, doc) { this.tagName = tag; this.ownerDocument = doc; this.children = []; this.dataset = {}; this.attrs = {}; this.hidden = false; this.className = ''; this.textContent = ''; this.innerHTML = ''; this.listeners = {}; this.parentNode = null; }
    append(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } }
    insertBefore(node, ref) { const i = this.children.indexOf(ref); node.parentNode = this; this.children.splice(i < 0 ? this.children.length : i, 0, node); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener() {}
    setAttribute(k, v) { this.attrs[k] = v; }
    contains() { return false; }
    focus() {}
  }
  const doc = { createElement: tag => new El(tag, doc), addEventListener() {}, removeEventListener() {} };
  return doc;
}
function mountChip(session, invokeSwitch, notes = []) {
  const doc = chipDoc();
  const composer = doc.createElement('div'), tuning = doc.createElement('div');
  const chip = require('../renderer/composer-permission.js').mountPermissionChip({ composer, tuningControls: tuning, getSession: () => session, sessionId: session.id,
    ipcRenderer: null, storage: { getItem: () => '1', setItem() {} }, notify: (text, tone) => notes.push({ text, tone }), setTimer: () => 0, clearTimer() {}, invokeSwitch });
  const menu = composer.children.find(c => String(c.className).includes('composer-permission-popover'));
  return { chip, menu };
}

test('#1094 复审 r2：收紧没切成的「重试 / 保持原档」卡，在按新档重启后重建的输入栏上照样展开（不随旧选择框一起丢掉）', async () => {
  const session = { ...dshCard, id: 'chip-1094', permissionMode: 'bypassPermissions' };
  let release;
  const notes = [];
  const first = mountChip(session, () => new Promise(r => { release = r; }), notes);
  const pending = first.chip.apply('default');
  // 重启期间输入栏重建：旧选择框拆掉，新的挂上
  first.chip.dispose();
  const second = mountChip(session, async () => ({ ok: true }));
  await new Promise(r => setImmediate(r));
  release({ ok: false, error: 'not-ready', mode: 'bypassPermissions', route: 'restart', retry: { mode: 'default', previous: 'bypassPermissions' },
    message: '没切到「编辑前确认」：DSH 没能按「编辑前确认」接回这个会话。会话已按「完全放行」重新接回，聊天记录还在；可以点「重试」再切一次' });
  await pending;
  assert.equal(second.menu.hidden, false, '新选择框展开失败卡');
  assert.match(second.menu.innerHTML, /没切到「编辑前确认」/);
  assert.match(second.menu.innerHTML, /data-retry/);
  assert.match(second.menu.innerHTML, /保持原档（完全放行）/);
  assert.equal(notes.at(-1).tone, 'error', '同时有一条错误提示');
  second.chip.dispose();
  // 还没挂上新选择框时：挂上那一刻展开
  let release2;
  const a = mountChip({ ...session, id: 'chip-1094b' }, () => new Promise(r => { release2 = r; }));
  const p2 = a.chip.apply('default');
  a.chip.dispose();
  await new Promise(r => setImmediate(r));
  release2({ ok: false, error: 'not-ready', retry: { mode: 'default', previous: 'bypassPermissions' }, message: '没切到「编辑前确认」' });
  await p2;
  const b = mountChip({ ...session, id: 'chip-1094b' }, async () => ({ ok: true }));
  assert.equal(b.menu.hidden, false);
  assert.match(b.menu.innerHTML, /data-retry/);
  b.chip.dispose();
});

test('#1094 复审 r2：按新档恢复失败后能力表被清空（acpCapabilities 为空），退回原档仍按 DSH 自己的恢复接回原会话', async () => {
  const base = { ...dshCard, id: 'caps-0', permissionMode: 'bypassPermissions' };
  const sessions = new Map([[base.id, { ...base }]]);
  const resumed = [];
  const resumeSession = async meta => {
    const mode = meta.launchOverrides.permissionMode;
    resumed.push(mode);
    // 按新档那次恢复失败：连接能力表清空（真机实测）
    const fresh = { ...base, permissionMode: mode, acpCapabilities: mode === 'default' ? {} : base.acpCapabilities,
      nativeRuntime: mode === 'default' ? { connection: 'disconnected', state: 'failed', reason: 'refusing to resume' } : { connection: 'connected', state: 'idle' } };
    sessions.set(base.id, fresh);
    return fresh;
  };
  const suspendOpts = [];
  const h = harness(sessions, { resumeSession, suspended: [], suspendOpts, ready: async () => false });
  const r = await h.invoke({ sessionId: base.id, mode: 'default' });
  assert.deepEqual(resumed, ['default', 'bypassPermissions']);
  assert.match(r.message, /已按「完全放行」重新接回/, r.message);
  // 没接回的会话连接已断：休眠时告诉会话管理器这是换权限档，断开的卡片也允许休眠（真机实测原来报「会话仍在执行、等待操作或状态待核对」）。
  assert.ok(suspendOpts.every(o => o?.permissionSwitch === true), JSON.stringify(suspendOpts));
  const src = require('fs').readFileSync(require.resolve('../core/session-manager.js'), 'utf8');
  assert.match(src, /options\.permissionSwitch === true && !!runtime && !\['connected', 'connecting'\]\.includes\(runtime\.connection\)/);
});
