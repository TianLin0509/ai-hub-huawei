'use strict';
// 2026-12-30 v5.6.422 交叉审查回归单测：覆盖只读历史原型号保护、删除防复活、更新重启前落盘取消、
// 损坏群聊与未知种类会话保护、模型严检与千问状态透传、切换后交卷校验、W3 过期失联状态一致性、号池移出缓存刷新。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const manifestLib = require('../core/app-update/manifest.js');
manifestLib.currentRuntime = () => ({ electron: '41.2.0', native: {} });

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'review-fixes-422-'));
const DATA = path.join(ROOT, 'data');
const HOME = path.join(ROOT, 'home');
const CWD = path.join(ROOT, 'work');
for (const dir of [DATA, HOME, CWD]) fs.mkdirSync(dir, { recursive: true });
Object.assign(process.env, {
  CLAUDE_HUB_DATA_DIR: DATA,
  AI_HUB_DATA_DIR: DATA,
  CLAUDE_HUB_HOME_DIR: HOME,
  CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
});

const stateStore = require('../core/state-store');
const sessionStore = require('../core/session-store');
const meetingStore = require('../core/meeting-store');
const { MeetingRoomManager } = require('../core/meeting-room');
const { handlePersistSessions } = require('../main/ipc/persistence-handlers');
const modelCatalog = require('../core/company-proxy/model-catalog.cjs');
const companyProxy = require('../core/company-model-proxy');
const apiGateway = require('../core/api-gateway');
const sessionCaps = require('../core/session-capabilities');
const qwenProfile = require('../core/qwen-acp-profile');
const hubConfig = require('../core/hub-config');
const sessionManagerMod = require('../core/session-manager');
const dormantRows = require('../renderer/dormant-hydration');
const replyIdentity = require('../main/team/reply-identity');
const sessionArchive = require('../core/session-archive');
const codeagentPool = require('../core/codeagent-pool');
const { createAppUpdateController } = require('../main/app-update-controller');
const { CompanyProxyService } = require('../main/company-proxy-service');

const warn = console.warn;
const errLog = console.error;
console.warn = () => {};
console.error = () => {};
test.after(() => {
  console.warn = warn;
  console.error = errLog;
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows handle delay */ }
});

function resetDataDir() {
  for (const name of fs.readdirSync(DATA)) {
    fs.rmSync(path.join(DATA, name), { recursive: true, force: true });
  }
  stateStore._resetBackupForTest();
  sessionArchive.invalidateCache();
  hubConfig.clearConfigCache();
  sessionManagerMod.clearSessionManagerConfigCache?.();
}

