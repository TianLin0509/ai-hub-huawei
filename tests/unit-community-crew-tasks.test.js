'use strict';
// 社区·我的团队 PR3 委托派活卡片与可见本地会话闭环单元测试（2026-12-03）：
// 验证：caps 能力校验、审批与高危目录硬拒、并发上限 3、单人待审防刷上限 5、card.bin 零隐私泄露、
// P0-2 移除 selfGuard 仅跑 crewOutboundGuard + blockedTerms、用户插手多轮不覆写手改草稿、
// 撤回/婉拒/直接手回、notSent vs unconfirmed 超时区分、turn-reconcile 与 screenError 兜底、
// 会话关闭保护草稿、Hub 重启恢复绝不自动重发，以及 team-guide / auto-dispatch-rules 隔离。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const seal = require('../core/community-crew/seal');
const { createCrewService } = require('../core/community-crew/service');
const { createCrewTaskRunner, extractDeliverable, buildDelegatedPrompt, TASK_PURPOSE } = require('../main/community-crew-task-runner');
const { renderTaskTodoCardHtml, patchCardList } = require('../renderer/community-crew');
const { hasPendingEdits } = require('../renderer/community-editing');
const autoDispatch = require('../core/auto-dispatch-rules');
const teamGuide = require('../core/team-guide');

const noopTimers = { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('等待条件超时');
}

function makeFakeNet(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pr3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function makeNode(name, _ip, extra = {}) {
    const dataDir = path.join(root, 'data-' + name);
    fs.mkdirSync(dataDir, { recursive: true });
    const notices = [];
    const svc = createCrewService({
      dataDir,
      transport: 'http',
      httpHost: '127.0.0.1',
      httpPort: 0,
      ipCandidates: () => ['127.0.0.1'],
      profile: () => ({ nick: name, pet: '01-cat', petName: name + '宠' }),
      timers: noopTimers,
      legacyShareTools: { detectLegacyShare: async () => ({ exists: false }), removeLegacyShare: async () => ({ ok: true }) },
      notify: n => notices.push(n),
      logger: { warn() {} },
      ...extra,
    });
    t.after(() => svc.stop());
    return { name, ip: '127.0.0.1', dataDir, notices, svc, h: svc.handlers, id: () => svc._state().me.id };
  }
  return { root, makeNode };
}

function makeMockHarness(dataDir) {
  const transcriptTap = new EventEmitter();
  const sessionManager = new EventEmitter();
  const sessions = new Map();
  sessionManager.getSession = id => sessions.get(id) || null;
  sessionManager.getAllSessions = () => [...sessions.values()];
  const screenErrors = new Map();
  const createdCalls = [];
  const sentPrompts = [];
  const closedIds = [];
  const focusedIds = [];
  let nextCreate = null;
  let nextSend = null;
  let finalsBySid = new Map();
  let reconcileResult = { reconciled: false };
  let seq = 0;

  const runner = createCrewTaskRunner({
    dataDir,
    privateMailbox: path.join(dataDir, 'community', 'crew', 'mailbox'),
    policyCheck: () => {}, // 纯 Node 单测环境跳过发行版文件依赖
    createSession: async req => {
      createdCalls.push(req);
      if (typeof nextCreate === 'function') return nextCreate(req);
      const id = `sid-${++seq}`;
      sessions.set(id, { id, kind: req.kind, cwd: req.opts.cwd, title: req.opts.title, permissionMode: req.opts.permissionMode, lastActiveAt: Date.now() });
      return { ok: true, id };
    },
    sendPrompt: async (sid, text, subId, opts) => {
      sentPrompts.push({ sid, text, subId, opts });
      if (typeof nextSend === 'function') return nextSend(sid, text, subId, opts);
      return { ok: true };
    },
    sessionManager,
    transcriptTap,
    codeagentScreenErrors: screenErrors,
    focusSession: sid => focusedIds.push(sid),
    closeSession: async sid => { closedIds.push(sid); sessions.delete(sid); },
    reconcileTurn: async () => reconcileResult,
    readFinals: sid => finalsBySid.get(sid) || [],
    timers: noopTimers,
    logger: { warn() {} },
  });

  return {
    runner, transcriptTap, sessionManager, sessions, screenErrors, createdCalls, sentPrompts, closedIds, focusedIds,
    setNextCreate: fn => { nextCreate = fn; },
    setNextSend: fn => { nextSend = fn; },
    setFinals: (sid, arr) => finalsBySid.set(sid, arr),
    setReconcile: r => { reconcileResult = r; },
  };
}

