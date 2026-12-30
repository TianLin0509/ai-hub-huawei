'use strict';
// v5.6.411 四项定向急修回归单测（旧码必败、新码全绿）：
// 2. core/session-manager.js：resolveCodexLaunchModel 在生成 currentModel 与启动命令行时补传 apiSourceId；
// 3. main/ipc/preview-immersive-handlers.js + renderer/web-roundtable-ui.js：退出全屏后 5ms 立刻重进的迟到事件竞态；
// 4. core/session-open-ownership.js：openOwnershipDatabase 对 SQLITE_IOERR (errcode & 255 === 10) 短退避重试与隔离重建。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

const pause = ms => new Promise(r => setTimeout(r, ms));

// ──────────────────────────────────────────────────────────────────────────────
// 任务 1：core/secret-guard.js 全角等号识别
// ──────────────────────────────────────────────────────────────────────────────
test('任务 1：secret-guard 识别密码/口令/令牌等标签后的全角等号且不改原文、不误拦普通文本', () => {
  const { findSecret, assertPlanFree } = require('../core/secret-guard');
  const hits = [
    ['密码＝FakePass998877', '密码'],
    ['口令＝DemoSecret2026', '密码'],
    ['password＝DemoPass2026', '密码'],
    ['令牌＝' + 'ApiFixture0001'.repeat(2), '带标签的密钥'],
    ['密钥＝' + 'FakeKeyValue99'.repeat(2), '带标签的密钥'],
    ['token＝FakeTok123456789', '带标签的密钥'],
  ];
  for (const [sample, expected] of hits) {
    const before = sample;
    assert.equal(findSecret(sample), expected, `应命中：${sample}`);
    assert.equal(sample, before, '不改动原字符串');
  }
  assert.throws(
    () => assertPlanFree({ goal: '同步配置 密码＝FakePass998877', members: [] }),
    /goal 里疑似有密钥（密码）/,
  );
  for (const safeText of ['总计＝42', 'token 用量＝1200000', '状态＝已完成', '密码＝短']) {
    assert.equal(findSecret(safeText), null, `不应误拦：${safeText}`);
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// 任务 2：resolveCodexLaunchModel 补传 apiSourceId（具名 API 源模型解析）
// ──────────────────────────────────────────────────────────────────────────────
test('任务 2：Codex 按具名 API 源新建会话时，currentModel 与启动命令行均解析为具名源模型而非默认源模型', { timeout: 30000 }, async t => {
  const companyApi = require('../core/company-api-config');
  if (!companyApi.isCompany()) { t.skip('公开版无公司网关多源线路'); return; }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-411-codex-src-'));
  const dataDir = path.join(root, 'data');
  const cwd = path.join(root, 'work');
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(fakeBin, 'codex.cmd'), '@echo off\r\nexit /b 0\r\n');
  } else {
    fs.writeFileSync(path.join(fakeBin, 'codex'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(fakeBin, 'codex'), 0o755);
  }

  // 写入最小隔离配置：默认源仅含 Model-Default-A，具名源 src_namedb 仅含 Model-Named-B。
  const proxy = require('../core/company-model-proxy');
  fs.mkdirSync(proxy.proxyDir(dataDir), { recursive: true });
  fs.writeFileSync(proxy.endpointFile(dataDir), JSON.stringify({ port: 18799, key: 'a'.repeat(48) }));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    providers: {
      codex: { backend: 'proxy', upstream: 'gateway', model: 'Model-Default-A' },
    },
  }));
  fs.mkdirSync(path.join(dataDir, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'api-gateway', 'gateway.json'), JSON.stringify({
    baseURL: 'http://127.0.0.1:1/v1',
    encryptedKey: 'fixture-enc-a',
    models: ['Model-Default-A'],
    enabledModels: ['Model-Default-A'],
    model: 'Model-Default-A',
  }));
  fs.writeFileSync(path.join(dataDir, 'api-gateway', 'sources.json'), JSON.stringify({
    version: 1,
    sources: [
      {
        id: 'default',
        label: '默认源',
        enabled: true,
        baseURL: 'http://127.0.0.1:1/v1',
        encryptedKey: 'fixture-enc-a',
        models: ['Model-Default-A'],
        enabledModels: ['Model-Default-A'],
        model: 'Model-Default-A',
      },
      {
        id: 'src_namedb',
        label: '具名源B',
        enabled: true,
        baseURL: 'http://127.0.0.1:2/v1',
        encryptedKey: 'fixture-enc-b',
        models: ['Model-Named-B'],
        enabledModels: ['Model-Named-B'],
        model: 'Model-Named-B',
      },
    ],
  }));

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const prevEnv = {
    dataDir: process.env.CLAUDE_HUB_DATA_DIR,
    path: process.env[pathKey],
    probe: process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE,
  };
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  process.env[pathKey] = fakeBin + path.delimiter + (prevEnv.path || '');
  process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE = '0';

  const ptyHost = require('../core/pty-host');
  const origSpawnPty = ptyHost.spawnPty;
  const spawned = [];
  let fakePid = 6_100_000;
  class FakePty extends EventEmitter {
    constructor(env) { super(); this.pid = fakePid++; this.env = env; this.writes = []; }
    onData(cb) { this.on('d', cb); return { dispose: () => this.off('d', cb) }; }
    onExit(cb) { this.on('x', cb); return { dispose: () => this.off('x', cb) }; }
    write(chunk) { this.writes.push(String(chunk)); }
    resize() {}
    kill() { setTimeout(() => this.emit('x', { exitCode: 0 }), 5); }
  }
  ptyHost.spawnPty = (_m, _cmd, _args, opts) => {
    const p = new FakePty(opts.env);
    spawned.push(p);
    setTimeout(() => p.emit('d', 'PS> '), 10);
    return p;
  };

  const smModule = require('../core/session-manager');
  smModule.clearSessionManagerConfigCache?.();
  const manager = new smModule.SessionManager();
  manager.on('session-notice', () => {});

  t.after(() => {
    try { manager.dispose(); } catch {}
    try { manager.openOwnership?.close?.(); } catch {}
    ptyHost.spawnPty = origSpawnPty;
    if (prevEnv.dataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevEnv.dataDir;
    if (prevEnv.path === undefined) delete process.env[pathKey]; else process.env[pathKey] = prevEnv.path;
    if (prevEnv.probe === undefined) delete process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE; else process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE = prevEnv.probe;
    smModule.clearSessionManagerConfigCache?.();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); } catch {}
  });

  // 1) 按具名源创建 Codex 会话并选中 Model-Named-B（channelPrimary: 'none' 走终端路径同时覆盖 currentModel 与启动命令行）
  const named = await manager.createSession('codex', {
    cwd,
    title: 'named-source-test',
    companyGatewayId: 'src_namedb',
    model: 'Model-Named-B',
    channelPrimary: 'none',
  });
  for (let i = 0; i < 200 && (!spawned[0] || !spawned[0].writes.join('').includes('codex')); i++) await pause(15);
  const namedCmd = spawned[0].writes.join('');
  assert.equal(named.currentModel?.id, 'Model-Named-B', '具名源会话 currentModel 应为 Model-Named-B');
  assert.match(namedCmd, /--model 'Model-Named-B'/, `启动命令行应包含 --model 'Model-Named-B'，实际：${namedCmd}`);
  assert.doesNotMatch(namedCmd, /Model-Default-A/, '启动命令行不应回落到默认源模型');
  const codexCfg = fs.readFileSync(path.join(spawned[0].env.CODEX_HOME, 'config.toml'), 'utf8');
  assert.match(codexCfg, /model = "Model-Named-B"/);

  // 2) 对照：默认源创建 Codex 会话仍正常解析 Model-Default-A
  const def = await manager.createSession('codex', {
    cwd,
    title: 'default-source-test',
    model: 'Model-Default-A',
    channelPrimary: 'none',
  });
  for (let i = 0; i < 200 && (!spawned[1] || !spawned[1].writes.join('').includes('codex')); i++) await pause(15);
  assert.equal(def.currentModel?.id, 'Model-Default-A');
  assert.match(spawned[1].writes.join(''), /--model 'Model-Default-A'/);
});

