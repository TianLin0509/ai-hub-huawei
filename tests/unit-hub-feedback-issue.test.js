'use strict';
// 一键反馈直通内源 Issue（2026-12-01）单测（含 Claude + Codex 独立复审全部 P0/P1 回归用例）：
//   1. core/hub-feedback-issue.js：极简自然语言、错误卡原始报错剥离/折叠分离、带空格与用户目录路径脱敏、v10.x 版本号不误伤、风险检测；
//   2. main/openx-issue-submitter.js：可达性快检缓存、sessionStorage+window 双守卫、页面内查询超时/断连/取消/503 一律 uncertain 绝不重跑第二趟；
//   3. main/hub-feedback-service.js：公开风险硬拦截、整次投递并发去重防双发 WeLink、内源失败自动无缝回退 WeLink、快照模式 copyOpenIssue。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const openxConfig = require('../core/app-update/openx-config');
const issueCore = require('../core/hub-feedback-issue');
const { createOpenxIssueSubmitter, buildCreateIssueScript, buildNewIssueUrl } = require('../main/openx-issue-submitter');
const { createHubFeedbackService, registerHubFeedbackIpc } = require('../main/hub-feedback-service');
const W = require('../core/company-assistant/welink');

const NOW = Date.parse('2026-12-01T00:30:00Z');
const TEST_HOME = ['C:', 'Users', 'alice'].join('\\');
const TEST_USER_DOC = ['C:', 'Users', 'alice', 'Documents', 'ClientAProj', 'plan.docx'].join('\\');
const TEST_SPACED_USER = ['C:', 'Users', 'John Doe', 'Desktop', 'secret.txt'].join('\\');
const TEST_OTHER_DRIVE = ['D:', 'WorkRepo', 'proj', 'secret.js'].join('\\');
const TEST_UNC = ['\\\\10.20.30.40', 'share', 'doc.txt'].join('\\');
const REDACT_OPTS = { home: TEST_HOME, user: 'alice' };

function makeLogsFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-issue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, 'logs');
  const upd = path.join(root, 'app-update');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(upd, { recursive: true });
  const ts = m => new Date(NOW - m * 60000).toISOString();
  fs.writeFileSync(path.join(upd, 'last-result.json'), JSON.stringify({ ok: true, version: '5.6.175', at: ts(10) }));
  fs.writeFileSync(path.join(logs, 'codeagent-startup.log'), [
    `${ts(5)} error {"message":"hook callback timeout after 15000ms at ${TEST_OTHER_DRIVE.replace(/\\/g, '\\\\')}"}`,
    `${ts(4)} error {"message":"hook callback timeout after 15000ms at ${TEST_OTHER_DRIVE.replace(/\\/g, '\\\\')}"}`,
    `${ts(3)} error {"message":"member-guard internal error should never leak to public issue"}`,
    `${ts(2)} error {"message":"connect failed to 10.123.45.67:8080 for w00123456"}`,
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(logs, 'window-events.log'), [
    `${ts(6)} error {"message":"Session search child did not respond"}`,
    `${ts(1)} error {"message":"extra error 4 should be truncated to max 3"}`,
  ].join('\n') + '\n');
  return { root, logs };
}

test('openx-config 动态推导内源 CodeHub 仓库配置，无硬编码额外敏感词', () => {
  const cfg = openxConfig.codehubIssue;
  assert.equal(cfg.projectId, 2052251);
  assert.match(cfg.origin, /^https:\/\/open\.codehub\.[a-z0-9-]+\.[a-z]+$/);
  assert.ok(cfg.repoUrl.startsWith(cfg.origin + '/innersource/'));
  assert.equal(cfg.apiPath, '/api/v4/projects/2052251/issues');
  assert.equal(cfg.issuesUrl, cfg.repoUrl + '/issues');
  assert.equal(cfg.newIssueUrl, cfg.repoUrl + '/issues/new');
  assert.equal(buildNewIssueUrl(cfg), cfg.newIssueUrl);
});

