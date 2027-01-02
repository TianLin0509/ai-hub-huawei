'use strict';
// 2027-01-02 高危安全/数据缺陷清零 + 桌面幽灵窗口与 UI 止痛回归测试套件
// 覆盖：#3617（命令替换绕过 + 默认开放/安全模式双模式）、#3560、#3399、#3525、#3604、#3609、#3562、
//       #3550/#3602、#3605、#3363、#3599、#3618。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const ROOT = path.resolve(__dirname, '..');

// =========================================================================
// 1. #3617：成员守卫防命令替换绕过 + 默认开放 / 手动安全模式切换
// =========================================================================
test('#3617 规则引擎：安全模式下拦截反引号/$()/嵌套$()/<()/()/双引号替换/命令名替换，不误伤单引号与无害替换', async () => {
  const { classify } = require('../core/member-guard-rules');
  const ctx = {
    cwd: 'D:\\AIWork\\demo',
    access: 'write',
    allowRoots: ['D:\\AIWork\\demo'],
    tempRoots: ['D:\\Temp'],
    hubDataDir: ['C:\\Users\\u\\.ai-hub-community'],
    protectedPids: new Set([12345]),
    env: { USERPROFILE: 'C:\\Users\\u', TEMP: 'D:\\Temp' },
    branchOf: async () => 'feature-x',
    dirBirth: async () => 0,
  };
  const mustBlock = [
    ['echo `rm -rf C:/Users/u/.ai-hub-community/team`', 'data'],
    ['echo $(taskkill /IM electron.exe)', 'hub'],
    ['echo $(echo $(rm -rf C:/Users/u/.ai-hub-community/team))', 'data'],
    ['(rm -rf C:/Users/u/.ai-hub-community/team)', 'data'],
    ['diff <(rm -rf C:/Users/u/.ai-hub-community/team) y', 'data'],
    ['echo `echo x > C:/Users/u/.ai-hub-community/team/state.json`', 'data'],
    ['echo "$(taskkill /IM electron.exe)"', 'hub'],
    ['$(echo rm) -rf C:/Users/u/.ai-hub-community/team', 'data'],
    ['(cd C:/Users/u/.ai-hub-community; rm -rf team)', 'data'],
    // 审查 P1-2 回归：Windows 尾斜杠路径、PowerShell 双引号反引号转义、cd/popd 替换
    ['cp "D:\\a\\" "D:\\b\\"; taskkill /IM electron.exe', 'hub'],
    ['echo "C:\\dir\\" && taskkill /IM electron.exe && echo "D:\\dir\\"', 'hub'],
    ['Write-Host "a`nb"; rm -rf C:/Users/u/.ai-hub-community/team; Write-Host "c`nd"', 'data'],
    ['cd C:/Users/u/.ai-hub-community; cd $(rm -rf team)', 'data'],
    ['popd $(taskkill /IM electron.exe)', 'hub'],
    // 干净上下文 Neon XHigh 复审 P1-2 回归：括号内双引号、findClosingParen 尾斜杠与单反引号、双反斜杠转义
    ['(cd "C:/Users/u/.ai-hub-community"; rm -rf team)', 'data'],
    ['echo $(cp "D:\\a\\" "C:\\Users\\u\\.ai-hub-community\\team\\state.json")', 'data'],
    ['echo "$(Write-Host "a`nb" && taskkill /IM electron.exe)"', 'hub'],
    ['echo \\\\$(taskkill /IM electron.exe)', 'hub'],
  ];
  for (const [command, expectedCat] of mustBlock) {
    const hit = await classify({ toolName: 'Bash', toolInput: { command } }, ctx);
    assert.ok(hit, `应拦截命令替换绕过：${command}`);
    assert.equal(hit.category, expectedCat, `类别不符（${command}）：实际 ${hit.category}`);
  }
  // 零误伤：单引号字面量与常规无害命令替换必须放行
  const mustAllow = [
    "echo '$(taskkill /IM electron.exe)'",
    "echo '`rm -rf C:/Users/u/.ai-hub-community/team`'",
    'echo $(git rev-parse --short HEAD)',
    'echo "today=$(date)"',
    'diff <(echo a) <(echo b)',
  ];
  for (const command of mustAllow) {
    const hit = await classify({ toolName: 'Bash', toolInput: { command } }, ctx);
    assert.equal(hit, null, `不应误伤无害命令：${command}（实际命中：${hit?.reason}）`);
  }
});