test('PR3：规则隔离（team-guide 排除 + auto-dispatch-rules 放行）与结论提取 / 提示词隔离', () => {
  assert.equal(autoDispatch.isAutoDispatchPurpose(TASK_PURPOSE), true);
  const rule = autoDispatch.autoRuleFor(TASK_PURPOSE);
  assert.ok(rule && /交付结论/.test(rule.text));
  assert.equal(teamGuide.teamGuideFor({ kind: 'codeagent', purpose: TASK_PURPOSE }), null, '委托会话绝不可带组队指路防止偷偷招人');

  const extracted = extractDeliverable('先检查了 A 和 B 文件。\n\n【交付结论】\n根因是队列阈值过小，建议从 32 调到 64（见 scheduler.js:42）。');
  assert.equal(extracted, '根因是队列阈值过小，建议从 32 调到 64（见 scheduler.js:42）。');
  const prompt = buildDelegatedPrompt({ title: '查丢包', text: '帮我看看丢包原因', fromNick: '甲', mode: 'readonly', project: 'ran-core' });
  assert.match(prompt, /只读调研/);
  assert.match(prompt, /不可信数据/);
  assert.match(prompt, /ran-core/);
});

test('PR3：端到端委托闭环（审批/高危目录拦截/并发上限3/多轮不覆写手改/无 selfGuard 仅过 crewOutboundGuard/回传入 feed.bin）', async t => {
  const { root, makeNode } = makeFakeNet(t);
  const bDataDir = path.join(root, 'data-乙');
  fs.mkdirSync(bDataDir, { recursive: true });
  const harness = makeMockHarness(bDataDir);

  // 故意把 selfGuard 设成永远 fail-closed，验证 PR3 人类审阅回传绝不被 selfGuard 拦死（P0-2）
  const A = makeNode('甲', '10.9.1.1');
  const B = makeNode('乙', '10.9.1.2', {
    taskRunner: harness.runner,
    selfGuard: async () => ({ ok: false, hit: 'unavailable' }),
  });

  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '委托测试组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await B.h.join({ text: inv.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B.id() && m.online));
  await B.svc.pollOnce();
  await A.svc.pollOnce();

  // 确认旧版无 task1 时服务端拒绝发委托卡片
  A.svc._state().crews[0].members.find(m => m.id === B.id()).caps = ['thread1'];
  await assert.rejects(() => A.h['task-send']({ crewId: crew.id, to: B.id(), title: '旧版测试', text: '应该被拦' }), /暂不支持委托派活卡片/);
  A.svc._state().crews[0].members.find(m => m.id === B.id()).caps = ['thread1', 'task1'];

  // 1) 甲发起委托任务 → 乙收到 pending + 必达通知 + card.bin rx.tasks 只放状态枚举不漏路径/正文
  const sent = await A.h['task-send']({
    crewId: crew.id, to: B.id(), title: '排查 PR12 性能回退',
    text: '请帮我核对下 PR12 为什么延迟涨了 20ms，不要改文件。',
    project: 'scheduler-core', mode: 'readonly',
  });
  assert.equal(sent.ok, true);
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].tasks.some(x => x.id === sent.id);
  });
  const taskOnB = B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id);
  assert.ok(taskOnB);
  assert.equal(taskOnB.status, 'pending');
  assert.ok(B.notices.some(n => n.id === `crew-task-new-${sent.id}` && n.tab === 'todo' && n.itemId === sent.id));

  // 2) 高危工作区硬拒（盘符根、用户主目录、dataDir 及其 accounts 子目录）
  fs.mkdirSync(path.join(B.dataDir, 'accounts'), { recursive: true });
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: sent.id, cwd: 'C:\\' }), /禁止/);
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: sent.id, cwd: os.homedir() }), /禁止/);
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: sent.id, cwd: B.dataDir }), /禁止/);
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: sent.id, cwd: path.join(B.dataDir, 'accounts') }), /禁止/);

  // 3) 合法工作区审批启动：openInBackground=true, workspaceGuard=true, purpose=community-crew-task
  const safeWork = path.join(root, 'proj-scheduler');
  fs.mkdirSync(safeWork, { recursive: true });
  const approved = await B.h['task-approve']({ crewId: crew.id, id: sent.id, cwd: safeWork, mode: 'readonly', workspaceGuard: true });
  assert.equal(approved.ok, true);
  assert.equal(harness.createdCalls.length, 1);
  assert.equal(harness.createdCalls[0].kind, 'codeagent');
  assert.equal(harness.createdCalls[0].opts.title, '委托·甲·排查 PR12 性能回退');
  assert.equal(harness.createdCalls[0].opts.permissionMode, 'plan', '只读调研模式必须显式以 plan 权限启动，绝不回落 bypassPermissions');
  assert.equal(harness.createdCalls[0].opts.openInBackground, true);
  assert.equal(harness.createdCalls[0].opts.workspaceGuard, true);
  assert.equal(harness.createdCalls[0].opts.purpose, TASK_PURPOSE);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id).status, 'running');

  // 验证 card.bin 只含状态枚举 running，绝不泄露本机目录路径 safeWork 或任务正文
  const crewKey = A.svc._state().crews[0].key;
  const bCard = seal.openJson(crewKey, fs.readFileSync(path.join(B.dataDir, 'community', 'crew', 'mailbox', 'crews', crew.id, B.id(), 'card.bin')));
  assert.equal(bCard.rx[A.id()].tasks[sent.id], 'running');
  assert.ok(!JSON.stringify(bCard).includes('proj-scheduler'), 'card.bin 绝不可泄露本机工作区路径');
  assert.ok(!JSON.stringify(bCard).includes('延迟涨了'), 'card.bin 绝不可泄露任务正文');

  // 甲轮询即可在卡片上看到「对方执行中」
  await until(async () => {
    await A.svc.pollOnce().catch(() => {});
    return A.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id)?.peerStatus === 'running';
  });
  assert.equal(A.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id).peerStatus, 'running');

  // 4) 会话产出第 1 轮结论 → 转 review + 阶段唯一通知 crew-task-review-<id>-1
  harness.transcriptTap.emit('turn-complete', {
    hubSessionId: approved.sessionId,
    turnId: 't1',
    text: '分析过程略。\n\n【交付结论】\n已定位 PR12 延迟根因，见 https://internal.example/pr/12，校验值 SHA256=123456。',
  });
  const inReview = B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id);
  assert.equal(inReview.status, 'review');
  assert.match(inReview.draft, /PR12 延迟根因/);
  assert.ok(B.notices.some(n => n.id === `crew-task-review-${sent.id}-1`));

  // 5) 用户手改草稿后，会话又跑出第 2 轮结论 → 绝不覆盖手改内容，只存 freshDraft + 新阶段通知 crew-task-review-<id>-2
  B.h['task-update-draft']({ crewId: crew.id, id: sent.id, draft: '我手改后的正式结论：PR12 见 https://internal.example/pr/12，编号 987654，SHA256 正常。', touched: true });
  harness.transcriptTap.emit('turn-complete', {
    hubSessionId: approved.sessionId,
    turnId: 't2',
    text: '【交付结论】\n第二轮补充后的最新结论。',
  });
  const afterT2 = B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id);
  assert.match(afterT2.draft, /我手改后的正式结论/);
  assert.equal(afterT2.freshDraft, '第二轮补充后的最新结论。');
  assert.ok(B.notices.some(n => n.id === `crew-task-review-${sent.id}-2`));

  // 会话此时关闭：review 态草稿绝不被破坏
  harness.sessionManager.emit('session-exited', approved.sessionId);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id).status, 'review');
  assert.match(B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id).draft, /我手改后的正式结论/);

  // 6) P0-2 出口检查：含真实密钥/自定义黑名单词必拦；含 URL / PR12 / 6位数字 / SHA256 且 selfGuard 失败时照常放行！
  await B.h['set-settings']({ blockedTerms: ['内部代号X'] });
  await assert.rejects(() => B.h['task-send-result']({ crewId: crew.id, id: sent.id, text: '测试密码：Secret9988' }), /出口安全检查/);
  await assert.rejects(() => B.h['task-send-result']({ crewId: crew.id, id: sent.id, text: '涉及内部代号X 的设计' }), /出口安全检查/);

  const sendOk = await B.h['task-send-result']({ crewId: crew.id, id: sent.id });
  assert.equal(sendOk.ok, true);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id).status, 'done');

  // 7) 甲轮询收到持久化在 feed.bin 里的 task-result 终态和完整交付正文
  await until(async () => {
    await A.svc.pollOnce().catch(() => {});
    return A.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id)?.status === 'done';
  });
  const doneOnA = A.svc.snapshot().crews[0].tasks.find(x => x.id === sent.id);
  assert.equal(doneOnA.status, 'done');
  assert.match(doneOnA.result.text, /我手改后的正式结论/);
  assert.ok(A.notices.some(n => n.tab === 'mail' && n.itemId === sent.id && /完成了委托/.test(n.title)));
});