// ──────────────────────────────────────────────────────────────────────────────
// 任务 3：网页圆桌退出全屏后 5ms 立即重进的界面/原生状态竞态
// ──────────────────────────────────────────────────────────────────────────────
function buildRoundtableImmersiveRig({ leaveMs = 60, stateDelayMs = () => 0 } = {}) {
  const { registerPreviewImmersiveIpc } = require('../main/ipc/preview-immersive-handlers');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'web-roundtable-ui.js'), 'utf8');
  const start = uiSrc.indexOf('const fullscreenTarget = isSplit');
  const end = uiSrc.indexOf("ipcRenderer.on('preview:immersive-state'", start);
  assert.ok(start > 0 && end > start, '应找到 web-roundtable-ui 全屏逻辑段');
  const block = uiSrc.slice(start, end);

  let nativeFull = false;
  let leaving = false;
  let handler = null;
  const listeners = new Set();
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isFullScreen: () => nativeFull,
    setFullScreen(on) {
      if (leaving) return;
      if (on) { nativeFull = true; return; }
      if (!nativeFull) return;
      leaving = true;
      setTimeout(() => {
        nativeFull = false;
        leaving = false;
        win.emit('leave-full-screen');
      }, leaveMs);
    },
    webContents: {
      send(channel, payload) {
        if (channel !== 'preview:immersive-state') return;
        const delay = stateDelayMs(payload);
        const deliver = () => { for (const fn of listeners) fn({}, payload); };
        if (delay > 0) setTimeout(deliver, delay);
        else queueMicrotask(deliver);
      },
    },
  });
  registerPreviewImmersiveIpc(
    { handle: (_ch, fn) => { handler = fn; } },
    { getMainWindow: () => win },
  );

  const windowState = { on: false, owner: null };
  const ipcRenderer = {
    invoke: (_ch, on) => handler({ sender: win.webContents }, on),
    on: (_ch, fn) => listeners.add(fn),
  };

  function createSurface() {
    const classes = new Set();
    const list = { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } };
    const env = {
      isSplit: false,
      root: { classList: list },
      host: { hidden: false, classList: list },
      windowState,
      document: { body: { classList: list } },
      paint() {},
      report() {},
      ipcRenderer,
      onExitFullscreen: null,
      setup: false,
      view: 'side',
      native: { syncNow() {} },
    };
    const api = new Function(
      ...Object.keys(env),
      `let fullscreen=false,fullscreenPending=false,leftWhilePending=false,fullscreenNext=null,disposed=false;\n${block}\nipcRenderer.on('preview:immersive-state', onImmersiveState);\nreturn { setFullscreen, isUiFull: () => fullscreen };`,
    )(...Object.values(env));
    return { ...api, classes: () => new Set(classes) };
  }

  return { win, isNativeFull: () => nativeFull, createSurface };
}

