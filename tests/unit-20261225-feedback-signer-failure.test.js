'use strict';
// 反馈自动带签名失败类别（#3061 起）：只带固定的几个词，日志里的路径、目录名、文件名、模型名、报错原文一律不带。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { signerFailureSummary } = require('../core/signer-failure-summary');
const { createHubFeedbackService } = require('../main/hub-feedback-service');

const NOW = Date.parse('2026-12-25T01:00:00Z');
const at = min => new Date(NOW - min * 60000).toISOString();
const SECRET_DIR = ['C:', 'Users', 'zhangsan01', 'secret-project'].join('\\');
const PROBE = { model: 'private-model-x', error: 'SIGNER_NATIVE_FILES_MISSING', stoppedBy: 'exit', stderrPreview: [`failed at ${SECRET_DIR} for z00123456`],
  nativeMiss: { verdict: 'renamed-files', signerDirs: [{ where: 'install-temp', name: 'signer-x64-win32-abc123', files: ['snap_core.dll'] }] },
  nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: 'no-signer-dir' } };
// 行格式和 core/company-proxy/server.mjs 写的一致
const failed = (min, code = 'SIGNER_NATIVE_FILES_MISSING', probe = PROBE) =>
  `${at(min)} upstream not ready: ${code} missing=${SECRET_DIR} diagnostics={"file":"private-name.json"}${probe ? ' first-init=' + JSON.stringify({ ran: true, ms: 5512, reason: 'x', probe }) : ''}`;
const ready = min => `${at(min)} signer ready (CodeAgent 1.2616.02; adapter abcdefabcdef; first-init not needed; sources {})`;

function setup(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-signer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'logs')); fs.mkdirSync(path.join(dir, 'diagnostics'));
  if (lines) fs.writeFileSync(path.join(dir, 'diagnostics', 'company-model-proxy.log'), lines.join('\n') + '\n');
  return dir;
}
const summary = (t, lines) => signerFailureSummary({ dataDir: setup(t, lines), now: NOW });
const LINE = '找不到签名运行库，运行库 renamed-files，重试 no-signer-dir，位置 install-temp(snap_core.dll)';

test('真实反馈入口：公开 Issue 和给维护人的精简反馈都带类别，且不带日志里的任何别的内容', async t => {
  const dir = setup(t, [failed(5), `${at(4)} POST /v1/messages 503`]);
  const service = createHubFeedbackService({ info: () => ({ productName: 'AI HUB-H', version: '5.6.400', codeagentVersion: '1.2616.02' }),
    logsDir: path.join(dir, 'logs'), now: () => NOW });
  const input = { title: '公司模型用不了', description: '公司模型用不了' };
  const issue = service.previewIssue(input);
  assert.ok(issue.body.includes(`CodeAgent：1.2616.02 · 签名失败：${LINE}`), issue.body);
  const { slimFeedback } = require('../core/hub-feedback-slim');
  const slim = slimFeedback({ info: { signerFailure: signerFailureSummary({ dataDir: dir, now: NOW }) }, description: input.description });
  assert.ok(slim.text.includes(`- 签名失败：${LINE}`), slim.text);
  for (const leak of ['zhangsan01', 'secret-project', 'z00123456', 'private-model-x', 'signer-x64', 'abc123', 'private-name', '5512'])
    assert.ok(!issue.body.includes(leak) && !issue.title.includes(leak), `公开 Issue 带出了 ${leak}`);
  // 不影响去重指纹
  fs.rmSync(path.join(dir, 'diagnostics', 'company-model-proxy.log'));
  const without = service.previewIssue(input);
  assert.ok(!without.body.includes('签名失败'));
  assert.equal(without.fingerprint, issue.fingerprint);
});

test('只认写死的词：日志里被改成别的内容时写「其他」或不带，不原样带出', t => {
  const evil = `${SECRET_DIR} z00123456`;
  const out = summary(t, [failed(5, 'SIGNER_NATIVE_FILES_MISSING', { error: evil, nativeMiss: { verdict: evil }, nativeRetry: { missVerdict: { a: evil } } })]);
  assert.equal(out, '找不到签名运行库，运行库 其他，重试 其他');
  assert.equal(summary(t, [failed(5, 'SIGNER_SECRET_ZHANGSAN', null)]), '其他签名问题');
  assert.equal(summary(t, [`${at(5)} upstream not ready: SIGNER_INIT_TIMEOUT first-init={"probe":{"error":"${evil}`]), '初始化超时', '写了一半的行只用失败码');
  assert.equal(summary(t, [`user text upstream not ready: SIGNER_INIT_TIMEOUT`]), '', '不是反代自己写的行不算');
});

