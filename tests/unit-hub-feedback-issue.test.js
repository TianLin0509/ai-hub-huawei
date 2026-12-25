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

const http = require('node:http');
const crypto = require('node:crypto');
const openxConfig = require('../core/app-update/openx-config');
const issueCore = require('../core/hub-feedback-issue');
const { createOpenxIssueSubmitter, buildLoginCheckScript, buildPostIssueScript, buildCreateIssueScript, buildNewIssueUrl } = require('../main/openx-issue-submitter');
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

  // 2) 分身自动现场含聊天问答（新模板【分身反馈】与旧模板【分身 Beta 反馈】都要识别并去重/剥离前缀）
  for (const tag of ['【分身反馈】', '【分身 Beta 反馈】']) {
    const avatarDesc = [
      tag,
      '遇到的问题或建议：分身回复有点慢',
      '',
      '—— 以下是自动附上的现场（已隐去姓名、工号、手机号和密钥，可删改）——',
      '当前问答：张总问下周三项目评审材料准备好没有',
      '分身回答：已准备好请查收',
    ].join('\n');
    const avIssue = issueCore.buildPublicIssue({ description: avatarDesc, includeErrors: true });
    assert.doesNotMatch(avIssue.body, /张总|项目评审|已准备好请查收/);
    assert.equal(avIssue.strippedPrivateContext, true);
    assert.doesNotMatch(avIssue.title, /分身(?:\s*Beta)?\s*反馈/, `标题剥掉模板前缀：${tag}`);
    assert.match(avIssue.title, /分身回复有点慢/);
  }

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

test('IPC 注册包含全部 5 个内源 Issue 通道，且 issue-submit 转发实时阶段进度', async () => {
  const handlers = new Map();
  const sent = [];
  const svcStub = {
    issueStats: () => ({ ok: true, counts: { issueOk: 2 }, medianTookMs: 4200 }),
    submitIssue: async opts => {
      opts.onProgress?.({ stage: 'checking-login', pass: 'copy', passIndex: 1 });
      opts.onProgress?.({ stage: 'writing', pass: 'copy', passIndex: 1 });
      return { ok: true, via: 'openx-issue', iid: 7 };
    },
  };
  registerHubFeedbackIpc({ handle: (n, fn) => handlers.set(n, fn) }, svcStub);
  for (const ch of ['hub-feedback:issue-state', 'hub-feedback:issue-preview', 'hub-feedback:issue-submit', 'hub-feedback:issue-copy-open', 'hub-feedback:issue-stats']) {
    assert.ok(handlers.has(ch), ch);
  }
  const st = handlers.get('hub-feedback:issue-stats')();
  assert.equal(st.ok, true);
  assert.equal(st.counts.issueOk, 2);
  const sub = await handlers.get('hub-feedback:issue-submit')({ sender: { send: (ch, p) => sent.push({ ch, p }) } }, { description: '进度测试' });
  assert.equal(sub.ok, true);
  assert.deepEqual(sent.map(x => [x.ch, x.p.stage]), [
    ['hub-feedback:issue-progress', 'checking-login'],
    ['hub-feedback:issue-progress', 'writing'],
  ]);
});

