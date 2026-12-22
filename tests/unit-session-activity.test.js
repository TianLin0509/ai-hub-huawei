'use strict';
// 回归测试：会话等待状态细分（等后台 / 定时待唤醒 / 等额度），覆盖 CodeAgent serve、DSH、Claude stream-json、PTY 与自愈额度承接。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isResidentShell,
  wakingTasks,
  backgroundOf,
  timerOf,
  quotaOf,
  activityOf,
  staleTaskCount,
  TIMER_GRACE_MS,
  STALE_TASK_MS,
} = require('../core/session-activity');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
const { liteSubtasksView } = require('../core/codeagent-serve-session');
const { parseResetAt } = require('../core/auto-resume/quota-reset');
const { QUOTA_WINDOW_FALLBACK_MS } = require('../core/session-runtime-issue');

test('isResidentShell / wakingTasks：排除单独常驻服务，保留一次性后台任务与 6 小时过期过滤', () => {
  const now = 1_700_000_000_000;
  assert.equal(isResidentShell({ type: 'local_bash', description: 'vite dev server' }), true);
  assert.equal(isResidentShell({ type: 'shell', description: 'tail -f logs/app.log' }), true);
  assert.equal(isResidentShell({ type: 'local_bash', description: 'npm test' }), false);

  // 单独一条常驻 shell 不算等后台
  assert.deepEqual(wakingTasks([{ id: '1', type: 'local_bash', description: 'npm run watch', startedAt: now - 10_000 }], now), []);
  // 单独一条一次性后台命令算等后台
  assert.equal(wakingTasks([{ id: '2', type: 'local_bash', description: 'npm test', startedAt: now - 10_000 }], now).length, 1);
  // 多条时常驻命令一起保留
  assert.equal(wakingTasks([
    { id: '1', type: 'local_bash', description: 'vite dev', startedAt: now - 10_000 },
    { id: '2', type: 'local_bash', description: 'npm test', startedAt: now - 5_000 },
  ], now).length, 2);
  // 超过 6 小时按丢通知过滤
  assert.deepEqual(wakingTasks([{ id: '3', type: 'local_bash', description: 'long job', startedAt: now - STALE_TASK_MS - 1000 }], now), []);
});