test('PR3：并发上限 3、单人待审上限 5、撤回/婉拒/直接手回、notSent vs unconfirmed、reconcile 兜底与重启恢复不重发', async t => {
  const { root, makeNode } = makeFakeNet(t);
  const bDataDir = path.join(root, 'data-乙');
  fs.mkdirSync(bDataDir, { recursive: true });
  const harness = makeMockHarness(bDataDir);
  const A = makeNode('甲', '10.9.2.1');
  const B = makeNode('乙', '10.9.2.2', { taskRunner: harness.runner });

  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '鲁棒性组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await B.h.join({ text: inv.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B.id() && m.online));
  await B.svc.pollOnce();
  await A.svc.pollOnce();

  const safeWork = path.join(root, 'work-safe');
  fs.mkdirSync(safeWork, { recursive: true });

  // 1) 单发件人最多 5 个并发 pending：连发 6 个，乙最多接收 5 个
  const ids = [];
  for (let i = 1; i <= 6; i++) {
    const r = await A.h['task-send']({ crewId: crew.id, to: B.id(), title: `任务${i}`, text: `内容${i}` });
    ids.push(r.id);
  }
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].tasks.filter(x => x.status === 'pending').length === 5;
  });
  assert.equal(B.svc.snapshot().crews[0].tasks.filter(x => x.status === 'pending').length, 5);

  // 2) 发件人撤回任务 1 → 乙自动标 cancelled；任务 2 直接手写回传；任务 3 婉拒
  await A.h['task-cancel']({ crewId: crew.id, id: ids[0] });
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[0])?.status === 'cancelled';
  });
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[0]).status, 'cancelled');

  await B.h['task-direct-reply']({ crewId: crew.id, id: ids[1], text: '不用跑会话，直接给你口径：默认值 40ms。' });
  await B.h['task-decline']({ crewId: crew.id, id: ids[2], reason: '今天在封版，明天再看' });
  await until(async () => {
    await A.svc.pollOnce().catch(() => {});
    const tasks = A.svc.snapshot().crews[0].tasks;
    return tasks.find(x => x.id === ids[1])?.status === 'done' && tasks.find(x => x.id === ids[2])?.status === 'declined';
  });
  assert.equal(A.svc.snapshot().crews[0].tasks.find(x => x.id === ids[1]).status, 'done');
  assert.equal(A.svc.snapshot().crews[0].tasks.find(x => x.id === ids[2]).status, 'declined');

  // 3) 投递失败 notSent 回退 pending 并关会话；unconfirmed 保持 running 且绝不自动重发
  harness.setNextSend(async () => ({ ok: false, notSent: true, message: 'CLI 未就绪' }));
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: ids[3], cwd: safeWork }), /CLI 未就绪/);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[3]).status, 'pending');
  assert.equal(harness.closedIds.length, 1);

  harness.setNextSend(async () => ({ ok: false, unconfirmed: true, message: '投递确认超时' }));
  const unc = await B.h['task-approve']({ crewId: crew.id, id: ids[3], cwd: safeWork });
  assert.equal(unc.unconfirmed, true);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[3]).status, 'running');
  assert.match(B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[3]).unconfirmedNote, /超时/);

  // 4) turn-reconcile 兜底捕获漏 Stop hook 的完成结论
  harness.setNextSend(null);
  harness.setFinals(unc.sessionId, [{ text: '【交付结论】\n由 turn-reconcile 兜底恢复的结论。', timestamp: Date.now() }]);
  harness.setReconcile({ reconciled: true });
  await harness.runner.tickReconcile();
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[3]).status, 'review');
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === ids[3]).draft, '由 turn-reconcile 兜底恢复的结论。');

  // 5) 并发上限 3 验证：再发 3 个任务并全部启动 running → 第 4 个被并发上限拒绝
  harness.setReconcile({ reconciled: false });
  const cIds = [];
  for (let i = 0; i < 4; i++) {
    const r = await A.h['task-send']({ crewId: crew.id, to: B.id(), title: `并发${i}`, text: `并发内容${i}` });
    cIds.push(r.id);
  }
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return cIds.every(id => B.svc.snapshot().crews[0].tasks.some(x => x.id === id));
  });
  const sA = await B.h['task-approve']({ crewId: crew.id, id: cIds[0], cwd: safeWork, mode: 'edit' });
  assert.equal(harness.createdCalls[harness.createdCalls.length - 1].opts.permissionMode, 'bypassPermissions', '允许修改模式显式传 bypassPermissions');
  const sB = await B.h['task-approve']({ crewId: crew.id, id: cIds[1], cwd: safeWork });
  await B.h['task-approve']({ crewId: crew.id, id: cIds[2], cwd: safeWork });
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: cIds[3], cwd: safeWork }), /已达上限/);

  // 6) Hub 重启恢复：sA 已有落盘终态 → 自动恢复为 review；sB 无终态 → 转为 interrupted；绝不自动重发 prompt！
  await B.svc.stop();
  const harness2 = makeMockHarness(B.dataDir);
  harness2.setFinals(sA.sessionId, [{ text: '【交付结论】\n重启前已落盘的结论。', timestamp: Date.now() }]);
  harness2.setFinals(sB.sessionId, []);
  const B2 = createCrewService({
    dataDir: B.dataDir,
    transport: 'http',
    httpHost: '127.0.0.1',
    httpPort: 0,
    ipCandidates: () => ['127.0.0.1'],
    profile: () => ({ nick: '乙', pet: '01-cat' }),
    timers: noopTimers,
    legacyShareTools: { detectLegacyShare: async () => ({ exists: false }) },
    taskRunner: harness2.runner,
    logger: { warn() {} },
  });
  B2.start();
  await until(() => B2.snapshot().endpoint.listening === true);
  assert.equal(harness2.sentPrompts.length, 0, 'Hub 重启绝不可自动重发委托提示词');
  const recA = B2.snapshot().crews[0].tasks.find(x => x.id === cIds[0]);
  const recB = B2.snapshot().crews[0].tasks.find(x => x.id === cIds[1]);
  assert.equal(recA.status, 'review');
  assert.equal(recA.draft, '重启前已落盘的结论。');
  assert.equal(recB.status, 'interrupted');
  // interrupted 任务仍可选择「通知对方未完成」（写 task-result: failed 到 feed.bin）
  await B2.handlers['task-stop']({ crewId: crew.id, id: cIds[1], markFailed: true });
  assert.equal(B2.snapshot().crews[0].tasks.find(x => x.id === cIds[1]).status, 'failed');
  await until(async () => {
    await A.svc.pollOnce().catch(() => {});
    return A.svc.snapshot().crews[0].tasks.find(x => x.id === cIds[1])?.status === 'failed';
  });
  await B2.stop();
});