test('只读加载历史会话绝不改写已下架型号（GLM-5.2-WX / Qwen3.6-27B / deepseek-r1 / 网关 gpt-4.1），点名照旧严拦', () => {
  resetDataDir();
  modelCatalog.writeCache(DATA, {
    schema: 1,
    accounts: {
      personal: {
        at: Date.now(),
        models: [
          { id: 'GLM-5.2-Light', label: 'GLM-5.2-Light', menuId: 'GLM-5.2-Light' },
          { id: 'Qwen3.6-7B', label: 'Qwen3.6-7B', menuId: 'Qwen3.6-7B' },
          { id: 'deepseek-v4.1-flash-1214', label: 'deepseek-v4.1-flash-1214', menuId: 'deepseek-v4.1-flash-1214' },
        ],
      },
    },
  });
  fs.mkdirSync(path.dirname(apiGateway.file(DATA)), { recursive: true });
  apiGateway.writeRaw(DATA, {
    baseURL: apiGateway.DEFAULT_BASE_URL,
    encryptedKey: 'dGVzdA==',
    models: ['deepseek-v4.1-flash-1214'],
    model: 'deepseek-v4.1-flash-1214',
  });

  const dormantCases = [
    ['GLM-5.2-WX', { kind: 'codex', companyRoute: 'proxy', fixedModel: 'GLM-5.2-WX' }, true],
    ['Qwen3.6-27B', { kind: 'codex', companyRoute: 'proxy', fixedModel: 'Qwen3.6-27B' }, true],
    ['deepseek-r1', { kind: 'codex', companyRoute: 'proxy', fixedModel: 'deepseek-r1' }, true],
    ['gpt-4.1', { kind: 'codex', companyRoute: 'proxy', companyUpstream: 'gateway', fixedModel: 'gpt-4.1' }, false],
  ];
  for (const [expected, row, oldLoaderStopped] of dormantCases) {
    assert.equal(sessionCaps.sessionModelId(row), expected, `非严格读取必须原样保留 ${expected}`);
    if (oldLoaderStopped) {
      assert.throws(() => sessionCaps.sessionModelId(row, { strict: true }), /MODEL_NOT_IN_CATALOG|只支持|没有/, `严格读取应识别 ${expected} 已不在目录`);
    }
  }
  // 严格模式下显式选 Qwen3.6-27B / deepseek-r1 / 网关 gpt-4.1 绝不模糊匹配成 7B / v4.1 / 网关默认
  assert.throws(() => companyProxy.launchModel('Qwen3.6-27B', { dataDir: DATA, strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
  assert.throws(() => companyProxy.launchModel('deepseek-r1', { dataDir: DATA, strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
  assert.throws(() => companyProxy.launchModel('gpt-4.1', { dataDir: DATA, strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
  assert.throws(() => companyProxy.launchModel('gpt-4.1', { dataDir: DATA, gateway: true, strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
});

test('Responses 桥上游模型核对：同版本去 -auto 后缀、简称与日期戳一致均放行，跨家族或跨版本仍拦截', async () => {
  const { sameUpstreamModel } = await import('../core/company-proxy/responses-converter.mjs');
  assert.equal(sameUpstreamModel('maas-glm-5-3-auto', 'maas-glm-5-3'), true);
  assert.equal(sameUpstreamModel('deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash'), true);
  assert.equal(sameUpstreamModel('dsv41-auto', 'deepseek-v4.1-flash'), true);
  assert.equal(sameUpstreamModel('maas-glm-5-3-260814', 'maas-glm-5-2-260101'), false);
  assert.equal(sameUpstreamModel('Qwen3.6-27B', 'Qwen3.6-7B'), false);
});

test('用户主动删除已下架型号会话或删除文件遇 EBUSY：首次尾段恢复与启动孤儿扫描均不复活', () => {
  resetDataDir();
  modelCatalog.writeCache(DATA, {
    schema: 1,
    accounts: { personal: { at: Date.now(), models: [{ id: 'GLM-5.2-Light', label: 'GLM-5.2-Light', menuId: 'GLM-5.2-Light' }] } },
  });
  const keep = { hubId: 'keep-1', kind: 'codeagent', title: '保留', updatedAt: 10 };
  const retiredDeleted = { hubId: 'del-retired', kind: 'codex', companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' }, updatedAt: 10 };
  sessionStore.saveSessionFile('keep-1', keep);
  sessionStore.saveSessionFile('del-retired', retiredDeleted);
  fs.writeFileSync(path.join(DATA, 'state.json.bak'), JSON.stringify({
    version: 1, cleanShutdown: true, sessions: [keep, retiredDeleted], meetings: [], immersiveByMeeting: {},
  }));
  // 用户删除 del-retired，模拟 unlink 一直被杀软占用导致单文件残留
  stateStore.markRemovedSession('del-retired');
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = function (target) {
    if (String(target).includes('del-retired.json')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return origUnlink.call(this, target);
  };
  try {
    sessionStore.deleteSessionFile('del-retired');
  } finally {
    fs.unlinkSync = origUnlink;
  }
  assert.equal(fs.existsSync(path.join(DATA, 'sessions', 'del-retired.json')), true, '前提：模拟占用留下残留单文件');
  stateStore.save({ version: 1, cleanShutdown: true, sessions: [keep], meetings: [], immersiveByMeeting: {} }, { sync: true });

  // 重启自愈（清内存缓存，只靠盘上账本）
  stateStore._resetBackupForTest();
  const booted = stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.deepEqual(booted.sessions.map(s => s.hubId), ['keep-1'], '既不从 .bak 尾段复活，也不从残留单文件复活');
  assert.equal(fs.existsSync(path.join(DATA, 'sessions', 'del-retired.json')), false, '占用解除后启动自愈顺手清掉残留单文件');

  // 417 直接升 422 场景：前面已有一条下架型号会话存活在 state.json 中，后面缺的那条说明是用户在 417 删的，不误判为截断
  resetDataDir();
  modelCatalog.writeCache(DATA, {
    schema: 1,
    accounts: { personal: { at: Date.now(), models: [{ id: 'GLM-5.2-Light', label: 'GLM-5.2-Light', menuId: 'GLM-5.2-Light' }] } },
  });
  const earlierRetired = { hubId: 'r-1', kind: 'codex', companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' }, updatedAt: 10 };
  const userDeleted417 = { hubId: 'r-2', kind: 'codex', companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' }, updatedAt: 10 };
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({
    version: 1, cleanShutdown: true, sessions: [keep, earlierRetired], meetings: [], immersiveByMeeting: {},
  }));
  fs.writeFileSync(path.join(DATA, 'state.json.bak'), JSON.stringify({
    version: 1, cleanShutdown: true, sessions: [keep, earlierRetired, userDeleted417], meetings: [], immersiveByMeeting: {},
  }));
  const booted417 = stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.deepEqual(booted417.sessions.map(s => s.hubId), ['keep-1', 'r-1']);
});

test('state.json 数组含 null 坏项时启动自愈、合并与落盘均不崩溃', () => {
  resetDataDir();
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({
    version: 1,
    cleanShutdown: true,
    sessions: [null, { hubId: 's-ok', kind: 'codeagent', title: '正常' }, null],
    meetings: [null, { id: 'm-ok', title: '群聊', subSessions: ['s-ok'] }],
    immersiveByMeeting: {},
  }));
  const booted = stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.deepEqual(booted.sessions.map(s => s.hubId), ['s-ok']);
  assert.deepEqual(booted.meetings.map(m => m.id), ['m-ok']);
  assert.doesNotThrow(() => stateStore.mergeState({ sessions: [null], meetings: [null] }, { sessions: [null], meetings: [null] }));
});

test('群聊成员列表损坏时：有完好单文件则自愈，无完好单文件则置顶并退出也保留原始字段不被空表覆盖', async () => {
  resetDataDir();
  // 1) state.json 里的 subSessions 坏成数字，但 meetings/m-heal.json 完好（哪怕 updatedAt 更旧）→ 启动自愈恢复成员表
  meetingStore.saveMeetingFile('m-heal', { id: 'm-heal', title: '完好标题', subSessions: ['s1', 's2'], updatedAt: 10 });
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({
    version: 1, cleanShutdown: true, sessions: [],
    meetings: [{ id: 'm-heal', title: 999, subSessions: 12345, updatedAt: 500 }],
    immersiveByMeeting: {},
  }));
  const healed = stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.equal(healed.meetings[0].title, '完好标题');
  assert.deepEqual(healed.meetings[0].subSessions, ['s1', 's2']);

  // 2) 内存恢复了一条坏记录，用户点置顶后经持久化写盘：单文件中完好的成员表与 state.json 的原始坏字段都不被合成空数组抹掉
  const mgr = new MeetingRoomManager();
  const rawCorruptRow = { id: 'm-heal', title: 999, subSessions: 12345, scene: 'general' };
  mgr.restoreMeeting(rawCorruptRow);
  assert.equal(rawCorruptRow.subSessions, 12345, 'restoreMeeting 不就地抹掉入参原值');
  assert.deepEqual(mgr.getMeeting('m-heal').subSessions, [], '对外运行态视图仍是安全数组');
  mgr.updateMeeting('m-heal', { pinned: true });
  await meetingStore.flushAll({ strict: true });
  assert.deepEqual(meetingStore.loadMeetingFile('m-heal').subSessions, ['s1', 's2'], '置顶落盘不把完好单文件的成员表冲成空数组');
  assert.equal(mgr.getAllMeetingsForPersist()[0].subSessions, 12345, '总表持久化快照保留原始坏字段供人工/后续自愈');
});

test('渲染层休眠水合：repair 也抛错时构造干净兜底壳，add 仍失败则锁住 canPersist 防残表覆盖；未知 kind 历史会话可识别保留', () => {
  const quiet = { warn() {}, error() {} };
  const mounted = new Map();
  const h = dormantRows.createDormantHydration({ label: '群聊', idOf: r => r?.id, logger: quiet });
  const corruptMtg = { id: 'g-bad', title: { bad: 1 }, subSessions: 42, layout: 99 };
  const res = h.run([corruptMtg], {
    hydrate: () => { throw new Error('bad meeting'); },
    repair: () => { throw new Error('repair failed'); },
    add: (id, v) => {
      assert.equal(typeof v.session.title, 'string');
      assert.ok(Array.isArray(v.session.subSessions));
      mounted.set(id, v.session);
    },
  });
  assert.equal(res.failed, 1);
  assert.equal(res.unmountable, 0);
  assert.equal(h.canPersist(), true);
  assert.equal(h.rawOf(mounted.get('g-bad')), corruptMtg);

  // add 自身抛错（彻底挂不进侧栏）：canPersist 必须保持 false，绝不许残缺列表写盘删数据
  const hBlocked = dormantRows.createDormantHydration({ logger: quiet });
  const r2 = hBlocked.run([{ hubId: 's-unmountable', kind: 'unknown-future-ai', title: '未来会话' }], {
    hydrate: () => { throw new Error('hydrate fail'); },
    add: () => { throw new Error('DOM mount fail'); },
  });
  assert.equal(r2.unmountable, 1);
  assert.equal(hBlocked.canPersist(), false);

  // 正常水合进来的未知 kind 历史会话：isPersisted 与 rawRecordOf 可供 persistWorkscene 原样保留
  const hUnknown = dormantRows.createDormantHydration({ logger: quiet });
  const rawFuture = { hubId: 's-future', kind: 'future-agent-x', title: '跨版本会话' };
  let shownObj = null;
  hUnknown.run([rawFuture], {
    hydrate: m => ({ session: { id: m.hubId, kind: m.kind, title: m.title, status: 'dormant' } }),
    add: (_id, v) => { shownObj = v.session; },
  });
  assert.equal(hUnknown.isPersisted(shownObj), true);
  assert.equal(hUnknown.rawRecordOf(shownObj), rawFuture);
});

test('一键更新点「立即重启」：退出前落盘失败时在拉起外部替换程序前即取消重启并保留已下好的包；休眠落盘失败也会留脏重试', async () => {
  resetDataDir();
  // flushSessionForRelease 遇到写盘失败时必须保留在 _dirty 中，供更新前 flushAll({ strict: true }) 拦住
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = function (target, ...rest) {
    if (String(target).includes('s-release') && String(target).endsWith('.tmp')) {
      throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' });
    }
    return origWrite.call(this, target, ...rest);
  };
  try {
    await assert.rejects(sessionStore.flushSessionForRelease('s-release', { hubId: 's-release', kind: 'codeagent', title: '释放失败' }), /ENOSPC/);
    await assert.rejects(sessionStore.flushAll({ strict: true }), /ENOSPC/);
  } finally {
    fs.writeFileSync = origWrite;
  }
  await sessionStore.flushAll({ strict: true });
  assert.equal(sessionStore.loadSessionFile('s-release').title, '释放失败');

  // AppUpdateController.apply()：beforeApply 抛错时绝不拉起替换脚本或安装程序、绝不调用 app.quit()
  let spawned = 0;
  let quitCalls = 0;
  let cancelledWhy = '';
  let failSave = true;
  const crypto = require('node:crypto');
  const resDir = path.join(DATA, 'res');
  fs.mkdirSync(resDir, { recursive: true });
  fs.writeFileSync(path.join(resDir, 'app.asar'), crypto.randomBytes(4096));
  const gzPath = path.join(DATA, 'pkg.gz');
  require('../core/app-update/payload.js').packPayload(resDir, gzPath);
  const gz = fs.readFileSync(gzPath);
  const inst = crypto.randomBytes(2048);
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const manifestObj = {
    schema: 1, version: '5.6.422', notes: [], runtime: { electron: '41.2.0', native: {} },
    incremental: { file: 'Hub-5.6.422-update.gz', bytes: gz.length, sha256: sha(gz) },
    installer: { file: 'Hub-Setup-5.6.422.exe', bytes: inst.length, sha256: sha(inst) },
  };
  {
    const testSources = [{ id: 'local', name: '本地测试源', manifest: 'https://example.invalid/latest.json', files: 'https://example.invalid/v{version}/' }];
    const controller = createAppUpdateController({
      app: { quit: () => { quitCalls += 1; } },
      config: { sources: testSources, releasePage: '' },
      dataDir: DATA,
      currentVersion: '5.6.421',
      isPackaged: true,
      resourcesPath: resDir,
      env: { AI_HUB_UPDATE_RESOURCES: resDir, AI_HUB_UPDATE_SOURCES: JSON.stringify(testSources) },
      quietDelivery: false,
      prepareLaunch: () => null,
      helperStartWaitMs: 3000,
      logger: { warn() {}, log() {} },
      spawnImpl: () => { spawned += 1; return { on() {}, unref() {} }; },
      onApplyCancelled: why => { cancelledWhy = why; },
      beforeApply: async () => { if (failSave) throw new Error('ENOSPC: 磁盘空间不足'); },
      fetchImpl: async url => {
        if (String(url).endsWith('latest.json')) {
          return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(manifestObj) };
        }
        return {
          ok: true, status: 200,
          headers: { get: k => (k === 'content-length' ? String(gz.length) : 'application/octet-stream') },
          body: { getReader() { let sent = false; return { read: async () => (sent ? { done: true } : (sent = true, { done: false, value: gz })), cancel: async () => {} }; }, cancel: async () => {} },
        };
      },
    });
    await controller.check({ silent: false });
    await controller.download();
    assert.equal(controller.getState().phase, 'ready');

    const afterFail = await controller.apply();
    assert.equal(afterFail.phase, 'ready', '保存失败后回到已就绪，不用重新下载');
    assert.match(afterFail.applyCancelled?.reason || '', /退出前保存数据失败.*ENOSPC/);
    assert.match(cancelledWhy, /ENOSPC/);
    assert.equal(spawned, 0, '绝不能先拉起外部替换程序');
    assert.equal(quitCalls, 0, '绝不能退出主程序');

    // 磁盘腾出空间后再点「立即重启」即正常放行
    failSave = false;
    await controller.apply();
    assert.equal(spawned, 1);
    controller.dispose?.();
  }
});

test('hub-config 临时被占用时不把回退默认永久冻结进 session-manager；首次目录拉取失败时 ensureReady 如实拦截', async () => {
  resetDataDir();
  const cfgPath = hubConfig.getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ workspace: { default_root: 'D:/CustomWorkspaceRoot' } }));
  hubConfig.clearConfigCache();
  sessionManagerMod.clearSessionManagerConfigCache?.();

  const origRead = fs.readFileSync;
  let blockConfig = true;
  fs.readFileSync = function (target, ...rest) {
    if (blockConfig && path.resolve(String(target)) === path.resolve(cfgPath)) {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return origRead.call(this, target, ...rest);
  };
  try {
    const fallbackCfg = hubConfig.getConfig();
    assert.equal(hubConfig.isConfigCacheClean(), false);
    assert.equal(fallbackCfg.defaultWorkspaceRoot, '');
    const sm = new sessionManagerMod.SessionManager();
    sm.dispose?.();
  } finally {
    blockConfig = false;
    fs.readFileSync = origRead;
  }
  assert.equal(hubConfig.getConfig().defaultWorkspaceRoot, 'D:/CustomWorkspaceRoot');
  assert.equal(hubConfig.isConfigCacheClean(), true);

  // 首次冷启动本机无模型目录且反代拉目录失败（source === 'builtin' && lastError）：ensureReady({ waitForCatalog: true }) 返回未就绪
  const svc = new CompanyProxyService({ dataDir: DATA, isEnabled: () => true });
  svc.child = { pid: 12345, kill() {} };
  svc.state = 'running';
  svc.lastStatus = { modelCatalog: { source: 'builtin', initializing: false, lastError: '连接超时' } };
  const st = await svc.ensureReady({ waitForCatalog: true, timeoutMs: 20, stepMs: 5 });
  assert.equal(st.state, 'not-ready');
  assert.equal(st.code, 'CATALOG_FAILED');
  assert.match(st.message, /连接超时/);
});

test('千问显式点名未知裸型号严格报错；群聊休眠成员仅存于总表时详细配置修改也能落盘保存', async () => {
  resetDataDir();
  modelCatalog.writeCache(DATA, {
    schema: 1,
    accounts: { personal: { at: Date.now(), models: [{ id: 'GLM-5.2-Light', label: 'GLM-5.2-Light', menuId: 'GLM-5.2-Light' }] } },
  });
  companyProxy.ensureEndpoint(DATA);
  const config = require('../core/company-api-config').applyCompanyConfig({}, { acp: { companyApi: { backend: 'proxy', model: '' } } });
  if (require('../core/coding-model-policy').enabled()) {
    assert.throws(
      () => qwenProfile.resolveLaunch({ id: 'q-strict', model: 'nonexistent-qwen-999', strictModel: true }, config, DATA, {}),
      { code: 'MODEL_NOT_IN_CATALOG' }
    );
  }

  // 群聊休眠成员只有 state.json 条目、还没有 sessions/<sid>.json 时，改思考档也能补写会话文件并保存成功
  const persistedSessions = [{ hubId: 'm-only-in-state', kind: 'claude', title: '老休眠成员', cwd: CWD }];
  const meeting = { id: 'g-legacy', groupChat: true, subSessions: ['m-only-in-state'], slotSpecs: [{ memberId: 'm1', kind: 'claude', effort: 'medium' }] };
  const handles = {};
  require('../main/ipc/meeting-create-handlers').registerMeetingCreateIpc(
    { handle: (name, fn) => { handles[name] = fn; } },
    {
      meetingManager: { getMeeting: () => meeting, setSlotSpecs: (_id, specs) => { meeting.slotSpecs = specs; } },
      getLastPersistedSessions: () => persistedSessions,
      sendToRenderer() {},
      logger: { warn() {} },
      sessionManager: { getSession: () => null },
    }
  );
  const res = await handles['meeting-member:update-spec'](null, {
    meetingId: 'g-legacy',
    index: 0,
    changed: ['effort'],
    spec: { kind: 'claude', effort: 'high', effortExplicit: true },
  });
  assert.equal(res.ok, true);
  assert.equal(sessionStore.loadSessionFile('m-only-in-state')?.effort, 'high');
  assert.equal(persistedSessions[0].effort, 'high');
});

test('小队成员中途切换模型后交卷：必须按切换后的新模型核对，仍用旧点名模型作答必须判 mismatch', () => {
  const member = {
    sid: 's-team',
    planId: 'p1',
    kind: 'codeagent',
    requestedModel: 'GLM-5.2-Light',
    joinedAt: 1000,
    lastAsk: { id: 'ask-1' },
  };
  const liveSwitched = {
    fixedModel: 'deepseek-v4.1-flash-1214',
    modelPinSource: 'user',
    modelSwitchConfirmedAt: 2000,
  };
  // 成员已被手动切换成 deepseek-v4.1-flash-1214，但回执里实际作答仍是旧的 GLM-5.2-Light → 必须判不一致！
  const staleReply = replyIdentity.compare(
    member,
    { sid: 's-team', planId: 'p1', requested: 'GLM-5.2-Light', askId: 'ask-1', model: 'GLM-5.2-Light' },
    liveSwitched
  );
  assert.equal(staleReply.mismatch, true);
  assert.match(staleReply.note, /已切换为 deepseek-v4\.1-flash-1214.*实际 GLM-5\.2-Light/);

  // 实际由新切换的模型作答 → 放行并附手动切换说明
  const matchedSwitch = replyIdentity.compare(
    member,
    { sid: 's-team', planId: 'p1', requested: 'GLM-5.2-Light', askId: 'ask-1', model: 'deepseek-v4.1-flash-1214' },
    liveSwitched
  );
  assert.equal(matchedSwitch.mismatch, undefined);
  assert.match(matchedSwitch.note, /手动切换模型/);
});

test('CodeAgent 号池账号移出后：历史会话 30 秒缓存内也不再返回已移出账号的记录', async () => {
  resetDataDir();
  const accId = 'poolacc01';
  const accProjects = path.join(codeagentPool.accountDir(DATA, accId), 'projects', 'demo-proj');
  fs.mkdirSync(accProjects, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'codeagent-pool', 'pool.json'), JSON.stringify({
    version: 1,
    accounts: [{ id: accId, alias: '测试号1', addedAt: Date.now() }],
  }));
  fs.writeFileSync(
    path.join(accProjects, 'sess-pool-1.jsonl'),
    JSON.stringify({ type: 'user', cwd: CWD, message: { content: '你好测试' } }) + '\n'
  );

  const beforeRemove = await sessionArchive.listRecent(20, { provider: 'codeagent', force: true });
  assert.equal(beforeRemove.some(x => x.sessionId === 'sess-pool-1' && x.poolAccount === accId), true);

  // 移出账号后，不传 force（命中 30 秒缓存槽）也立即过滤掉已移出账号的会话
  fs.writeFileSync(path.join(DATA, 'codeagent-pool', 'pool.json'), JSON.stringify({ version: 1, accounts: [] }));
  const cachedAfterRemove = await sessionArchive.listRecent(20, { provider: 'codeagent', force: false });
  assert.equal(cachedAfterRemove.some(x => x.poolAccount === accId), false);
});

test('复审补修1：网关历史会话明确记录的 gpt-4.1 下架后唤醒必须如实返回下架变更提醒，未记录的框架后台名仍静默', () => {
  resetDataDir();
  fs.mkdirSync(path.dirname(apiGateway.file(DATA)), { recursive: true });
  apiGateway.writeRaw(DATA, {
    baseURL: apiGateway.DEFAULT_BASE_URL,
    encryptedKey: 'dGVzdA==',
    models: ['deepseek-v4.1-flash-1214'],
    model: 'deepseek-v4.1-flash-1214',
  });
  const retired = require('../core/retired-launch-model');
  // 1) 未记录在历史会话里的框架默认探针名（如后台 claude-haiku-4-5）：不误报下架提示
  assert.equal(apiGateway.chooseModel(DATA, 'claude-haiku-4-5').retired, '');
  assert.equal(retired.changeFor('gpt-4.1', { gateway: true, dataDir: DATA }, { recorded: false }), null);

  // 2) 历史会话明确记录的 gpt-4.1（网关曾上架后下架）：recorded=true 必须返回 retired='gpt-4.1' 并生成 modelChange
  const picked = apiGateway.chooseModel(DATA, 'gpt-4.1', { recorded: true });
  assert.equal(picked.id, 'deepseek-v4.1-flash-1214');
  assert.equal(picked.retired, 'gpt-4.1');
  const change = retired.changeForSession({
    kind: 'codex',
    companyRoute: 'proxy',
    companyUpstream: 'gateway',
    fixedModel: 'gpt-4.1',
  });
  assert.equal(change?.from, 'gpt-4.1');
  assert.equal(change?.to, 'deepseek-v4.1-flash-1214');
});

test('复审补修2：一键更新前严格同步界面工作现场（超时、保存报错或未加载完跳过均拦截启动外部安装器，普通退出保持原双参回执）', async () => {
  const vm = require('node:vm');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  const fnStart = mainSrc.indexOf('function flushRendererWorkscene(');
  const fnEnd = mainSrc.indexOf('\nfunction ', fnStart + 1);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fnCode = mainSrc.slice(fnStart, fnEnd);

  const makeHarness = onSend => {
    const listeners = new Map();
    const ipcMain = {
      on: (ch, fn) => listeners.set(ch, fn),
      removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
    };
    const ctx = vm.createContext({
      process: { pid: 99 }, Date, Math, Promise, Error, setTimeout, clearTimeout,
      console: { warn() {} },
      ipcMain,
      mainWindow: {
        isDestroyed: () => false,
        webContents: { send: (ch, payload) => onSend(ch, payload, listeners.get('hub:flush-workscene:done')) },
      },
    });
    vm.runInContext(fnCode, ctx);
    return ctx.flushRendererWorkscene;
  };

  // 1) strict=true 且界面回执 ok:false（例如列表尚未水合完 skipped 或持久化抛错）→ 必须 reject 阻止拉起安装器
  const flushSkipped = makeHarness((_ch, payload, ack) => {
    assert.equal(payload.strict, true);
    setImmediate(() => ack(null, payload.requestId, { ok: false, error: '历史会话列表尚未加载完成' }));
  });
  await assert.rejects(() => flushSkipped(500, { strict: true }), /尚未加载完成/);

  // 2) strict=true 且界面卡死超时 → 必须 reject
  const flushTimeout = makeHarness(() => {});
  await assert.rejects(() => flushTimeout(30, { strict: true }), /超时/);

  // 3) 默认非严格（普通关窗收尾）超时只返回 false 不抛错，正常回执返回 true
  assert.equal(await flushTimeout(20), false);
  const flushNormalOk = makeHarness((_ch, payload, ack) => {
    assert.equal(payload.strict, undefined);
    setImmediate(() => ack(null, payload.requestId));
  });
  assert.equal(await flushNormalOk(500), true);
});

test('复审补修3：群聊总表记录 title 为 null 时，启动自愈与运行态置顶保存均恢复或保留单文件完好标题，不被默认名覆盖', async () => {
  resetDataDir();
  meetingStore.saveMeetingFile('m-null-title', {
    id: 'm-null-title',
    title: '单文件完好群名',
    subSessions: ['s1'],
    updatedAt: 10,
  });
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({
    version: 1,
    cleanShutdown: true,
    sessions: [],
    meetings: [{ id: 'm-null-title', title: null, subSessions: ['s1'], updatedAt: 500 }],
    immersiveByMeeting: {},
  }));
  const healed = stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.equal(healed.meetings[0].title, '单文件完好群名');

  const mgr = new MeetingRoomManager();
  mgr.restoreMeeting({ id: 'm-null-title', title: null, subSessions: ['s1'], scene: 'general' });
  assert.equal(mgr.getMeeting('m-null-title').title, '会议室', '运行态显示兜底默认名');
  mgr.updateMeeting('m-null-title', { pinned: true });
  await meetingStore.flushAll({ strict: true });
  assert.equal(meetingStore.loadMeetingFile('m-null-title').title, '单文件完好群名', '单文件完好标题绝不被默认名覆盖');
  assert.equal(mgr.getAllMeetingsForPersist()[0].title, null, '总表快照保留原始坏字段待自愈');
});

test('远端整机实测根因回归：Electron 渲染进程无全局 SharedArrayBuffer 时，renderer 引用的全部 core 模块（含 meeting-room / meeting-store / fs-rename-retry）均可正常加载', () => {
  const { spawnSync } = require('node:child_process');
  const repoRoot = path.join(__dirname, '..');
  const probe = `
    const fs = require('node:fs'), path = require('node:path');
    const rDir = path.join(${JSON.stringify(repoRoot)}, 'renderer');
    const coreRefs = new Set();
    for (const name of fs.readdirSync(rDir)) {
      if (!name.endsWith('.js')) continue;
      const src = fs.readFileSync(path.join(rDir, name), 'utf8');
      const re = /require\\((['"])(\\.\\.\\/core\\/[^'"]+)\\1\\)/g;
      let m;
      while ((m = re.exec(src))) coreRefs.add(require.resolve(m[2], { paths: [rDir] }));
    }
    delete globalThis.SharedArrayBuffer;
    const failures = [];
    for (const mod of coreRefs) {
      try { require(mod); } catch (e) { failures.push(path.relative(${JSON.stringify(repoRoot)}, mod) + ': ' + e.message); }
    }
    if (failures.length) { console.error(failures.join('\\n')); process.exit(1); }
    console.log('OK:' + coreRefs.size);
  `;
  const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', windowsHide: true, env: process.env });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /^OK:\d+/);
});
