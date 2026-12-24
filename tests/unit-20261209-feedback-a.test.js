'use strict';
// 反馈雷达第一轮 A 组（2026-12-09）：
// #668 WeLink 公共黑板扫码一直「生成中…」——面板按阶段说话、60 秒拿不到码自动收尾、排队中可取消、命令行窗口兜底；
// 「Failed to parse credentials JSON」按凭据损坏处理；#687 更新包解包 EPERM 自动重试并换目录；
// 「权限·完全放行」下 CodeAgent 卡片仍发来的授权由 Hub 代答。CLI 原文为合成输出。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const W = require('../core/company-assistant/welink');
const { WelinkGate } = require('../core/company-assistant/welink-gate');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { loginFlowView } = require('../main/ipc/welink-blackboard-handlers');
const { freshStageDir } = require('../core/app-update/apply');
const { pageHtml, viewModel } = require('../renderer/welink-blackboard-page');

const CRED_LINE = 'Waiting for scan... (elapsed 35 seconds)[ERROR] Failed to parse credentials JSON: [json.exception.parse_error.101] parse error at line 1, column 1: attempting to parse an empty input';

test('凭据 JSON 解析失败：认成「登录信息损坏」，给「清除并重新扫码」，登录状态按要扫码处理', () => {
  const d = W.loginDiagnosis(CRED_LINE);
  assert.equal(d.id, 'credentials');
  assert.equal(d.action, 'relogin-clean');
  assert.equal(W.loginProgress(CRED_LINE).phase, 'failed');
  assert.deepEqual(W.loginState('[ERROR] Failed to parse credentials JSON: parse error').reason, 'expired');
});

test('黑板扫码面板的状态映射：要码 / 排队 / 出码 / 图片文件 / 失败 / 命令行窗口 / 成功', () => {
  const svg = 'data:image/svg+xml;base64,PHN2Zy8+';
  assert.equal(loginFlowView({ state: 'waiting', queued: false, startedAt: 5 }).stage, 'requesting');
  assert.equal(loginFlowView({ state: 'waiting', queued: true }).stage, 'queued');
  const qr = loginFlowView({ state: 'waiting', qr: { kind: 'blocks', value: svg }, progress: { phase: 'waiting', elapsed: 7 } });
  assert.equal(qr.stage, 'qr'); assert.equal(qr.qrSvg, svg); assert.equal(qr.elapsed, 7); assert.equal(qr.active, true);
  // 以前：图片文件路径不是 data:，黑板永远「生成中…」
  assert.equal(loginFlowView({ state: 'waiting', qr: { kind: 'file', value: 'C:\\x\\qr.png' } }).stage, 'no-image');
  assert.equal(loginFlowView({ state: 'waiting', garbled: true, url: 'https://welink.example/login?x=1' }).loginUrl, 'https://welink.example/login?x=1');
  // 以前：失败后 active=false，面板整块消失，用户什么都看不到
  const failed = loginFlowView({ state: 'failed', error: '60 秒还没拿到二维码', cause: { id: 'no-qr', title: '60 秒还没拿到二维码', next: '下一步', action: 'login', line: 'x' } });
  assert.equal(failed.active, true); assert.equal(failed.stage, 'failed'); assert.equal(failed.cause.title, '60 秒还没拿到二维码');
  assert.equal(loginFlowView({ state: 'waiting', progress: { phase: 'failed', reason: 'QR code timeout' } }).stage, 'failed');
  assert.equal(loginFlowView({ state: 'external' }, 'needs_scan').active, true);
  assert.equal(loginFlowView({ state: 'external' }, 'online').active, false);
  assert.equal(loginFlowView({ state: 'ok' }).active, false);
  assert.equal(loginFlowView({ state: 'waiting', progress: { phase: 'scanned' }, qr: { kind: 'blocks', value: svg } }).qrSvg, null);
});

