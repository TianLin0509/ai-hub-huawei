'use strict';
// 会话「详细信息 · 体检」（2026-12-11）：数据汇总与白话化、无数据不造数、脱敏、开发者指标只进给维护人的精简反馈。
// 返工（审查 12-11）：失败只认结构化字段、报错只取报错行、命令与网址只显示安全摘要、凭据/工号/内网路径脱敏、
// 首次响应不把先跑工具的耗时算进去、查询命令无匹配不算错、缺缓存字段不造 0%、「问问 Agent」各种回执的人话。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const health = require('../core/session-health');
const view = require('../renderer/session-health-view');
const { slimFeedback } = require('../core/hub-feedback-slim');

const T0 = 1_800_000_000_000;
const HOST = ['w3', 'hua' + 'wei', 'com'].join('.');
function sampleTurns() {
  return [
    { role: 'user', text: '把单测修好', ts: T0 },
    { role: 'assistant', ts: T0, tsEnd: T0 + 120_000, model: 'claude-opus-5-5', displayMessages: [{ ts: T0 + 4_000 }],
      toolCalls: [
        { name: 'Read', input: { file_path: 'D:/repo/core/a.js' }, status: 'completed', startedAt: T0 + 3_000, durationMs: 300 },
        { name: 'Edit', input: { file_path: 'D:/repo/core/a.js' }, status: 'completed', startedAt: T0 + 3_500, durationMs: 200 },
        { name: 'Bash', input: { command: 'npm test -- --token abcdefghijklmnop' }, isError: true, exitCode: 1, startedAt: T0 + 5_000,
          result: 'running 12 tests\nconst secretBusinessLogic = 42;\nError: 3 failed, see http://10.20.30.40:8080/log', durationMs: 90_000 },
      ] },
    { role: 'user', text: '继续', ts: T0 + 130_000 },
    { role: 'assistant', ts: T0 + 130_000, tsEnd: T0 + 160_000, model: 'claude-opus-5-5', displayMessages: [{ ts: T0 + 150_000 }], thinking: '先想一想' },
    { role: 'user', text: '好了吗', ts: T0 + 200_000 },
    { role: 'assistant', ts: T0 + 200_000, tsEnd: T0 + 205_000, model: 'claude-sonnet-5-5', nativeOutcome: 'failed',
      text: '这里是已经输出的半截业务方案，客户 A 的报价是 300 万\n\nAPI Error（这一轮没有完成）: 529 overloaded_error: Overloaded' },
  ];
}

test('汇总：轮数、失败轮、最近出错与人话原因（命令只显示安全摘要）', () => {
  const s = health.build(sampleTurns());
  assert.equal(s.roundCount, 3);
  assert.equal(s.failedCount, 2);
  assert.deepEqual(s.failedRounds.map(f => f.index), [1, 3]);
  assert.equal(s.failedRounds[0].reason, '执行「npm test …」没成功（退出码 1）');
  assert.equal(s.lastError.index, 3);
  assert.match(s.lastError.reason, /模型或接口这一轮报错/);
});

test('阻断 1：失败只认结构化字段；报错只取报错行，不带回答正文与工具整段输出', () => {
  const s = health.build(sampleTurns());
  const prints = s.failedRounds.flatMap(f => f.prints).join('\n');
  assert.match(prints, /Bash「npm test …」 退出码 1：Error: 3 failed, see http:\/\/<内网地址>/);
  assert.match(prints, /模型：529 overloaded_error: Overloaded/);
  assert.doesNotMatch(prints, /半截业务方案|300 万|secretBusinessLogic|running 12 tests|abcdefghijklmnop/);
  // 正常完成的回答以「错误：」开头不算失败
  const ok = health.build([{ role: 'user', text: '看看这段报错', ts: T0 }, { role: 'assistant', ts: T0, tsEnd: T0 + 1000, nativeOutcome: 'completed', text: '错误：你贴的这段代码少了分号' }]);
  assert.equal(ok.failedCount, 0);
  const noOutcome = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, text: 'API Error: 我在解释这个报错' }]);
  assert.equal(noOutcome.failedCount, 0);
  // 结构化失败但没有报错行：给固定说明，不拿正文凑
  const bare = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, nativeOutcome: 'failed', text: '客户机密方案第一段' }]);
  assert.deepEqual(bare.failedRounds[0].prints, ['模型：模型这一轮没正常结束（记录里没有报错行）']);
  // Claude 盘上 API 错误条目
  const api = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, isApiErrorMessage: true, text: 'API Error: 401 authentication_error' }]);
  assert.equal(api.failedCount, 1);
});