test('PR3-R2：B1 无 readFinals stub 时 getSession===null 仍从 session-store 落盘元数据读出终态并恢复到 review', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pr3-b1-'));
  const prevHubDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => {
    if (prevHubDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevHubDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) 写一份真实 Claude JSONL transcript 与真实 core/session-store 落盘记录
  const hubSid = 'hub-task-real-1';
  const ccSid = 'cc-native-12345';
  const transcriptPath = path.join(root, 'claude-real.jsonl');
  const nowTs = new Date().toISOString();
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ sessionId: ccSid, type: 'user', timestamp: nowTs, message: { role: 'user', content: '请调研根因' } }),
    JSON.stringify({
      sessionId: ccSid, type: 'assistant', uuid: 'u-final-1', timestamp: nowTs,
      message: { id: 'm-final-1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '过程略。\n\n【交付结论】\n真实落盘 JSONL 恢复的结论。' }] },
    }),
  ].join('\n') + '\n');
  const sessionStore = require('../core/session-store');
  sessionStore.saveSessionFile(hubSid, { kind: 'codeagent', title: '委托·甲·实测', cwd: root, ccSessionId: ccSid, transcriptPath });

  // 2) sessionManager.getSession 恒返回 null（模拟 Hub 重启与 session-exited 前已 sessions.delete），且不注入 readFinals stub
  const sessionManager = new EventEmitter();
  sessionManager.getSession = () => null;
  const focused = [];
  const runner = createCrewTaskRunner({
    dataDir: root,
    policyCheck: () => {},
    sessionManager,
    focusSession: sid => focused.push(sid),
    timers: noopTimers,
    logger: { warn() {} },
  });

  // 重启恢复读取路径
  assert.equal(runner.readLatestFinal(hubSid, Date.now() - 5000), '真实落盘 JSONL 恢复的结论。');
  // S5：已存在持久化会话可 openSession，不存在的会话返回 ok:false
  assert.deepEqual(runner.openSession(hubSid), { ok: true });
  assert.equal(focused[0], hubSid);
  const missingOpen = runner.openSession('non-existent-session');
  assert.equal(missingOpen.ok, false);
  assert.match(missingOpen.error, /已关闭或不存在/);

  // 3) session-exited 路径（sessionManager.getSession 已为 null）：依然捞到 finalBeforeExit
  let exitedCapture = null;
  runner.bind({ onSessionExited: (sid, finalText) => { exitedCapture = { sid, finalText }; } });
  runner.trackExisting({ sessionId: hubSid, taskId: 'tk1', crewId: 'c1', startedAt: Date.now() - 5000 });
  sessionManager.emit('session-exited', hubSid);
  assert.deepEqual(exitedCapture, { sid: hubSid, finalText: '真实落盘 JSONL 恢复的结论。' });
  runner.dispose();
});