test('普通反馈默认极简自然语言：单行环境摘要、零机器废话、不含内部版本后缀词', t => {
  const { root, logs } = makeLogsFixture(t);
  const res = issueCore.buildPublicIssue({
    info: { productName: 'AI HUB-Huawei', edition: '内测先锋版·成员版', version: '5.6.175', platform: 'win32 10.0.22631', runtime: '端口 3458 · 主进程内存 812 MB' },
    description: '希望会议伴侣在会议结束后，支持一键导出 Word 文档，方便写周报。',
    category: 'feature',
    includeErrors: false,
    logsDir: logs,
    dataDir: root,
    ctx: { view: '会议伴侣' },
    now: NOW,
    redactOpts: REDACT_OPTS,
  });
  assert.equal(res.category, 'feature');
  assert.deepEqual(res.labels, ['Feature']);
  assert.equal(res.includeErrors, false);
  assert.equal(res.errorCount, 0);
  assert.equal(res.title, '希望会议伴侣在会议结束后，支持一键导出 Word 文档，方便写周报');
  assert.match(res.body, /> 环境：AI HUB-Huawei v5\.6\.175 · Windows 11 · 页面：会议伴侣/);
  assert.doesNotMatch(res.body, /<details>|端口 3458|812 MB|成员版|内测先锋版|CLI/);
  assert.deepEqual(res.risks, []);
});

test('审查 P1-2 回归：用户目录子路径、带空格路径和相对 ~/ 路径全部抹除；v10.2.3.4 版本号不被误伤', () => {
  const raw = `打开 ${TEST_USER_DOC} 和 ${TEST_SPACED_USER} 以及 ~\\Documents\\ProjB\\a.md 失败，版本 v10.2.3.4 连 10.2.3.4:8080 报错`;
  const clean = issueCore.sanitizeForPublicIssue(raw, REDACT_OPTS);
  assert.doesNotMatch(clean, /ClientAProj|plan\.docx|John Doe|secret\.txt|ProjB|a\.md|10\.2\.3\.4:8080|alice/i);
  assert.match(clean, /v10\.2\.3\.4/, '带 v 前缀的版本号不被误判成私网 IP');
  assert.deepEqual(issueCore.publicLeakCheck(clean, REDACT_OPTS), []);
});

test('审查 Codex P0 回归：错误卡预填的【原始报错】在取消勾选时彻底剥离，勾选时脱敏折叠进 <details>', t => {
  const { root, logs } = makeLogsFixture(t);
  const errorCardPrefill = [
    '【出错的功能区】CodeAgent 会话',
    '【现象】卡片不显示回答',
    '【原始报错】',
    `Error: ENOENT open ${TEST_USER_DOC} token=secret_abc_123456`,
    '【补充】我点发送后一直转圈',
  ].join('\n');

  const noErr = issueCore.buildPublicIssue({
    info: { productName: 'AI HUB-Huawei', version: '5.6.175', platform: 'win32 10.0.22631' },
    description: errorCardPrefill,
    category: 'bug',
    includeErrors: false,
    logsDir: logs,
    dataDir: root,
    now: NOW,
    redactOpts: REDACT_OPTS,
  });
  assert.equal(noErr.strippedPrefillErrors, true);
  assert.doesNotMatch(noErr.body, /ENOENT|ClientAProj|secret_abc|<details>/, '取消勾选后原始报错彻底不进入公开 Issue');
  assert.match(noErr.body, /卡片不显示回答/);
  assert.match(noErr.body, /我点发送后一直转圈/);
  assert.deepEqual(noErr.risks, []);

  const withErr = issueCore.buildPublicIssue({
    info: { productName: 'AI HUB-Huawei', version: '5.6.175', platform: 'win32 10.0.22631' },
    description: errorCardPrefill,
    category: 'bug',
    includeErrors: true,
    logsDir: logs,
    dataDir: root,
    now: NOW,
    redactOpts: REDACT_OPTS,
  });
  assert.match(withErr.body, /<details>/);
  assert.match(withErr.body, /触发时的报错摘要/);
  assert.match(withErr.body, /ENOENT/);
  assert.doesNotMatch(withErr.body, /ClientAProj|secret_abc/, '折叠区中的路径与令牌已脱敏');
  assert.deepEqual(withErr.risks, []);
});