test('阻断 2：脱敏样例（原文 → 脱敏后）', () => {
  const table = [
    ['git clone https://alice:MyS3cr3tPass!@git.example.org/org/repo.git', /https:\/\/<凭据>@git\.example\.org/, /MyS3cr3tPass|alice/],
    ['curl --token SuperSecretToken998877 https://api.example.org', /--token <已隐去>/, /SuperSecretToken/],
    ['curl -u zhangsan:P@ssw0rd99 http://10.1.2.3/api', /-u <已隐去> http:\/\/<内网地址>/, /zhangsan|P@ssw0rd|10\.1\.2\.3/],
    ['mysql -u admin -pMyDbPass2026! -h 10.1.2.3', /-p<已隐去>/, /MyDbPass|admin|10\.1\.2\.3/],
    ['curl -H "Authorization: Bearer sk-ant-secret1234567890" https://x.org', /Authorization: <已隐去>/, /sk-ant-secret/],
    ['id Lwx123456 ZWX654321 wx1234567 l00123456 v20261207', /id <工号> <工号> <工号> <工号> v20261207/, /123456|654321|1234567|00123456/],
    [`see https://${HOST}/wireless-l2/nr-mac-scheduler/issues/42 now`, /see <内网地址> now/, /wireless-l2|scheduler|hua.?wei/i],
    ['API_KEY=abc123def OPENAI_TOKEN=xyz npm test', /API_KEY=<已隐去> OPENAI_TOKEN=<已隐去>/, /abc123def|=xyz/],
    ['https://portal.example.com/data?access_token=abcdef12345678&x=1', /portal\.example\.com/, /abcdef12345678/],
    ['D:\\work\\proj\\secret.txt failed', /failed/, /secret\.txt|proj/],
  ];
  for (const [raw, want, never] of table) {
    const out = health.scrubSecrets(raw);
    assert.match(out, want, `${raw} → ${out}`);
    assert.doesNotMatch(out, never, `${raw} → ${out}`);
  }
});

test('阻断 3：界面上命令只显示程序与安全子命令，网页只显示协议与域名', () => {
  assert.equal(health.safeCommand('curl -H "Authorization: Bearer sk-x" https://x.org'), 'curl …');
  assert.equal(health.safeCommand('mysql -u root -pSuper -e "select 1"'), 'mysql …');
  assert.equal(health.safeCommand('npm test'), 'npm test');
  assert.equal(health.safeCommand('git status --short'), 'git status …');
  assert.equal(health.safeCommand('API_KEY=1 node a.js --token t'), 'node …');
  assert.equal(health.safeCommand('npm login abcdef123456'), 'npm login …');
  assert.equal(health.safeUrl('https://u:p' + '@' + 'portal.example.com:8443/data?access_token=abc#x'), 'https://portal.example.com');
  const s = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, tsEnd: T0 + 100_000, toolCalls: [
    { name: 'Bash', input: { command: 'mysql -u root -pSuperSecret123 -e "select 1"' }, isError: true, exitCode: 1, durationMs: 90_000 },
    { name: 'WebFetch', input: { url: 'https://portal.example.com/data?access_token=abcdef12345678' }, status: 'completed', durationMs: 100 },
  ] }]);
  const shown = JSON.stringify([s.trail, s.failedRounds.map(f => f.reason), s.speed.slowRounds]);
  assert.match(shown, /跑了命令 mysql …（失败）/);
  assert.match(shown, /查了网页 https:\/\/portal\.example\.com/);
  assert.doesNotMatch(shown, /SuperSecret|root|access_token|abcdef12345678|select 1/);
});

