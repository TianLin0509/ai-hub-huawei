'use strict';
// 群聊第一批：Kimi、千问进群（审查 20261210-审群聊五家 的 P0-1 / P0-2 / P0-3·P0-4 / P1-1 / P1-3 / P2-1）。
// 全部用真实运行时对象：真实 KimiTap 解析 wire 记录、真实回合监视器（createTurnCompletionWatcher）+ 群聊适配器结算、
// 真实千问终端会话类（QwenCliSession）按钩子事件发出回合结束，不读源码字符串。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createTurnCompletionWatcher } = require('../core/turn-completion-watcher');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gc-kq-'));
const settleWithin = (promise, ms) => Promise.race([promise.then(r => ({ settled: true, r })), new Promise(r => setTimeout(() => r({ settled: false }), ms))]);

function kimiBound(sid) {
  return { hubSessionId: sid, steps: new Map(), completedSteps: new Set(), turnText: '', streamingText: '', currentTurnId: null,
    lastUserText: '', currentPrompt: '', backgroundAgents: new Map(), wirePath: 'wire.jsonl' };
}
// 真实 KimiTap 解析一轮「提问 → 文字 → step.end」的 wire 记录，返回它发出的 turn-complete 事件。
function kimiTurn(tap, bound, { turnId, text, at }) {
  const events = [];
  const on = e => events.push(e);
  tap.on('turn-complete', on);
  try {
    tap._processRecord(bound, { type: 'turn.prompt', turnId, input: [{ type: 'text', text: '问题' }], timestamp: at - 100 });
    tap._processRecord(bound, { type: 'context.append_loop_event', timestamp: at - 50, event: { type: 'step.begin', uuid: 's-' + turnId, turnId } });
    tap._processRecord(bound, { type: 'context.append_loop_event', timestamp: at - 20, event: { type: 'content.part', stepUuid: 's-' + turnId, part: { type: 'text', text } } });
    tap._processRecord(bound, { type: 'context.append_loop_event', timestamp: at, event: { type: 'step.end', uuid: 's-' + turnId, finishReason: 'stop' } });
  } finally { tap.off('turn-complete', on); }
  return events;
}


// Kimi 这一版不进群（core/company-ai-policy.js GROUP_UNSUPPORTED_REASON.kimi），Kimi 群聊代码保留；
// 守护这些代码的单测临时放行 Kimi 进群，结束后还原。
function allowKimiGroupForTest(t) {
  // 只测成员启动前的参数。用可被定位的空文件表示已安装，登录检查处截停，不执行任何 CLI。
  const dir = tmp(), bin = path.join(dir, process.platform === 'win32' ? 'kimi.exe' : 'kimi');
  const saved = { AI_HUB_KIMI_PATH: process.env.AI_HUB_KIMI_PATH, PATH: process.env.PATH };
  fs.writeFileSync(bin, '', { mode: 0o700 });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.AI_HUB_KIMI_PATH = bin;
  process.env.PATH = [dir, saved.PATH].filter(Boolean).join(path.delimiter);
  const policy = require('../core/company-ai-policy');
  const original = policy.assertGroupKind;
  policy.assertGroupKind = kind => (/^kimi(?:-resume)?$/.test(String(kind || '')) ? undefined : original(kind));
  t.after(() => { policy.assertGroupKind = original; });
}

test('P0-2a Kimi：真实 KimiTap 的回合结束事件能被群聊监视器接受并结算（原来缺 signalSource，每轮都被拒收卡死）', async t => {
  const { KimiTap } = require('../core/kimi-transcript-tap');
  const kimi = new KimiTap({ pollMs: 50 });
  t.after(() => kimi.dispose?.());
  const tap = new EventEmitter();
  const now = Date.now();
  const attempt = { sid: 'kimi-1', kind: 'kimi', attemptId: 'gca-k1', startedAt: now - 1000, dispatchAt: now - 1000 };
  const rejected = [];
  const w = createTurnCompletionWatcher({ transcriptTap: tap, hubSessionId: 'kimi-1', kind: 'kimi', attempt, onEventRejected: e => rejected.push(e.reason) });
  t.after(() => { if (!w.isSettled()) w.skip(); });   // 收掉监视器的定时器和监听（复审 P2）
  const waiting = w.wait();
  const [event] = kimiTurn(kimi, kimiBound('kimi-1'), { turnId: 't1', text: '391', at: now });
  assert.ok(event, 'KimiTap 发出了 turn-complete');
  tap.emit('turn-complete', event);
  const out = await settleWithin(waiting, 500);
  assert.equal(out.settled, true, `应当结算，实际被拒：${rejected.join(',')}`);
  assert.equal(out.r.status, 'completed');
  assert.equal(out.r.text, '391');
  kimi.dispose?.();
});

test('P0-2b Kimi：上一轮晚到的回合结束事件（早于本轮派发 5 秒）不能被本轮当成回答', async t => {
  const { KimiTap } = require('../core/kimi-transcript-tap');
  const kimi = new KimiTap({ pollMs: 50 });
  t.after(() => kimi.dispose?.());
  const tap = new EventEmitter();
  const now = Date.now();
  const attempt = { sid: 'kimi-2', kind: 'kimi', attemptId: 'gca-k2', startedAt: now, dispatchAt: now };
  const rejected = [];
  const w = createTurnCompletionWatcher({ transcriptTap: tap, hubSessionId: 'kimi-2', kind: 'kimi', attempt, onEventRejected: e => rejected.push(e.reason) });
  t.after(() => { if (!w.isSettled()) w.skip(); });   // 收掉监视器的定时器和监听（复审 P2）
  const waiting = w.wait();
  const [stale] = kimiTurn(kimi, kimiBound('kimi-2'), { turnId: 't1', text: 'TURN_1_STALE_ANSWER', at: now - 5000 });
  tap.emit('turn-complete', stale);
  const out = await settleWithin(waiting, 300);
  assert.equal(out.settled, false, '旧轮答案不能结算本轮');
  assert.ok(rejected.includes('before_attempt_boundary'), `按时间下界拒收，实际：${rejected.join(',')}`);
  const [fresh] = kimiTurn(kimi, kimiBound('kimi-2'), { turnId: 't2', text: '本轮回答', at: now + 2000 });
  tap.emit('turn-complete', fresh);
  const done = await settleWithin(waiting, 500);
  assert.equal(done.settled, true);
  assert.equal(done.r.text, '本轮回答');
  kimi.dispose?.();
});

function fakeQwen(dir) {
  const pkg = path.join(dir, 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'cli.js'), '');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.29.6' }));
  return path.join(pkg, 'cli.js');
}
function withNode(fn) {
  const pi = require('../core/pi-cli-profile');
  const saved = pi.nodeFor;
  pi.nodeFor = () => process.execPath;
  try { return fn(); } finally { pi.nodeFor = saved; }
}
const OWN = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'http://127.0.0.1:18080/v1', dshApiKey: 'sk-own-test', dshApiModel: 'qwen3-coder' };