test('任务 3：退出圆桌全屏后 5ms 立刻重进，上一轮迟到的 active=false 事件不得导致 ui=false / native=true 错位', async () => {
  // 模拟退出时的 preview:immersive-state { active: false } 比 invoke(false) 返回晚 20ms 抵达渲染进程
  let exitPushCount = 0;
  const rig = buildRoundtableImmersiveRig({
    leaveMs: 60,
    stateDelayMs: payload => (payload?.active === false && exitPushCount++ === 0 ? 20 : 0),
  });
  const s = rig.createSurface();

  // 1) 进入全屏
  await s.setFullscreen(true);
  assert.equal(s.isUiFull(), true);
  assert.equal(rig.isNativeFull(), true);

  // 2) 点击退出全屏（invoke(false) 立即返回，ui 变为 false；其对应的 active=false 推送被延迟 20ms）
  await s.setFullscreen(false);
  assert.equal(s.isUiFull(), false);

  // 3) 5ms 后立刻再次点进全屏（主进程需等待 60ms 的 leave-full-screen，期间第 20ms 迟到推送抵达）
  await pause(5);
  await s.setFullscreen(true);
  await pause(80);

  assert.equal(rig.isNativeFull(), true, '原生窗口应停在全屏');
  assert.equal(s.isUiFull(), true, '渲染层全屏状态必须与原生窗口一致（不得被旧 active=false 覆写为 false）');
  assert.ok(s.classes().has('wrt-fullscreen'));

  // 4) 随后 Esc 退出仍能正常同步回普通窗口（同时验证两个 surface 场景下不互相吞掉 Esc）
  const s2 = rig.createSurface();
  assert.equal(s2.isUiFull(), false);
  rig.win.__exitPreviewImmersive();
  await pause(90);
  assert.equal(rig.isNativeFull(), false, 'Esc 后原生窗口退出全屏');
  assert.equal(s.isUiFull(), false, 'Esc 后渲染层同步退出全屏');
});