test('两阶段脚本物理隔离：读脚本绝不发 POST；写脚本锁定绝对同源 URL、禁自动重定向、校验 origin 与剩余预算', async () => {
  const events = [];
  const fetchCalls = [];
  let userStatus = 401;
  let postMode = 'ok';
  let curOrigin = 'https://codehub.example.invalid';
  const makeEnv = () => {
    const store = new Map();
    return {
      window: {},
      location: { origin: curOrigin, href: curOrigin + '/g/r' },
      sessionStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
      document: { readyState: 'interactive', cookie: 'x_login_csrf_token=tok1', querySelector: () => null, querySelectorAll: () => [] },
      fetch: async (url, init = {}) => {
        fetchCalls.push({ url, mode: init.mode, redirect: init.redirect, method: init.method || 'GET' });
        if (String(url).endsWith('/api/v4/user')) {
          events.push('user:' + userStatus);
          return userStatus === 200
            ? { status: 200, ok: true, json: async () => ({ id: 7, username: 'u' }) }
            : { status: userStatus, ok: false, json: async () => ({}) };
        }
        if (init.method === 'POST') {
          events.push('post:' + postMode);
          if (postMode === 'redirect') {
            return { status: 0, type: 'opaqueredirect', ok: false, text: async () => '' };
          }
          return { status: 201, ok: true, text: async () => JSON.stringify({ iid: 55, web_url: 'https://example.invalid/issues/55' }) };
        }
        return { status: 404, ok: false, text: async () => '' };
      },
      AbortSignal: { timeout: () => undefined },
      Date, Array, Number, String, JSON, decodeURIComponent,
    };
  };

  // 1) 读脚本不含 POST 调用且锁定绝对 URL + same-origin + redirect:manual
  const readScript = buildLoginCheckScript({ expectedOrigin: 'https://codehub.example.invalid' });
  assert.doesNotMatch(readScript, /['"]POST['"]/, '阶段 1 只读脚本物理上不含任何 POST');
  const r1 = await vm.runInNewContext(readScript, makeEnv());
  assert.equal(r1.stage, 'needs-login');
  assert.deepEqual(events, ['user:401']);
  assert.equal(fetchCalls[0].url, 'https://codehub.example.invalid/api/v4/user');
  assert.equal(fetchCalls[0].mode, 'same-origin');
  assert.equal(fetchCalls[0].redirect, 'manual');

  events.length = 0;
  userStatus = 200;
  const r1b = await vm.runInNewContext(readScript, makeEnv());
  assert.equal(r1b.stage, 'ready');
  assert.deepEqual(events, ['user:200']);

  // 2) 写脚本遇到页面刚跳到登录域（origin 不匹配）：零 POST 返回 needs-login（uncertain=false）
  events.length = 0;
  curOrigin = 'https://login.example.invalid';
  const wOrigin = buildPostIssueScript({ projectId: 2052251, title: 'T', description: 'B', guardKey: 'wo1', expectedOrigin: 'https://codehub.example.invalid', deadlineAt: Date.now() + 60000 });
  const rOrigin = await vm.runInNewContext(wOrigin, makeEnv());
  assert.equal(rOrigin.code, 'needs-login');
  assert.equal(rOrigin.uncertain, false);
  assert.deepEqual(events, [], 'origin 不匹配时绝不发 POST');

  // 3) 写脚本遇到剩余预算不足 MIN_POST_WINDOW_MS（14s）：零 POST 返回 timeout（uncertain=false）
  curOrigin = 'https://codehub.example.invalid';
  const wBudget = buildPostIssueScript({ projectId: 2052251, title: 'T', description: 'B', guardKey: 'wb2', expectedOrigin: 'https://codehub.example.invalid', deadlineAt: Date.now() + 12000 });
  const rBudget = await vm.runInNewContext(wBudget, makeEnv());
  assert.equal(rBudget.code, 'timeout');
  assert.equal(rBudget.uncertain, false);
  assert.deepEqual(events, []);

  // 4) POST 收到 opaqueredirect（如 307/308）：禁止自动跟随且立即判 uncertain（不重试）
  postMode = 'redirect';
  fetchCalls.length = 0;
  const wRedir = buildPostIssueScript({ projectId: 2052251, title: 'T', description: 'B', labels: ['Bug'], guardKey: 'wr1', expectedOrigin: 'https://codehub.example.invalid', deadlineAt: Date.now() + 60000 });
  const rRedir = await vm.runInNewContext(wRedir, makeEnv());
  assert.equal(rRedir.ok, false);
  assert.equal(rRedir.uncertain, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://codehub.example.invalid/api/v4/projects/2052251/issues');
  assert.equal(fetchCalls[0].mode, 'same-origin');
  assert.equal(fetchCalls[0].redirect, 'manual');

  // 5) origin 正确且预算充足：正常发 POST 成功
  events.length = 0;
  postMode = 'ok';
  const wOk = buildPostIssueScript({ projectId: 2052251, title: 'T', description: 'B', guardKey: 'wb3', expectedOrigin: 'https://codehub.example.invalid', deadlineAt: Date.now() + 60000 });
  const rOk = await vm.runInNewContext(wOk, makeEnv());
  assert.equal(rOk.ok, true);
  assert.equal(rOk.iid, 55);
  assert.deepEqual(events, ['post:ok']);
});

// 纯 Node 回环假 CDP 服务器（零第三方依赖），用于真协议级验证 company-edge-capture.js 两阶段主进程控写。
function startFakeCdpServer(t, onCdpMessage) {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const sendWsText = (socket, obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    try { socket.write(Buffer.concat([header, payload])); } catch {}
  };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = server.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = !!(buf[1] & 0x80);
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        buf = buf.subarray(offset + maskLen + len);
        if (masked) { for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i & 3]; }
        if (opcode === 0x8) { try { socket.end(); } catch {} return; }
        if (opcode === 0x1) {
          let msg;
          try { msg = JSON.parse(data.toString('utf8')); } catch { continue; }
          onCdpMessage(msg, obj => sendWsText(socket, obj), socket);
        }
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const s of sockets) { try { s.destroy(); } catch {} }
        server.close();
      });
      resolve(server.address().port);
    });
  });
}