test('P0-1 千问：群成员不再落到没有回合结束信号的 qwen 终端；公司版走千问终端会话类 + Hub 线路，钩子 Stop 后群聊结算本轮回答', async t => {
  const profile = require('../core/qwen-acp-profile');
  const plan = profile.launchPlan('qwen', { meetingId: 'm1' }, { runtime: null }, OWN, { PATH: '' });
  assert.equal(plan.terminal, false, '群成员不能走 qwen 自己的 TUI（没有回合结束信号）');
  assert.equal(plan.groupHubCli, true, '没配老路的群成员走 Hub 线路的千问终端会话类');
  const dir = tmp();
  try {
    const env = { PATH: '', AI_HUB_QWEN_PATH: fakeQwen(dir) };
    const options = withNode(() => profile.buildQwenCliOptions('qwen', { id: 'hub-q1', cwd: dir, meetingId: 'm1', autonomous: true }, OWN, path.join(dir, 'data'), env));
    assert.equal(options.launch.command, process.execPath);
    assert.equal(options.launch.env.OPENAI_BASE_URL, 'http://127.0.0.1:18080/v1');
    assert.equal(options.approvalMode, 'yolo');
    const { QwenCliSession } = require('../core/qwen-cli-session');
    const session = new QwenCliSession(options);
    const tap = new EventEmitter();
    session.on('lifecycle', event => tap.emit(event.type, event));   // 生产里经 session-manager 的 codex-lifecycle 转给监视器
    const now = Date.now();
    const attempt = { sid: 'hub-q1', kind: 'qwen', attemptId: 'gca-q1', startedAt: now - 10, dispatchAt: now - 10 };
    const rejected = [];
    const w = createTurnCompletionWatcher({ transcriptTap: tap, hubSessionId: 'hub-q1', kind: 'qwen', attempt, onEventRejected: e => rejected.push(e.reason) });
    t.after(() => { if (!w.isSettled()) w.skip(); });   // 收掉监视器的定时器和监听（复审 P2）
    const waiting = w.wait();
    const chat = path.join(options.home, '.qwen', 'projects', 'w', 'chats', 'qs-1.jsonl');
    fs.mkdirSync(path.dirname(chat), { recursive: true }); fs.writeFileSync(chat, '');
    session.observe({ hook_event_name: 'SessionStart', session_id: 'qs-1', cwd: dir, transcript_path: chat });
    session.observe({ hook_event_name: 'UserPromptSubmit', session_id: 'qs-1', cwd: dir, prompt: '1+1=?', timestamp: new Date(now).toISOString() });
    session.observe({ hook_event_name: 'Stop', session_id: 'qs-1', cwd: dir, last_assistant_message: '2', timestamp: new Date(now + 500).toISOString() });
    const out = await settleWithin(waiting, 500);
    assert.equal(out.settled, true, `应当结算，实际被拒：${rejected.join(',')}`);
    assert.equal(out.r.status, 'completed');
    assert.equal(out.r.text, '2');
    session.closed = true;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P1-1 千问老用户：配了旧千问路线的群成员照旧走老路；只配了 DeepSeek Key + Token Plan 时默认不切到付费 DeepSeek', () => {
  const profile = require('../core/qwen-acp-profile');
  const dir = tmp();
  try {
    const entry = path.join(dir, 'cli.js'); fs.writeFileSync(entry, '');
    const legacy = { acp: { apiKey: 'tp-key', nodePath: process.execPath, providers: { qwen: { entryPath: entry, model: 'qwen3-coder-plus' } } } };
    assert.deepEqual(profile.launchPlan('qwen', { meetingId: 'm' }, {}, legacy, {}), { legacy: true, groupHubCli: false, terminal: false });
    // 按老路建的群成员（acpSid + 套餐线路编号）恢复时仍走老路，即使之后老路配置被删
    assert.equal(profile.launchPlan('qwen', { meetingId: 'm', acpSid: 'x', acpProfileId: 'tokenplan:qwen' }, {}, {}, {}).groupHubCli, false);
    // 按 Hub 线路建的群成员恢复时仍走 Hub 线路
    assert.equal(profile.launchPlan('qwen', { meetingId: 'm', acpSid: 'x', acpProfileId: 'qwen:tokenplan' }, {}, legacy, {}).groupHubCli, true);
    const routes = [
      { id: 'deepseek', provider: 'hub-deepseek', models: ['deepseek-flash'], defaultModel: 'deepseek-flash' },
      { id: 'tokenplan', provider: 'hub-tokenplan', models: ['qwen3.6-plus'], defaultModel: 'qwen3.6-plus' },
    ];
    assert.equal(profile.groupDefaultModel('', routes), 'hub-tokenplan/qwen3.6-plus', '没点名模型：不默认用按量付费的 DeepSeek');
    assert.equal(profile.groupDefaultModel('qwen-max-latest', routes), 'hub-tokenplan/qwen3.6-plus', '旧列表模型名：同样不切到 DeepSeek');
    assert.equal(profile.groupDefaultModel('hub-deepseek/deepseek-flash', routes), 'hub-deepseek/deepseek-flash', '用户点名 DeepSeek 照点名的走');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P0-3 / P0-4 / P1-3：pi、opencode、Hermes 这一版不进群（公司版白名单、建群可选种类都不含），负责人只能是挂得上编排工具的种类', () => {
  const policy = require('../core/company-ai-policy');
  const { GROUP_MEMBER_KINDS } = require('../core/ai-kinds');
  for (const kind of ['pi', 'opencode', 'hermes']) {
    assert.equal(policy.COMPANY_GROUP_KINDS.includes(kind), false, kind);
    assert.equal(GROUP_MEMBER_KINDS.includes(kind), false, kind);
    assert.ok(policy.GROUP_UNSUPPORTED_REASON[kind], `${kind} 写明暂不支持群聊的原因`);
  }
  for (const kind of ['kimi', 'qwen']) assert.ok(policy.COMPANY_GROUP_KINDS.includes(kind), kind);
});

test('P0-3 同源：终端里的 CLI 会话（千问等）点「强制结束」或 CLI 已空闲时，群聊这一轮当场结算，不留在思考中', async t => {
  // 真实的 dispatcher 包装逻辑依赖整套群聊；这里用真实回合监视器 + 真实千问会话类，按 dispatcher 对 isCliProvider 的同一判据调用。
  const { QwenCliSession } = require('../core/qwen-cli-session');
  const dir = tmp();
  try {
    fs.mkdirSync(path.join(dir, 'home', '.qwen'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'home', '.qwen', 'settings.json'), '{}');
    const session = new QwenCliSession({ id: 'hub-q2', kind: 'qwen', cwd: dir, home: path.join(dir, 'home'), launch: { command: process.execPath, args: ['x'], env: {} }, model: 'm' });
    assert.equal(session.isCliProvider, true);
    const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'groupchat', 'dispatcher.js'), 'utf8');
    // 包装函数本身从 dispatcher 里取出来执行（真实代码，不是正则断言）
    const start = src.indexOf('const settleNow = watcher.interrupt;');
    assert.ok(start > 0, 'dispatcher 给 CLI 会话的停止包装存在');
    const tap = new EventEmitter();
    const watcher = createTurnCompletionWatcher({ transcriptTap: tap, hubSessionId: 'hub-q2', kind: 'qwen', attempt: { sid: 'hub-q2', kind: 'qwen', attemptId: 'a', startedAt: Date.now() } });
    t.after(() => { if (!watcher.isSettled()) watcher.skip(); });   // 收掉监视器的定时器和监听（复审 P2）
    const waiting = watcher.wait();
    const body = src.slice(start, src.indexOf('watcher.interruptsNativeTurn = true;', start));
    const native = session; const warn = () => {};
    new Function('watcher', 'native', 'warn', body)(watcher, native, warn);   // eslint-disable-line no-new-func
    session.runtime.state = 'idle';
    watcher.interrupt('半截', 'force_settle', { signal: false });
    const out = await settleWithin(waiting, 300);
    assert.equal(out.settled, true, '强制结束当场结算');
    assert.equal(out.r.status, 'interrupted');
    session.closed = true;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P2-1 Kimi 就绪：状态栏要连续看满 4 秒，不被「画面稳定」提前放行；目录信任框挡住；登录提示后重新计时', () => {
  const d = require('../core/group-chat-cli-ready-detector');
  const screen = (n, extra = '') => `${'x'.repeat(700)}\n │ >  │\n yolo  K3   context: 0% (0/1M)  MCP: 1 connecting\n  ${'⠋⠙⠹⠸⠼⠴'[n % 6]} MCP server "docs" connecting…\n${extra}`;
  const realNow = Date.now;
  let t = 1_000_000;
  Date.now = () => t;
  try {
    let readyAt = null;
    for (let i = 0; i < 40 && readyAt === null; i++) { if (d.isReady('k-hold', 'kimi', screen(i), { lastOutputAt: t - 5000 })) readyAt = i * 200; t += 200; }
    assert.ok(readyAt >= 4000, `满 4 秒才就绪，实际 ${readyAt}ms`);
    let trusted = false;
    for (let i = 0; i < 40; i++) { trusted = trusted || d.isReady('k-trust', 'kimi', screen(i, '  Trust this project?\n  > Trust and continue\n'), { lastOutputAt: t - 5000 }); t += 200; }
    assert.equal(trusted, false, '目录信任框还在时不算就绪');
    // 登录提示出现过：之后状态栏再连续看满 4 秒才放行（计时从头算）
    let t0 = null, readyAfterLogin = null;
    for (let i = 0; i < 60 && readyAfterLogin === null; i++) {
      const login = i < 5 ? 'OAuth login expired\n' : '';
      const buf = i < 5 ? screen(i) + login : screen(i).replace(/OAuth login expired/g, '');
      if (i === 5) t0 = t;
      // 登录提示消失后 PTY 重画整屏（缓冲换成新的一屏）
      if (d.isReady('k-login', 'kimi', i < 5 ? buf : 'y'.repeat(700) + screen(i), { lastOutputAt: t - 5000 })) readyAfterLogin = t - t0;
      t += 200;
    }
    assert.ok(readyAfterLogin >= 4000, `登录提示后重新计满 4 秒，实际 ${readyAfterLogin}ms`);
  } finally { Date.now = realNow; d.cleanup('k-hold'); d.cleanup('k-trust'); d.cleanup('k-login'); }
});

test('D3 依赖缺失：千问、Kimi 起不来的报错旁边给「一键补装」，智谱给去设置的入口；安装失败说人话', () => {
  const { matchKnownIssue } = require('../core/known-issues');
  const qwen = require('../core/qwen-acp-profile');
  const kimiHint = require('../core/kimi-acp-profile').KIMI_INSTALL_HINT;
  const cases = [
    ['没有找到 Qwen Code。' + qwen.QWEN_INSTALL_HINT, 'known:cli-install:qwen'],
    ['Qwen Code 需要 Node.js 22 或更新版本，本机没有找到。' + qwen.QWEN_INSTALL_HINT, 'known:cli-install:qwen'],
    ['没有找到 Kimi Code。' + kimiHint, 'known:cli-install:kimi'],
    ['缺少原生 ZCode 后端路径', 'known:open-acp-settings'],
    ['请先安装 DSH CLI 终端运行环境：' + require('../core/dsh-cli-profile').describeRuntimeIssue({ state: 'none' }) + '。', 'known:dsh-repair'],
    ['DSH 需要本机的 Node.js 22 或更新版本，在常见目录里都没找到：请安装 Node.js 22+', 'known:dsh-repair'],
  ];
  for (const [details, act] of cases) {
    const hit = matchKnownIssue({ area: 'session-create', title: '新建会话失败', details });
    assert.equal(hit?.action?.act, act, details);
  }
  const { installFailureText } = require('../renderer/hub-error-card');
  assert.match(installFailureText('getaddrinfo ENOTFOUND mirrors.example.com'), /连不上公司内源.*重试/);
  assert.ok(installFailureText('x'.repeat(800)).length <= 121, '长日志截短');
});


// ===================== 复审（20261211-审Kimi千问进群-agy）补测：每条在 d186b8762 上失败 =====================

test('复审 P0-1 Kimi 连发：上一轮在本轮派发之后才结束，它的回答也不能被本轮收走；本轮自己的回答照常结算', async t => {
  const { TranscriptTap } = require('../core/transcript-tap');
  const tt = new TranscriptTap();
  t.after(() => tt.dispose?.());
  const bound = kimiBound('kimi-p');
  tt._kimi._bound.set('kimi-p', bound);
  const now = Date.now();
  // 第 1 轮开始了（还没结束）
  tt._kimi._processRecord(bound, { type: 'turn.prompt', turnId: '7', input: [{ type: 'text', text: '第一问' }], timestamp: now - 2000 });
  const stale = tt.kimiCurrentTurnId('kimi-p');
  assert.equal(stale, '7', '派发前记下 Kimi 正在跑的那一轮');
  const tap = new EventEmitter();
  const attempt = { sid: 'kimi-p', kind: 'kimi', attemptId: 'gca-p2', startedAt: now, dispatchAt: now, staleProviderTurnIds: [stale] };
  const rejected = [];
  const w = createTurnCompletionWatcher({ transcriptTap: tap, hubSessionId: 'kimi-p', kind: 'kimi', attempt, onEventRejected: e => rejected.push(e.reason) });
  t.after(() => { if (!w.isSettled()) w.skip(); });   // 收掉监视器的定时器和监听（复审 P2）
  const waiting = w.wait();
  const late = []; tt._kimi.on('turn-complete', e => late.push(e));
  // 第 1 轮在第 2 轮派发之后 1 秒才结束
  tt._kimi._processRecord(bound, { type: 'context.append_loop_event', timestamp: now + 500, event: { type: 'step.begin', uuid: 's7', turnId: '7' } });
  tt._kimi._processRecord(bound, { type: 'context.append_loop_event', timestamp: now + 600, event: { type: 'content.part', stepUuid: 's7', part: { type: 'text', text: 'TURN_1_ANSWER_391' } } });
  tt._kimi._processRecord(bound, { type: 'context.append_loop_event', timestamp: now + 1000, event: { type: 'step.end', uuid: 's7', finishReason: 'stop' } });
  tap.emit('turn-complete', late.pop());
  assert.equal((await settleWithin(waiting, 200)).settled, false, '上一轮的回答不能结算本轮');
  assert.ok(rejected.includes('stale_provider_turn'), rejected.join(','));
  const [own] = kimiTurn(tt._kimi, bound, { turnId: '8', text: '本轮 551', at: now + 3000 });
  tap.emit('turn-complete', own);
  const out = await settleWithin(waiting, 500);
  assert.equal(out.settled, true);
  assert.equal(out.r.text, '本轮 551');
});

// 真实群聊派发器 + 真实 TranscriptTap / KimiTap + 真实千问终端会话类；只把「往终端里发」换成记录发送时刻、按没发出立即结束。
function serialRoomFixture(t, { reply = () => ({ ok: false, notSent: true, reason: 'cli-not-ready' }), sendDelay = () => 0 } = {}) {
  const gc = require('../core/group-chat-orchestrator');
  const watcher = require('../core/group-chat-watcher');
  const answers = require('../core/group-answer-files');
  const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
  const { TranscriptTap } = require('../core/transcript-tap');
  const { QwenCliSession } = require('../core/qwen-cli-session');
  const origEnabled = answers.enabled, origInit = watcher.init, origSend = watcher.sendToPty;
  answers.enabled = () => false; watcher.init = () => {};
  const sends = [];
  watcher.sendToPty = async (sid, prompt) => {
    const wait = sendDelay(sid);
    if (wait && typeof wait.then === 'function') await wait;
    else if (wait) await new Promise(r => setTimeout(r, wait));
    sends.push({ sid, at: Date.now(), prompt });
    return reply(sid);
  };
  const dataDir = tmp();
  t.after(() => { answers.enabled = origEnabled; watcher.init = origInit; watcher.sendToPty = origSend; fs.rmSync(dataDir, { recursive: true, force: true }); });
  const tt = new TranscriptTap();
  t.after(() => tt.dispose?.());
  const bound = kimiBound('sid-kimi');
  tt._kimi._bound.set('sid-kimi', bound);
  fs.mkdirSync(path.join(dataDir, 'home', '.qwen'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'home', '.qwen', 'settings.json'), '{}');
  const qwen = new QwenCliSession({ id: 'sid-qwen', kind: 'qwen', cwd: dataDir, home: path.join(dataDir, 'home'), launch: { command: process.execPath, args: ['x'], env: {} }, model: 'm' });
  t.after(() => { qwen.closed = true; });
  const meeting = { id: 'meet-' + path.basename(dataDir), title: 'kq', groupChat: true, subSessions: ['sid-cx', 'sid-kimi', 'sid-qwen'],
    participants: [0, 1, 2], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }, { memberId: 'm3' }] };
  const kinds = { 'sid-cx': 'codex', 'sid-kimi': 'kimi', 'sid-qwen': 'qwen' };
  const gone = new Set();          // 休眠：真实 SessionManager 对休眠会话的 getSession 取不到
  const lastActivity = new Map();  // 终端最近一次输出时刻
  const getSession = sid => !gone.has(sid) && kinds[sid] ? { id: sid, kind: kinds[sid], title: kinds[sid], status: 'idle' } : undefined;
  const quiet = { log() {}, warn() {}, error() {} };
  const dispatcher = createGroupChatDispatcher({ meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null) },
    groupchat: { ...gc, buildSystemPromptText: () => '' }, getHubDataDir: () => dataDir, loadSessionMeta: sid => getSession(sid),
    sessionManager: { getSession, getGroupChatReady: () => true, writeToSession() {}, getNativeClaude: () => null, getNativeCodex: () => null,
      getGroupChatLastActivity: sid => lastActivity.get(sid) || 0,
      getNativeSession: sid => (sid === 'sid-qwen' ? qwen : null) },
    logger: quiet, sendToRenderer() {}, transcriptTap: tt, isCodexBaseKind: kind => kind === 'codex', maybeAutoTitleMeetingFromPrompt() {} });
  t.after(() => { try { dispatcher.interruptMeetingTurn(meeting.id); } catch {} });
  return { dispatcher, meeting, sends, tt, bound, qwen, gone, lastActivity };
}
const okSend = sid => ({ ok: true, sendStatus: 'submitted' });
const kimiSends = f => f.sends.filter(s => s.sid === 'sid-kimi').length;
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('复审 P1-1 方案 A：Kimi、千问上一轮没答完时新消息只对它自己排队，群里其他成员立刻收到；它答完后再发给它', { timeout: 20000 }, async t => {
  const f = serialRoomFixture(t);
  const now = Date.now();
  // Kimi 上一轮还在跑（wire 里有提问、还没出最终回答）；千问上一轮也在跑。
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '7', input: [{ type: 'text', text: '上一问' }], timestamp: now - 2000 });
  f.qwen.runtime.state = 'running';
  const started = Date.now();
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '大家好', recipientSids: ['sid-cx', 'sid-kimi', 'sid-qwen'] });
  await new Promise(r => setTimeout(r, 600));
  assert.deepEqual(f.sends.map(s => s.sid), ['sid-cx'], '其他成员立刻收到，Kimi、千问先不发');
  assert.ok(f.sends[0].at - started < 500, `其他成员不等 Kimi、千问：${f.sends[0].at - started}ms`);
  // 第二条消息只发给 Codex：不被还在排队的 Kimi、千问拖住（不整室排队）。
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '@codex 再问', recipientSids: ['sid-cx'] });
  await new Promise(r => setTimeout(r, 600));
  assert.equal(f.sends.filter(s => s.sid === 'sid-cx').length, 2, '下一条立刻发给 Codex');
  assert.ok(!f.sends.some(s => s.sid !== 'sid-cx'), 'Kimi、千问还在忙，仍然不发');
  await second;
  await turn;
  // 第三条发给全员：Kimi、千问答完上一轮之后才收到。
  const third = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第三问', recipientSids: ['sid-cx', 'sid-kimi', 'sid-qwen'] });
  await new Promise(r => setTimeout(r, 600));
  assert.ok(!f.sends.some(s => s.sid !== 'sid-cx'), 'Kimi、千问上一轮没答完不发');
  const releasedAt = Date.now();
  kimiTurn(f.tt._kimi, f.bound, { turnId: '7', text: '上一问的回答', at: Date.now() });
  f.qwen.runtime.state = 'idle';
  await third;
  const late = f.sends.filter(s => s.sid !== 'sid-cx');
  assert.deepEqual(late.map(s => s.sid).sort(), ['sid-kimi', 'sid-qwen'], '答完后两位都收到');
  assert.ok(late.every(s => s.at >= releasedAt), '在它们答完之后才发');
  // Kimi 被停下时 wire 不写回合结束：整房「停止」后当场算空闲，下一条不用干等。
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '9', input: [{ type: 'text', text: '又一问' }], timestamp: Date.now() });
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), true);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), false, '停止后不再排队等它');
});

