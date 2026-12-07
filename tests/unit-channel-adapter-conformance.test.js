'use strict';
// 适配器一致性测试：三家（claude / codeagent / dsh）对同一份合同统一跑。
// 合同：core/channel/registry.js 文件头。
// 真实适配器文件（core/channel/adapters/<家>.js）由 P4 / P6 / P7 接入；没合入的家只跑假适配器并写明跳过原因。
// 假适配器（tests/fixtures/channel-fake-adapters.js）按设计 v2 §4 的声明实现，用来钉住控制器侧对合同的用法。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../core/channel/registry.js');
const { DEFAULT_TIMEOUTS } = require('../core/channel/handoff-controller');
const fake = require('./fixtures/channel-fake-adapters');

const FAMILIES = ['claude', 'codeagent', 'dsh'];
const REQUIRED = ['nativeId', 'structuredPids', 'ptyPids', 'startStructured', 'stopStructured', 'startPty', 'stopPty',
  'prelude', 'ready', 'transcriptCursor', 'transcriptTail', 'unsupportedInStructured'];
const HOT_REQUIRED = ['remoteTurnActive', 'waitRemoteTurnDone', 'interruptRemote'];
const TERMINAL_WRITE_REQUIRED = ['terminalInputReady', 'typeIntoTerminal'];
// 设计 v2 §4 + v2.1 R1 的家族声明（真实适配器也必须满足）。CodeAgent：serve 是唯一串行点（serverSerialized），
// 挂接不切写权、不经 TUI 写入（terminalWritesWhenAttached 不用于 CodeAgent）。
const EXPECT = {
  claude: { hotAttach: false, sharedHost: false, terminalWritesWhenAttached: false, serverSerialized: false },
  codeagent: { hotAttach: true, sharedHost: true, terminalWritesWhenAttached: false, serverSerialized: true },
  dsh: { hotAttach: false, sharedHost: true, terminalWritesWhenAttached: false, serverSerialized: false, minPtyReadyMs: 120000 },
};

function loadAdapter(family) {
  const file = path.join(__dirname, '..', 'core', 'channel', 'adapters', `${registry.ADAPTER_FILE[family]}.js`);
  if (!fs.existsSync(file)) return { missing: file };
  return { adapter: require(file), file };
}