test('复核 12-12 必须改 1–3：小写键值、密码带 @、safeCommand 收紧（审查复现样例逐条）', () => {
  const AT = '@';
  // 1. 小写带前缀的密钥键值
  const kv = health.scrubSecrets('my_api_token=LowerSecret998877 db_secret=DbPass123456');
  assert.equal(kv, 'my_api_token=<已隐去> db_secret=<已隐去>');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shd-kv-'));
  fs.mkdirSync(path.join(dir, 'logs'));
  const kvSlim = slimFeedback({ info: {}, description: 'x', logsDir: path.join(dir, 'logs'), devMetrics: '- 第 1 轮报错：my_api_token=LowerSecret998877 db_secret=DbPass123456' });
  assert.match(kvSlim.text, /my_api_token=<已隐去>/);
  assert.doesNotMatch(kvSlim.text, /LowerSecret|DbPass123456/);
  fs.rmSync(dir, { recursive: true, force: true });
  // 2. URL 密码里含 @（以及无冒号单令牌 URL）
  const pw = health.scrubSecrets('POST https://svc_user:P' + AT + 'ss:word!23' + AT + 'api.partner.io:8443/v2/run?api_key=abc999xyz&mode=1');
  assert.match(pw, /^POST https:\/\/<凭据>@api\.partner\.io:8443\/v2\/run\?api_key=<已隐去>/, pw);
  assert.doesNotMatch(pw, /ss:word|svc_user|abc999xyz/);
  const pat = health.scrubSecrets('https://MySecretPatToken987654' + AT + 'git.partner.io:8443/org/repo.git');
  assert.equal(pat, 'https://<凭据>@git.partner.io:8443/org/repo.git');
  assert.equal(health.safeUrl('https://svc_user:P' + AT + 'ss:word!23' + AT + 'api.partner.io:8443/v2'), 'https://api.partner.io');
  // 3. safeCommand：只留 1 个常见子命令，带引号的前缀变量剥掉，短内网域名也不上屏
  const cases = [
    ['redis-cli auth mysecretpass', 'redis-cli auth …'],
    ['ssh alice:mysecret', 'ssh …'],
    ['npm login mysecretpw', 'npm login …'],
    ['API_KEY="my secret val" node index.js', 'node …'],
    ["TOKEN='a b c' DEBUG=1 npm run build", 'npm run …'],
    [`curl ${HOST}`, 'curl …'],
    ['git commit -m "fix: secret"', 'git commit …'],
    ['redis-cli mysecretpass', 'redis-cli …'],
  ];
  for (const [raw, want] of cases) assert.equal(health.safeCommand(raw), want, raw);
});

test('复核 12-12 必须改 4：报错指纹跳过代码帧与调用栈，优先取明确的错误头', () => {
  const out = '12 | const msg = "客户A基站切换失败率阈值=0.05";\n13 | expect(x).toBe(1);\nAssertionError: expected 2 to equal 1';
  assert.equal(health.errorFingerprint(out), 'AssertionError: expected 2 to equal 1');
  assert.equal(health.errorFingerprint('> 7 | throw new Error("失败");\n    at run (D:\a\b.js:7:9)\nTypeError: x is not a function'), 'TypeError: x is not a function');
  assert.equal(health.errorFingerprint('npm WARN deprecated\nfatal: not a git repository'), 'fatal: not a git repository');
  assert.equal(health.errorFingerprint('  12 | 失败也写在源码里\n'), '');
  const s = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, tsEnd: T0 + 1000, toolCalls: [
    { name: 'Bash', input: { command: 'npm test' }, isError: true, exitCode: 1, result: out },
  ] }]);
  const dev = health.devMetricsText(s);
  assert.match(dev, /AssertionError/);
  assert.doesNotMatch(dev, /客户A|阈值/);
});