test('复审 P0-2：千问终端还在启动（starting）时点停止，这一轮当场结算，不永远停在思考中', async t => {
  const { QwenCliSession } = require('../core/qwen-cli-session');
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'home', '.qwen'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'home', '.qwen', 'settings.json'), '{}');
  const session = new QwenCliSession({ id: 'hub-q3', kind: 'qwen', cwd: dir, home: path.join(dir, 'home'), launch: { command: process.execPath, args: ['x'], env: {} }, model: 'm' });
  t.after(() => { session.closed = true; });
  assert.equal(session.runtime.state, 'starting');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'groupchat', 'dispatcher.js'), 'utf8');
  const start = src.indexOf('const settleNow = watcher.interrupt;');
  const body = src.slice(start, src.indexOf('watcher.interruptsNativeTurn = true;', start));
  const tap = new EventEmitter();
  const watcher = createTurnCompletionWatcher({ transcriptTap: tap, hubSessionId: 'hub-q3', kind: 'qwen', attempt: { sid: 'hub-q3', kind: 'qwen', attemptId: 'a3', startedAt: Date.now() } });
  t.after(() => { if (!watcher.isSettled()) watcher.skip(); });   // 收掉监视器的定时器和监听（复审 P2）
  const waiting = watcher.wait();
  new Function('watcher', 'native', 'warn', body)(watcher, session, () => {});   // eslint-disable-line no-new-func
  watcher.interrupt('', 'user_interrupt', { signal: true });
  const out = await settleWithin(waiting, 300);
  assert.equal(out.settled, true, '启动中点停止当场结算');
  assert.equal(out.r.status, 'interrupted');
});