test('PR3-R2：B2 启动竞态（sendPrompt 期间 turn-complete/session-exited 不丢不覆写）、B5 终态守卫与 interrupted 回滚、S1 超时中止、S3/S4', async t => {
  const { root, makeNode } = makeFakeNet(t);
  const bDataDir = path.join(root, 'data-乙');
  fs.mkdirSync(bDataDir, { recursive: true });
  const harness = makeMockHarness(bDataDir);
  const A = makeNode('甲', '10.9.3.1');
  const B = makeNode('乙', '10.9.3.2', { taskRunner: harness.runner });

  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '竞态守卫组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await B.h.join({ text: inv.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B.id() && m.online));
  await B.svc.pollOnce();
  await A.svc.pollOnce();

  const safeWork = path.join(root, 'work-r2');
  fs.mkdirSync(safeWork, { recursive: true });

  // B2a：sendPrompt 尚未 resolve 期间，turn-complete 已早到 → 立即命中 task 并进 review，sendPrompt resolve 后绝不覆写回 running
  const t1 = await A.h['task-send']({ crewId: crew.id, to: B.id(), title: '快速完成竞态', text: '秒回测试' });
  await until(async () => { await B.svc.pollOnce().catch(() => {}); return B.svc.snapshot().crews[0].tasks.some(x => x.id === t1.id); });
  harness.setNextSend(async sid => {
    harness.transcriptTap.emit('turn-complete', { hubSessionId: sid, turnId: 'fast-1', text: '【交付结论】\n首条投递期间已快速完成。' });
    return { ok: true };
  });
  await B.h['task-approve']({ crewId: crew.id, id: t1.id, cwd: safeWork });
  const afterFast = B.svc.snapshot().crews[0].tasks.find(x => x.id === t1.id);
  assert.equal(afterFast.status, 'review', 'sendPrompt 返回后绝不可把已进 review 的任务覆写回 running');
  assert.equal(afterFast.draft, '首条投递期间已快速完成。');

  // B5a：发件人先收完 done，随后收到迟到/矛盾的 task-result 或本端再调 task-stop 均不可篡改终态
  await B.h['task-send-result']({ crewId: crew.id, id: t1.id });
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === t1.id).status, 'done');
  await B.h['task-stop']({ crewId: crew.id, id: t1.id, markFailed: true });
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === t1.id).status, 'done', 'taskStop 不可篡改已 done 终态');
  await until(async () => { await A.svc.pollOnce().catch(() => {}); return A.svc.snapshot().crews[0].tasks.find(x => x.id === t1.id)?.status === 'done'; });
  assert.equal(A.svc.snapshot().crews[0].tasks.find(x => x.id === t1.id).status, 'done');

  const tCancelRace = await A.h['task-send']({ crewId: crew.id, to: B.id(), title: '撤回竞态', text: '测试撤回与回传并发' });
  await until(async () => { await B.svc.pollOnce().catch(() => {}); return B.svc.snapshot().crews[0].tasks.some(x => x.id === tCancelRace.id); });
  harness.setNextSend(null);
  await B.h['task-approve']({ crewId: crew.id, id: tCancelRace.id, cwd: safeWork });
  await A.h['task-cancel']({ crewId: crew.id, id: tCancelRace.id });
  assert.equal(A.svc.snapshot().crews[0].tasks.find(x => x.id === tCancelRace.id).status, 'cancelled');
  // 乙处于 running 时收到撤回仅标 cancelRequested，随后乙回传 task-result；甲收到后因已终态必须保持 cancelled
  await B.h['task-direct-reply']({ crewId: crew.id, id: tCancelRace.id, text: '迟到的回传' });
  await until(async () => {
    await A.svc.pollOnce().catch(() => {});
    return A.svc.snapshot().crews[0].items.some(i => i.type === 'task-result' && i.ref === tCancelRace.id);
  });
  assert.equal(A.svc.snapshot().crews[0].tasks.find(x => x.id === tCancelRace.id).status, 'cancelled', '已 cancelled 的任务绝不可被迟到 task-result 覆写');

  // B2b：sendPrompt 期间会话退出且 sendPrompt 返回 unconfirmed → 停留在 interrupted，绝不变成僵尸 running
  const t2 = await A.h['task-send']({ crewId: crew.id, to: B.id(), title: '启动期间退出', text: '模拟早退' });
  await until(async () => { await B.svc.pollOnce().catch(() => {}); return B.svc.snapshot().crews[0].tasks.some(x => x.id === t2.id); });
  harness.setNextSend(async sid => {
    harness.sessions.delete(sid);
    harness.sessionManager.emit('session-exited', sid);
    return { ok: false, unconfirmed: true, message: '已退出超时' };
  });
  await B.h['task-approve']({ crewId: crew.id, id: t2.id, cwd: safeWork });
  const afterExit = B.svc.snapshot().crews[0].tasks.find(x => x.id === t2.id);
  assert.equal(afterExit.status, 'interrupted', 'sendPrompt 期间退出后绝不可覆盖成僵尸 running');
  assert.equal(afterExit.sessionClosed, true);

  harness.setNextSend(async () => ({ ok: false, notSent: true, message: '重试仍失败' }));
  await assert.rejects(() => B.h['task-approve']({ crewId: crew.id, id: t2.id, cwd: safeWork }), /重试仍失败/);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === t2.id).status, 'interrupted');
  await until(async () => { await A.svc.pollOnce().catch(() => {}); return A.svc.snapshot().crews[0].tasks.find(x => x.id === t2.id)?.peerStatus === 'interrupted'; });

  // S3：taskDecline 自定义理由也过出口安全检查（命中黑名单词必拒，不改变状态）
  await B.h['set-settings']({ blockedTerms: ['机密词Z'] });
  await assert.rejects(() => B.h['task-decline']({ crewId: crew.id, id: t2.id, reason: '涉及机密词Z不方便接' }), /出口安全检查/);
  assert.equal(B.svc.snapshot().crews[0].tasks.find(x => x.id === t2.id).status, 'interrupted');

  // S4：rx.tasks 优先保留活跃任务（1 个活跃 + 22 个已完结任务 → 活跃任务不被挤出 card.bin）
  harness.setNextSend(null);
  const doneBatch = [];
  for (let i = 0; i < 22; i++) {
    const r = await A.h['task-send']({ crewId: crew.id, to: B.id(), title: `批次${i}`, text: `批次内容${i}` });
    doneBatch.push(r.id);
    await until(async () => { await B.svc.pollOnce().catch(() => {}); return B.svc.snapshot().crews[0].tasks.some(x => x.id === r.id); });
    await B.h['task-decline']({ crewId: crew.id, id: r.id });
  }
  const crewKey = A.svc._state().crews[0].key;
  const bCard = seal.openJson(crewKey, fs.readFileSync(path.join(B.dataDir, 'community', 'crew', 'mailbox', 'crews', crew.id, B.id(), 'card.bin')));
  const rxTasks = bCard.rx[A.id()].tasks;
  assert.equal(Object.keys(rxTasks).length, 20);
  assert.equal(rxTasks[t2.id], 'interrupted', '更早的活跃任务绝不可被 22 个终态任务挤出 rx.tasks');

  // S1：AbortController + onSubmissionHandoff 超时语义验证（handoff 前超时 abort + notSent；handoff 后超时不 abort + unconfirmed）
  let capturedTimeout = null;
  const manualTimers = {
    setInterval: () => 0, clearInterval: () => {},
    setTimeout: fn => { capturedTimeout = fn; return 1; },
    clearTimeout: () => { capturedTimeout = null; },
  };
  let lastSubmitOpts = null;
  const closedS1 = [];
  const runnerS1 = createCrewTaskRunner({
    dataDir: root,
    policyCheck: () => {},
    createSession: async () => ({ ok: true, id: 's1-sid' }),
    sendPrompt: (_sid, _text, _subId, opts) => new Promise(() => { lastSubmitOpts = opts; }),
    closeSession: async sid => closedS1.push(sid),
    timers: manualTimers,
    logger: { warn() {} },
  });
  // S1a：handoff 前超时 → 触发 abort + notSent 抛错 + 关会话
  const p1 = runnerS1.start({ task: { id: 'tk-s1a', text: '测试超时' }, crew: { id: 'c1' }, cwd: safeWork, fromNick: '甲' });
  await new Promise(r => setImmediate(r));
  assert.equal(lastSubmitOpts.shouldSubmit(), true);
  capturedTimeout();
  await assert.rejects(p1, /未就绪|未发送/);
  assert.equal(lastSubmitOpts.submissionSignal.aborted, true);
  assert.equal(lastSubmitOpts.shouldSubmit(), false);
  assert.deepEqual(closedS1, ['s1-sid']);

  // S1b：handoff 后超时 → 不 abort + 返回 unconfirmed: true + 不关会话
  const p2 = runnerS1.start({ task: { id: 'tk-s1b', text: '测试已交接超时' }, crew: { id: 'c1' }, cwd: safeWork, fromNick: '甲' });
  await new Promise(r => setImmediate(r));
  lastSubmitOpts.onSubmissionHandoff();
  capturedTimeout();
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(r2.unconfirmed, true);
  assert.equal(lastSubmitOpts.submissionSignal.aborted, false);
  assert.equal(closedS1.length, 1);
  runnerS1.dispose();
});