function loadCaptureWithFakeEdge(t, port) {
  const edgePath = require.resolve('../main/edge-headless');
  const capturePath = require.resolve('../main/company-edge-capture');
  const origEdge = require.cache[edgePath];
  const origCapture = require.cache[capturePath];
  require.cache[edgePath] = {
    id: edgePath,
    filename: edgePath,
    loaded: true,
    exports: {
      findEdge: () => 'C:\\Edge\\msedge.exe',
      launchHeadlessEdge: async ({ prepare } = {}) => {
        if (typeof prepare === 'function') prepare(os.tmpdir());
        return { port, closed: false, close: async () => {}, closeSync: () => {} };
      },
    },
  };
  delete require.cache[capturePath];
  const freshCapture = require('../main/company-edge-capture');
  t.after(() => {
    if (origEdge) require.cache[edgePath] = origEdge; else delete require.cache[edgePath];
    if (origCapture) require.cache[capturePath] = origCapture; else delete require.cache[capturePath];
  });
  return freshCapture;
}

test('真 CDP 协议级验证（两阶段主进程控写）：只读阶段任何中断均不误锁；写阶段一旦下发任何中断/断连 100% 锁 uncertain', async t => {
  let mode = 'read-recover';
  let readEvalCount = 0;
  let writeEvalCount = 0;
  const port = await startFakeCdpServer(t, (msg, send, socket) => {
    if (msg.method === 'Page.enable' || msg.method === 'Page.navigate') {
      return send({ id: msg.id, result: {} });
    }
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('chromewebdata')) {
        return send({ id: msg.id, result: { result: { value: { host: 'codehub.example.invalid', href: 'https://codehub.example.invalid/g/r', ready: 'interactive', hasPassword: false, hasQr: false, errorPage: false } } } });
      }
      const isWrite = expr.includes('POST') || expr.includes('__write__');
      if (!isWrite) {
        readEvalCount += 1;
        if (mode === 'read-recover') {
          if (readEvalCount === 1) return send({ id: msg.id, result: { exceptionDetails: { text: 'Execution context was destroyed' } } });
          return send({ id: msg.id, result: { result: { value: { stage: 'ready', ok: true } } } });
        }
        if (mode === 'read-exhaust') {
          return send({ id: msg.id, result: { exceptionDetails: { text: 'Execution context was destroyed' } } });
        }
        if (mode === 'read-ws-drop') {
          socket.destroy();
          return;
        }
        // write-interrupt / write-ws-drop: 阶段 1 只读登录确认通过，进入阶段 2 写脚本
        return send({ id: msg.id, result: { result: { value: { stage: 'ready', ok: true } } } });
      }
      // 阶段 2 写脚本（物理上只在主进程置 writePhaseEntered=true 后才下发）
      writeEvalCount += 1;
      if (mode === 'read-recover') {
        return send({ id: msg.id, result: { result: { value: { stage: 'done', ok: true, iid: 301, webUrl: 'https://codehub.example.invalid/g/r/issues/301' } } } });
      }
      if (mode === 'write-interrupt') {
        return send({ id: msg.id, result: { exceptionDetails: { text: 'Execution context was destroyed during POST' } } });
      }
      if (mode === 'write-ws-drop') {
        socket.destroy();
        return;
      }
    }
  });

  const cap = loadCaptureWithFakeEdge(t, port);
  const cfg = { projectId: 2052251, origin: 'https://codehub.example.invalid', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' };

  // A) 只读阶段遭遇页面跳转销毁上下文：同一次 Edge 内重试一次并成功进入写阶段
  mode = 'read-recover'; readEvalCount = 0; writeEvalCount = 0;
  const stages = [];
  const rA = await cap.runInEdge({
    url: cfg.repoUrl,
    readyUrl: /^https:\/\/codehub\.example\.invalid\//i,
    script: '/* read */',
    writeScript: '/* __write__ */',
    minWriteWindowMs: 1000,
    accept: v => v && v.stage === 'ready',
    pollMs: 30,
    firstPollMs: 20,
    allowInteractive: true,
    stopOnEvalFailure: true,
    onStage: s => stages.push(s),
    timeoutMs: 5000,
  });
  assert.equal(rA.ok, true);
  assert.equal(rA.value.iid, 301);
  assert.equal(rA.writePhaseTracked, true);
  assert.equal(rA.writePhaseEntered, true);
  assert.equal(rA.readPhaseRetries, 1);
  assert.equal(readEvalCount, 2);
  assert.equal(writeEvalCount, 1);
  assert.ok(stages.includes('checking-login') && stages.includes('writing'));

  // B) 只读阶段上下文销毁耗尽重试（从未下发写脚本）：writePhaseTracked=true & writePhaseEntered=false -> 不误锁 uncertain，允许跑第二趟
  mode = 'read-exhaust'; readEvalCount = 0; writeEvalCount = 0;
  const subB = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    copyPageMs: 4000,
    blankPageMs: 4000,
    totalBudgetMs: 20000,
    runInEdge: opts => cap.runInEdge({ ...opts, pollMs: 20, firstPollMs: 20, timeoutMs: 3000, minWriteWindowMs: 500 }),
  });
  const rB = await subB.submit({ title: 'T', description: 'B', fingerprint: 'fp-read-exhaust' });
  assert.equal(rB.ok, false);
  assert.equal(!!rB.uncertain, false, '只读阶段未下发写脚本绝不能误判 uncertain');
  assert.equal(readEvalCount, 6);
  assert.equal(writeEvalCount, 0, '全程零写脚本下发');

  // C) 只读阶段 WS 突然断连（从未下发写脚本）：物理上零 POST，不误锁 uncertain，允许换趟/回退 WeLink
  mode = 'read-ws-drop'; readEvalCount = 0; writeEvalCount = 0;
  const subC0 = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    copyPageMs: 4000,
    blankPageMs: 4000,
    totalBudgetMs: 20000,
    runInEdge: opts => cap.runInEdge({ ...opts, pollMs: 20, firstPollMs: 20, timeoutMs: 3000, minWriteWindowMs: 500 }),
  });
  const rC0 = await subC0.submit({ title: 'T', description: 'B', fingerprint: 'fp-read-ws-drop' });
  assert.equal(rC0.ok, false);
  assert.equal(!!rC0.uncertain, false);
  assert.equal(writeEvalCount, 0);

  // D) 主进程已下发写脚本后页面上下文销毁（审查 Codex P0 回归）：无需任何页面绑定，100% 判 uncertain、绝不跑第二趟（只发 1 次写脚本）
  mode = 'write-interrupt'; readEvalCount = 0; writeEvalCount = 0;
  const subD = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    copyPageMs: 4000,
    blankPageMs: 4000,
    totalBudgetMs: 20000,
    runInEdge: opts => cap.runInEdge({ ...opts, pollMs: 20, firstPollMs: 20, timeoutMs: 3000, minWriteWindowMs: 500 }),
  });
  const rD = await subD.submit({ title: 'T', description: 'B', fingerprint: 'fp-write-int' });
  assert.equal(rD.ok, false);
  assert.equal(rD.uncertain, true);
  assert.equal(rD.writePhaseEntered, true);
  assert.equal(writeEvalCount, 1, '写阶段中断绝不重试、绝不跑第二趟');

  // E) 写脚本执行中途 WS 断连：100% fail-closed 判 uncertain、绝不跑第二趟
  mode = 'write-ws-drop'; readEvalCount = 0; writeEvalCount = 0;
  const subE = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    copyPageMs: 4000,
    blankPageMs: 4000,
    totalBudgetMs: 20000,
    runInEdge: opts => cap.runInEdge({ ...opts, pollMs: 20, firstPollMs: 20, timeoutMs: 3000, minWriteWindowMs: 500 }),
  });
  const rE = await subE.submit({ title: 'T', description: 'B', fingerprint: 'fp-write-ws-drop' });
  assert.equal(rE.ok, false);
  assert.equal(rE.uncertain, true);
  assert.equal(rE.writePhaseEntered, true);
  assert.equal(writeEvalCount, 1);
});