test('backgroundOf 覆盖 CodeAgent serve（background / liteWatch / liteSubtasks）、DSH、Claude stream-json 与 PTY', () => {
  const now = 1_700_000_000_000;

  // 1. CodeAgent serve：run_in_background 挂起的后台命令
  const caBg = {
    id: 'ca1', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: {
      state: 'completed', connection: 'connected',
      background: { since: now - 120_000, tasks: [{ id: 'bg-1', type: 'local_bash', description: '跑全量单测', startedAt: now - 120_000 }] },
    },
  };
  const r1 = backgroundOf(caBg, { state: 'completed' }, now);
  assert.equal(r1?.kind, 'bg');
  assert.equal(r1?.label, '跑全量单测');
  assert.equal(r1?.source, 'codeagent-background');

  // 2. CodeAgent serve：liteWatch 阻塞在 TaskOutput / BashOutput
  const caWatch = {
    id: 'ca2', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', status: 'running',
    nativeRuntime: {
      state: 'running', connection: 'connected',
      liteWatch: { phase: 'tool', tool: 'TaskOutput', since: now - 90_000, step: 'TaskOutput · 编译校验', turnId: 't1' },
    },
  };
  const r2 = backgroundOf(caWatch, { state: 'running' }, now);
  assert.equal(r2?.kind, 'bg');
  assert.equal(r2?.source, 'codeagent-lite-watch');
  assert.equal(r2?.label, 'TaskOutput · 编译校验');

  // 3. CodeAgent serve：liteSubtasks 在前台非正文期或阻塞于 Task 工具时标等后台；普通前台在跑不误标
  const caSubIdle = {
    id: 'ca3', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: {
      state: 'completed', connection: 'connected',
      liteSubtasks: { running: 1, items: [{ id: 'sub1', title: '子研究：查日志', step: '读文件', done: false, startedAt: now - 60_000 }] },
    },
  };
  assert.equal(backgroundOf(caSubIdle, { state: 'completed' }, now)?.source, 'codeagent-subtasks');

  const caSubWriting = {
    ...caSubIdle,
    status: 'running',
    nativeRuntime: { ...caSubIdle.nativeRuntime, state: 'running', liteWatch: null },
  };
  assert.equal(backgroundOf(caSubWriting, { state: 'running' }, now), null, '主会话在前台写回答时不抢占为等后台');

  const dshBg = {
    id: 'dsh1', kind: 'deepseek-acp', runtimeBackend: 'acp', status: 'running',
    channelState: { activeTool: { name: 'BashOutput', description: '等仿真脚本返回', startedAt: now - 45_000 } },
  };
  assert.equal(backgroundOf(dshBg, { state: 'running' }, now)?.source, 'channel-tool');

  // 5. Claude stream-json
  const claudeBg = {
    id: 'cl1', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'idle',
    nativeRuntime: {
      state: 'completed', connection: 'connected',
      background: { since: now - 30_000, tasks: [{ id: 't1', type: 'local_agent', description: '代码审查子代理', startedAt: now - 30_000 }] },
    },
  };
  assert.equal(backgroundOf(claudeBg, { state: 'completed' }, now)?.label, '代码审查子代理');
  // 有待批权限或待核对时不出等后台
  assert.equal(backgroundOf({ ...claudeBg, nativeRuntime: { ...claudeBg.nativeRuntime, requests: [{ id: 'req1' }] } }, { state: 'waiting' }, now), null);
  assert.equal(backgroundOf({ ...claudeBg, nativeRuntime: { ...claudeBg.nativeRuntime, state: 'unknown' } }, { state: 'unknown' }, now), null);

  // 6. PTY 后台任务（Stop hook）
  const ptyBg = {
    id: 'pty1', kind: 'claude', status: 'running', lastCompletedAt: now - 50_000,
    _claudeBackgroundTasks: [{ id: 'b1', type: 'local_bash', description: 'pytest -q', startedAt: now - 50_000 }],
  };
  assert.equal(backgroundOf(ptyBg, { state: 'running', source: 'claude-background-tasks', observedAt: now - 50_000 }, now)?.label, 'pytest -q');

  // 7. 休眠会话不出等后台
  assert.equal(backgroundOf({ ...caBg, status: 'dormant' }, { state: 'dormant' }, now), null);

  // 8. staleTaskCount 正确统计超 6 小时任务供缓存失效
  const expiredBg = {
    ...caBg,
    nativeRuntime: {
      ...caBg.nativeRuntime,
      background: { since: now - STALE_TASK_MS - 5000, tasks: [{ id: 'old', type: 'local_bash', description: 'old', startedAt: now - STALE_TASK_MS - 5000 }] },
    },
  };
  assert.equal(staleTaskCount(expiredBg, now), 1);
  assert.equal(backgroundOf(expiredBg, { state: 'completed' }, now), null);
});

test('timerOf 识别定时唤醒（ScheduleWakeup）、会话 Cron 与 Hub 唤醒器，过宽限期自动消失', () => {
  const now = 1_700_000_000_000;
  const wakeAt = now + 15 * 60_000;
  const sWake = {
    id: 't1', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { connection: 'connected', scheduledWakeup: { at: wakeAt, setAt: now, reason: '复查仿真进度' } },
  };
  assert.equal(timerOf(sWake, now)?.at, wakeAt);
  assert.equal(timerOf(sWake, wakeAt + TIMER_GRACE_MS - 1000)?.kind, 'timer');
  assert.equal(timerOf(sWake, wakeAt + TIMER_GRACE_MS + 1000), null, '过宽限期不再显示定时');

  const sCron = {
    id: 't2', kind: 'codeagent', status: 'idle',
    _claudeSessionCrons: [{ schedule: '*/30 * * * *' }],
  };
  assert.equal(timerOf(sCron, now)?.label, '定时任务 */30 * * * *');

  const sHubTimer = {
    id: 't3', kind: 'codeagent', status: 'dormant',
    _hubWakeTimer: { at: wakeAt, label: '巡检叫醒' },
  };
  assert.equal(timerOf(sHubTimer, now)?.source, 'hub-wake-timer', 'Hub 唤醒器在休眠态也显示');
});