test('小建议：步骤轨迹按高度放满（约 5 轮一页），不再每页 2 轮', () => {
  const round = (index, n) => ({ index, ask: 'q', lines: Array.from({ length: n }, (_, i) => `读了 f${i}.js`) });
  const short = Array.from({ length: 10 }, (_, i) => round(10 - i, 3));
  assert.deepEqual(view.trailPages(short).map(p => p.length), [5, 5]);
  const long = Array.from({ length: 4 }, (_, i) => round(4 - i, 7));
  assert.ok(view.trailPages(long)[0].length >= 2 && view.trailPages(long)[0].length <= 3);
  assert.deepEqual(view.trailPages([round(1, 40)]).map(p => p.length), [1]);
  const html = view.trailBlock({ trail: short.slice().reverse() }, { trailPage: 0 });
  assert.equal((html.match(/class="shd-round"/g) || []).length, 5);
  assert.match(html, /1\/2/);
});

test('建议 2：查询命令无匹配（退出码 1、无报错行）不算失败；同一轮重跑成功的不算这轮出错', () => {
  const q = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, toolCalls: [
    { name: 'Bash', input: { command: 'rg "legacyApi" src/' }, exitCode: 1, status: 'failed', result: '' }] }]);
  assert.equal(q.failedCount, 0);
  const healed = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, toolCalls: [
    { name: 'Bash', input: { command: 'npm test' }, isError: true, exitCode: 1, result: 'Error: 1 failed' },
    { name: 'Edit', input: { file_path: 'a.js' }, status: 'completed' },
    { name: 'Bash', input: { command: 'npm test' }, status: 'completed', exitCode: 0 }] }]);
  assert.equal(healed.failedCount, 0);
  assert.equal(healed.trail[0].lines[0], '跑了命令 npm test（失败，后来重跑成功）');
});

test('增量复核：同轮自愈按原始命令比对——摘要相同（node …）的另一条命令成功，不算重跑成功', () => {
  const run = cmds => health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, toolCalls: cmds }]);
  const other = run([
    { name: 'Bash', input: { command: 'node scripts/build.js' }, isError: true, exitCode: 1, result: 'Error: build failed' },
    { name: 'Bash', input: { command: 'node -v' }, status: 'completed', exitCode: 0 }]);
  assert.equal(other.failedCount, 1);
  assert.equal(other.trail[0].lines[0], '跑了命令 node …（失败）');
  const same = run([
    { name: 'Bash', input: { command: 'node  scripts/build.js' }, isError: true, exitCode: 1, result: 'Error: build failed' },
    { name: 'Bash', input: { command: 'node scripts/build.js ' }, status: 'completed', exitCode: 0 }]);
  assert.equal(same.failedCount, 0);
  // 比对键只在内存里：不进摘要、不进开发者指标
  assert.doesNotMatch(JSON.stringify(other) + health.devMetricsText(other), /scripts\/build\.js|healKey/);
});

test('增量复核边缘项：错误码不撞 ENODEB/EDGE；Python 取末行错误；PowerShell 前缀变量剥掉；裸 auth= 与 -p"带空格" 隐去', () => {
  assert.equal(health.errorFingerprint('EDGE profile loaded for clientA\nTypeError: x is not a function'), 'TypeError: x is not a function');
  assert.equal(health.errorFingerprint('ENODEB cell 3 up\nEUTRA band ok\nError: ENOENT: no such file'), 'Error: ENOENT: no such file');
  assert.equal(health.errorFingerprint('ENODEB attach\nspawn x ENOENT'), 'spawn x ENOENT');
  assert.equal(health.errorFingerprint('Traceback (most recent call last):\n  File "a.py", line 3, in <module>\nValueError: bad value'), 'ValueError: bad value');
  assert.equal(health.errorFingerprint('Traceback (most recent call last):'), 'Traceback (most recent call last):');
  assert.equal(health.safeCommand('$env:PW="TopSecret99"; node a.js'), 'node …');
  assert.equal(health.safeCommand('$env:API_KEY = \'x y\'; $env:B=1; npm test'), 'npm test');
  assert.equal(health.scrubSecrets('auth=lowauth333 TOKEN=abc'), 'auth=<已隐去> TOKEN=<已隐去>');
  const p = health.scrubSecrets('mysql -u root -p"my secret pass" -h db');
  assert.doesNotMatch(p, /my secret|secret pass/, p);
});