test('自适应登录顺序与 Edge 路径缓存：空白单点登录成功后下一次优先走空白登录，免去重复探测耗时', async () => {
  let clock = 10000;
  let findCalls = 0;
  const passHistory = [];
  const cfg = { projectId: 2052251, origin: 'https://codehub.example.invalid', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' };
  const sub = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    now: () => clock,
    fetchImpl: async () => ({ status: 401, headers: { get: () => 'application/json' } }),
    findEdgeFn: () => { findCalls += 1; return 'C:\\Edge\\msedge.exe'; },
    runInEdge: async ({ copyLoginState, onStage }) => {
      passHistory.push(copyLoginState);
      onStage?.('checking-login');
      if (copyLoginState) return { ok: false, evalInterrupted: false, writePhaseTracked: true, writePhaseEntered: false, needsLogin: true, error: '需要登录' };
      onStage?.('writing');
      return { ok: true, value: { stage: 'done', ok: true, iid: 90 + passHistory.length, webUrl: 'https://codehub.example.invalid/g/r/issues/99' } };
    },
  });

  await sub.state();
  const progress1 = [];
  const r1 = await sub.submit({ title: '第一次', description: 'B1', fingerprint: 'fp-adp-1', onProgress: p => progress1.push(p) });
  assert.equal(r1.ok, true);
  assert.equal(r1.via, 'edge-blank');
  assert.deepEqual(passHistory, [true, false]);
  assert.equal(progress1.some(p => p.passIndex === 2 && p.stage === 'writing'), true);

  // 10 秒内第二次提交：直接先试空白单点登录（1 趟命中），且 findEdge 命中 60 秒缓存
  clock += 10000;
  const r2 = await sub.submit({ title: '第二次', description: 'B2', fingerprint: 'fp-adp-2' });
  assert.equal(r2.ok, true);
  assert.equal(r2.via, 'edge-blank');
  assert.deepEqual(passHistory, [true, false, false], '记住空白登录优先后，第二次 1 趟直达');
  assert.equal(findCalls, 1, '60 秒内 findEdge 只扫描一次');
});