test('quotaOf 识别 quotaWait、自动换号等待与第 1 项自愈额度（CodeAgent 4亿上限 / Claude 5h 上限）', () => {
  const start = Date.UTC(2026, 11, 22, 2, 0, 0); // 10:00 Asia/Shanghai
  // 1. Claude quotaWait armed / resuming
  const q1 = {
    id: 'q1', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'error',
    nativeRuntime: { state: 'failed', connection: 'connected', quotaWait: { status: 'armed', resetsAt: start + 3600_000, windowLabel: '5 小时' } },
  };
  assert.equal(quotaOf(q1, undefined, start)?.label, '等5 小时额度恢复');

  // 2. 自动换号等待
  const q2 = { id: 'q2', kind: 'claude', status: 'idle', claudeAutoSwitch: { status: 'switching' } };
  assert.equal(quotaOf(q2, undefined, start)?.resuming, true);

  // 3. 承接第 1 项：Claude 5h 额度文本在重置前归等额度，过重置+宽限后转回 null（由红点接管）
  const msg = "You've hit your 5-hour limit · resets 11:00am (Asia/Shanghai)";
  const resetAt = parseResetAt(msg, start);
  const q3 = {
    id: 'q3', kind: 'claude', status: 'error', lastError: msg,
    runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: start, completedAt: start, evidence: msg },
  };
  const q3Before = quotaOf(q3, q3.runtimeTruth, resetAt - 60_000);
  assert.equal(q3Before?.kind, 'quota');
  assert.equal(q3Before?.at, resetAt);
  assert.equal(q3Before?.derived, true);
  assert.equal(quotaOf(q3, q3.runtimeTruth, resetAt + 11 * 60_000), null, '过重置+宽限后不再算等额度');

  // 4. 承接第 1 项：CodeAgent 4 亿上限在 5h 窗口内归等额度，超 5h 后转回 null
  const q4Msg = 'API Error token消耗过快， 已达到4亿上限';
  const q4 = {
    id: 'q4', kind: 'codeagent', status: 'error', lastError: q4Msg,
    runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: start, completedAt: start, evidence: q4Msg },
  };
  assert.equal(quotaOf(q4, q4.runtimeTruth, start + 60_000)?.kind, 'quota');
  assert.equal(quotaOf(q4, q4.runtimeTruth, start + QUOTA_WINDOW_FALLBACK_MS + 1000), null);

  // activityOf 综合优先级
  assert.equal(activityOf(q4, q4.runtimeTruth, start + 60_000)?.kind, 'quota');
});