test('建议 1：首次响应把先开始的工具算作「有动作」，不把工具耗时算成开口慢；有工具却没开始时间给 null', () => {
  const tools = [{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, tsEnd: T0 + 63_000, displayMessages: [{ ts: T0 + 63_000 }],
    toolCalls: [{ name: 'Bash', input: { command: 'npm test' }, status: 'completed', startedAt: T0 + 1_000, durationMs: 60_000 }] }];
  const s = health.build(tools);
  assert.equal(s.speed.rows[0].firstMs, 1_000);
  assert.doesNotMatch(JSON.stringify(s.speed.slowRounds), /开口前等了/);
  const noStart = JSON.parse(JSON.stringify(tools));
  delete noStart[1].toolCalls[0].startedAt;
  assert.equal(health.build(noStart).speed.rows[0].firstMs, null);
  // 只有提交时间（与提问同刻）时算不出
  assert.equal(health.build([{ role: 'user', text: 'hi', ts: T0 }, { role: 'assistant', ts: T0, tsEnd: T0 + 3000 }]).speed.rows[0].firstMs, null);
});

test('速度：用时、中位、慢轮白话原因，判断不了写不确定', () => {
  const s = health.build(sampleTurns());
  assert.deepEqual(s.speed.rows.map(r => r.totalMs), [120_000, 30_000, 5_000]);
  assert.deepEqual(s.speed.rows.map(r => r.firstMs), [3_000, 20_000, null]);
  assert.equal(s.speed.slowRounds.length, 1);
  assert.match(s.speed.slowRounds[0].reasons[0], /工具耗时占大头.*执行「npm test …」 1 分 30 秒/);
  assert.match(health.slowReasons({ totalMs: 30_000, firstMs: 20_000, toolMs: null, thinking: true, outTokens: 0 })[0], /模型先做了较长的思考/);
  assert.match(health.slowReasons({ totalMs: 30_000, firstMs: 20_000, toolMs: null, thinking: false, outTokens: 0 })[0], /记录里分不清/);
  assert.deepEqual(health.slowReasons({ totalMs: 90_000, firstMs: 1_000, toolMs: 1_000, thinking: false, outTokens: 10 }), ['不确定：记录里没有能说明原因的数据']);
});

test('步骤轨迹白话版：读了 / 改了 / 跑了命令（失败） / 列了计划，纯回答也有一句', () => {
  const s = health.build(sampleTurns());
  assert.deepEqual(s.trail[0].lines, ['读了 a.js', '改了 a.js', '跑了命令 npm test …（失败）']);
  assert.deepEqual(s.trail[1].lines, ['只回答，没有动文件或跑命令']);
  const plan = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, toolCalls: [{ name: 'todowrite', input: { todos: [] }, status: 'completed' }] }]);
  assert.deepEqual(plan.trail[0].lines, ['列了计划']);
});

test('建议 3：缺缓存字段不造「命中率 0%」；有缓存字段按每轮合计；窗口到上限时注明', () => {
  const noCache = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, usage: { input_tokens: 100, output_tokens: 20 } }]);
  const t1 = health.devMetricsText(noCache, {});
  assert.match(t1, /缓存读 未知，缓存写 未知，命中率 未知/);
  assert.doesNotMatch(t1, /命中率 0%/);
  const cached = health.build([{ role: 'user', text: 'x', ts: T0 }, { role: 'assistant', ts: T0, usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 20 } }], { limitReached: true });
  assert.equal(cached.usage.total, 1070);
  assert.match(health.devMetricsText(cached, {}), /缓存读 900，缓存写 50，命中率 86%（按最近窗口每轮记录合计）/);
  assert.match(view.quotaBlock(cached, null), /按最近窗口内每轮记录合计；不代表订阅扣费/);
  assert.match(view.overviewBlock(cached, {}), /只统计最近 1 轮/);
});