test('known no-issue outcomes allow WeLink even when another Edge pass was disallowed', async t => {
  const outcomes = [
    { code: 'forbidden', status: 403 }, { code: 'needs-login', status: 401 },
    { code: 'needs-login', paused: true }, { code: 'network', writePhaseEntered: false },
    { code: 'uncertain', uncertain: true },
  ];
  const f = makeServiceFixture(t, { welinkCli: true, issueSubmit: async () => ({ ok: false, w3FallbackAllowed: false, ...outcomes.shift() }) });
  for (const text of ['权限不足', '会话失效', '退出后提交', '只读网络失败']) {
    assert.equal((await f.svc.submitIssue({ description: `反馈送达回归 ${text}`, category: 'bug' })).via, 'welink-fallback');
  }
  assert.equal((await f.svc.submitIssue({ description: '反馈送达回归 写阶段响应丢失', category: 'bug' })).uncertain, true);
  assert.equal(f.calls.welinkRun.length, 4);
});

test('本机隐私安全统计 feedback-stats.json：严格枚举白名单（Codex P1）、并发共享不重计且双方均收进度（Codex P2）、零用户文本落盘', async t => {
  const outcomes = [
    { ok: true, iid: 101, webUrl: 'https://codehub.example.invalid/g/r/issues/101', via: 'edge-copy', tookMs: 4200, readPhaseRetries: 1 },
    { ok: false, code: 'forbidden', reason: '无权提单', tookMs: 3100 },
    { ok: false, code: 'uncertain', uncertain: true, writePhaseTracked: true, writePhaseEntered: true, reason: '写阶段断连', tookMs: 8500 },
    { ok: false, code: 'https://evil.internal/secret', reason: '任意异常码测试', tookMs: 1200 },
  ];
  let idx = 0;
  const f = makeServiceFixture(t, {
    issueSubmit: async ({ onProgress }) => {
      onProgress?.({ stage: 'checking-login', pass: 'copy', passIndex: 1 });
      return outcomes[idx++];
    },
    welinkCli: true,
  });

  const secretText = '机密客户项目XYZ_PRIVATE_TOKEN_999';
  const r1 = await f.svc.submitIssue({ description: '导出按钮响应慢 ' + secretText, category: 'bug' });
  assert.equal(r1.ok, true);

  const rBlocked = await f.svc.submitIssue({ description: ['\u6210\u5458\u7248', '异常 ' + secretText].join(''), category: 'bug' });
  assert.equal(rBlocked.code, 'public-risk');

  const fbStages = [];
  const r2 = await f.svc.submitIssue({ description: '自动回退统计测试 ' + secretText, category: 'feature', onProgress: p => fbStages.push(p.stage) });
  assert.equal(r2.ok, true);
  assert.equal(r2.via, 'welink-fallback');
  assert.deepEqual(fbStages, ['checking-login', 'fallback-welink']);

  const r3 = await f.svc.submitIssue({ description: '写阶段中断统计测试 ' + secretText, category: 'bug' });
  assert.equal(r3.uncertain, true);

  // Codex P1 回归：异常短 URL 作为 code 传入时，白名单强制归为 'other'，绝不写入统计文件
  const rBadCode = await f.svc.submitIssue({ description: '非法错误码白名单测试', category: 'bug', autoFallbackWelink: false });
  assert.equal(rBadCode.ok, false);
  assert.equal(f.svc.issueStats().lastOutcome.code, 'other');

  const rCopy = await f.svc.copyOpenIssue({ description: '网页兜底统计测试 ' + secretText, category: 'question' });
  assert.equal(rCopy.ok, true);

  const st = f.svc.issueStats();
  assert.equal(st.ok, true);
  assert.equal(st.counts.issueOk, 1);
  assert.equal(st.counts.issueOkCopy, 1);
  assert.equal(st.counts.issueReadPhaseRecovered, 1);
  assert.equal(st.counts.scrubBlocked, 1);
  assert.equal(st.counts.issueForbidden, 1);
  assert.equal(st.counts.welinkFallbackOk, 1);
  assert.equal(st.counts.issueUncertain, 1);
  assert.equal(st.counts.issueWritePhaseInterrupted, 1);
  assert.equal(st.counts.issueOtherFail, 1);
  assert.equal(st.counts.copyOpenIssue, 1);
  assert.equal(st.medianTookMs, 4200);
  assert.equal(f.svc.status().issueStats.counts.issueOk, 1);

  const rawFile = fs.readFileSync(path.join(f.root, 'feedback-stats.json'), 'utf8');
  assert.doesNotMatch(rawFile, /XYZ_PRIVATE_TOKEN_999|导出按钮|机密客户|codehub\.example\.invalid|evil\.internal/, '统计文件严禁写入任何用户输入、标题、URL 或非白名单错误码');

  // Codex P2 回归：不同私聊 contact 并发提交同一公开内容，共用 1 次内源 submit，双方都收到进度，且 issueOk 只记 1 次
  const cfg = { projectId: 2052251, origin: 'https://codehub.example.invalid', repoUrl: 'https://codehub.example.invalid/g/r', issuesUrl: 'https://codehub.example.invalid/g/r/issues', newIssueUrl: 'https://codehub.example.invalid/g/r/issues/new' };
  const realSub = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: cfg,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    runInEdge: async ({ onStage }) => {
      await new Promise(r => setTimeout(r, 25));
      onStage?.('writing');
      return { ok: true, value: { stage: 'done', ok: true, iid: 777, webUrl: 'https://codehub.example.invalid/g/r/issues/777' } };
    },
  });
  const fConc = makeServiceFixture(t, { issueSubmit: opts => realSub.submit(opts), welinkCli: true });
  const pA = [], pB = [];
  const [c1, c2] = await Promise.all([
    fConc.svc.submitIssue({ description: '并发同文不同联系方式测试', contact: 'userA', onProgress: p => pA.push(p.stage) }),
    fConc.svc.submitIssue({ description: '并发同文不同联系方式测试', contact: 'userB', onProgress: p => pB.push(p.stage) }),
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  assert.equal(c1.iid, 777);
  assert.equal(c2.iid, 777);
  assert.equal(c2.deduplicated, true);
  assert.ok(pA.includes('writing') && pB.includes('writing'), '并发共享提交时后续调用者也应收到实时进度');
  assert.equal(fConc.svc.issueStats().counts.issueOk, 1, '共享同一内源提交只记 1 次 issueOk');
});