test('CodeAgentServeClient 采集 run_in_background、ScheduleWakeup、CronCreate 与 liteSubtasksView startedAt', () => {
  const client = new CodeAgentServeClient({ host: { remote: false }, cwd: 'D:/tmp' });
  let bgList = [];
  let wake = null;
  let crons = [];
  client.on('background-tasks', list => { bgList = list; });
  client.on('scheduled-wakeup', w => { wake = w; });
  client.on('session-crons', list => { crons = list; });

  // 启动后台命令
  client.onPart({
    type: 'tool', callID: 'c1', tool: 'Bash',
    state: { status: 'completed', input: { command: 'npm test', description: '运行回归测试', run_in_background: true }, output: 'Command running in background with ID: bg_42' },
  });
  assert.equal(bgList.length, 1);
  assert.equal(bgList[0].id, 'bg_42');
  assert.equal(bgList[0].description, '运行回归测试');

  // 收到 <task-notification> 完成通知后清理
  client.noteTaskNotification('<task-notification><task-id>bg_42</task-id><status>completed</status></task-notification>');
  assert.equal(bgList.length, 0);

  // ScheduleWakeup 排定时与取消
  client.onPart({
    type: 'tool', callID: 'c2', tool: 'ScheduleWakeup',
    state: { status: 'completed', input: { delaySeconds: 600, reason: '检查构建' }, output: 'scheduled' },
  });
  assert.ok(wake && wake.at > Date.now() && wake.reason === '检查构建');
  client.onPart({
    type: 'tool', callID: 'c3', tool: 'ScheduleWakeup',
    state: { status: 'completed', input: { stop: true }, output: 'stopped' },
  });
  assert.equal(wake, null);

  // CronCreate / CronDelete
  client.onPart({
    type: 'tool', callID: 'c4', tool: 'CronCreate',
    state: { status: 'completed', input: { cron: '*/15 * * * *', prompt: '巡检' }, output: 'cron_id: cr_9' },
  });
  assert.equal(crons.length, 1);
  assert.equal(crons[0].id, 'cr_9');
  client.onPart({
    type: 'tool', callID: 'c5', tool: 'CronDelete',
    state: { status: 'completed', input: { id: 'cr_9' }, output: 'deleted' },
  });
  assert.equal(crons.length, 0);

  // liteSubtasksView 透传 startedAt
  const view = liteSubtasksView([{ id: 's1', title: '子任务', step: '查日志', done: false, startedAt: 12345 }]);
  assert.equal(view.items[0].startedAt, 12345);
});