function snapWith(loginFlow) {
  return { auth: { state: 'needs_scan' }, cli: { path: 'C:\\w\\welink-cli.exe', source: 'managed', version: '1.0.20' }, policy: {}, callers: {}, events: [], loginFlow };
}
test('黑板页：要码时写「已等 N 秒」并有重试和命令行兜底；失败写原因和下一步；凭据损坏给清除重扫', () => {
  const now = 1_000_000;
  const wait = pageHtml(viewModel(snapWith(loginFlowView({ state: 'waiting', queued: false, startedAt: now - 25_000 })), { tab: 'overview', now }));
  assert.match(wait, /data-login-stage="requesting"/);
  assert.match(wait, /已等 25 秒/);
  assert.match(wait, /act:restart-login/);
  assert.match(wait, /act:cli-login/);
  assert.doesNotMatch(wait, /生成中…/);
  const queued = pageHtml(viewModel(snapWith(loginFlowView({ state: 'waiting', queued: true, startedAt: now - 3000 })), { tab: 'overview', now }));
  assert.match(queued, /排队中/);
  const failed = pageHtml(viewModel(snapWith(loginFlowView({ state: 'failed', cause: { id: 'pc', title: '这台电脑上的 WeLink 桌面端没开或没响应', next: '请打开 WeLink 桌面端', action: 'login', line: 'Cannot connect to WeLink PC' } })), { tab: 'overview', now }));
  assert.match(failed, /这台电脑上的 WeLink 桌面端没开或没响应/);
  assert.match(failed, /请打开 WeLink 桌面端/);
  assert.match(failed, /act:restart-login/);
  const cred = pageHtml(viewModel(snapWith(loginFlowView({ state: 'failed', cause: { ...W.loginDiagnosis(CRED_LINE) } })), { tab: 'overview', now }));
  assert.match(cred, /act:clean-login/);
  // 旧主进程（没有 stage）照旧显示
  const legacy = pageHtml(viewModel(snapWith({ active: true, qrSvg: null, status: 'waiting' }), { tab: 'overview', now }));
  assert.match(legacy, /生成中…/);
});

const NOW = Date.parse('2026-12-09T10:00:00+08:00');
function assistant(t, run, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-a-login-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => Date.now(), noTools: true, bus: { latest: () => [] }, spawnRetryMs: 0, welinkRun: run, ...deps });
  a.cli = () => 'C:\\fixture\\welink-cli.exe';
  a.refresh = async () => ({});
  t.after(() => { a.loginStop?.abort(); a.welinkGate.flush(); a.auth.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return a;
}
const hang = opts => new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('已停止这次 WeLink 登录'), { code: 'WELINK_ABORTED' })), { once: true }));

test('点了扫码却一直拿不到二维码：到时自动结束这次登录，状态变失败并给原因（不再永远「生成中」）', async t => {
  const a = assistant(t, (args, opts) => args[1] === 'login' ? hang(opts) : Promise.resolve({ code: 1, stdout: 'Error: Not logged in. Please run: welink-cli auth login', stderr: '' }), { loginQrGiveUpMs: 40 });
  await a.startLogin();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(a.loginFlow.state, 'failed');
  assert.equal(a.loginFlow.error, '60 秒还没拿到二维码');
  assert.equal(a.loginFlow.cause.id, 'no-qr');
  assert.equal(loginFlowView(a.loginFlow).stage, 'failed');
});

test('二维码已经出来、正在等扫：不会被 60 秒收尾误杀', async t => {
  const QR = 'Obtaining QR code...\nIf QR code is not displayed correctly, open this URL to scan:\nhttps://welink.example/qr?id=1\nWaiting for scan... (elapsed 1 seconds)\n';
  const a = assistant(t, (args, opts) => { if (args[1] !== 'login') return Promise.resolve({ code: 1, stdout: '', stderr: '' }); setTimeout(() => opts.onData(QR), 5); return hang(opts); }, { loginQrGiveUpMs: 40 });
  await a.startLogin();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(a.loginFlow.state, 'waiting');
  assert.equal(a.loginFlow.progress.phase, 'waiting');
});

test('在命令行窗口里登录：先结束 Hub 自己这次登录，再按本人点击开窗口；检测到已登录后面板收起', async t => {
  const opened = [];
  let status = { code: 1, stdout: 'Error: Not logged in. Please run: welink-cli auth login', stderr: '' };
  const a = assistant(t, (args, opts) => args[1] === 'login' ? hang(opts) : Promise.resolve(args[0] === '--version' ? { code: 0, stdout: '1.0.20', stderr: '' } : args[0] === 'im' ? { code: 0, stdout: '{"code":"0"}', stderr: '' } : status), { openCliWindow: exe => opened.push(exe), loginQrGiveUpMs: 60000 });
  await a.startLogin();
  const flow = await a.openCliLogin();
  assert.deepEqual(opened, ['C:\\fixture\\welink-cli.exe']);
  assert.equal(flow.state, 'external');
  assert.equal(a.loginStop, null);
  status = { code: 0, stdout: 'User Token: VALID (expires in 29m)\nUID: z00000001', stderr: '' };
  a.welinkAccounts = () => null;
  await a.refreshWelinkBlackboard();
  assert.equal(a.loginFlow.state, 'ok');
});