test('任务 3 补充：进入全屏响应尚未落地时收到更新的 Esc 退出事件，最终保持退出状态', async () => {
  const rig = buildRoundtableImmersiveRig({ leaveMs: 20 });
  const s = rig.createSurface();
  await s.setFullscreen(true);
  await s.setFullscreen(false);

  // 拦截主进程 setFullScreen(true)：在进入全屏完成的同一刻触发 Esc，确保 Esc 退出事件先于重进完成后的后续状态
  const realSet = rig.win.setFullScreen.bind(rig.win);
  let triggeredEsc = false;
  rig.win.setFullScreen = on => {
    realSet(on);
    if (on && !triggeredEsc) {
      triggeredEsc = true;
      queueMicrotask(() => rig.win.__exitPreviewImmersive?.());
    }
  };
  await s.setFullscreen(true);
  await pause(60);
  assert.equal(rig.isNativeFull(), false);
  assert.equal(s.isUiFull(), false);
});

// ──────────────────────────────────────────────────────────────────────────────
// 任务 4：core/session-open-ownership.js SQLITE_IOERR 容错
// ──────────────────────────────────────────────────────────────────────────────
function loadOwnershipWithDb(t, FakeDatabaseSync) {
  const Module = require('node:module');
  const target = require.resolve('../core/session-open-ownership');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function (id, parent, isMain) {
    if (id === 'node:sqlite' && parent?.filename === target) {
      return { DatabaseSync: FakeDatabaseSync };
    }
    return origLoad.call(this, id, parent, isMain);
  };
  let mod;
  try {
    mod = require(target);
  } finally {
    Module._load = origLoad;
  }
  t.after(() => { delete require.cache[target]; });
  return mod;
}

test('任务 4：SessionOpenOwnership 遇瞬态 SQLITE_IOERR 短退避重试成功且不隔离旧库', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-411-ioerr-transient-'));
  let owned = null;
  t.after(() => {
    try { owned?.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); } catch {}
  });

  // 先建一个已有表数据的旧库，验证瞬态重试不会把旧库误隔离
  const { SessionOpenOwnership: RealOwnership } = require('../core/session-open-ownership');
  const seed = new RealOwnership({ directory: dir });
  seed.claim('keep-session');
  seed.close();

  let attempts = 0;
  class TransientIoErrDb {
    constructor(f) {
      attempts++;
      this.real = new DatabaseSync(f);
    }
    exec(sql) {
      if (attempts <= 2 && /PRAGMA journal_mode=WAL|BEGIN IMMEDIATE/.test(sql)) {
        throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 4618 }); // SQLITE_IOERR_SHMOPEN (4618 & 255 === 10)
      }
      return this.real.exec(sql);
    }
    prepare(sql) { return this.real.prepare(sql); }
    close() { return this.real.close(); }
  }

  const { SessionOpenOwnership } = loadOwnershipWithDb(t, TransientIoErrDb);
  owned = new SessionOpenOwnership({ directory: dir });
  assert.equal(attempts, 3, '前两次瞬态 SQLITE_IOERR 应退避重试并在第 3 次成功');
  assert.equal(owned.owner('keep-session')?.session, 'keep-session', '瞬态恢复应保留已有登记');
  assert.equal(fs.readdirSync(dir).some(n => /\.corrupt-/.test(n)), false, '瞬态恢复不应改名隔离旧库');
});