test('无数据：空记录不造数，界面写「这个会话没有这项数据」，额度块整块不显示；终端会话按 ai-kinds 判', () => {
  const s = health.build([]);
  assert.equal(s.roundCount, 0);
  const html = view.healthHtml(s, { account: null, state: {} });
  assert.match(html, /速度<\/h4><p class="shd-none">这个会话没有这项数据/);
  assert.match(html, /步骤轨迹<\/h4><p class="shd-none">这个会话没有这项数据/);
  assert.doesNotMatch(html, /shd-quota/);
  assert.equal(view.hasTranscript({ kind: 'powershell' }), false);
  assert.equal(view.hasTranscript({ kind: 'claude-resume' }), true);
  assert.equal(view.hasTranscript({ kind: 'codeagent' }), true);
});

test('阻断 5：长会话左列预算——出错每页 2 条、用时柱 6 条、慢轮只列最慢 1 条', () => {
  const turns = [];
  for (let i = 0; i < 10; i++) {
    const t = T0 + i * 1_000_000;
    turns.push({ role: 'user', text: `第 ${i + 1} 问`, ts: t });
    turns.push({ role: 'assistant', ts: t, tsEnd: t + (i % 5 === 0 ? 300_000 : 20_000), displayMessages: [{ ts: t + 2000 }],
      toolCalls: i < 4 ? [{ name: 'Bash', input: { command: 'npm test' }, isError: true, exitCode: 1, result: 'Error: x', startedAt: t + 1000, durationMs: 1000 }] : [] });
  }
  const s = health.build(turns, { usage: { total: 5000, output: 100 } });
  const html = view.healthHtml(s, { account: { value: '50%', label: '号池今日剩余' }, state: {} });
  assert.equal((html.match(/class="shd-fail"/g) || []).length, 2);
  assert.match(html, /1\/2/);
  assert.equal((html.match(/class="shd-bar"/g) || []).length, 6);
  assert.equal((html.match(/最慢第 \d+ 轮/g) || []).length, 1);
  assert.match(html, /另有 1 轮偏慢/);
  assert.match(html, /shd-quota/);
});