test('报错反馈勾选折叠排查区：最多 3 条日志报错，过滤内部模块并抹除盘符路径/工号/私网IP', t => {
  const { root, logs } = makeLogsFixture(t);
  const res = issueCore.buildPublicIssue({
    info: { productName: 'AI HUB-Huawei', edition: '公开版', version: '5.6.175', platform: 'win32 10.0.19045' },
    description: `CodeAgent 会话报错，本地在 ${TEST_OTHER_DRIVE}，共享 ${TEST_UNC}，工号 w00123456，IP 192.168.1.25:8080，手机 13812345678`,
    category: 'bug',
    includeErrors: true,
    logsDir: logs,
    dataDir: root,
    scenes: ['codeagent'],
    ctx: { kind: 'codeagent' },
    now: NOW,
    redactOpts: REDACT_OPTS,
  });
  assert.equal(res.category, 'bug');
  assert.deepEqual(res.labels, ['Bug']);
  assert.ok(res.errorCount <= 3 && res.errorCount >= 1);
  assert.match(res.body, /<details>/);
  assert.match(res.body, /上次更新：成功 v5\.6\.175/);
  assert.doesNotMatch(res.body, /WorkRepo|secret\.js|10\.20\.30\.40|10\.123\.45\.67|192\.168\.1\.25|w00123456|13812345678|member-guard|公开版/);
  assert.deepEqual(res.risks, []);
});

test('页面脚本 sessionStorage + window 双守卫防跳转重跑，且 503 返回 uncertain', async () => {
  const posts = [];
  const store = new Map();
  const sessionStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  let statusToReturn = 403;
  const fetchMock = async (url, init = {}) => {
    if (url === '/api/v4/user') return { status: 200, ok: true, json: async () => ({ id: 9, username: 'u1' }) };
    if (url === '/api/v4/projects/2052251/issues' && init.method === 'POST') {
      const parsed = JSON.parse(init.body);
      posts.push(parsed);
      if (parsed.labels && statusToReturn === 403) {
        return { status: 403, ok: false, text: async () => JSON.stringify({ message: 'Forbidden labels' }) };
      }
      if (statusToReturn === 503) {
        return { status: 503, ok: false, text: async () => 'Service Unavailable' };
      }
      return { status: 201, ok: true, text: async () => JSON.stringify({ iid: 88, web_url: 'https://example.invalid/issues/88' }) };
    }
    return { status: 404, ok: false, text: async () => 'not found' };
  };
  const makeSandbox = () => ({
    window: {}, // 每次构造全新 window 模拟同源跳转后 window 重置
    sessionStorage,
    document: { cookie: 'x_login_csrf_token=csrf_test_tok_123', querySelector: () => null, querySelectorAll: () => [] },
    fetch: fetchMock,
    AbortSignal: { timeout: () => undefined },
    Date, Array, Number, String, JSON, decodeURIComponent,
  });
  const script = buildCreateIssueScript({ projectId: 2052251, title: '测试标题', description: '测试正文', labels: ['Bug'], guardKey: 'g1' });
  const first = await vm.runInNewContext(script, makeSandbox());
  assert.equal(first.ok, true);
  assert.equal(first.iid, 88);
  assert.equal(posts.length, 2, '带 labels 403 后去掉 labels 重试一次');
  // 模拟页面跳转后 window 被清空，但 sessionStorage 仍在：绝不再发 POST
  const afterNav = await vm.runInNewContext(script, makeSandbox());
  assert.equal(afterNav.iid, 88);
  assert.equal(posts.length, 2, '同源跳转后 sessionStorage 守卫阻止重复 POST');

  // 503 网关错误归为 uncertain
  statusToReturn = 503;
  const s503 = buildCreateIssueScript({ projectId: 2052251, title: '测试503', description: '正文', labels: [], guardKey: 'g503' });
  const r503 = await vm.runInNewContext(s503, makeSandbox());
  assert.equal(r503.ok, false);
  assert.equal(r503.uncertain, true);
  assert.equal(r503.code, 'uncertain');
});