test('任务 4：SessionOpenOwnership 遇持久 SQLITE_IOERR 重试耗尽后隔离旧库（含 wal/shm）重建，隔离后仍失败照常抛出', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-411-ioerr-quarantine-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-411-ioerr-always-'));
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-411-ioerr-empty-'));
  let owned = null;
  t.after(() => {
    try { owned?.close(); } catch {}
    for (const d of [dir, dir2, dir3]) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); } catch {}
    }
  });
  const file = path.join(dir, 'session-open-owners.sqlite');

  // 构造残留旧库与 -wal / -shm
  fs.writeFileSync(file, 'stuck-db');
  fs.writeFileSync(`${file}-wal`, 'stuck-wal');
  fs.writeFileSync(`${file}-shm`, 'stuck-shm');

  let attempts = 0;
  let openedAfterQuarantine = false;
  class StuckUntilQuarantinedDb {
    constructor(f) {
      attempts++;
      const stillStuck = fs.existsSync(f) && fs.readFileSync(f, 'utf8') === 'stuck-db';
      if (stillStuck) {
        this.stuck = true;
        return;
      }
      openedAfterQuarantine = true;
      this.real = new DatabaseSync(f);
    }
    exec(sql) {
      if (this.stuck && /PRAGMA journal_mode=WAL/.test(sql)) {
        throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
      }
      return this.real?.exec(sql);
    }
    prepare(sql) { return this.real.prepare(sql); }
    close() { return this.real?.close(); }
  }

  const { SessionOpenOwnership } = loadOwnershipWithDb(t, StuckUntilQuarantinedDb);
  owned = new SessionOpenOwnership({ directory: dir });
  assert.ok(attempts >= 3, `隔离前应先做有限次短退避重试，实际尝试 ${attempts} 次`);
  assert.equal(openedAfterQuarantine, true, '隔离旧库后应重建打开新库');
  const names = fs.readdirSync(dir);
  assert.ok(names.some(n => /^session-open-owners\.sqlite\.corrupt-/.test(n)), `主库应被隔离：${names}`);
  assert.ok(names.some(n => /^session-open-owners\.sqlite-wal\.corrupt-/.test(n)), `-wal 应被隔离：${names}`);
  assert.ok(names.some(n => /^session-open-owners\.sqlite-shm\.corrupt-/.test(n)), `-shm 应被隔离：${names}`);
  const lease = owned.claim('fresh-after-rebuild');
  assert.equal(owned.owner('fresh-after-rebuild')?.session, 'fresh-after-rebuild');
  owned.release(lease);

  // 隔离重建后若磁盘仍不可写（持续抛 SQLITE_IOERR），必须照常抛出，不能死循环或吞错
  fs.writeFileSync(path.join(dir2, 'session-open-owners.sqlite'), 'broken');
  let failAttempts = 0;
  class AlwaysIoErrDb {
    constructor() { failAttempts++; }
    exec(sql) {
      if (/PRAGMA journal_mode=WAL/.test(sql)) {
        throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 266 }); // SQLITE_IOERR_READ
      }
    }
    close() {}
  }
  const { SessionOpenOwnership: AlwaysFailOwnership } = loadOwnershipWithDb(t, AlwaysIoErrDb);
  assert.throws(
    () => new AlwaysFailOwnership({ directory: dir2 }),
    err => err.code === 'ERR_SQLITE_ERROR' && (err.errcode & 255) === 10,
  );
  assert.ok(failAttempts >= 2 && failAttempts <= 10, `应有限重试+单次隔离后抛出，实际尝试 ${failAttempts} 次`);

  // 全新目录无旧库文件遇持续 SQLITE_IOERR：有限重试后照常抛出，不死循环
  let emptyAttempts = 0;
  class EmptyDirIoErrDb {
    constructor() { emptyAttempts++; }
    exec(sql) {
      if (/PRAGMA journal_mode=WAL/.test(sql)) {
        throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
      }
    }
    close() {}
  }
  const { SessionOpenOwnership: EmptyFailOwnership } = loadOwnershipWithDb(t, EmptyDirIoErrDb);
  assert.throws(
    () => new EmptyFailOwnership({ directory: dir3 }),
    err => err.code === 'ERR_SQLITE_ERROR' && (err.errcode & 255) === 10,
  );
  assert.ok(emptyAttempts >= 2 && emptyAttempts <= 8, `无旧库时应有限重试后抛出，实际尝试 ${emptyAttempts} 次`);
});