test('复审 P0-3：公司版 Kimi 没装（新建、建群、终端里找不到）三种原话都给「一键补装 Kimi Code」，建群失败栏能挂上这个按钮', () => {
  const { matchKnownIssue } = require('../core/known-issues');
  const texts = [
    '未找到 Kimi Code CLI。请到 Token 页「部门 API」安装 kimi',
    '未找到 Kimi Code CLI：终端里「kimi」无法识别',
    '无法将“kimi”项识别为 cmdlet、函数、脚本文件或可运行程序的名称',
  ];
  for (const details of texts) {
    const hit = matchKnownIssue({ area: 'session-create', title: '开群失败', details });
    assert.equal(hit?.action?.act, 'known:cli-install:kimi', details);
  }
  const card = require('../renderer/hub-error-card');
  assert.match(card.knownHtml({ area: 'session-create', title: '开群失败', details: texts[0] }), /data-hub-err-act="known:cli-install:kimi"/);
});

// 报错卡片按钮的假宿主（项目没有 jsdom）：只实现 runKnownAction 用到的几样。
// 最小的真实树形假 DOM：按钮放在一个父容器里，insertAdjacentElement / remove / nextElementSibling / querySelectorAll 都按树实算。
function fakeDom({ inModal = false, inBanner = false } = {}) {
  const clicks = [];
  class El {
    constructor(tag) { this.tag = tag; this.textContent = ''; this.disabled = false; this.className = ''; this.ownerDocument = doc; this.innerHTML = ''; this.hidden = false; this.parentElement = null; this.children = []; }
    get isConnected() { return !!this.parentElement || this === root; }
    get classList() { const self = this; return { contains: c => String(self.className).split(/\s+/).includes(c), add() {}, remove() {} }; }
    get nextElementSibling() { const sib = this.parentElement?.children; return sib ? sib[sib.indexOf(this) + 1] || null : null; }
    setAttribute() {}
    appendChild(node) { node.parentElement = this; this.children.push(node); return node; }
    insertAdjacentElement(_where, node) { const sib = this.parentElement.children; node.parentElement = this.parentElement; sib.splice(sib.indexOf(this) + 1, 0, node); return node; }
    remove() { const sib = this.parentElement?.children; if (sib) sib.splice(sib.indexOf(this), 1); this.parentElement = null; }
    querySelectorAll(sel) { const c = sel.replace(/^\./, ''); const out = []; const walk = n => { for (const k of n.children) { if (k.classList.contains(c)) out.push(k); walk(k); } }; walk(this); return out; }
    closest(sel) { return (inModal && sel === '.mcm-error') || (inBanner && sel === '.mr-gc-soft-alert-msg') ? {} : null; }
    click() { clicks.push(this.id || this.className); }
  }
  let create = null;
  const doc = { createElement: tag => new El(tag), querySelector: sel => (sel === '.mcm-create' ? create : null), getElementById: () => null };
  const root = new El('div');
  create = Object.assign(new El('button'), { className: 'mcm-create', id: 'mcm-create' });
  root.appendChild(create);
  const button = root.appendChild(new El('button')); button.textContent = '一键补装 Qwen Code';
  const statusNotes = () => root.querySelectorAll('.hub-known-status');
  return { doc, button, clicks, root, statusNotes };
}
const fakeIpc = result => ({ on() {}, removeListener() {}, invoke: async channel => (channel === 'cli-tools:install' ? result : null) });

test('复审 P1-1：一键补装失败的原因常驻在按钮旁、按钮变「重试」；取消说「已取消」；装好后自动接着开群', async () => {
  const card = require('../renderer/hub-error-card');
  const fail = fakeDom();
  await card.runKnownAction('known:cli-install:qwen', fail.button, { doc: fail.doc, win: {}, ipcRenderer: fakeIpc({ ok: false, error: 'getaddrinfo ENOTFOUND mirrors' }), closeOverlays() {} });
  assert.equal(fail.button.textContent, '重试');
  assert.equal(fail.button.disabled, false);
  assert.match(fail.button.nextElementSibling?.textContent || '', /没装成：连不上公司内源/);
  const cancel = fakeDom();
  await card.runKnownAction('known:cli-install:kimi', cancel.button, { doc: cancel.doc, win: {}, ipcRenderer: fakeIpc({ ok: false, error: null, cancelled: true }), closeOverlays() {} });
  assert.match(cancel.button.nextElementSibling?.textContent || '', /已取消安装/);
  const ok = fakeDom({ inModal: true });
  await card.runKnownAction('known:cli-install:qwen', ok.button, { doc: ok.doc, win: {}, ipcRenderer: fakeIpc({ ok: true }), closeOverlays() {} });
  assert.deepEqual(ok.clicks, ['mcm-create'], '装好后自动点「重试开群」');
  assert.match(ok.button.textContent, /已装好，正在重试开群/);
});

test('三审 P1-2：补装失败→重试又失败→重试装好：失败原因始终只有一条，装好后旧原因和残留进度条都清掉；群里「+ 成员」横幅装好后提示重新点', async () => {
  const card = require('../renderer/hub-error-card');
  const f = fakeDom();
  const ctx = ipc => ({ doc: f.doc, win: {}, ipcRenderer: ipc, closeOverlays() {} });
  await card.runKnownAction('known:cli-install:kimi', f.button, ctx(fakeIpc({ ok: false, error: 'getaddrinfo ENOTFOUND mirrors' })));
  assert.equal(f.statusNotes().length, 1);
  await card.runKnownAction('known:cli-install:kimi', f.button, ctx(fakeIpc({ ok: false, error: 'ENOSPC: no space left' })));
  assert.equal(f.statusNotes().length, 1, '重试再失败：只留最新一条原因，不叠');
  assert.match(f.statusNotes()[0].textContent, /磁盘空间不够/);
  assert.equal(f.root.querySelectorAll('.hub-error-dlp').length, 1, '上一次没收起的进度条在重试前清掉，只剩本次的');
  await card.runKnownAction('known:cli-install:kimi', f.button, ctx(fakeIpc({ ok: true })));
  assert.equal(f.statusNotes().length, 0, '装好后旧失败原因清掉');
  const banner = fakeDom({ inBanner: true });
  await card.runKnownAction('known:cli-install:qwen', banner.button, { doc: banner.doc, win: {}, ipcRenderer: fakeIpc({ ok: true }), closeOverlays() {} });
  assert.match(banner.button.textContent, /已装好，请重新点「\+ 成员」/);
});

test('复审 P1-2：Kimi 信任框画在状态栏上方（状态栏一直在它后面重画）也不算就绪', () => {
  const d = require('../core/group-chat-cli-ready-detector');
  const screen = n => `${'x'.repeat(700)}\n  Trust this project?\n  > Trust and continue\n    Exit\n │ >  │\n yolo  K3   context: 0.0% (0/1M)  ${'⠋⠙⠹⠸⠼⠴'[n % 6]}\n`;
  const realNow = Date.now;
  let t = 2_000_000;
  Date.now = () => t;
  try {
    let ready = false;
    for (let i = 0; i < 50 && !ready; i++) { ready = d.isReady('k-trust-above', 'kimi', screen(i), { lastOutputAt: t - 5000 }); t += 200; }
    assert.equal(ready, false);
  } finally { Date.now = realNow; d.cleanup('k-trust-above'); }
});

test('三审 P0：Kimi 新目录确认信任、清屏重画后能放行（旧信任框文字还留在缓冲里）', () => {
  const d = require('../core/group-chat-cli-ready-detector');
  const trust = `${'x'.repeat(700)}\n  Trust this project?\n  > Trust and continue\n    Exit\n │ >  │\n yolo  K3   context: 0.0% (0/1M)\n`;
  const normal = n => ` │ >  │\n yolo  K3   context: 0.0% (0/1M)  ${'⠋⠙⠹⠸⠼⠴'[n % 6]}\n`;
  const realNow = Date.now;
  let t = 3_000_000;
  Date.now = () => t;
  try {
    for (const [sid, clear] of [['k-trust-ok-2j', '\x1b[2J\x1b[H'], ['k-trust-ok-hj', '\x1b[H\x1b[J']]) {
      let buf = trust;
      assert.equal(d.isReady(sid, 'kimi', buf, { lastOutputAt: t - 5000 }), false, '信任框在时拦住');
      buf += clear;
      let readyAt = null; const t0 = t;
      for (let i = 0; i < 60 && readyAt === null; i++) {
        buf += normal(i);
        if (d.isReady(sid, 'kimi', buf, { lastOutputAt: t - 5000 })) readyAt = t - t0;
        t += 200;
      }
      assert.ok(readyAt !== null && readyAt >= 4000 && readyAt <= 5000, `${sid} 确认后约 4 秒放行，实际 ${readyAt}`);
      d.cleanup(sid);
    }
  } finally { Date.now = realNow; }
});