test('排队等别的调用方登录时被取消：立即结束，不再空转到对方收尾', async () => {
  const board = { read: () => ({ cooldown: { until: 0 }, authBusy: { owner: 'external' }, policy: {}, auth: {} }), withLock: (_o, _a, fn) => fn(), record() {}, setAuthBusy() {}, clearAuthBusy() {} };
  const gate = new WelinkGate({ blackboard: board, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 5))) });
  const stop = new AbortController();
  let ran = false;
  const p = gate.run(['auth', 'login'], async () => { ran = true; return { code: 0 }; }, { signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(p, e => e.code === 'ABORT_ERR');
  assert.equal(ran, false);
});

test('#687 解包目录删不掉（EPERM）：自动重试后换新目录解包；别的错误照常报', () => {
  const calls = [];
  const made = [];
  const root = 'R';
  const dir = freshStageDir(root, path.join(root, 'new'), {
    readdir: () => ['new-1', 'downloads'],
    rm: (p, o) => { calls.push([p, o && o.maxRetries]); if (p === path.join(root, 'new')) throw Object.assign(new Error("EPERM, Permission denied: \\\\?\\R\\new 'R\\new'"), { code: 'EPERM' }); },
    mkdir: p => made.push(p), now: () => 42 });
  assert.equal(dir, path.join(root, 'new-42'));
  assert.deepEqual(made, [path.join(root, 'new-42')]);
  assert.ok(calls.some(([p, r]) => p === path.join(root, 'new') && r === 8), '先按重试删旧目录');
  assert.ok(calls.some(([p]) => p === path.join(root, 'new-1')), '顺手清掉以前的备用目录');
  assert.equal(freshStageDir(root, path.join(root, 'new'), { readdir: () => [], rm: () => {}, mkdir: () => {} }), path.join(root, 'new'));
  assert.throws(() => freshStageDir(root, path.join(root, 'new'), { readdir: () => [], rm: () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); }, mkdir: () => {} }), /disk/);
});