test('审查 P0 回归：第一趟页面查询超时/断连/已取消一律判 uncertain，绝不跑第二趟', async () => {
  const cfg = { projectId: 2052251, origin: 'https://codehub.example.invalid', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' };
  for (const errMsg of ['页面里的查询超时', '和无头 Edge 的连接断了', '已取消', '页面里的查询没有返回内容']) {
    const passes = [];
    const sub = createOpenxIssueSubmitter({
      env: { AI_HUB_OPENX_ISSUE: '1' },
      config: cfg,
      findEdgeFn: () => 'C:\\Edge\\msedge.exe',
      runInEdge: async opts => {
        passes.push(opts.copyLoginState);
        return { ok: false, error: errMsg };
      },
    });
    const res = await sub.submit({ title: 'T', description: 'B', fingerprint: 'fp-' + errMsg });
    assert.equal(res.ok, false);
    assert.equal(res.uncertain, true, errMsg + ' 必须标 uncertain');
    assert.equal(res.code, 'uncertain');
    assert.deepEqual(passes, [true], errMsg + ' 绝不能换空白配置跑第二趟');
  }
});

test('双趟登录态与 30 秒去重：明确未登录时安全换空白配置，POST 返回 403 不跑第二趟', async () => {
  let clock = 10000;
  const edgeCalls = [];
  const cfg = { projectId: 2052251, origin: 'https://codehub.example.invalid', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' };
  const submitter = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    now: () => clock,
    fetchImpl: async () => ({ status: 401, headers: { get: () => 'application/json' } }),
    runInEdge: async opts => {
      edgeCalls.push(opts.copyLoginState);
      if (opts.copyLoginState) return { ok: false, needsLogin: true, error: '需要登录' };
      return { ok: true, value: { stage: 'done', ok: true, iid: 42, webUrl: 'https://codehub.example.invalid/g/r/issues/42' } };
    },
  });
  const r1 = await submitter.submit({ title: 'T1', description: 'B1', labels: ['Bug'], fingerprint: 'fp-1' });
  assert.equal(r1.ok, true);
  assert.equal(r1.iid, 42);
  assert.deepEqual(edgeCalls, [true, false]);

  clock += 5000;
  const r2 = await submitter.submit({ title: 'T1', description: 'B1', labels: ['Bug'], fingerprint: 'fp-1' });
  assert.equal(r2.deduplicated, true);
  assert.equal(edgeCalls.length, 2);
});