test('复审 P1-3：pi、opencode、Hermes 非公司版后端也拦；负责人只能是挂得上编排工具的种类', () => {
  const policy = require('../core/company-ai-policy');
  for (const kind of ['pi', 'opencode', 'hermes', 'pi-resume']) {
    assert.equal(policy.groupKindAllowed(kind), false, kind);
    assert.throws(() => policy.assertGroupKind(kind.replace(/-resume$/, '')), /暂不支持群聊/);
  }
  assert.deepEqual(require('../main/orchestration/service').MEMBER_KINDS, ['claude', 'codex', 'codeagent']);
});

test('复审 P1-4：非公司版同时有 DeepSeek Key 和 Token Plan 时，千问下拉与默认模型都不先选按量付费的 DeepSeek', () => {
  const qm = require('../core/qwen-acp-profile');
  const dir = tmp();
  try {
    const config = { deepseekApiKey: 'sk-test', acp: { apiKey: 'tp-test' } };
    const routes = qm.availableRoutes(config, { PATH: '' }, { dataDir: dir });
    if (!routes.some(r => r.id === 'tokenplan')) return;   // 这台机器的套餐目录没有模型：没有 Token Plan 线路可比
    assert.doesNotMatch(qm.defaultQwenModel(config, { PATH: '' }, { dataDir: dir }), /^hub-deepseek\//);
    assert.doesNotMatch(qm.qwenModelOptions(config, { PATH: '' }, { dataDir: dir })[0].id, /^hub-deepseek\//);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 复审二（m26 的 5 个探针转成单测：真实 dispatcher + TranscriptTap/KimiTap + 回合监视器，只把 sendToPty 换成记录发送）----

test('复审二 P0-1：刚发给 Kimi、wire 还没读到这一轮提问（0–500ms 轮询窗口 / 新会话没绑上记录）时连发，第二条排队，不收走第一条的回答', { timeout: 20000 }, async t => {
  const f = serialRoomFixture(t, { reply: okSend });
  const turn1 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第一问', recipientSids: ['sid-kimi'], turnTimeoutMs: 8000 });
  await sleep(150);
  assert.equal(kimiSends(f), 1);
  assert.equal(f.tt.kimiCurrentTurnId('sid-kimi'), null, '还没读到第一问的 wire 记录');
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), true, '发出那一刻就算在答');
  const turn2 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二问', recipientSids: ['sid-kimi'], turnTimeoutMs: 8000 });
  await sleep(600);
  assert.equal(kimiSends(f), 1, '第一问还没答完，第二问不发给 Kimi（原来立刻发，第一问的回答被第二问收走 TURN_1_STOLEN_BY_T2）');
  // 第一问的 wire 记录到了、答完了：第二问才发出。
  kimiTurn(f.tt._kimi, f.bound, { turnId: '1', text: 'TURN_1_ANSWER', at: Date.now() });
  await sleep(500);
  assert.equal(kimiSends(f), 2, '第一问答完后第二问发出');
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), true, '第二问刚发出，同样算在答');
  // 新会话还没绑上 wire 记录文件：发出即算忙；发送失败撤销记号。
  const fresh = new (require('../core/transcript-tap').TranscriptTap)();
  t.after(() => fresh.dispose?.());
  const mark = fresh.kimiMarkBusy('sid-new');
  assert.equal(fresh.kimiTurnBusy('sid-new'), true);
  fresh.kimiMarkIdle('sid-new', mark);
  assert.equal(fresh.kimiTurnBusy('sid-new'), false, '这条没发出去：撤销记号');
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await settleWithin(Promise.allSettled([turn1, turn2]), 3000);
});

test('复审二 P1-1a：排队的 Kimi 走迟到监视器、正在发送时用户又发新一条，旧一轮当场让位，新一轮不被卡住', { timeout: 20000 }, async t => {
  // m26 的写法：Codex 正常发出并很快答完，Kimi 才会走「排队后再发」的迟到监视器路径。
  let kimiGateOpen; const kimiGate = new Promise(r => { kimiGateOpen = r; });
  let kimiSendStarted; const kimiStarted = new Promise(r => { kimiSendStarted = r; });
  let kimiCalls = 0;
  const f = serialRoomFixture(t, {
    reply: sid => {
      if (sid === 'sid-cx') setTimeout(() => f.tt.emit('turn-complete', { hubSessionId: 'sid-cx', text: 'cx-ok', signalSource: 'task_complete', completedAt: Date.now() }), 30);
      return okSend(sid);
    },
    sendDelay: sid => {
      if (sid !== 'sid-kimi' || kimiCalls++ > 0) return 0;
      kimiSendStarted();
      return kimiGate;
    },
  });
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '7', input: [{ type: 'text', text: '上一问' }], timestamp: Date.now() });
  const turn2 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二问', recipientSids: ['sid-cx', 'sid-kimi'], turnTimeoutMs: 15000 });
  await sleep(300);
  kimiTurn(f.tt._kimi, f.bound, { turnId: '7', text: '上一问的回答', at: Date.now() });
  await kimiStarted;   // Kimi 排完队、正在发送第二问
  const turn3 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '@codex 第三问', recipientSids: ['sid-cx'], turnTimeoutMs: 15000 });
  await sleep(50);
  kimiGateOpen();
  const r2 = await settleWithin(turn2, 800);
  assert.equal(r2.settled, true, '第二问在 Kimi 发完后当场让位给新一条（原来 Kimi 的迟到监视器没被抢占，一直挂着）');
  const r3 = await settleWithin(turn3, 800);
  assert.equal(r3.settled, true, '第三问不被第二问拖住');
  assert.equal(f.sends.filter(s => s.sid === 'sid-cx').length, 2, 'Codex 两问都收到');
});

test('复审二 P1-1b：开发群 / 编排内部派发时 Kimi 在忙，快成员发出后立刻开始收回答，不等 Kimi', { timeout: 20000 }, async t => {
  const f = serialRoomFixture(t, { reply: okSend });
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '7', input: [{ type: 'text', text: '上一问' }], timestamp: Date.now() });
  const run = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '内部一问', recipientSids: ['sid-cx', 'sid-kimi'], silent: true, turnTimeoutMs: 8000 });
  await sleep(400);
  assert.deepEqual(f.sends.map(s => s.sid), ['sid-cx'], 'Kimi 在忙：只先发给 Codex');
  assert.ok(f.dispatcher.getActiveWatchers().has('sid-cx'), 'Codex 的回答监视器已开（原来要等 Kimi 答完才注册，Codex 先到的回答被丢、最后超时）');
  kimiTurn(f.tt._kimi, f.bound, { turnId: '7', text: '上一问的回答', at: Date.now() });
  await sleep(500);
  assert.equal(kimiSends(f), 1, 'Kimi 答完后再发给它');
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await settleWithin(run, 3000);
});

test('复审二 P1-2：单独停下 Kimi 当场清忙；排队等它时 Kimi 休眠了，这一轮立刻往下走，不干等 2 分钟', { timeout: 20000 }, async t => {
  const f = serialRoomFixture(t, { reply: okSend });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '问 Kimi', recipientSids: ['sid-kimi'], turnTimeoutMs: 15000 });
  await sleep(200);
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '3', input: [{ type: 'text', text: '问 Kimi' }], timestamp: Date.now() });
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), true);
  const attemptIds = new Set([...f.dispatcher.getActiveWatchersByAttempt().keys()]);
  assert.equal(attemptIds.size, 1);
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { attemptIds });
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), false, '单成员停止后 Kimi 不再算忙');
  await settleWithin(turn, 3000);
  // Kimi 又在答一轮，新消息排队等它；这时 Kimi 休眠了。
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '4', input: [{ type: 'text', text: '又一问' }], timestamp: Date.now() });
  const queued = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '再问', recipientSids: ['sid-kimi'], turnTimeoutMs: 15000 });
  await sleep(400);
  const before = kimiSends(f);
  f.gone.add('sid-kimi');
  const r = await settleWithin(queued, 1500);
  assert.equal(r.settled, true, '休眠后不再排队干等 2 分钟，这一轮当场结算');
  assert.equal(kimiSends(f), before, '不往已休眠的终端里写');
  const kimi = r.r.results.find(x => x.sid === 'sid-kimi');
  assert.equal(kimi.status, 'errored');
  assert.equal(kimi.promptDelivered, false);
  assert.match(String(kimi.reason), /休眠/, '人话原因：在休眠、这条没发给它');
});

test('复审二 P1-3：Kimi 跑长工具 / 慢思考超过 2 分钟没写 wire 记录，但终端一直有输出，仍算在答，新消息不粘进去', { timeout: 20000 }, async t => {
  const f = serialRoomFixture(t, { reply: okSend });
  f.tt._kimi._processRecord(f.bound, { type: 'turn.prompt', turnId: '5', input: [{ type: 'text', text: '跑测试' }], timestamp: Date.now() });
  f.bound.lastRecordAt = Date.now() - 125_000;   // 125 秒前最后一条记录（工具调用开始）
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), false, '只看记录：超过 2 分钟兜底算空闲');
  assert.equal(f.tt.kimiTurnBusy('sid-kimi', undefined, Date.now() - 1000), true, '终端 1 秒前还有输出：算在答');
  f.lastActivity.set('sid-kimi', Date.now());
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新消息', recipientSids: ['sid-kimi'], turnTimeoutMs: 8000 });
  await sleep(600);
  assert.equal(kimiSends(f), 0, '终端还在动：新消息排队，不粘进正在跑工具的 Kimi');
  // 终端也静默超过 2 分钟（用户在终端里按 ESC 停下）：兜底放行。
  f.lastActivity.set('sid-kimi', Date.now() - 125_000);
  await sleep(500);
  assert.equal(kimiSends(f), 1, '记录和终端都静默 2 分钟后放行');
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await settleWithin(turn, 3000);
});