test('界面：错误轮旁有「问问 Agent」，状态锁定防重复；不出现开发者指标；HTML 转义', () => {
  const turns = sampleTurns();
  turns[0].text = '<b>x</b>';
  const s = health.build(turns, { usage: { total: 123456, output: 2000, input: 100000, cached: 80000, cacheWrite: 5000 } });
  const html = view.healthHtml(s, { account: { value: '62% / 80%', label: '账号剩余（5 小时 / 7 天窗口）' }, state: {} });
  assert.equal((html.match(/data-shd-ask="/g) || []).length, 2);
  assert.match(html, /123,456/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
  assert.doesNotMatch(html, /缓存|命中率/);
  for (const [phase, label] of [['sending', '发送中…'], ['sent', '已发给 Agent ✓'], ['queued', '已排队 ✓'], ['unknown', '待核实（勿重复点）']]) {
    assert.match(view.healthHtml(s, { state: { ask: { 3: { phase } } } }), new RegExp(`data-shd-ask="3" disabled[^>]*>${label.replace(/[()（）✓…]/g, '.')}`));
  }
  assert.match(view.healthHtml(s, { state: { ask: { 3: { phase: 'failed', note: 'x' } } } }), /data-shd-ask="3" title[^>]*>重试/);
});

test('建议 4：「问问 Agent」回执翻成人话，未确认不诱导重发，排队与卡住分开说', () => {
  assert.match(view.askOutcome({ ok: false, error: 'no-session' }).note, /会话已休眠或还没启动/);
  assert.equal(view.askOutcome({ ok: false, error: 'channel-failed', message: '通道交接失败，请稍后再试' }).note, '没发出去：通道交接失败，请稍后再试。');
  const un = view.askOutcome({ ok: false, unconfirmed: true, message: '消息可能已收到' });
  assert.equal(un.phase, 'unknown');
  assert.match(un.note, /先到会话里核对，避免重复发送/);
  assert.equal(view.askOutcome({ ok: true, sendStatus: 'stuck' }).phase, 'unknown');
  assert.equal(view.askOutcome({ ok: true, queuedWhileBusy: true }).phase, 'queued');
  assert.equal(view.askOutcome({ ok: true }).phase, 'sent');
  assert.doesNotMatch(view.askOutcome({ ok: false, error: 'send-threw' }).note, /send-threw/);
});

test('问问 Agent 的提问：带轮次、原因和报错指纹，不带正文', () => {
  const s = health.build(sampleTurns());
  const p = health.askAgentPrompt(s.failedRounds[1]);
  assert.match(p, /请帮我排查第 3 轮的问题：模型或接口这一轮报错/);
  assert.match(p, /529 overloaded_error/);
  assert.doesNotMatch(p, /半截业务方案/);
});

test('开发者指标：缓存读写、命中率、按模型调用、报错指纹；全部脱敏', () => {
  const usage = { total: 200000, input: 100000, cached: 80000, cacheWrite: 5000, output: 3000 };
  const s = health.build(sampleTurns(), { usage });
  const text = health.devMetricsText(s, { usage, kind: 'claude' });
  assert.match(text, /缓存读 80000，缓存写 5000，命中率 80%/);
  assert.match(text, /按模型调用：claude-opus-5-5×2，claude-sonnet-5-5×1/);
  assert.match(text, /第 3 轮报错：模型：529 overloaded_error/);
  assert.doesNotMatch(text, /10\.20\.30\.40|abcdefghijklmnop|半截业务方案|secretBusinessLogic/);
  assert.match(health.devMetricsText(health.build([]), {}), /这个会话没有用量数据/);
});

test('一键反馈：主进程对开发者指标再脱敏一遍（渲染端漏网也挡住），超长时先让位', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shd-'));
  const logsDir = path.join(dir, 'logs');
  fs.mkdirSync(logsDir);
  // 模拟渲染端没脱敏就送来的原文（绕过 devMetricsText）
  const raw = [
    '- 轮数 2，失败轮 1',
    `- 第 1 轮报错：curl -u zhangsan:P@ssw0rd99 https://alice:pw@${HOST}/team/repo Lwx123456 mysql -pMyDbPass ${os.homedir()}\\secret.txt Bearer abcdefghijklmnopqrstuvwxyz`,
  ].join('\n');
  const r = slimFeedback({ info: { version: '1.0.0' }, description: '卡住了', logsDir, devMetrics: raw, redactOpts: { home: os.homedir(), user: 'zz_nobody_zz' } });
  assert.match(r.text, /## 本会话开发者指标（维护用）/);
  assert.ok(r.items.some(i => i.name === '本会话开发者指标'));
  assert.doesNotMatch(r.text, /zhangsan|P@ssw0rd99|team\/repo|Lwx123456|MyDbPass|abcdefghijklmnopqrstuvwxyz|hua.?wei/i);
  assert.ok(!r.text.toLowerCase().includes(os.homedir().toLowerCase()));
  assert.deepEqual(r.leaks, []);
  assert.doesNotMatch(slimFeedback({ info: {}, description: '卡住了', logsDir }).text, /开发者指标/);
  const tight = slimFeedback({ info: {}, description: 'x'.repeat(1100), logsDir, devMetrics: raw, maxChars: 1300 });
  assert.match(tight.text, /x{100}/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('公开 Issue 不带开发者指标；接线点都在；反馈打开不等指标', () => {
  const svc = fs.readFileSync(path.join(__dirname, '..', 'main', 'hub-feedback-service.js'), 'utf8');
  // 2026-12-16 一键反馈前查版本：两处多了 versionNote（版本检查备注）；开发者指标仍不进公开 Issue。
  assert.match(svc, /function buildIssue\(\{ title = '', description = '', category = '', includeErrors = false, kind = '', view = '', versionNote = '' \} = \{\}\)/);
  assert.match(svc, /slim\(description, contact, \{ kind, view, wantGroup, devMetrics, versionNote \}, i\)/);
  const fb = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'hub-feedback.js'), 'utf8');
  assert.match(fb, /const previewTask = askPreview\(\)/);
  assert.match(fb, /void devTask\.then/);
  const menu = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'context-menus.js'), 'utf8');
  assert.match(menu, /action === 'health'/);
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /data-action="health"[^>]*>详细信息 · 体检</);
});