test('只报最近一次还没好的签名失败', t => {
  assert.equal(summary(t, [failed(9), ready(5)]), '', '后来做成了');
  assert.equal(summary(t, [ready(9), failed(5)]), LINE, '以前好过、最近失败');
  assert.equal(summary(t, [failed(9), failed(5, 'PROFILE_INCOMPLETE', null)]), '', '最近一次是没登录，不是签名');
  assert.equal(summary(t, [failed(4 * 1440)]), '', '超过 3 天');
  assert.equal(summary(t, null), '', '没有日志');
  assert.equal(signerFailureSummary({}), '');
  assert.equal(summary(t, [failed(5, 'SIGNER_INIT_NO_STAMP', { error: 'CLI_MODEL_REJECTED' })]), '没取到签名信息，模型被拒');
  assert.equal(summary(t, [failed(5), 'x'.repeat(2 * 1024 * 1024), failed(1, 'SIGNER_INIT_TIMEOUT', null)]), '初始化超时', '大日志只读末尾');
});

test('退回旧版签名还能用时也带上，并说明新版卡在哪；恢复新版后不带', t => {
  // 行格式和反代 formatSignerReadyLine 写的一致
  const fallback = (min, reason, installed = '1.2616.01') => `${at(min)} signer ready (CodeAgent 1.2615.02.05; fallback=true used=1.2615.02.05 installed=${installed} reason=${reason}; adapter abcdefabcdef; first-init ran 900 ms, cli runs 1; sources {})`;
  const reprobe = `${at(3)} signer fallback reprobe (timer): CodeAgent 1.2616.01 still failing (SIGNER_NATIVE_LOAD_FAILED)`;
  assert.equal(summary(t, [failed(9), fallback(5, 'SIGNER_NATIVE_LOAD_FAILED'), reprobe]), '已退回旧版签名，新版原因：签名运行库加载失败');
  assert.equal(summary(t, [fallback(5, 'CODEAGENT_CLI_MISSING', 'none')]), '已退回旧版签名，新版原因：找不到新版命令行');
  assert.equal(summary(t, [fallback(5, 'SECRET_ZHANGSAN')]), '已退回旧版签名，新版原因：其他', '不认得的原因不原样带出');
  assert.equal(summary(t, [fallback(5, 'SIGNER_NATIVE_LOAD_FAILED'), ready(2), `${at(2)} signer recovered from fallback (1.2615.02.05 -> 1.2616.01; trigger=timer)`]), '');
  assert.equal(summary(t, [fallback(4 * 1440, 'SIGNER_NATIVE_LOAD_FAILED')]), '', '超过 3 天');
  assert.equal(summary(t, [failed(5, 'SIGNER_NATIVE_LOAD_FAILED', null)]), '签名运行库加载失败');
  assert.equal(summary(t, [failed(5, 'SIGNER_NATIVE_CREATE_FAILED', null)]), '签名运行库初始化失败');
});

test('反代代码里现有的签名失败码、细分原因和运行库判断都在词表里', () => {
  const src = f => fs.readFileSync(path.join(__dirname, '..', 'core', 'company-proxy', f), 'utf8');
  const own = fs.readFileSync(path.join(__dirname, '..', 'core', 'signer-failure-summary.js'), 'utf8');
  const words = new Set([...src('upstream-profile.mjs').matchAll(/'(SIGNER_(?!NATIVE_FILES)[A-Z_]+|ADAPTER_CHANGED)'/g), ...src('native-stamp.mjs').matchAll(/report\.error = [^;\n]*?'(CLI_[A-Z_]+|STAMP_[A-Z_]+)'/g),
    ...src('native-signer.mjs').matchAll(/^\/\/   '([a-z-]+)'/gm)].map(m => m[1]));
  assert.ok(words.size >= 14, [...words].join());
  for (const w of words) assert.ok(own.includes(`'${w}'`), w);
});