// ---- 复审三（m26 rework4 探针转成单测）----

test('复审三 P1-1：发给 Kimi 后一直没读到提问记录时，「刚发出」只算 15 秒，终端转圈不续期；这一轮答完记号清掉（续接会话漏读提问也不再卡）', t => {
  const { TranscriptTap } = require('../core/transcript-tap');
  const tt = new TranscriptTap();
  t.after(() => tt.dispose?.());
  tt._kimi._bound.set('sid-k', kimiBound('sid-k'));
  tt.kimiMarkBusy('sid-k');
  assert.equal(tt.kimiTurnBusy('sid-k', undefined, Date.now()), true, '刚发出：算在答');
  tt._kimiSentAt.set('sid-k', Date.now() - 16_000);   // 16 秒前发出，一直没读到提问
  assert.equal(tt.kimiTurnBusy('sid-k', undefined, Date.now()), false, '终端在转圈（MCP 重连）也不再续期，队列不卡 30 分钟');
  // 续接会话从文件末尾读、漏掉了提问记录：Kimi 正常答完后不能还算在答。
  tt.kimiMarkBusy('sid-k');
  tt._kimi.emit('turn-complete', { hubSessionId: 'sid-k', text: '答完了', signalSource: 'kimi_wire_step_end', completedAt: Date.now() });
  assert.equal(tt.kimiTurnBusy('sid-k', undefined, Date.now()), false, '答完即清记号');
});

test('复审三 P1-2 / P2：Kimi 发送时会话已休眠、终端空写返回 stuck，按「没发出、恢复后重发」结算，不挂在思考中；stuck 也撤销「刚发出」记号', { timeout: 20000 }, async t => {
  let goneAfterSend = false;
  const f = serialRoomFixture(t, { reply: sid => {
    if (sid === 'sid-kimi' && goneAfterSend) f.gone.add('sid-kimi');
    return sid === 'sid-kimi' ? { ok: true, sendStatus: 'stuck' } : okSend(sid);
  } });
  // 会话活着、只是 stuck：照旧挂监视器（终端可能稍后收下），但不留「刚发出」记号把下一条卡住。
  const turn1 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第一问', recipientSids: ['sid-kimi'], turnTimeoutMs: 8000 });
  await sleep(200);
  assert.equal(kimiSends(f), 1);
  assert.equal(f.tt.kimiTurnBusy('sid-kimi'), false, 'stuck：撤销记号');
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await settleWithin(turn1, 3000);
  // 发送过程中会话休眠了（真机：空写 6 次后返回 stuck）：这一轮当场结算成「没发出」。
  goneAfterSend = true;
  const turn2 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二问', recipientSids: ['sid-kimi'], turnTimeoutMs: 0 });
  const r = await settleWithin(turn2, 1500);
  assert.equal(r.settled, true, '不再永远挂在思考中');
  const kimi = r.r.results.find(x => x.sid === 'sid-kimi');
  assert.equal(kimi.status, 'errored');
  assert.equal(kimi.promptDelivered, false);
  assert.match(String(kimi.reason), /休眠/);
  assert.equal(kimi.failure && kimi.failure.action, 'resume_then_retry', '按钮是「恢复后重发」');
});