function emptyCtx(family) {
  const kind = fake.FAMILY_KIND[family];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hub-conformance-${family}-`));
  const missing = path.join(dir, 'missing.jsonl');
  return {
    sessionId: `conformance-${family}`, kind, info: { id: `conformance-${family}`, kind, transcriptPath: missing },
    cwd: dir, transcriptPath: missing, dataDir: dir, opts: {}, env: {}, options: { kind, opts: {}, cwd: dir, env: {} },
    structured: null, pty: null, handle: null,
    screenText: () => '', writeKeys() {}, writeRaw() {}, emitStep() {}, log() {}, onIdChange() {},
  };
}

// 合同静态检查：真实适配器与假适配器共用。
function contractSuite(family, label, getAdapter, skip) {
  test(`${label}：导出合同要求的全部方法，kind 与家族声明正确`, { skip }, () => {
    const a = getAdapter();
    assert.equal(a.kind, family, `kind=${a.kind}`);
    for (const name of REQUIRED) assert.equal(typeof a[name], 'function', `缺少 ${name}`);
    const e = EXPECT[family];
    assert.equal(a.hotAttach === true, e.hotAttach, 'hotAttach');
    assert.equal(a.sharedHost === true, e.sharedHost, 'sharedHost');
    assert.equal(a.terminalWritesWhenAttached === true, e.terminalWritesWhenAttached, 'terminalWritesWhenAttached');
    assert.equal(a.serverSerialized === true, e.serverSerialized, 'serverSerialized');
    if (a.serverSerialized) {
      assert.equal(a.hotAttach, true, 'serve 唯一串行点只对热挂接有意义');
      assert.notEqual(a.terminalWritesWhenAttached, true, 'serverSerialized 与「挂接期间写入经 TUI」互斥');
    }
    if (a.hotAttach) for (const name of HOT_REQUIRED) assert.equal(typeof a[name], 'function', `热挂接缺少 ${name}`);
    if (a.terminalWritesWhenAttached) {
      assert.equal(a.hotAttach, true, '终端独占写只对热挂接有意义');
      for (const name of TERMINAL_WRITE_REQUIRED) assert.equal(typeof a[name], 'function', `终端独占写缺少 ${name}`);
    }
  });

  test(`${label}：声明的时限都是正数；没声明的由控制器取缺省（Claude 实测值）`, { skip }, () => {
    const a = getAdapter();
    for (const key of ['ptyReadyTimeoutMs', 'structuredReadyTimeoutMs', 'returnIdleTimeoutMs', 'hotAttachTimeoutMs', 'handoffBudgetMs']) {
      if (a[key] === undefined) continue;
      assert.ok(Number.isFinite(a[key]) && a[key] > 0, `${key}=${a[key]}`);
    }
    if (EXPECT[family].minPtyReadyMs) {
      assert.ok((a.ptyReadyTimeoutMs || DEFAULT_TIMEOUTS.ptyReadyTimeoutMs) >= EXPECT[family].minPtyReadyMs,
        `DSH 冷启 26–34 秒、满载 >60 秒：就绪上限至少 ${EXPECT[family].minPtyReadyMs} ms`);
    }
  });

  test(`${label}：遮挡判断对空屏幕返回 null；/login 判为不支持，普通消息判为支持`, { skip }, () => {
    const a = getAdapter();
    assert.equal(a.prelude('') ?? null, null);
    assert.equal(a.prelude('普通输出，没有任何提示框') ?? null, null);
    assert.equal(a.unsupportedInStructured('/login'), true);
    assert.equal(a.unsupportedInStructured('帮我看一下这个测试为什么失败'), false);
    assert.equal(a.unsupportedInStructured(''), false);
  });

  test(`${label}：空会话下进程号与原生 id 给出合同形状；共享宿主不得出现在独占 PID 里`, { skip }, () => {
    const a = getAdapter();
    const ctx = emptyCtx(family);
    ctx.sharedHostPid = 9001;
    const s = a.structuredPids(ctx), p = a.ptyPids(ctx);
    assert.ok(Array.isArray(s) && Array.isArray(p));
    assert.ok(!s.includes(9001) && !p.includes(9001), '共享宿主 PID 只做归属核对');
    const id = a.nativeId(ctx.info);
    assert.ok(id == null || typeof id === 'string', `nativeId：${id}`);
  });

  test(`${label}：记录不存在时读游标与读尾巴给出合同形状（不报悬空工具）`, { skip }, async () => {
    const a = getAdapter();
    const ctx = emptyCtx(family);
    let cursor;
    try { cursor = await a.transcriptCursor(ctx); } catch { cursor = undefined; }
    assert.ok(cursor == null || typeof cursor === 'object' || typeof cursor === 'number', `transcriptCursor：${JSON.stringify(cursor)}`);
    let tail;
    try { tail = await a.transcriptTail(ctx, { cursor: cursor ?? undefined }); } catch { tail = { messages: [], complete: false, danglingTool: null }; }
    assert.equal(typeof tail, 'object');
    assert.ok(Array.isArray(tail.messages) || Array.isArray(tail.userEntries) || Array.isArray(tail.userTexts) || tail.userEntries === null);
    assert.ok(tail.danglingTool == null, '空记录不能报悬空工具');
    if (tail.complete !== undefined) assert.equal(typeof tail.complete, 'boolean');
  });
}

for (const family of FAMILIES) {
  const loaded = loadAdapter(family);
  const skip = loaded.missing ? `真实适配器尚未接入（P4/P6/P7）：${path.relative(path.join(__dirname, '..'), loaded.missing)}` : false;
  contractSuite(family, `${family} 真实适配器`, () => Object.assign(Object.create(registry.noopAdapter(family)), loaded.adapter), skip);
  contractSuite(family, `${family} 假适配器`, () => fake.fakeAdapter(family, fake.newWorld(family)), false);
}

// ── 控制器按合同驱动三家（假适配器）────────────────────────────────────────────

for (const family of FAMILIES) {
  test(`${family}：去终端再回结构化，话只发一次，原生 id 不变，写权 fence 单调（serve 串行的挂接不换代）`, async () => {
    const { w, c, adapter } = fake.harness(family);
    const f0 = c.getState('s').fence;
    const r1 = await c.takeover('s', 'pty', { immediate: true });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(c.getState('s').channel, family === 'codeagent' ? 'pty-attached' : 'pty');
    const f1 = c.getState('s').fence;
    const sent = await c.submit('s', '终端开着时说的话', 'user', { viewOrigin: 'terminal' });
    assert.notEqual(sent.ok, false, JSON.stringify(sent));
    const r2 = await c.takeover('s', 'structured', { immediate: true });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    if (adapter.serverSerialized) assert.ok(f1 === f0 && c.getState('s').fence === f1, '挂接 / 收回不是写权交接：fence 不变');
    else assert.ok(f1 > f0 && c.getState('s').fence > f1, 'fence 单调递增');
    assert.equal(w.transcript.filter(t => t === '终端开着时说的话').length, 1, '只发一次');
    assert.ok(w.starts.every(s => s[1] === undefined || s[1] === 'native-1'), '同一原生 id');
  });

  test(`${family}：「强制用终端打开」只结束独占进程，共享宿主 PID 永不进快照、永不被结束`, async () => {
    // 宿主误把共享宿主列进 killable、快照里也混进了共享宿主：控制器都要剔除。
    const { w, c } = fake.harness(family, { w: { hostListsSharedAsKillable: true, snapshotIncludesShared: true } });
    const r = await c.forceTerminal('s');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(c.getState('s').channel, 'pty');
    // 共享家族从结构化出发时本会话没有独占进程（宿主误列的共享宿主已被剔除），不该碰进程树；独占家族必须经进程树结束。
    if (!w.sharedHostPid) assert.ok(w.treeOptions.length > 0, '强制出口经 process-tree 结束独占进程');
    for (const o of w.treeOptions) {
      assert.ok(o && Array.isArray(o.killablePids) && o.killablePids.length, '调用进程树必须带 killablePids 名单');
      if (w.sharedHostPid) {
        assert.ok(!o.killablePids.includes(w.sharedHostPid), '共享宿主不在 killablePids');
        assert.ok(o.protectedPids.includes(w.sharedHostPid), '共享宿主进 protectedPids');
      }
    }
    if (w.sharedHostPid) {
      assert.ok(!w.snapshots.includes(w.sharedHostPid), '共享宿主不做快照');
      assert.ok(!w.killed.includes(w.sharedHostPid), '共享宿主从未被结束');
      assert.ok(!(w.lastHandoffMark?.pids || []).includes(w.sharedHostPid), '落盘的待结束 PID 里没有共享宿主');
    } else {
      assert.ok(w.killed.includes(4100), '独占的结构化进程按快照结束');
    }
  });

  test(`${family}：时限取适配器声明，没声明的取缺省`, () => {
    const { c, adapter } = fake.harness(family);
    const t = c._timeouts(c.states.get('s'));
    assert.equal(t.ptyReadyTimeoutMs, adapter.ptyReadyTimeoutMs || DEFAULT_TIMEOUTS.ptyReadyTimeoutMs);
    assert.equal(t.structuredReadyTimeoutMs, adapter.structuredReadyTimeoutMs || DEFAULT_TIMEOUTS.structuredReadyTimeoutMs);
    assert.equal(t.returnIdleTimeoutMs, adapter.returnIdleTimeoutMs || DEFAULT_TIMEOUTS.returnIdleTimeoutMs);
  });
}

test('注册表：各家都能取到适配器（R3 起含 Codex），非结构化种类（含 Antigravity）不受管', () => {
  for (const family of FAMILIES) assert.equal(registry.supportsStructured(fake.FAMILY_KIND[family]), true, family);
  assert.equal(registry.channelFamily('deepseek-acp'), 'dsh');
  assert.equal(registry.supportsStructured('codex'), true, 'R3 起 Codex app-server 进结构化家族');
  for (const kind of ['powershell', 'deepseek-claude', 'gemini']) assert.equal(registry.supportsStructured(kind), false, kind);
});