function makeServiceFixture(t, { issueSubmit, welinkCli = true, welinkExitCode = 0, welinkUid = 'fixture-user' } = {}) {
  const { root, logs } = makeLogsFixture(t);
  const calls = { welinkRun: [], clip: [], ext: [] };
  const welink = {
    to: 'fixture-maintainer',
    hasCli: () => welinkCli,
    parseJson: W.parseJson,
    run: async (args, opts) => {
      if (args[0] === 'auth') return { code: 0, stdout: `UID: ${welinkUid}\nUser Token: VALID` };
      calls.welinkRun.push({ args, opts });
      return { code: welinkExitCode, stdout: JSON.stringify({ code: 0 }), stderr: welinkExitCode ? 'failed' : '' };
    },
    writeClipboard: async text => { calls.clip.push(text); return { ok: true }; },
    openDesktop: async () => ({ ok: true, via: 'protocol' }),
  };
  const openxIssue = {
    issuesUrl: 'https://codehub.example.invalid/g/r/issues',
    state: async () => ({ ok: true, enabled: true, reachable: true, hasEdge: true, canDirectSubmit: true, reason: '', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' }),
    submit: issueSubmit,
    buildNewIssueUrl: () => 'https://codehub.example.invalid/g/r/issues/new',
    writeClipboard: async text => { calls.clip.push(text); return { ok: true }; },
    openExternal: async url => { calls.ext.push(url); return { ok: true }; },
  };
  const svc = createHubFeedbackService({
    edition: 'member',
    info: () => ({ productName: 'AI HUB-Huawei', edition: '成员版', version: '5.6.175', platform: 'win32 10.0.22631' }),
    logsDir: logs,
    downloadsDir: () => path.join(root, 'downloads'),
    now: () => NOW,
    logger: { warn() {}, info() {} },
    receiverAddress: { resolve: async () => ({ urls: [] }) },
    welink,
    openxIssue,
  });
  return { root, logsDir: logs, svc, calls };
}

test('审查 P1-3 回归：正文含内部词时硬拦截公开提交，不调用内源也不静默发 WeLink', async t => {
  let issueCalls = 0;
  const f = makeServiceFixture(t, {
    issueSubmit: async () => { issueCalls++; return { ok: true, iid: 99 }; },
  });
  const badDesc = ['\u6210\u5458\u7248', '升级后无法启动'].join('');
  const r = await f.svc.submitIssue({ description: badDesc, category: 'bug' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'public-risk');
  assert.ok(Array.isArray(r.risks) && r.risks.length > 0);
  assert.equal(issueCalls, 0, '未通过公开风控不发往内源');
  assert.equal(f.calls.welinkRun.length, 0, '由用户决定改发 WeLink 或修改');
});

test('审查 Codex P1 回归：并发同文提交命中内源 403 时，整次投递去重只发 1 条 WeLink 消息', async t => {
  const f = makeServiceFixture(t, {
    issueSubmit: async () => {
      await new Promise(r => setTimeout(r, 30));
      return { ok: false, code: 'forbidden', reason: '无权提单' };
    },
    welinkCli: true,
  });
  const [r1, r2] = await Promise.all([
    f.svc.submitIssue({ description: '并发重复点击测试', category: 'bug' }),
    f.svc.submitIssue({ description: '并发重复点击测试', category: 'bug' }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.via, 'welink-fallback');
  assert.equal(f.calls.welinkRun.length, 1, '并发两次只发出 1 条 WeLink 消息');
  assert.equal(f.svc.mine().total, 1, '只写入 1 条历史记录');
});

test('审查 P1-4 回归：回退 WeLink 清空表单后，用快照文本调用 copyOpenIssue 照常复制并打开网页', async t => {
  const f = makeServiceFixture(t, {
    issueSubmit: async () => ({ ok: false, code: 'forbidden', reason: '无权提单' }),
    welinkCli: true,
  });
  const r = await f.svc.submitIssue({ description: '希望增加导出能力', category: 'feature' });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'welink-fallback');
  const cp = await f.svc.copyOpenIssue({ snapshotText: r.text, snapshotTitle: r.title, snapshotUrl: r.fallbackNewIssueUrl });
  assert.equal(cp.ok, true);
  assert.equal(cp.copied, true);
  assert.equal(cp.opened, true);
  assert.match(f.calls.clip[0], /希望增加导出能力/);
  assert.equal(f.calls.ext[0], 'https://codehub.example.invalid/g/r/issues/new');
});

test('服务层：提交内源 Issue 成功写入「我的反馈」带 issueIid 与 issueUrl；uncertain 不自动发 WeLink', async t => {
  const f1 = makeServiceFixture(t, {
    issueSubmit: async () => ({ ok: true, iid: 123, webUrl: 'https://codehub.example.invalid/g/r/issues/123' }),
  });
  const r = await f1.svc.submitIssue({ description: '希望增加导出功能', category: 'feature' });
  assert.equal(r.ok, true);
  assert.equal(r.iid, 123);
  assert.equal(f1.svc.mine().items[0].issueIid, 123);

  const f2 = makeServiceFixture(t, {
    issueSubmit: async () => ({ ok: false, code: 'uncertain', uncertain: true, reason: '超时未确认' }),
    welinkCli: true,
  });
  const r2 = await f2.svc.submitIssue({ description: '偶发卡顿' });
  assert.equal(r2.ok, false);
  assert.equal(r2.uncertain, true);
  assert.equal(f2.calls.welinkRun.length, 0);
});

test('复审 P0/P1 回归：排查会话未整理原答拦截、分身现场永不进公开区、纯报错不进标题', () => {
  const { feedbackDescription } = require('../renderer/troubleshoot-feedback');
  // 1) 真实排查模板未按格式输出【排查结论】：Agent 最后一段回答绝不进公开正文，且命中 risks 拦截
  const tsDesc = feedbackDescription({
    conclusion: { found: false, text: '我读了你的机密架构文档 SecretAlpha，结论是这里配置错了' },
    ctx: { areaLabel: 'CodeAgent 会话', symptom: '启动卡住', details: 'ECONNREFUSED 10.1.2.3' },
    sessionTitle: '排查1',
    kindLabel: 'CodeAgent',
  });
  const tsIssue = issueCore.buildPublicIssue({ description: tsDesc, includeErrors: false });
  assert.doesNotMatch(tsIssue.body, /SecretAlpha|机密架构文档/);
  assert.ok(tsIssue.risks.length > 0, '未整理排查原答必须触发风险拦截');

  // 1b) 排查结论只有【排查结论】没有【排查结论完】结束标记：同样拦截并剥离原答
  const tsUnclosed = feedbackDescription({
    conclusion: { found: true, complete: false, text: '【排查结论】\n我看到你目录里有 SecretBeta 方案文件' },
    ctx: { areaLabel: 'CodeAgent 会话', symptom: '启动卡住' },
    sessionTitle: '排查2',
    kindLabel: 'CodeAgent',
  });
  const tsUnclosedIssue = issueCore.buildPublicIssue({ description: tsUnclosed, includeErrors: false });
  assert.doesNotMatch(tsUnclosedIssue.body, /SecretBeta/);
  assert.ok(tsUnclosedIssue.risks.length > 0, '缺少结束标记的排查结论必须触发风险拦截');

  // 2) 分身自动现场含聊天问答：即使勾选 includeErrors=true 也绝不进入公开 <details>
  const avatarDesc = [
    '【分身 Beta 反馈】',
    '遇到的问题或建议：分身回复有点慢',
    '',
    '—— 以下是自动附上的现场（已隐去姓名、工号、手机号和密钥，可删改）——',
    '当前问答：张总问下周三项目评审材料准备好没有',
    '分身回答：已准备好请查收',
  ].join('\n');
  const avIssue = issueCore.buildPublicIssue({ description: avatarDesc, includeErrors: true });
  assert.doesNotMatch(avIssue.body, /张总|项目评审|已准备好请查收/);
  assert.equal(avIssue.strippedPrivateContext, true);

  // 3) 纯【原始报错】输入：取消勾选时拦截且标题/正文均不含原始报错；勾选时标题用中性默认不带原始报错
  const rawOnly = '【原始报错】\nTypeError: Cannot read properties of undefined (reading fooBar)';
  const rawOff = issueCore.buildPublicIssue({ description: rawOnly, includeErrors: false });
  assert.doesNotMatch(rawOff.title + '\n' + rawOff.body, /fooBar|TypeError/);
  assert.ok(rawOff.risks.length > 0, '纯报错取消勾选后公开正文为空必须拦截');
  const rawOn = issueCore.buildPublicIssue({ description: rawOnly, includeErrors: true });
  assert.doesNotMatch(rawOn.title, /fooBar|TypeError/, '勾选时也不拿原始报错当公开标题');
  assert.match(rawOn.body, /<details>/);
});

test('复审 P1 回归：非 Users 带空格盘符路径、根目录与用户目录带空格文件名、%USERPROFILE% 彻底脱敏，正常说居家连 VPN 不误拦', () => {
  const homePhrase = '我在\u5bb6\u91cc连 VPN 正常';
  const userSpacedDoc = ['C:', 'Users', 'bob', '客户 报告.docx'].join('\\');
  const userSpacedNoExt = ['C:', 'Users', 'bob', 'my 和 secret file'].join('\\');
  const s = issueCore.sanitizeForPublicIssue(`读取 D:\\Work Space\\客户B\\x.log，D:\\my report.docx，${userSpacedDoc}，${userSpacedNoExt} 报错，以及 D:\\Team Proj\\my report.docx，%USERPROFILE%\\Documents\\客户 C 方案.docx 异常；${homePhrase}`);
  assert.doesNotMatch(s, /Work Space|客户B|Team Proj|my report|客户 报告|my 和 secret file|USERPROFILE|客户 C 方案/);
  assert.ok(s.includes(homePhrase));
  assert.deepEqual(issueCore.publicLeakCheck(s), []);
});

test('复审 P1 回归：只读 401 未登录(evalInterrupted=false)正常跑第二趟与回退；POST 中断(evalInterrupted=true)/201缺iid/500 才判 uncertain 并锁 10 分钟', async () => {
  const makePageRes = async (status, body) => {
    const script = buildCreateIssueScript({ projectId: '2052251', title: 't', description: 'b', labels: [], guardKey: `g_${status}_${Math.random()}`, deadlineAt: Date.now() + 60000 });
    const fakeWin = { location: { href: 'https://codehub.example.invalid/g/r/files' }, sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } } };
    const fakeDoc = { cookie: 'x_login_csrf_token=tok', querySelector: () => null, querySelectorAll: () => [] };
    const fakeFetch = async (u, init = {}) => {
      if (init.method === 'POST') return { status, ok: status >= 200 && status < 300, text: async () => body };
      return { status: 200, ok: true, json: async () => ({ id: 1 }) };
    };
    return (new Function('window', 'document', 'fetch', 'AbortSignal', 'return ' + script))(fakeWin, fakeDoc, fakeFetch, AbortSignal);
  };
  const r201 = await makePageRes(201, '{}');
  assert.equal(r201.ok, false);
  assert.equal(r201.uncertain, true, '201 缺 iid 必须判 uncertain');
  const r500 = await makePageRes(500, '{"message":"Internal Server Error"}');
  assert.equal(r500.ok, false);
  assert.equal(r500.uncertain, true, '500 必须判 uncertain');

  // A. 只读登录检查未登录（脚本干净返回 waiting-login，evalInterrupted=false）：必须继续跑第二趟空白登录并成功
  const passes = [];
  const subLogin = createOpenxIssueSubmitter({
    env: {},
    versions: { electron: '35.0.0' },
    findEdgeFn: () => 'C:/msedge.exe',
    config: { origin: 'https://codehub.example.invalid', projectId: '2052251', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' },
    runInEdge: async ({ copyLoginState }) => {
      passes.push(copyLoginState);
      if (copyLoginState) return { ok: false, evalInterrupted: false, needsLogin: true, error: '页面还没登录好' };
      return { ok: true, value: { stage: 'done', ok: true, iid: 88, webUrl: 'https://codehub.example.invalid/g/r/issues/88' } };
    },
  });
  const okAfterLoginRetry = await subLogin.submit({ title: '测试未登录重跑', description: '正文', fingerprint: 'fp-login-1' });
  assert.equal(okAfterLoginRetry.ok, true);
  assert.equal(okAfterLoginRetry.iid, 88);
  assert.deepEqual(passes, [true, false], '只读未登录且未中断时，必须正常跑第二趟空白配置');

  // B. 两趟都 evalInterrupted=false 未登录：返回 needs-login（uncertain=false），允许服务层自动回退 WeLink
  const subBothUnauth = createOpenxIssueSubmitter({
    env: {},
    versions: { electron: '35.0.0' },
    findEdgeFn: () => 'C:/msedge.exe',
    config: { origin: 'https://codehub.example.invalid', projectId: '2052251', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' },
    runInEdge: async () => ({ ok: false, evalInterrupted: false, needsLogin: true, error: '需要登录（停在 login.example）' }),
  });
  const bothUnauth = await subBothUnauth.submit({ title: '两趟未登录', description: '正文', fingerprint: 'fp-login-2' });
  assert.equal(bothUnauth.ok, false);
  assert.equal(!!bothUnauth.uncertain, false, '零 POST 的纯未登录不得判 uncertain，确保可自动回退 WeLink');
  assert.equal(bothUnauth.code, 'needs-login');

  // C. POST 途中非干净中断(evalInterrupted=true)：立即判 uncertain、绝不跑第二趟、10 分钟内阻止误重提
  let edgeCalls = 0;
  const sub = createOpenxIssueSubmitter({
    env: {},
    versions: { electron: '35.0.0' },
    findEdgeFn: () => 'C:/msedge.exe',
    config: { origin: 'https://codehub.example.invalid', projectId: '2052251', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' },
    runInEdge: async () => {
      edgeCalls++;
      return { ok: false, evalInterrupted: true, needsLogin: false, error: '页面里的查询出错：Execution context was destroyed' };
    },
  });
  const first = await sub.submit({ title: '测试', description: '正文', fingerprint: 'fp-unc-1' });
  assert.equal(first.ok, false);
  assert.equal(first.uncertain, true);
  assert.equal(edgeCalls, 1, 'evalInterrupted=true 时绝不换空白配置跑第二趟');

  const second = await sub.submit({ title: '测试', description: '正文', fingerprint: 'fp-unc-1' });
  assert.equal(second.uncertain, true);
  assert.equal(second.heldAfterUncertain, true);
  assert.equal(edgeCalls, 1, 'uncertain 保护期内普通重复提交绝不二次 POST');

  const forced = await sub.submit({ title: '测试', description: '正文', fingerprint: 'fp-unc-1', forceRetryAfterUncertain: true });
  assert.equal(forced.uncertain, true);
  assert.equal(edgeCalls, 2, '仅在用户显式确认未创建(forceRetryAfterUncertain)后才允许再试');
});

test('复审 P1 回归：公开正文相同但私聊报错详情不同时不被吞掉；uncertain 后即使日志增长勾选报错也不绕过 10 分钟锁；snapshotUrl 校验主机', async t => {
  let issueCalls = 0;
  const f1 = makeServiceFixture(t, {
    issueSubmit: async () => { issueCalls++; return { ok: false, code: 'forbidden', reason: '无权提单' }; },
    welinkCli: true,
  });
  const a = await f1.svc.submitIssue({ description: '菜单打不开\n【原始报错】\nERR_A', category: 'bug', includeErrors: false });
  const b = await f1.svc.submitIssue({ description: '菜单打不开\n【原始报错】\nERR_B', category: 'bug', includeErrors: false });
  assert.equal(a.via, 'welink-fallback');
  assert.equal(b.via, 'welink-fallback');
  assert.equal(f1.calls.welinkRun.length, 2, '两条私聊报错不同的回退消息都必须发出');

  // 服务层 uncertain 后写入日志且 logsDir 新增报错行，勾选 includeErrors=true 再次提交仍命中 10 分钟保护锁
  let uncCalls = 0;
  const f2 = makeServiceFixture(t, {
    issueSubmit: async () => { uncCalls++; return { ok: false, code: 'uncertain', uncertain: true, reason: '网关 500' }; },
    welinkCli: true,
  });
  const u1 = await f2.svc.submitIssue({ description: '偶发失败', category: 'bug', includeErrors: true });
  fs.appendFileSync(path.join(f2.logsDir, 'hub-feedback.log'), `${new Date().toISOString()} error {"message":"new error line after uncertain"}\n`);
  const u2 = await f2.svc.submitIssue({ description: '偶发失败', category: 'bug', includeErrors: true });
  assert.equal(u1.uncertain, true);
  assert.equal(u2.heldAfterUncertain, true);
  assert.equal(uncCalls, 1, '动态日志变化不影响公开正文指纹，uncertain 保护窗口依然阻止二次提交');

  // snapshotUrl 非内源主机时忽略并回退内源新建页
  const cp = await f1.svc.copyOpenIssue({ snapshotText: '标题\n\n安全正文', snapshotTitle: '标题', snapshotUrl: 'https://evil.example.com/phish' });
  assert.equal(cp.ok, true);
  assert.equal(f1.calls.ext[0], 'https://codehub.example.invalid/g/r/issues/new');
});

test('IPC 注册包含全部 4 个内源 Issue 通道', () => {
  const names = [];
  registerHubFeedbackIpc({ handle: n => names.push(n) }, {});
  for (const ch of ['hub-feedback:issue-state', 'hub-feedback:issue-preview', 'hub-feedback:issue-submit', 'hub-feedback:issue-copy-open']) {
    assert.ok(names.includes(ch), ch);
  }
});