// ---- 317 绿区真机（49351f384）：公司版建 Kimi 群（成员没点名模型）被要求 Kimi 自己登录、报「此账号尚未授权」 ----
test('317 真机：公司版有公司模型线路时，启动前授权检查按 Hub 数据目录找 Kimi 的线路，不再要求 Kimi 自己登录', async t => {
  const dataDir = tmp();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // 本机反代已起（产品写的 endpoint.json），DSH 走反代：公司线路可用。环境注入空对象，只看公司线路，与本机其他线路无关。
  fs.mkdirSync(path.join(dataDir, 'company-model-proxy'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-model-proxy', 'endpoint.json'), JSON.stringify({ port: 18765, key: 'a'.repeat(32) }));
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'company' };
  const kimi = require('../core/kimi-acp-profile');
  assert.match(kimi.defaultKimiModel(config, {}, { dataDir }), /^hub-company\//, '前提：按 Hub 数据目录看，Kimi 默认走公司线路');
  // 真函数外包一层只记参数：看授权检查找线路时带没带 Hub 数据目录。
  const real = kimi.defaultKimiModel, seen = [];
  kimi.defaultKimiModel = (...a) => { seen.push(a[2] && a[2].dataDir); return real(...a); };
  t.after(() => { kimi.defaultKimiModel = real; });
  const { LaunchAuth } = require('../core/launch-auth');
  let checked = 0;
  const auth = new LaunchAuth({ getConfig: () => config, env: {}, getDataDir: () => dataDir,
    accounts: { check: async () => { checked += 1; return { state: 'login_required' }; } } });
  await auth.ensure('kimi', {});   // 原来：不带数据目录找不到公司线路 → 抛「此账号尚未授权或授权已失效」
  assert.deepEqual(seen, [dataDir], '按 Hub 数据目录找线路');
  assert.equal(auth.connection('kimi', {}), null, '走 Hub 线路的 Kimi 不对应 Kimi 自己的账号');
  assert.equal(checked, 0, '不去查 Kimi 自己的登录');
});

test('317 真机反例（复审 P2-3）：没有任何 Hub 线路时仍要 Kimi 自己登录；个人版没点名模型要登录、点名 Hub 线路放行、点名 Kimi 自己的模型仍要登录', async t => {
  const { LaunchAuth } = require('../core/launch-auth');
  const required = async (auth, opts) => {
    await assert.rejects(auth.ensure('kimi', opts), e => e && e.code === 'auth_required');
  };
  const accounts = { check: async () => ({ state: 'login_required' }) };
  // ① 公司版但没有线路（反代没起、没有 endpoint.json），环境里也没有个人线路。
  const empty = tmp();
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const noRoute = new LaunchAuth({ getConfig: () => ({ companyCli: true, dshBackend: 'proxy', dshUpstream: 'company' }), env: {}, getDataDir: () => empty, accounts });
  assert.equal(noRoute.connection('kimi', {}), 'kimi');
  await required(noRoute, {});
  // ② 个人版配了 Token Plan：默认仍是 Kimi 自己的模型（要登录）；点名 Hub 线路放行；点名 Kimi 自己的模型仍要登录。
  const personal = new LaunchAuth({ getConfig: () => ({ companyCli: false, acp: { apiKey: 'fake-plan-key' } }), env: {}, getDataDir: () => empty, accounts });
  await required(personal, {});
  assert.equal(personal.connection('kimi', { model: 'hub-tokenplan/deepseek-v4.1-flash' }), null);
  await personal.ensure('kimi', { model: 'hub-tokenplan/deepseek-v4.1-flash' });
  assert.equal(personal.connection('kimi', { model: 'kimi-code/k3' }), 'kimi');
  await required(personal, { model: 'kimi-code/k3' });
});

// ---- 负责人 #1724 / #1730：Kimi 信任框——明确的群目录预先信任；仍出现就把这一轮落成失败终态，说人话、只给「打开 CLI」 ----
const KIMI_TRUST_TEXT = 'Kimi 在等你确认是否信任这个文件夹：点「打开 CLI」确认后，重新发这条消息';

test('#1730 ①：只给用户明确选的群工作目录预先信任；退回用户目录、上级目录、盘符根或没选目录都不带；外部继承来的信任变量照旧去掉', () => {
  const kimi = require('../core/kimi-acp-profile');
  const env = { USERPROFILE: 'C:\\Users\\u' };
  const trust = (cwd, extra = {}) => kimi.groupMemberTrustEnv({ meetingId: 'meet-1', groupWorkspaceExplicit: true, cwd, ...extra }, env);
  assert.deepEqual(trust('D:\\AIWork\\proj'), { KIMI_CODE_TRUST_WORKSPACE: '1' }, '明确选的项目目录：预先信任');
  assert.deepEqual(trust('C:\\Users\\u\\proj'), { KIMI_CODE_TRUST_WORKSPACE: '1' }, '用户目录下的具体项目：预先信任');
  assert.deepEqual(trust('C:\\Users\\u'), {}, '用户目录本身（没选目录时的退路）：不带');
  assert.deepEqual(trust('C:\\Users'), {}, '用户目录的上级：不带');
  assert.deepEqual(trust('D:\\'), {}, '盘符根：不带');
  assert.deepEqual(trust('D:\\AIWork\\proj', { groupWorkspaceExplicit: undefined }), {}, '选的目录不在了、退到上级目录（没有明确标记）：不带');
  assert.deepEqual(kimi.groupMemberTrustEnv({ cwd: 'D:\\AIWork\\proj', groupWorkspaceExplicit: true }, env), {}, '不是群成员：不带');
  const member = Object.assign(kimi.scrubKimiEnv({ KIMI_CODE_TRUST_WORKSPACE: '1', PATH: 'x' }, true), kimi.groupMemberTrustEnv({}, env));
  assert.equal(member.KIMI_CODE_TRUST_WORKSPACE, undefined, '外部环境带进来的信任变量不认');
});

test('#1730 ②：发送前看到 Kimi 信任框，2 秒左右就把这一轮落成「没发出」，原因说人话、动作只是「打开 CLI」；不留状态、不替用户按键，再发一次同样拦住', async t => {
  const watcher = require('../core/group-chat-watcher');
  const detector = require('../core/group-chat-cli-ready-detector');
  t.after(() => { detector.cleanup('k-trust-pending'); watcher.init(null); });
  const st = { buf: '\x1b[2J\x1b[H  Trust this project?\r\n  This project defines MCP servers: local-tools\r\n  ❯ Trust and continue\r\n    Exit\r\n', writes: [] };
  watcher.init({ cliReadyDetector: detector, sessionManager: { getSessionBuffer: () => st.buf, getGroupChatLastActivity: () => Date.now(), writeToSession: (_s, k) => st.writes.push(k) } });
  for (const round of [1, 2]) {
    const options = {};
    const started = Date.now();
    assert.equal(await watcher.waitCliReady('k-trust-pending', 'kimi', 60000, options), false);
    assert.ok(Date.now() - started < 5000, '第 ' + round + ' 次：当场退回，实际 ' + (Date.now() - started) + 'ms（原来等满 60 秒）');
    assert.equal(options.kimiTrustBlocked, true, '只在本次调用的 options 上标记');
  }
  assert.deepEqual(st.writes, [], '不替用户按回车');
  const { classifyProviderFailure } = require('../core/groupchat-attempt-protocol');
  const failure = classifyProviderFailure({ code: 'kimi-trust-pending', reason: watcher.KIMI_TRUST_MESSAGE, notSent: true, force: true });
  assert.equal(failure.code, 'kimi_trust_pending');
  assert.equal(failure.action, 'open_cli');
  assert.equal(failure.summary, KIMI_TRUST_TEXT);
  assert.equal(watcher.KIMI_TRUST_MESSAGE, KIMI_TRUST_TEXT);
});

test('#1730 ③：卡片上这一轮显示「未发出」和那句人话，只露「打开 CLI」，不出「提取」「重试」，也不写「本轮异常结束」', () => {
  const AnswerCardState = require('../renderer/groupchat-answer-card-state');
  const failure = { code: 'kimi_trust_pending', action: 'open_cli', summary: KIMI_TRUST_TEXT, retryable: false };
  const message = { sid: 'sid-kimi', status: 'errored', failure, turnNum: 3 };
  const text = AnswerCardState.answerFailureText(message);
  assert.match(text, /Kimi 在等你确认是否信任这个文件夹：点「打开 CLI」确认后，重新发这条消息/);
  assert.doesNotMatch(text, /本轮异常结束/);
  const plan = AnswerCardState.plan({ message: { id: 'a', role: 'assistant', content: '', ...message }, opts: {}, state: { currentMode: 'idle', currentTurn: 3 }, failureText: text });
  assert.equal(plan.statusText, '未发出');
  assert.ok(plan.exposed.includes('openCli'), '露出「打开 CLI」：' + JSON.stringify(plan.exposed));
  assert.ok(!plan.exposed.includes('extract') && !plan.exposed.includes('retryFailed'), '不出「提取」「重试」：' + JSON.stringify(plan.exposed));
});

test('#1730 ④：走真实的建群入口（create-meeting）——用户选了群目录，Kimi 成员启动参数带上明确标记、预先信任；没选目录（Hub 建草稿目录）不带', async t => {
  allowKimiGroupForTest(t); // Kimi 这一版不进群（负责人 #1788），代码保留：这里临时放行，继续守住预信任边界。
  const os = require('os');
  const meetingCreate = require('../main/ipc/meeting-create-handlers.js');
  const kimi = require('../core/kimi-acp-profile');
  const picked = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-kimi-pick-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-kimi-scratch-'));
  t.after(() => { for (const d of [picked, scratch]) fs.rmSync(d, { recursive: true, force: true }); });
  const launchOptsFor = async workspace => {
    const meetings = new Map(); const seen = []; const handlers = new Map();
    const meetingManager = {
      createMeeting(o) { const m = { id: 'mt' + meetings.size, ...o, subSessions: [] }; meetings.set(m.id, m); return m; },
      getMeeting: id => meetings.get(id), updateMeeting() {}, deleteMeeting() {}, closeMeeting() {}, setSlotSpecs() {}, addSubSession() { return null; },
    };
    meetingCreate.registerMeetingCreateIpc({ handle: (n, f) => handlers.set(n, f), on() {} }, {
      fs, path, meetingManager, sessionManager: { closeSession() {} }, sendToRenderer() {}, slotIds: ['a', 'b'], scenes: {}, kindLabels: {},
      getHookPort: () => 0, getHubDataDir: () => os.tmpdir(), isIsolatedHub: () => false, isClaudeFamily: () => false, isCodexBaseKind: () => false,
      registerSessionForTap() {}, logger: { warn() {}, info() {}, error() {}, log() {} },
      workspaceService: { resolveForSession: c => ({ path: c && c.trim() ? path.resolve(c) : scratch, label: 'x' }) },
      // 走到成员启动前的登录检查就记下启动参数并停下，不真起 CLI。
      ensureLaunchAuth: async (_kind, o) => { if (!o || !o.meetingId) return; seen.push({ ...o }); throw Error('captured'); },
    });
    await assert.rejects(handlers.get('create-meeting')(null, { title: 't', scene: 'general', workspace, slots: [{ kind: 'kimi' }] }), /captured/);
    assert.equal(seen.length, 1);
    return seen[0];
  };
  const chosen = await launchOptsFor(picked);
  assert.equal(chosen.cwd, picked);
  assert.deepEqual(kimi.groupMemberTrustEnv(chosen), { KIMI_CODE_TRUST_WORKSPACE: '1' }, '用户选的群目录：预先信任（原来建群时成员 cwd 已填好，明确标记从没设上，真机照样弹信任框）');
  const none = await launchOptsFor('');
  assert.equal(none.cwd, scratch);
  assert.deepEqual(kimi.groupMemberTrustEnv(none), {}, '没选目录、Hub 自己建的草稿目录：不预先信任');
});


// ---- 负责人 #1768（复审三）：P0-2 原地重画放行、P1-2「+ 成员」不信任自动目录、P2-1/P2-2 只留「打开 CLI」 ----
function createIpcFixture(os, scratch) {
  const meetingCreate = require('../main/ipc/meeting-create-handlers.js');
  const meetings = new Map(); const seen = []; const handlers = new Map();
  const meetingManager = {
    createMeeting(o) { const m = { id: 'mt' + meetings.size, ...o, subSessions: [] }; meetings.set(m.id, m); return m; },
    getMeeting: id => meetings.get(id), updateMeeting() {}, deleteMeeting() {}, closeMeeting() {}, setSlotSpecs() {}, addSubSession() { return null; },
  };
  meetingCreate.registerMeetingCreateIpc({ handle: (n, f) => handlers.set(n, f), on() {} }, {
    fs, path, meetingManager, sessionManager: { closeSession() {} }, sendToRenderer() {}, slotIds: ['a', 'b'], scenes: {}, kindLabels: {},
    getHookPort: () => 0, getHubDataDir: () => os.tmpdir(), isIsolatedHub: () => false, isClaudeFamily: () => false, isCodexBaseKind: () => false,
    registerSessionForTap() {}, logger: { warn() {}, info() {}, error() {}, log() {} },
    workspaceService: { resolveForSession: c => ({ path: c && c.trim() ? path.resolve(c) : scratch, label: 'x' }) },
    ensureLaunchAuth: async (_kind, o) => { if (!o || !o.meetingId) return; seen.push({ ...o }); throw Error('captured'); },
  });
  return { handlers, meetings, seen };
}

test('#1768 P1-2：没选目录建的群，用「+ 成员」加 Kimi，不信任 Hub 自动建的目录；渲染层硬塞明确标记也不认', async t => {
  allowKimiGroupForTest(t); // Kimi 这一版不进群（负责人 #1788），代码保留：这里临时放行，继续守住预信任边界。
  const os = require('os');
  const kimi = require('../core/kimi-acp-profile');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-kimi-auto-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { handlers, meetings, seen } = createIpcFixture(os, scratch);
  // 建群（没选目录）：成员创建失败不要紧，群已经记下 Hub 自动建的目录。
  await assert.rejects(handlers.get('create-meeting')(null, { title: 't', scene: 'general', workspace: '', slots: [{ kind: 'kimi' }] }), /captured/);
  const meetingId = [...meetings.keys()][0];
  assert.equal(meetings.get(meetingId).workspace, scratch);
  for (const opts of [{}, { groupWorkspaceExplicit: true }]) {
    seen.length = 0;
    await assert.rejects(handlers.get('add-meeting-sub')(null, { meetingId, kind: 'kimi', opts }), /captured/);
    assert.equal(seen[0].cwd, scratch, '后加的成员起在群目录');
    assert.deepEqual(kimi.groupMemberTrustEnv(seen[0]), {}, '自动目录不预先信任：' + JSON.stringify(opts));
  }
});

test('#1768 P0-2：用户在终端确认信任后 Kimi 光标回上方原地重画、不清屏，下一轮能放行；信任框还在（和底栏同一帧画）照样拦', { timeout: 20000 }, async t => {
  const watcher = require('../core/group-chat-watcher');
  const detector = require('../core/group-chat-cli-ready-detector');
  const sid = 'k-trust-inplace';
  const st = { buf: '\x1b[2J\x1b[H  Trust this project?\r\n  This project defines MCP servers: local-tools\r\n  ❯ Trust and continue\r\n    Exit\r\n', writes: [], last: Date.now(), timer: null };
  t.after(() => { clearInterval(st.timer); detector.cleanup(sid); watcher.init(null); });
  watcher.init({ cliReadyDetector: detector, sessionManager: { getSessionBuffer: () => st.buf, getGroupChatLastActivity: () => st.last, writeToSession: (_s, k) => st.writes.push(k) } });
  const first = {};
  assert.equal(await watcher.waitCliReady(sid, 'kimi', 60000, first), false, '确认前：拦住');
  assert.equal(first.kimiTrustBlocked, true);
  // 用户确认：Kimi 光标回左上角逐行重画输入框和底栏（不整屏清除），之后底栏一直刷新。
  const redraw = n => '\x1b[H\x1b[2K │ >  │\r\n\x1b[2K yolo  K3   context: 0.0% (0/1M) ' + n + '\r\n\x1b[2K\r\n\x1b[2K\r\n';
  let n = 0;
  st.buf += redraw(n);
  st.timer = setInterval(() => { st.buf += redraw(++n); st.last = Date.now(); }, 200);
  const again = {};
  const started = Date.now();
  assert.equal(await watcher.waitCliReady(sid, 'kimi', 12000, again), true, '确认后重发：信任框已被重画盖掉，底栏看满 4 秒就发');
  assert.ok(Date.now() - started < 8000, '实际 ' + (Date.now() - started) + 'ms');
  assert.equal(again.kimiTrustBlocked, undefined);
  assert.deepEqual(st.writes, [], '不替用户按键');
  // 反例：信任框和底栏同一帧画出（光标没回上方重画）——信任框还在。
  assert.equal(detector.kimiTrustVisible('\x1b[2J\x1b[H  Trust this project?\r\n  ❯ Trust and continue\r\n    Exit\r\n │ >  │\r\n yolo  K3   context: 0.0% (0/1M)\r\n'), true);
  // 反例：光标回上方又把信任框重画了一遍——仍在。
  assert.equal(detector.kimiTrustVisible('\x1b[2J  Trust this project?\r\n  Exit\r\n\x1b[H  Trust this project?\r\n  ❯ Trust and continue\r\n'), true);
});

test('#1768 P2-1：Kimi 在等确认信任的卡片，「更多」里也不给「重新发送」', () => {
  const AnswerCardState = require('../renderer/groupchat-answer-card-state');
  const failure = { code: 'kimi_trust_pending', action: 'open_cli', summary: KIMI_TRUST_TEXT, retryable: false };
  const message = { id: 'a', role: 'assistant', sid: 'sid-kimi', status: 'errored', content: '', failure, turnNum: 3 };
  const plan = AnswerCardState.plan({ message, opts: {}, state: { currentMode: 'idle', currentTurn: 3 }, failureText: KIMI_TRUST_TEXT });
  assert.equal(plan.retry, '', '不给重新发送：' + plan.retry);
  assert.ok(!plan.more.includes('resend'));
  assert.deepEqual(plan.exposed, ['openCli']);
});

test('#1768 P2-2：不走回答文件的群（旧房间 / 按记录取回答），Kimi 待确认信任这一条也只给「打开 CLI」，不给同步、重新提取、重试', () => {
  const vm = require('node:vm');
  const ROOT = path.resolve(__dirname, '..');
  // 换行统一成 LF 再切函数：Windows 按 CRLF 检出时也能跑（复审四 P1-2）。
  const source = fs.readFileSync(path.join(ROOT, 'renderer/meeting-room.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('  function _renderGroupChatMessage(');
  const end = source.indexOf('\n  function ', start + 10);
  const fn = source.slice(start, source.lastIndexOf('\n  }\n', end) + 4);
  const known = { require: id => require(path.join(ROOT, 'renderer', id)), AnswerCardState: require('../renderer/groupchat-answer-card-state'),
    escapeHtml: x => String(x ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), sessions: new Map([['s1', { id: 's1', kind: 'kimi', title: 'Kimi' }]]),
    OrchUI: { messageVisible: () => true, defaultMinimized: () => false, roleBadge: () => '', peek: () => '' }, GroupAnswers: { enabled: () => false },
    console, JSON, Math, String, Number, Array, Object, Date, Set, Map, RegExp, Boolean, Error, Promise, encodeURIComponent, parseInt, isFinite };
  // 其余界面辅助函数一律当成返回空串的桩：这里只看按钮。
  const stub = new Proxy(function () {}, { apply: () => '', get: (_t, k) => k === Symbol.toPrimitive ? () => '' : stub });
  const ctx = vm.createContext(new Proxy(known, { has: () => true, get: (o, k) => k in o ? o[k] : (typeof k === 'symbol' ? undefined : stub) }));
  const render = vm.runInContext('(' + fn + ')', ctx);
  const meeting = { id: 'g1', scene: 'general', groupChat: true, subSessions: ['s1'] };
  const html = render({ id: 'a1', sid: 's1', role: 'assistant', status: 'errored', content: '', turnNum: 3,
    failure: { code: 'kimi_trust_pending', action: 'open_cli', summary: KIMI_TRUST_TEXT } }, meeting, {});
  assert.match(html, /<span>未发出<\/span>/);
  assert.match(html, /data-gc-open-cli="s1">打开 CLI</);
  assert.doesNotMatch(html, /data-gc-sync-answer|data-gc-retry-answer|重新提取/, '不给同步 / 重新提取 / 重试');
  // 对照：别的失败（如回答超时）仍给同步和重试，说明上面不是桩把按钮全吞了。
  const other = render({ id: 'a2', sid: 's1', role: 'assistant', status: 'errored', content: '', turnNum: 3, failure: { code: 'response_timeout' } }, meeting, {});
  assert.match(other, /data-gc-sync-answer="s1"/);
  assert.match(other, /data-gc-retry-answer="s1"/);
});

test('a8b 真机：群聊给 Kimi 写长提示词走分块括号粘贴（整段原样写入时 Kimi 2.9.1 把随后的回车当换行，2 万字提示词停在输入框没提交）', async () => {
  const watcher = require('../core/group-chat-watcher');
  const writes = [];
  const sm = { writeToSession: (_sid, data) => writes.push(data) };
  const prompt = Array.from({ length: 400 }, (_, i) => `第${i}行：群聊规则说明，回答写进 回答.md，只写最终回答。`).join('\n') + '\n</ai-hub-rules>';
  const sent = await watcher._private.writePromptToSession(sm, 'k-long', prompt, 'kimi');
  assert.equal(sent, prompt, '返回实际写进去的正文（不带协议标记）');
  const joined = writes.join('');
  assert.ok(joined.startsWith('\x1b[200~') && joined.endsWith('\x1b[201~'), '整段包在括号粘贴里，Kimi 收成「[paste #1 +N lines]」');
  assert.equal(joined.slice(6, -6), prompt, '正文原样');
  assert.ok(writes.length > 1 && writes.every(w => w.length <= 2048), '分块写，每块不超过 2048 字（一次写 2 万字 ConPTY 会卡住）');
  assert.ok(!joined.includes('\r'), '正文里不夹回车，提交由随后单独的回车完成');
  // 千问终端（#3085）同为 Ink 输入框：同样括号粘贴，回车随后单独发。
  const qwenWrites = [];
  await watcher._private.writePromptToSession({ writeToSession: (_s, d) => qwenWrites.push(d) }, 'q', 'hi\nthere', 'qwen');
  assert.deepEqual(qwenWrites, ['\x1b[200~hi\nthere\x1b[201~']);
  // 其他终端成员（智谱 ZCode 等）不受影响：仍原样写入。
  const otherWrites = [];
  await watcher._private.writePromptToSession({ writeToSession: (_s, d) => otherWrites.push(d) }, 'g', 'hi\nthere', 'glm');
  assert.deepEqual(otherWrites, ['hi\nthere']);
});


test('#1788 拆分：Kimi 这一版不进群——建群、「+ 成员」的可选名单里没有 Kimi，直接调建群也在起成员前拦下并写明「即将支持」；千问照常可选', async () => {
  const os = require('os');
  const policy = require('../core/company-ai-policy');
  assert.equal(policy.groupKindAllowed('kimi'), false);
  assert.equal(policy.groupKindAllowed('kimi-resume'), false);
  assert.throws(() => policy.assertGroupKind('kimi'), /Kimi 暂不支持群聊：即将支持/);
  assert.equal(policy.groupKindAllowed('qwen'), true);
  assert.doesNotThrow(() => policy.assertGroupKind('qwen'));
  assert.ok(!require('../core/ai-kinds').GROUP_MEMBER_KINDS.includes('kimi'), '建群弹窗名单不含 Kimi');
  assert.match(policy.GROUP_UNSUPPORTED_REASON.kimi, /即将支持/, '建群弹窗「暂不支持群聊」悬停说明里写「即将支持」');
  // 直接走建群入口：Kimi 在启动任何成员（登录检查）之前就被拦下；千问能走到起成员那一步。
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-kimi-off-'));
  try {
    const { handlers, seen } = createIpcFixture(os, scratch);
    await assert.rejects(handlers.get('create-meeting')(null, { title: 't', scene: 'general', workspace: '', slots: [{ kind: 'kimi' }] }), /Kimi 暂不支持群聊：即将支持/);
    assert.equal(seen.length, 0, 'Kimi 没走到起成员');
    await assert.rejects(handlers.get('create-meeting')(null, { title: 't', scene: 'general', workspace: '', slots: [{ kind: 'qwen' }] }), /captured/);
    assert.equal(seen.length, 1, '千问照常走到起成员');
    assert.deepEqual(require('../core/kimi-acp-profile').groupMemberTrustEnv(seen[0]), {}, '千问成员不带 Kimi 的预信任变量');
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