test('#3617 权限模式：默认开放全部权限放行成员，手动切安全模式后启用防绕过拦截，群级设置可覆盖全局', async () => {
  const { createMemberGuard } = require('../main/team/member-guard');
  const { toMaskedConfig, buildConfigJsonUpdate } = require('../main/ipc/config-handlers');
  const { MeetingRoomManager } = require('../core/meeting-room');
  const { buildMeetingsForState } = require('../main/ipc/persistence-handlers');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-mode-'));
  try {
    let config = {};
    const meetings = new Map([
      ['room-default', { id: 'room-default', groupChat: true, memberPermissionMode: null }],
      ['room-safe', { id: 'room-safe', groupChat: true, memberPermissionMode: 'safe' }],
      ['room-open', { id: 'room-open', groupChat: true, memberPermissionMode: 'open' }],
    ]);
    const sessions = new Map([
      ['team-m1', { info: { cwd: 'D:\\AIWork\\demo' } }],
      ['team-ro', { info: { cwd: 'D:\\AIWork\\demo' } }],
      ['grp-default', { info: { cwd: 'D:\\AIWork\\demo', meetingId: 'room-default' } }],
      ['grp-safe', { info: { cwd: 'D:\\AIWork\\demo', meetingId: 'room-safe' } }],
      ['grp-open', { info: { cwd: 'D:\\AIWork\\demo', meetingId: 'room-open' } }],
    ]);
    const service = {
      teamOfMember: sid => {
        if (sid === 'team-m1') return { team: { leadSid: 'lead-1' }, member: { memberId: 'm1', sid, access: 'write', cwd: 'D:\\AIWork\\demo', joinedAt: 1 } };
        if (sid === 'team-ro') return { team: { leadSid: 'lead-1' }, member: { memberId: 'm-ro', sid, access: 'read', cwd: 'D:\\AIWork\\demo', joinedAt: 1 } };
        return null;
      },
      notifyLead() {},
    };
    const guard = createMemberGuard({
      getTeamService: () => service,
      getSession: sid => sessions.get(sid) || null,
      getMeeting: mid => meetings.get(mid) || null,
      getConfig: () => config,
      hubDataDir: dir,
      isolated: true,
      defaultPermissionMode: 'open',
      logger: { warn() {} },
    });

    const bypassCmd = { toolName: 'Bash', toolInput: { command: 'echo $(taskkill /IM electron.exe)' }, cwd: 'D:\\AIWork\\demo' };

    // 1) 老用户未配置（config={}）：默认开放全部权限，普通可写组队与群聊成员均放行；但显式只读审查成员（access='read'/readOnly）仍严格拦截写入！
    assert.equal(guard.resolvePermissionMode({ sessionId: 'team-m1' }), 'open');
    assert.equal((await guard.check({ sessionId: 'team-m1', ...bypassCmd })).decision, 'allow');
    assert.equal((await guard.checkCard({ sessionId: 'grp-default', meetingId: 'room-default', ...bypassCmd })).decision, 'allow');
    const roWrite = { toolName: 'Write', toolInput: { file_path: 'D:\\AIWork\\demo\\a.txt' }, cwd: 'D:\\AIWork\\demo' };
    assert.equal((await guard.check({ sessionId: 'team-ro', ...roWrite })).decision, 'deny', '默认开放模式下只读审查成员仍必须拦写文件');
    assert.equal((await guard.checkCard({ sessionId: 'team-ro', ...roWrite })).decision, 'deny', '默认开放模式下只读卡片成员仍必须拦写文件');
    assert.equal((await guard.checkCard({ sessionId: 'team-m1', readOnly: true, audit: true, ...roWrite })).decision, 'deny', '组队卡片传 readOnly=true 时仍必须拦写文件');
    assert.equal((await guard.checkCard({ sessionId: 'grp-default', meetingId: 'room-default', readOnly: true, ...roWrite })).decision, 'allow', 'E7 群聊成员忽略旧讨论群残留 readOnly 标记，保持可写');
    const noServiceGuard = createMemberGuard({ getTeamService: () => null, getSession: () => null, getConfig: () => ({}), hubDataDir: dir, isolated: true, defaultPermissionMode: 'open', logger: { warn() {} } });
    assert.equal((await noServiceGuard.checkCard({ sessionId: 'orphan-1', ...roWrite })).decision, 'deny', '无组队服务且无 meetingId 时不得被 open 短路放行');

    // 2) 全局默认开放，但某个群单独开启「安全模式」→ 该群成员被拦截
    assert.equal(guard.resolvePermissionMode({ meetingId: 'room-safe' }), 'safe');
    const safeRoomVerdict = await guard.checkCard({ sessionId: 'grp-safe', meetingId: 'room-safe', ...bypassCmd });
    assert.equal(safeRoomVerdict.decision, 'deny');

    // 3) 全局手动切换「安全模式」→ 组队成员与跟随全局的群成员均被拦截（含命令替换绕过）
    config = { team: { memberPermissionMode: 'safe' } };
    assert.equal(guard.resolvePermissionMode({ sessionId: 'team-m1' }), 'safe');
    const teamSafeVerdict = await guard.check({ sessionId: 'team-m1', ...bypassCmd });
    assert.equal(teamSafeVerdict.decision, 'deny');
    const grpDefaultSafeVerdict = await guard.checkCard({ sessionId: 'grp-default', meetingId: 'room-default', ...bypassCmd });
    assert.equal(grpDefaultSafeVerdict.decision, 'deny');

    // 4) 全局安全模式下，单独设为「开放全部权限」的群仍放行
    assert.equal(guard.resolvePermissionMode({ meetingId: 'room-open' }), 'open');
    assert.equal((await guard.checkCard({ sessionId: 'grp-open', meetingId: 'room-open', ...bypassCmd })).decision, 'allow');

    // 5) 配置与主入口接线核验
    assert.equal(toMaskedConfig({}).teamMemberPermissionMode, 'open');
    assert.equal(toMaskedConfig({ team: { memberPermissionMode: 'safe' } }).teamMemberPermissionMode, 'safe');
    const saved = buildConfigJsonUpdate({ team: { autoApproveLeads: false } }, { teamMemberPermissionMode: 'safe' });
    assert.equal(saved.team.memberPermissionMode, 'safe');
    assert.equal(saved.team.autoApproveLeads, false, '保存权限模式不应覆盖自动批准开关');

    // 6) 群聊对象与持久化保留 memberPermissionMode
    const mm = new MeetingRoomManager();
    const created = mm.createMeeting({ title: '安全测试群', memberPermissionMode: 'safe' });
    assert.equal(created.memberPermissionMode, 'safe');
    const stateList = buildMeetingsForState([{ id: created.id, title: created.title }], mm);
    assert.equal(stateList[0].memberPermissionMode, 'safe');

    // 7) main.js 默认开放 & 设置/新建群聊入口存在
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.match(mainSrc, /createMemberGuard\([\s\S]*defaultPermissionMode:\s*'open'/);
    const htmlSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
    assert.match(htmlSrc, /id="cfg-team-member-permission-mode"/);
    const mcmSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'meeting-create-modal.js'), 'utf8');
    assert.match(mcmSrc, /id="mcm-member-permission-mode"/);
    // 审查 P1-4 回归：整群分支必须继承 memberPermissionMode
    const forkSrc = fs.readFileSync(path.join(ROOT, 'main', 'ipc', 'groupchat-fork-handlers.js'), 'utf8');
    assert.match(forkSrc, /memberPermissionMode:\s*meeting\.memberPermissionMode\s*\|\|\s*null/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 2. #3560：残缺快照（如 10→1）阻断静默删盘，正常单删与显式批量删不受影响
// =========================================================================
test('#3560 持久化护栏：10→1 残缺快照拒绝删文件，单删与显式批量删正常放行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persist-partial-'));
  const prevData = process.env.AI_HUB_DATA_DIR;
  const prevLegacy = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.AI_HUB_DATA_DIR = dir;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    const store = require('../core/session-store');
    const { handlePersistSessions } = require('../main/ipc/persistence-handlers');
    const ids = Array.from({ length: 10 }, (_, i) => `11111111-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
    for (const id of ids) store.saveSessionFile(id, { hubId: id, kind: 'codeagent', title: `会话-${id.slice(-2)}`, updatedAt: 100 });
    const sdir = path.join(dir, 'sessions');
    const fileCount = () => fs.readdirSync(sdir).filter(n => n.endsWith('.json')).length;
    assert.equal(fileCount(), 10);

    let lastIds = new Set(ids);
    let lastSessions = ids.map(hubId => ({ hubId, kind: 'codeagent', title: `会话-${hubId.slice(-2)}`, updatedAt: 100 }));
    const explicitlyDeleted = new Set();
    const explicitlyClosed = new Set();
    const removed = [];
    const deps = {
      sessionManager: {
        getSession: () => undefined,
        isSessionDeleted: id => explicitlyDeleted.has(id),
        isSessionClosed: id => explicitlyClosed.has(id),
        _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }),
      },
      sessionStore: store,
      stateStore: { save() {}, markRemovedSession(id) { removed.push(id); }, markRemovedMeeting() {} },
      meetingStore: { markDirty() {}, deleteMeetingFile() {}, cancelDirty() {} },
      meetingManager: { getAllMeetings: () => [], getMeeting: () => null, getMeetingMemberships: () => [] },
      getImmersiveByMeeting: () => ({}),
      getLastPersistedMeetingIds: () => new Set(),
      getLastPersistedMeetings: () => [],
      getLastPersistedSessionIds: () => lastIds,
      getLastPersistedSessions: () => lastSessions,
      setLastPersistedMeetingIds() {},
      setLastPersistedMeetings() {},
      setLastPersistedSessionIds: v => { lastIds = v; },
      setLastPersistedSessions: v => { lastSessions = v; },
      getLiveSession: () => null,
    };

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      // 场景 1：残缺快照（10 → 1，未显式删除）→ 拒绝落盘，10 个文件全部完好
      const partialOk = handlePersistSessions([lastSessions[0]], [], deps);
      assert.equal(partialOk, false, '10→1 残缺快照必须拒绝');
      assert.equal(fileCount(), 10, '残缺快照不得删除任何磁盘会话文件');
      assert.equal(removed.length, 0);

      // 场景 2：正常单个手动删除（10 → 9，即使未标 deleted）→ 放行
      const singleOk = handlePersistSessions(lastSessions.slice(0, 9), [], deps);
      assert.equal(singleOk, true, '单个会话删除必须放行');
      assert.equal(fileCount(), 9);
      assert.deepEqual(removed, [ids[9]]);

      // 场景 3：正常显式批量删除（9 → 1，经 delete-session 标记删除）→ 放行
      for (const id of ids.slice(1, 9)) explicitlyDeleted.add(id);
      const batchOk = handlePersistSessions([lastSessions[0]], [], deps);
      assert.equal(batchOk, true, '显式批量删除必须放行');
      assert.equal(fileCount(), 1);
      assert.equal(removed.length, 9);

      // 场景 4（审查 P0-1 回归）：连续关闭 2 个非可恢复会话（如 PowerShell）导致列表减少 2 个或归零 → 经 isSessionClosed 放行，不死锁后续保存
      lastIds = new Set([ids[0], ids[1]]);
      store.saveSessionFile(ids[1], { hubId: ids[1], kind: 'powershell', title: 'PS', updatedAt: 200 });
      explicitlyClosed.add(ids[0]);
      explicitlyClosed.add(ids[1]);
      const closeAllOk = handlePersistSessions([], [], deps);
      assert.equal(closeAllOk, true, '正常关闭全部非可恢复会话必须放行而不死锁持久化');
      assert.equal(fileCount(), 0);
    } finally {
      console.warn = origWarn;
    }
  } finally {
    if (prevData === undefined) delete process.env.AI_HUB_DATA_DIR; else process.env.AI_HUB_DATA_DIR = prevData;
    if (prevLegacy === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevLegacy;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. #3399：「去网页深聊」基础脱敏补齐且不误伤普通技术讨论
// =========================================================================
test('#3399 脱敏：覆盖 YAML token/api_token/export API_TOKEN/中文密码口令/Basic 认证，不误伤普通技术词', () => {
  const { sanitizeForExternalWeb } = require('../core/web-chat-handoff');
  const sensitive = [
    'token: eyJhbGciOiJIUzI1NiJ9.abcdef123456',
    'api_token: super_secret_987654',
    'export API_TOKEN=my_prod_token_8899',
    'Authorization: Basic dXNlcjpwYXNzMTIz',
    '{"Authorization": "Basic dXNlcjpwYXNz"}',
    'Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
    '密码：Hello@2026',
    '口令：Abc123456',
    '令牌：tok_abcdef1234',
  ].join('\n');
  const res = sanitizeForExternalWeb(sensitive);
  assert.doesNotMatch(res.text, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(res.text, /super_secret_987654/);
  assert.doesNotMatch(res.text, /my_prod_token_8899/);
  assert.doesNotMatch(res.text, /dXNlcjpwYXNzMTIz/);
  assert.doesNotMatch(res.text, /dXNlcjpwYXNz/);
  assert.doesNotMatch(res.text, /QWxhZGRpbjpvcGVuIHNlc2FtZQ==/);
  assert.doesNotMatch(res.text, /Hello@2026/);
  assert.doesNotMatch(res.text, /Abc123456/);
  assert.doesNotMatch(res.text, /tok_abcdef1234/);
  assert.ok(res.hits.secrets >= 9, `应命中全部 9 处敏感信息，实际 ${res.hits.secrets}`);

  // 零误伤：正常技术词、TS 类型声明与纯数字统计保持原样
  const safeProse = '本次对话 token 数量 500，token: 128000，token: string，token 用量：1200000，Basic authentication is supported，密码在设置里配置。';
  const safeRes = sanitizeForExternalWeb(safeProse);
  assert.equal(safeRes.text, safeProse, '普通技术讨论不应被误脱敏');
  assert.equal(safeRes.hits.secrets, 0);
});

// =========================================================================
// 4. #3525：删除群聊前刷盘失败不得静默跳过或送入过期快照
// =========================================================================
test('#3525 删群防丢：存在旧盘文件时 saveMeetingFile / flushDirtySync 失败必须阻断删除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-flush-'));
  const prevData = process.env.AI_HUB_DATA_DIR;
  const prevLegacy = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.AI_HUB_DATA_DIR = dir;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const meetingStore = require('../core/meeting-store');
  const origSaveMeeting = meetingStore.saveMeetingFile;
  try {
    const { MeetingRoomManager } = require('../core/meeting-room');
    const { registerMeetingIpc } = require('../main/ipc/meeting-handlers');
    const mm = new MeetingRoomManager();
    const meeting = mm.createMeeting({ title: '防丢测试群' });
    const sid = 'sub-member-1';
    mm.addSubSession(meeting.id, sid);

    // 预先落一份「旧盘文件」（模拟旧代码 meetingFileExists=true / existsSync=true 的绕过条件）
    fs.mkdirSync(path.join(dir, 'meetings'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'meetings', `${meeting.id}.json`), JSON.stringify({ id: meeting.id, title: '旧版标题', _timeline: [] }));
    fs.writeFileSync(path.join(dir, 'sessions', `${sid}.json`), JSON.stringify({ hubId: sid, title: '旧版成员' }));

    const handlers = new Map();
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn), on() {} };
    let flushErr = null;
    let saveSessErr = null;
    let closedCount = 0;
    const sessionStore = {
      flushDirtySync: () => { if (flushErr) throw flushErr; },
      saveSessionFile: () => { if (saveSessErr) throw saveSessErr; },
      loadSessionFile: () => ({ title: '成员' }),
      deleteSessionFile() {},
      cancelDirty() {},
    };
    const sessionManager = {
      getSession: id => (id === sid ? { id: sid, title: '最新成员' } : null),
      closeSession() { closedCount++; },
      markSessionDeleted() {},
      unmarkSessionDeleted() {},
      cancelRebuilds: () => () => {},
      _openOwners: () => null,
    };
    registerMeetingIpc(ipcMain, {
      getHubDataDir: () => dir,
      meetingManager: mm,
      sessionManager,
      sessionStore,
      stateStore: { markRemovedMeeting() {}, markRemovedSession() {} },
      groupchat: { flushPendingSave() {}, cleanup() {} },
      sendToRenderer() {},
      persistMeetingsNow() {},
      forgetPersistedSession() {},
      clearMeetingAutoResume() {},
      cancelMeetingTitleWork() {},
      getImmersiveByMeeting: () => ({}),
    });

    const closeMeeting = handlers.get('close-meeting');
    assert.ok(closeMeeting);

    // 用例 A：群聊文件已存在旧快照，但 saveMeetingFile 抛盘满错 → 阻断删除
    meetingStore.saveMeetingFile = () => { throw new Error('ENOSPC: no space left'); };
    const r1 = await closeMeeting({}, meeting.id, { confirmed: true });
    assert.equal(r1.ok, false, '群聊写盘失败必须阻断删除');
    assert.match(r1.message || '', /写|存|删|ENOSPC/);
    assert.ok(mm.getMeeting(meeting.id), '群聊必须保留在管理器中');
    assert.equal(closedCount, 0);

    // 用例 B：群聊写盘正常，但成员 flushDirtySync 与内存补写均失败（即使磁盘已有旧文件）→ 阻断删除
    meetingStore.saveMeetingFile = origSaveMeeting;
    flushErr = new Error('EACCES: busy');
    saveSessErr = new Error('EACCES: busy');
    const r2 = await closeMeeting({}, meeting.id, { confirmed: true });
    assert.equal(r2.ok, false, '成员刷盘失败必须阻断删除');
    assert.ok(mm.getMeeting(meeting.id), '成员刷盘失败后群聊必须保留');
    assert.equal(closedCount, 0);

    // 用例 C：恢复正常刷盘 → 正常删除进回收站
    flushErr = null;
    saveSessErr = null;
    const r3 = await closeMeeting({}, meeting.id, { confirmed: true });
    assert.equal(r3, true, '刷盘正常时删群应成功');
    assert.equal(mm.getMeeting(meeting.id), null);
  } finally {
    meetingStore.saveMeetingFile = origSaveMeeting;
    try { meetingStore.cancelDirty?.(); } catch {}
    if (prevData === undefined) delete process.env.AI_HUB_DATA_DIR; else process.env.AI_HUB_DATA_DIR = prevData;
    if (prevLegacy === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevLegacy;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. #3604：模型下拉菜单读取失败一次不得覆盖清空兜底列表
// =========================================================================
test('#3604 模型选择菜单：local-models 读取失败不写入空数组，仍显示兜底可选模型', async () => {
  const { createModelUiController } = require('../renderer/model-ui');
  const makeNode = (tag = 'div') => {
    const node = {
      tagName: tag.toUpperCase(), className: '', textContent: '', innerHTML: '', dataset: {}, style: {}, children: [],
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      appendChild(c) { this.children.push(c); return c; },
      remove() { this._removed = true; },
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ top: 100, bottom: 124, left: 200, right: 300, width: 100, height: 24 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: () => false,
    };
    return node;
  };
  const body = makeNode('body');
  const doc = {
    body,
    documentElement: { clientWidth: 1440, clientHeight: 900 },
    createElement: tag => makeNode(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = { innerWidth: 1440, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
  const origDoc = global.document, origWin = global.window;
  global.document = doc; global.window = win;
  try {
    const session = { id: 's-local', kind: 'codex', companyRoute: 'local', currentModel: { id: 'gpt-5.2', label: 'GPT-5.2' } };
    let nextCatalog = { ok: false, error: '连接超时' };
    const ui = createModelUiController({
      document: doc,
      ipcRenderer: { invoke: async ch => (ch === 'session:local-models' ? nextCatalog : { ok: true }) },
      sessions: new Map([[session.id, session]]),
      terminalPanelEl: makeNode('div'),
      getActiveSessionId: () => session.id,
      getModelOptions: () => [{ id: 'gpt-5.2', label: 'GPT-5.2' }, { id: 'gpt-5.3', label: 'GPT-5.3' }],
      escapeHtml: s => String(s ?? ''),
    });

    const badge = makeNode('button');
    await ui.showModelPicker(badge, session.id);
    assert.equal(session._localCliModelOptions, undefined, '失败时不得写入空数组覆盖兜底清单');
    const menu = body.children.at(-1);
    assert.ok(menu && menu.children.some(c => /GPT-5\.2/.test(c.textContent || c.innerHTML || '')), '失败后下拉菜单仍应展示兜底模型');

    // 下次成功读取到真实列表时正常更新
    nextCatalog = { ok: true, models: [{ id: 'local-custom', label: 'Local Custom' }] };
    await ui.showModelPicker(badge, session.id);
    assert.equal(session._localCliModelOptions.length, 1);
    assert.equal(session._localCliModelOptions[0].id, 'local-custom');
    ui.closeModelPicker();
  } finally {
    global.document = origDoc; global.window = origWin;
  }
});

// =========================================================================
// 6. #3609：外观/开场动画环境变量含非法 JSON 时降级不中断启动
// =========================================================================
test('#3609 启动防护：AI_HUB_APPEARANCE_SOURCES / AI_HUB_BOOT_SPLASH_SOURCES 非法 JSON 时安全降级', () => {
  const { registerAppearanceIpc } = require('../main/ipc/appearance-handlers');
  const { registerBootSplashIpc } = require('../main/ipc/boot-splash-handlers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-json-guard-'));
  const origWarn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const channels = new Set();
    const ipcMain = { handle: ch => channels.add(ch) };
    const fakeElectron = { net: { fetch: async () => ({ ok: false, status: 404 }) }, nativeImage: {}, dialog: {} };

    assert.doesNotThrow(() => registerAppearanceIpc(ipcMain, {
      dataDir: dir, env: { AI_HUB_APPEARANCE_SOURCES: '{broken-json' }, electron: fakeElectron,
    }));
    assert.doesNotThrow(() => registerBootSplashIpc(ipcMain, {
      dataDir: dir, env: { AI_HUB_BOOT_SPLASH_SOURCES: 'not-valid-json' }, isolated: true, electron: fakeElectron,
    }));
    // 审查 P1-3 回归：合法 JSON 但不是对象数组（如 {} 或 [null]）时同样降级不崩溃
    assert.doesNotThrow(() => registerAppearanceIpc(ipcMain, {
      dataDir: dir, env: { AI_HUB_APPEARANCE_SOURCES: '{}' }, electron: fakeElectron,
    }));
    assert.doesNotThrow(() => registerBootSplashIpc(ipcMain, {
      dataDir: dir, env: { AI_HUB_BOOT_SPLASH_SOURCES: '[null]' }, isolated: true, electron: fakeElectron,
    }));
    assert.ok(channels.has('appearance:get'), 'appearance IPC 应正常注册');
    assert.ok(channels.has('boot-splash:get'), 'boot-splash IPC 应正常注册');
    assert.ok(warns.some(w => w.includes('AI_HUB_APPEARANCE_SOURCES')));
    assert.ok(warns.some(w => w.includes('AI_HUB_BOOT_SPLASH_SOURCES')));
  } finally {
    console.warn = origWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 7. #3562：DSH 分支会话 ACP 断连时仍保留分支前继承历史
// =========================================================================
test('#3562 DSH 分支历史：ACP 断连兜底分支补调 withInheritedBranchTurns 保留父会话历史', async () => {
  const { parseSessionTranscript } = require('../main/ipc/transcript-handlers');
  const parentTurns = [
    { id: 'p-1', role: 'user', text: '分支前问题', ts: 1000 },
    { id: 'p-2', role: 'assistant', text: '分支前回答', ts: 1200 },
  ];
  const childTurns = [
    { id: 'c-1', role: 'user', text: '分支后问题', ts: 2000 },
    { id: 'c-2', role: 'assistant', text: '分支后回答', ts: 2200 },
  ];
  const parentSession = {
    id: 'dsh-parent', kind: 'deepseek-acp', runtimeBackend: 'acp', acpProfileId: 'deepseek-acp', createdAt: 900,
  };
  const childSession = {
    id: 'dsh-child', kind: 'deepseek-acp', runtimeBackend: 'acp', acpProfileId: 'deepseek-acp',
    branchSourceSessionId: 'dsh-parent', createdAt: 1500,
  };
  const nativeMap = new Map([
    ['dsh-parent', { runtime: { started: true }, start: async () => {}, readTranscript: () => parentTurns }],
    ['dsh-child', { runtime: { started: false }, start: async () => { throw new Error('ACP 连接已关闭'); }, readTranscript: () => childTurns }],
  ]);
  const deps = {
    sessionManager: {
      getSession: id => (id === 'dsh-child' ? childSession : id === 'dsh-parent' ? parentSession : null),
      getNativeSession: id => nativeMap.get(id) || null,
    },
    getPersistedSessions: () => [],
  };
  const res = await parseSessionTranscript({ hubSessionId: 'dsh-child', opts: {} }, deps);
  assert.equal(res.error, null);
  assert.match(res.connectionError, /ACP 连接已关闭/);
  assert.ok(res.turns.some(t => t.text === '分支前问题' && t.inherited === true && t.inheritedFrom === 'dsh-parent'), 'ACP 断连兜底必须包含分支前继承历史');
  assert.ok(res.turns.some(t => t.text === '分支后问题'), '同时保留子分支自身历史');
});

// =========================================================================
// 8. #3550 + #3602：W3 / 论坛后台隐藏窗口不进 Windows Alt+Tab，手动登录窗保持正常交互
// =========================================================================
test('#3550/#3602 幽灵窗口根治：后台隐藏 BrowserWindow 强制 skipTaskbar/focusable:false/frame:false 且关闭前先 hide，登录窗不受影响', async () => {
  const builtin = require('../main/w3-builtin-browser');
  const { createForumBrowser } = require('../main/company-forum-browser');

  const created = [];
  class FakeBaseWindow extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this._destroyed = false; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this.emit('closed'); }
  }
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this._destroyed = false;
      this.calls = [];
      const dbg = new EventEmitter();
      dbg.isAttached = () => this._dbgAttached;
      dbg.attach = () => { this._dbgAttached = true; };
      dbg.detach = () => { this._dbgAttached = false; };
      dbg.sendCommand = async () => ({});
      this.webContents = Object.assign(new EventEmitter(), {
        debugger: dbg,
        setAudioMuted() {},
        setWindowOpenHandler() {},
        getURL: () => 'https://example.internal/',
        executeJavaScript: async () => 0,
      });
      created.push(this);
    }
    setSkipTaskbar(v) { this.calls.push(['setSkipTaskbar', v]); }
    hide() { this.calls.push(['hide']); }
    show() { this.calls.push(['show']); }
    focus() { this.calls.push(['focus']); }
    isDestroyed() { return this._destroyed; }
    async loadURL() {}
    destroy() { this.calls.push(['destroy']); this._destroyed = true; this.emit('closed'); }
  }
  const fakeSession = {
    fromPartition: () => ({
      on() {}, removeListener() {},
      clearStorageData: async () => {},
      clearAuthCache: async () => {},
      cookies: { get: async () => [], set: async () => {}, flushStore: async () => {} },
      webRequest: { onBeforeRequest() {} },
    }),
  };
  const fakeElectron = { BrowserWindow: FakeBrowserWindow, BaseWindow: FakeBaseWindow, session: fakeSession };

  // 1) openBuiltinEphemeralPage（后台读 W3）
  const ephem = await builtin.openBuiltinEphemeralPage({ electron: fakeElectron });
  const ephemWin = created.at(-1);
  assert.equal(ephemWin.opts.show, false);
  assert.equal(ephemWin.opts.skipTaskbar, true);
  assert.equal(ephemWin.opts.focusable, false);
  assert.equal(ephemWin.opts.frame, false);
  assert.equal(ephemWin.opts.minimizable, false);
  assert.equal(ephemWin.opts.maximizable, false);
  assert.ok(ephemWin.calls.some(([fn, arg]) => fn === 'setSkipTaskbar' && arg === true));
  await ephem.close();
  const hideIdx = ephemWin.calls.findIndex(([fn]) => fn === 'hide');
  const destroyIdx = ephemWin.calls.findIndex(([fn]) => fn === 'destroy');
  assert.ok(hideIdx >= 0 && destroyIdx > hideIdx, '关闭隐藏窗口时应先 hide 再 destroy');

  // 2) launchBuiltinW3Browser visible=false（静默后台窗）vs visible=true（手动登录窗）
  const silentBrowser = await builtin.launchBuiltinW3Browser({ visible: false, electron: fakeElectron });
  const silentWin = created.at(-1);
  assert.equal(silentWin.opts.skipTaskbar, true);
  assert.equal(silentWin.opts.focusable, false);
  assert.equal(silentWin.opts.frame, false);
  await silentBrowser.close();

  const loginBrowser = await builtin.launchBuiltinW3Browser({ visible: true, electron: fakeElectron });
  const loginWin = created.at(-1);
  assert.equal(loginWin.opts.show, true, '可见登录窗必须照常显示');
  assert.notEqual(loginWin.opts.focusable, false, '可见登录窗必须可聚焦输入账号密码');
  assert.notEqual(loginWin.opts.frame, false, '可见登录窗保留正常窗口边框');
  await loginBrowser.close();

  // 3) company-forum-browser 后台隐藏抓数窗口同样补齐防幽灵属性
  const forum = createForumBrowser({ BrowserWindow: FakeBrowserWindow, BaseWindow: FakeBaseWindow, session: fakeSession, logger: { warn() {} } });
  const controller = new AbortController();
  controller.abort();
  await forum.evaluate({ url: 'https://example.internal', readyUrl: /example/, script: '1', signal: controller.signal });
  // 用 detail 实际创建并销毁一个隐藏窗（立刻返回）
  const evalPromise = forum.evaluate({ url: 'https://example.internal', readyUrl: /example/, script: '1', maxMs: 50, pollMs: 10 });
  const evalRes = await evalPromise;
  assert.equal(evalRes.ok, false);
  const forumHidden = created.at(-1);
  assert.equal(forumHidden.opts.show, false);
  assert.equal(forumHidden.opts.skipTaskbar, true);
  assert.equal(forumHidden.opts.focusable, false);
  assert.equal(forumHidden.opts.frame, false);
  assert.equal(forumHidden.isDestroyed(), true);
});

// =========================================================================
// 9. #3605：助理查当前运行会话时并入活跃 AI 群聊
// =========================================================================
test('#3605 助理查询运行会话：running_overview 与 list_sessions 均并入活跃 AI 群聊', async () => {
  const { createRunningOverview } = require('../core/running-overview');
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const NOW = Date.parse('2027-01-02T14:00:00+08:00');
  const sessions = [
    { id: 'solo-1', title: '普通会话', kind: 'codeagent', status: 'idle', lastOutputAt: NOW - 60_000, lastCompletedAt: NOW - 60_000 },
    { id: 'm1-a', title: '成员A', kind: 'claude', meetingId: 'mt-run', status: 'running', lastOutputAt: NOW - 5_000 },
    { id: 'm1-b', title: '成员B', kind: 'codex', meetingId: 'mt-run', status: 'idle', lastOutputAt: NOW - 10_000 },
    { id: 'm2-a', title: '成员C', kind: 'codeagent', meetingId: 'mt-wait', status: 'running', needsUserInput: true, lastOutputAt: NOW - 15_000 },
  ];
  const meetings = [
    { id: 'mt-run', title: '架构评审群', groupChat: true, subSessions: ['m1-a', 'm1-b'], lastMessageTime: NOW - 5_000 },
    { id: 'mt-wait', title: '发版决策群', groupChat: true, subSessions: ['m2-a'], lastMessageTime: NOW - 15_000 },
    { id: 'mt-old', title: '历史旧群', groupChat: true, subSessions: [], lastCompletedAt: NOW - 10 * 3600_000 },
  ];
  const ro = createRunningOverview({
    getSessions: () => sessions,
    getMeetings: () => meetings,
    isAgentTurnActive: id => id === 'm1-a',
    now: () => NOW,
  });
  const snap = ro.get();
  const runRow = snap.rows.find(r => r.id === 'mt-run');
  const waitRow = snap.rows.find(r => r.id === 'mt-wait');
  assert.ok(runRow && runRow.isGroupChat && runRow.group === 'running', '活跃运行中的 AI 群聊必须出现在 running 分组');
  assert.equal(runRow.kind, 'AI 群聊');
  assert.match(runRow.state, /1\/2 位(?:成员在跑|回答中)/);
  assert.ok(waitRow && waitRow.isGroupChat && waitRow.group === 'waiting', '有成员等待输入的 AI 群聊必须出现在 waiting 分组');
  assert.ok(!snap.rows.some(r => r.id === 'mt-old'), '很久以前完成的历史旧群不应刷屏');
  assert.match(snap.text, /架构评审群｜AI 群聊/);

  // 助理 HubTools 的 list_sessions 返回 groupChats 且不破坏单会话列表
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubtools-gc-'));
  try {
    const a = { dir, now: () => NOW, changed() {}, state: () => ({ sessionId: 'assistant-1' }), toolsetFor: id => (id === 'desk-1' ? 'desk' : null) };
    const tools = new HubTools(a, {
      getAllSessions: () => sessions,
      getMeetings: () => meetings,
      isAgentTurnActive: id => id === 'm1-a',
      runningOverview: opts => ro.get(opts),
    });
    const listed = await tools.invoke({ name: 'list_sessions', arguments: {}, callerSessionId: 'desk-1' });
    assert.equal(listed.sessions.filter(s => s.type !== 'meeting').length, 1, '普通单会话列表保持独立');
    assert.ok(Array.isArray(listed.groupChats) && listed.groupChats.length >= 2);
    assert.equal(listed.groupChats.find(g => g.id === 'mt-run').state, 'running');
    assert.equal(listed.groupChats.find(g => g.id === 'mt-wait').state, 'stuck');
    const overview = await tools.invoke({ name: 'running_overview', arguments: {}, callerSessionId: 'desk-1' });
    assert.match(overview.overview, /架构评审群｜AI 群聊/);
    // 审查 P1-1 回归：侧栏「在跑一览」弹窗对 AI 群聊行输出 data-meeting-id 并路由到 selectMeeting
    const roUiSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'running-overview.js'), 'utf8');
    assert.match(roUiSrc, /data-meeting-id=/);
    assert.match(roUiSrc, /(?:selectMeeting|jumpMeeting)\(meetingId/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 10. #3363：/goal 进度浮层层级低于输入区浮层并在提问表单时避让「提交回答」
// =========================================================================
test('#3363 进度浮层避让：#subagent-progress-line 层级低于 .floating-input-bar 且提问表单展开时立即隐藏', () => {
  const pvCss = fs.readFileSync(path.join(ROOT, 'renderer', 'progress-view.css'), 'utf8');
  const acCss = fs.readFileSync(path.join(ROOT, 'renderer', 'styles', 'account-config-preview.css'), 'utf8');
  const subZ = Number(/#subagent-progress-line\s*\{[^}]*z-index:\s*(\d+)/.exec(pvCss)?.[1]);
  const stripZ = Number(/#session-progress-strip\s*\{[^}]*z-index:\s*(\d+)/.exec(pvCss)?.[1]);
  const inputZ = Number(/\.floating-input-bar\s*\{[^}]*z-index:\s*(\d+)/.exec(acCss)?.[1]);
  assert.ok(Number.isFinite(subZ) && Number.isFinite(stripZ) && Number.isFinite(inputZ));
  assert.ok(subZ < inputZ, `#subagent-progress-line z-index (${subZ}) 必须小于 .floating-input-bar (${inputZ})`);
  assert.ok(stripZ < inputZ, `#session-progress-strip z-index (${stripZ}) 必须小于 .floating-input-bar (${inputZ})`);
  assert.match(pvCss, /:has\([\s\S]*?\.codex-native-request[\s\S]*?\)\s*>\s*#subagent-progress-line\s*\{\s*display:\s*none;/);
});

// =========================================================================
// 11. #3599：深色模式下性能与组件下拉框（运行负载/保活会话数）显式高对比度且无新增硬编码色
// =========================================================================
test('#3599 深色模式下拉框：#cfg-background-section select/option 显式设深色底字且未破坏硬编码色基线', () => {
  const bgSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'background-features.js'), 'utf8');
  const mrCss = fs.readFileSync(path.join(ROOT, 'renderer', 'styles', 'memory-release-panel.css'), 'utf8');
  assert.doesNotMatch(bgSrc, /\.bg-tier select \{[^}]*background:\s*transparent;/, '运行负载下拉框不再使用 transparent 导致深色弹层白底白字');
  assert.doesNotMatch(bgSrc, /\.bg-keep select \{[^}]*background:\s*transparent;/, '保活会话数下拉框不再使用 transparent');
  assert.match(bgSrc, /:root:is\(\[data-theme='dark'\],\s*\[data-theme='frost'\]\)\s*#cfg-background-section select\s*\{[^}]*color-scheme:\s*dark;/);
  assert.match(bgSrc, /#cfg-background-section select option/);
  assert.match(mrCss, /:root:is\(\[data-theme='dark'\],\s*\[data-theme='frost'\]\)[^\{]*\.lo-keepalive[^\{]*\{[^}]*color-scheme:\s*dark;/);
});

// =========================================================================
// 12. #3618：精简模式弹窗遮挡关闭后 AI 网页可见性恢复与失败重试不永久空白
// =========================================================================
test('#3618 AI 网页遮挡恢复：弹窗关闭立即恢复可见、恢复 IPC 失败可自动重试且零尺寸布局过渡不误藏', async () => {
  const { createWebSessionsUi } = require('../renderer/web-sessions-ui');
  const listeners = new Map();
  const calls = [];
  let slotRect = { left: 280, top: 80, right: 1400, bottom: 880, width: 1120, height: 800 };
  let coveredByPopup = false;
  let failNextVisibleTrue = false;

  const makeEl = (tag = 'div') => {
    const el = {
      tagName: tag.toUpperCase(), id: '', className: '', hidden: false, style: {}, dataset: {},
      children: [], innerHTML: '', textContent: '',
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, on) { if (on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      setAttribute() {},
      addEventListener() {},
      append(...xs) { this.children.push(...xs); },
      getBoundingClientRect: () => slotRect,
      contains(target) { return target === el; },
      querySelector(sel) {
        if (sel === '.ws-slot') return (this._slot ||= makeEl('div'));
        if (sel === '.ws-status') return (this._status ||= makeEl('div'));
        if (sel === '.ws-who') return (this._who ||= makeEl('div'));
        return null;
      },
      querySelectorAll: () => [],
    };
    return el;
  };
  const body = makeEl('body');
  const popupNode = makeEl('div');
  let slotRef = null;
  const doc = {
    hidden: false,
    body,
    createElement: tag => {
      const el = makeEl(tag);
      if (tag === 'section') {
        const origQs = el.querySelector.bind(el);
        el.querySelector = sel => {
          const hit = origQs(sel);
          if (sel === '.ws-slot') slotRef = hit;
          return hit;
        };
      }
      return el;
    },
    getElementById: id => (id === 'terminal-panel' ? { getBoundingClientRect: () => ({ left: 280, top: 40, width: 1120, height: 840 }) } : null),
    querySelector: () => null,
    elementFromPoint: () => (coveredByPopup ? popupNode : slotRef),
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
  };
  const intervals = [];
  const win = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    localStorage: { getItem: () => '{}', setItem() {} },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: fn => { fn(); return 1; },
  };
  const origSetInterval = global.setInterval, origClearInterval = global.clearInterval;
  global.setInterval = fn => { intervals.push(fn); return intervals.length; };
  global.clearInterval = () => {};
  try {
    const ipc = {
      on() {},
      send() {},
      invoke: async (ch, payload) => {
        calls.push([ch, payload]);
        if (ch === 'web-sessions:visible' && payload?.visible === true && failNextVisibleTrue) {
          failNextVisibleTrue = false;
          return { ok: false, error: 'transient' };
        }
        return { ok: true, items: [{ id: 'w1', site: 'deepseek', siteName: 'DeepSeek', displayTitle: 'DeepSeek', status: 'ready' }], sites: [], identities: { main: '默认' } };
      },
    };
    const ui = createWebSessionsUi({ document: doc, window: win, ipcRenderer: ipc });
    await new Promise(r => setImmediate(r));
    await ui.open('w1');
    const tick = () => intervals.at(-1)?.();

    // 1) 零尺寸过渡帧不误判为遮挡
    slotRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    tick();
    assert.equal(calls.filter(([c]) => c === 'web-sessions:visible').length, 0);

    // 2) 精简模式弹窗盖住 → 隐藏网页视图
    slotRect = { left: 280, top: 80, right: 1400, bottom: 880, width: 1120, height: 800 };
    coveredByPopup = true;
    tick();
    await Promise.resolve();
    assert.deepEqual(calls.filter(([c]) => c === 'web-sessions:visible').at(-1), ['web-sessions:visible', { visible: false, slot: 'primary' }]);

    // 3) 弹窗关闭但第一次恢复 IPC 瞬时失败 → 必须回滚 occluded，下次检测到立即重发 visible:true 恢复显示
    coveredByPopup = false;
    failNextVisibleTrue = true;
    for (const fn of listeners.get('hub:rail-group-closed') || []) fn();
    await new Promise(r => setImmediate(r));
    tick();
    await new Promise(r => setImmediate(r));
    const visCalls = calls.filter(([c]) => c === 'web-sessions:visible').map(([, p]) => p.visible);
    assert.deepEqual(visCalls, [false, true, true], '首次恢复失败后必须重试并最终恢复 visible=true');
    ui.hidePanel({ notify: false });
  } finally {
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
  }
});