test('#687 解包真实目录：旧 new 目录里有文件也能换新目录完成', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-a-stage-'));
  try {
    fs.mkdirSync(path.join(root, 'new'), { recursive: true });
    fs.writeFileSync(path.join(root, 'new', 'old.txt'), 'x');
    const dir = freshStageDir(root, path.join(root, 'new'));
    assert.equal(dir, path.join(root, 'new'));
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('CodeAgent 卡片「完全放行」：CodeAgent 仍发来的工具授权由 Hub 代答允许一次；提问和其他档位照旧交卡片', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const make = permissionMode => {
    const sent = [], applied = [];
    const self = { options: { permissionMode }, threadId: 't1', active: { turnId: 'u1' }, restoring: false, closed: false, runtime: { epoch: 1 }, items: new Map(),
      client: { respond: (id, result) => { sent.push({ id, result }); } }, acknowledge() {}, cancelResponse: () => null, apply: x => applied.push(x) };
    return { self, sent, applied };
  };
  const req = (extra = {}) => ({ id: 'permission:1', method: 'session/request_permission', params: { sessionId: 't1', toolCall: { toolCallId: 'c1', title: 'websearch', ...extra },
    options: [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] } });
  const bypass = make('bypassPermissions');
  await CodeAgentServeSession.prototype.request.call(bypass.self, req());
  assert.equal(bypass.sent[0].result.outcome.optionId, 'once');
  assert.equal(bypass.applied.length, 0);
  assert.equal(bypass.self.options.permissionPolicy, undefined, '临时开关用完即收');
  const question = make('bypassPermissions');
  await CodeAgentServeSession.prototype.request.call(question.self, req({ _meta: { qwenQuestions: [{ question: '选哪个？' }] } }));
  assert.equal(question.sent.length, 0); assert.equal(question.applied.length, 1);
  const ask = make('default');
  await CodeAgentServeSession.prototype.request.call(ask.self, req());
  assert.equal(ask.sent.length, 0); assert.equal(ask.applied.length, 1);
});

// ---- 审查返工（2026-12-09，Antigravity P1）：每条改前失败、改后通过。不替换 refresh，走真实的后台续期链路。----
const EXPIRED = { code: 1, stdout: '', stderr: 'Error: Not logged in. Please run: welink-cli auth login' };
const VALID = { code: 0, stdout: 'User Token: VALID (expires in 29m)\nUID: z00000001', stderr: '' };
const later = ms => new Promise(r => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p.then(() => true), later(ms).then(() => false)]);
function realAssistant(t, run, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-a-p1-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => Date.now(), noTools: true, bus: { latest: () => [] }, spawnRetryMs: 0, welinkRun: run, welinkAccounts: () => null, ...deps });
  a.cli = () => 'C:\\fixture\\welink-cli.exe';
  t.after(() => { a.loginSeq = (a.loginSeq || 0) + 1; a.loginStop?.abort(); a.auth.close(); a.welinkGate.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  return a;
}
// 假 welink-cli：auth login 不出码、只在被取消时退出；记下自动续期（authAutomatic）起了几次登录。
function silentCli(extra = {}) {
  const calls = { manual: 0, automatic: 0 };
  const run = (args, opts) => {
    if (args[0] === 'auth' && args[1] === 'login') { calls[opts.authAutomatic ? 'automatic' : 'manual'] += 1; return hang(opts); }
    if (args[0] === 'auth' && args[1] === 'status') return extra.status ? extra.status(opts) : Promise.resolve(EXPIRED);
    if (args[0] === 'auth' && args[1] === 'logout') return extra.logout ? extra.logout(opts) : Promise.resolve({ code: 0, stdout: '', stderr: '' });
    if (args[0] === '--version') return Promise.resolve({ code: 0, stdout: '1.0.20', stderr: '' });
    return Promise.resolve(EXPIRED);
  };
  return { run, calls };
}

test('P1-1：60 秒收尾后不再反手起后台续期登录，「在命令行窗口里登录」马上打开', async t => {
  const cli = silentCli(), opened = [];
  const a = realAssistant(t, cli.run, { loginQrGiveUpMs: 40, openCliWindow: exe => opened.push(exe) });
  await a.startLogin();
  await later(300);
  assert.equal(a.loginFlow.state, 'failed');
  assert.equal(cli.calls.automatic, 0, '收尾后没有再起自动续期 auth login');
  assert.equal(await within(a.openCliLogin(), 500), true, '命令行窗口登录不被续期卡住');
  assert.equal(opened.length, 1);
});

test('P1-2：后台续期正在查状态（还没起登录）时本人点扫码：续期不再起 auth login，60 秒收尾照常生效', async t => {
  let release;
  const cli = silentCli({ status: () => new Promise(r => { release = () => r(EXPIRED); setTimeout(release, 250); }) });
  const a = realAssistant(t, cli.run, { loginQrGiveUpMs: 80 });
  void a.auth.check({ force: true });
  await later(20);
  assert.ok(a.auth.pending, '续期正在查状态');
  void a.startLogin();
  await later(450);
  assert.equal(cli.calls.automatic, 0, '让路后续期没有再起 auth login');
  assert.equal(a.loginFlow.state, 'failed', '排队也按 60 秒收尾，不卡满续期的 90 秒');
});

test('P1-2：在命令行窗口里登录期间，后台核对不起 auth login 抢锁', async t => {
  const cli = silentCli();
  const a = realAssistant(t, cli.run, { openCliWindow: () => {} });
  await a.openCliLogin();
  assert.equal(await within(a.auth.check({ force: true }), 1000), true, '核对不被自己起的 auth login 卡住');
  assert.equal(a.loginFlow.state, 'external');
  assert.equal(cli.calls.automatic, 0);
});

test('P1-3：清除重扫等待期间，上一次的核对结果不能把新的扫码改成「已登录」', async t => {
  let n = 0;
  const run = (args, opts) => {
    if (args[0] === 'auth' && args[1] === 'login') { n += 1; return n === 1 ? Promise.resolve({ code: 0, stdout: 'Login successful.', stderr: '' }) : hang(opts); }
    if (args[0] === 'auth' && args[1] === 'status') return later(150).then(() => VALID);
    if (args[0] === 'auth' && args[1] === 'logout') return later(400).then(() => ({ code: 0, stdout: '', stderr: '' }));
    return Promise.resolve(EXPIRED);
  };
  const a = realAssistant(t, run, { loginQrGiveUpMs: 60000 });
  a.refresh = async () => ({});
  void a.startLogin();
  await later(40); // 第一次登录命令已退出，正在单查状态（150ms）
  void a.startLogin({ clean: true }); // 卡在退出旧登录（400ms）
  await later(300); // 旧核对此时已返回「已登录」
  assert.equal(a.loginFlow.state, 'waiting', '新的一次仍在等，没被旧核对覆写');
});

test('P2-3：命令行窗口登上后，任何一页的核对发现在线都收起面板；P2-4：没有登录网页时不叫人去浏览器', async t => {
  const a = realAssistant(t, silentCli().run, { openCliWindow: () => {} });
  await a.openCliLogin();
  a.auth.online({ ok: true, uid: 'z00000001' });
  assert.equal(a.loginFlow.state, 'ok');
  const now = Date.now();
  const html = pageHtml(viewModel(snapWith(loginFlowView({ state: 'waiting', garbled: true })), { tab: 'overview', now }));
  assert.match(html, /在命令行窗口里登录」/);
  assert.doesNotMatch(html, /请点「在浏览器打开」/);
});