test('重档复审回归：多后台任务不误清、多通知块不串号、分片消息补全、一次性 Cron 到期清理与边界容错', () => {
  const client = new CodeAgentServeClient({ host: { remote: false, off() {} }, cwd: 'D:/tmp' });
  let bgList = [];
  let crons = [];
  client.on('background-tasks', list => { bgList = list; });
  client.on('session-crons', list => { crons = list; });

  // 1. 启动两个后台任务：TaskOutput 用 camelCase taskId 只清第一个，第二个必须留着
  client.onPart({
    type: 'tool', callID: 'b1', tool: 'Bash',
    state: { status: 'completed', input: { command: 'npm test', run_in_background: true }, output: 'background with ID: bg_1' },
  });
  client.onPart({
    type: 'tool', callID: 'b2', tool: 'Bash',
    state: { status: 'completed', input: { command: 'npm run build', run_in_background: true }, output: 'background with ID: bg_2' },
  });
  assert.equal(bgList.length, 2);
  client.onPart({
    type: 'tool', callID: 'k_noid', tool: 'KillShell',
    state: { status: 'completed', input: {}, output: 'killed' },
  });
  assert.equal(bgList.length, 2, 'KillShell 缺编号时禁止误清全部任务');

  client.onPart({
    type: 'tool', callID: 'o1', tool: 'TaskOutput',
    state: { status: 'completed', input: { taskId: 'bg_1' }, output: 'status: completed' },
  });
  assert.equal(bgList.length, 1);
  assert.equal(bgList[0].id, 'bg_2', '只清理 taskId 命中的 bg_1，保留 bg_2');

  // 2. 同一消息含两个 <task-notification> 块：块 1 running(bg_2)、块 2 completed(bg_3) 不得串号
  client.onPart({
    type: 'tool', callID: 'b3', tool: 'Bash',
    state: { status: 'completed', input: { command: 'pytest', run_in_background: true }, output: 'background with ID: bg_3' },
  });
  assert.equal(bgList.length, 2);
  client.noteTaskNotification(
    '<task-notification><task-id>bg_2</task-id><status>running</status></task-notification>\n'
    + '<task-notification><task-id>bg_3</task-id><status>completed</status></task-notification>',
  );
  assert.equal(bgList.length, 1);
  assert.equal(bgList[0].id, 'bg_2', '只清已完成块 bg_3，运行中块 bg_2 保留');

  // 3. 同一消息编号先到空内容、再补全 <task-notification>：必须触发清理
  client.onMessage({ id: 'u-late', role: 'user', payload: { message: { content: '' } } });
  assert.equal(bgList.length, 1);
  client.onMessage({ id: 'u-late', role: 'user', payload: { message: { content: '<task-notification><task-id>bg_2</task-id><status>completed</status></task-notification>' } } });
  assert.equal(bgList.length, 0, '同编号消息后补内容必须能清理已完成任务');

  // 4. 一次性 Cron（recurring: false）算好 nextAt/expiresAt，7 天后 timerOf 不再永久残留
  client.onPart({
    type: 'tool', callID: 'cr1', tool: 'CronCreate',
    state: { status: 'completed', input: { cron: '30 10 * * *', prompt: '发日报', recurring: false }, output: 'cron_id: once_1' },
  });
  assert.equal(crons.length, 1);
  assert.ok(crons[0].nextAt > 0 && crons[0].expiresAt > crons[0].nextAt, '一次性 Cron 必须带到期时间');
  const sOnce = {
    id: 's-once', kind: 'codeagent', codeagentRunMode: 'serve', status: 'idle',
    nativeRuntime: { state: 'completed', connection: 'connected', sessionCrons: crons },
  };
  assert.equal(timerOf(sOnce, crons[0].createdAt + 1000)?.kind, 'timer');
  assert.equal(timerOf(sOnce, crons[0].createdAt + 7 * 24 * 3600_000), null, '一次性 Cron 7 天后自动过期不再显示');

  // 5. client.fail() 清空后台与定时状态
  client.onPart({
    type: 'tool', callID: 'b4', tool: 'Bash',
    state: { status: 'completed', input: { command: 'sleep 99', run_in_background: true }, output: 'background with ID: bg_4' },
  });
  assert.equal(bgList.length, 1);
  client.fail(new Error('serve exited'));
  assert.equal(bgList.length, 0);
  assert.equal(crons.length, 0);

  // 6. quotaOf 同步过期：quotaWait armed 过重置+宽限后退出等额度
  const t0 = Date.UTC(2026, 11, 22, 4, 0, 0);
  const qExp = {
    id: 'q-exp', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'error',
    nativeRuntime: { state: 'failed', connection: 'connected', quotaWait: { status: 'armed', resetsAt: t0 + 3600_000, armedAt: t0 } },
  };
  assert.equal(quotaOf(qExp, { state: 'failed' }, t0 + 1800_000)?.kind, 'quota');
  assert.equal(quotaOf(qExp, { state: 'failed' }, t0 + 3600_000 + 11 * 60_000), null, 'quotaWait 过期后不再显示等额度');

  // 7. 常驻开发服务识别 + hook-payload 透传 startedAt + 边界容错（truth=null、at=NaN）
  assert.equal(isResidentShell({ type: 'shell', description: 'npm run dev' }), true);
  assert.equal(isResidentShell({ type: 'shell', description: 'Start Electron app' }), true);
  assert.equal(isResidentShell({ type: 'shell', description: 'uvicorn app:main --reload' }), true);
  assert.equal(isResidentShell({ type: 'shell', description: 'Run app in background' }), true);
  assert.equal(activityOf({ id: 'idle-null', status: 'idle' }, null), null, 'truth=null 不抛异常');
  assert.equal(timerOf({ id: 'nan-timer', status: 'idle', _hubWakeTimer: { at: Number.NaN, label: '坏时间' } }), null, 'at=NaN 不返回无限期定时');

  const { normalizeHookPayload } = require('../core/hook-payload');
  const hookBody = normalizeHookPayload('stop', JSON.stringify({
    background_tasks: [{ id: 'bg-t', type: 'shell', status: 'running', description: 'npm test', startedAt: 1_700_000_000_000 }],
  }), { sessionId: 's1', token: 'tok' });
  assert.equal(hookBody.backgroundTasks[0].startedAt, 1_700_000_000_000, 'hook-payload 保留 backgroundTasks.startedAt');
});