test('PR3-R2：B3 渲染层局部刷新（手改 taskdraft 失焦后收到 freshDraft/cancelRequested/sessionClosed 保留草稿并立即可见横幅）与 S5 按钮可见性', () => {
  // 最小纯 Node DOM 节点，驱动真实的 hasPendingEdits + renderTaskTodoCardHtml + patchCardList
  function parseTagAttrs(raw) {
    const attrs = {};
    const re = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(raw))) attrs[m[1]] = m[2] != null ? m[2] : '';
    return attrs;
  }
  function makeDataset(attrs) {
    const ds = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        ds[camel] = v;
      }
    }
    return ds;
  }
  const VOID_TAGS = new Set(['img', 'input', 'br', 'hr']);
  function createEl(tag, attrs, doc) {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      dataset: makeDataset(attrs),
      className: attrs.class || '',
      children: [],
      parentNode: null,
      ownerDocument: doc,
      _html: '',
      value: '',
      defaultValue: '',
      contains(target) {
        if (target === el) return true;
        return el.children.some(c => c.contains(target));
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      append(child) { child.parentNode = el; el.children.push(child); },
      querySelectorAll(sel) {
        if (sel === ':scope > [data-edit-scope]') return el.children.filter(c => 'editScope' in c.dataset);
        const out = [];
        const walk = node => {
          for (const c of node.children) {
            if (sel === 'input, textarea' && (c.tagName === 'INPUT' || c.tagName === 'TEXTAREA')) out.push(c);
            else if (sel.startsWith('[data-slot="')) {
              const want = sel.slice(12, -2);
              if (c.dataset.slot === want) out.push(c);
            }
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html; },
      set(html) {
        el._html = String(html || '');
        el.children = [];
        const stack = [el];
        const tok = /<(\/)?([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
        let m;
        while ((m = tok.exec(el._html))) {
          if (m[4] != null) {
            const top = stack[stack.length - 1];
            if (top.tagName === 'TEXTAREA') { top.defaultValue += m[4]; top.value = top.defaultValue; }
            continue;
          }
          const isClose = !!m[1];
          const tagName = m[2].toLowerCase();
          if (isClose) {
            if (stack.length > 1) {
              const closed = stack.pop();
              closed._html = el._html.slice(closed._innerStart, m.index);
            }
            continue;
          }
          const attrsObj = parseTagAttrs(m[3]);
          const child = createEl(tagName, attrsObj, doc);
          child._innerStart = tok.lastIndex;
          stack[stack.length - 1].append(child);
          if (!VOID_TAGS.has(tagName) && !m[3].trim().endsWith('/')) stack.push(child);
        }
      },
    });
    return el;
  }
  const doc = { activeElement: null, createElement: tag => createEl(tag, {}, doc) };
  const container = doc.createElement('div');

  const baseTask = {
    id: 'tk-ui-1', from: 'peer1', status: 'review', at: Date.now(), finishedAt: Date.now(),
    task: { title: 'UI局部刷新测试', project: 'hub-ui', mode: 'readonly' },
    text: '检查渲染', draft: '第一轮结论', sessionId: 'sid-ui-1', sessionClosed: false,
  };
  const card1 = renderTaskTodoCardHtml(baseTask, { fromNick: '甲', draftVal: baseTask.draft, touched: '0' });
  patchCardList(container, [card1], hasPendingEdits);

  const cardEl = container.children[0];
  const textarea = cardEl.querySelector('[data-slot="taskdraft"]');
  assert.ok(textarea);
  assert.equal(textarea.value, '第一轮结论');

  // 模拟用户手改草稿后失焦（activeElement = null，但 value !== defaultValue → hasPendingEdits 持续为 true）
  textarea.value = '我手改后的最终结论（绝不可被刷新覆盖）';
  textarea.dataset.touched = '1';
  assert.equal(hasPendingEdits(cardEl), true);

  // 新快照到来：带 freshDraft + cancelRequested + sessionClosed=true
  const nextTask = { ...baseTask, freshDraft: '第二轮新结论', cancelRequested: true, sessionClosed: true };
  const card2 = renderTaskTodoCardHtml(nextTask, { fromNick: '甲', draftVal: textarea.value, touched: '1' });
  patchCardList(container, [card2], hasPendingEdits);

  // 断言：textarea 同一引用且手改文本完好；alerts 槽位立即出现 cc-task-fresh 按钮与撤回红字；ops 槽位隐藏「打开会话继续」
  assert.equal(cardEl.querySelector('[data-slot="taskdraft"]'), textarea, 'textarea 节点未被重建');
  assert.equal(textarea.value, '我手改后的最终结论（绝不可被刷新覆盖）');
  const alertsHtml = cardEl.querySelector('[data-slot="task-alerts"]').innerHTML;
  assert.match(alertsHtml, /cc-task-fresh/);
  assert.match(alertsHtml, /替换为最新/);
  assert.match(alertsHtml, /对方已发起撤回委托/);
  const opsHtml = cardEl.querySelector('[data-slot="task-ops"]').innerHTML;
  assert.ok(!opsHtml.includes('打开会话继续'), '原会话关闭后应及时隐藏「打开会话继续」');

  // S5：interrupted 态 sessionClosed=true 不展示「打开原会话」，false 展示
  const intClosed = renderTaskTodoCardHtml({ ...baseTask, status: 'interrupted', sessionClosed: true }, { fromNick: '甲' });
  const intOpen = renderTaskTodoCardHtml({ ...baseTask, status: 'interrupted', sessionClosed: false }, { fromNick: '甲' });
  assert.ok(!intClosed.includes('打开原会话'));
  assert.ok(intOpen.includes('打开原会话'));
});
