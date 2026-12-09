'use strict';
// 反馈 B（2026-12-09，Issue #28）：签名探测里 CodeAgent 以访问违例 -1073741819 退出，单独给人话提示与下一步（升级 / 重装），不再说成账号问题。
const test = require('node:test');
const assert = require('node:assert/strict');

test('#28 访问违例退出码：说清是程序崩溃，主按钮一键升级', async () => {
  const { signerInitFailureMessage, windowsCrashName } = await import('../core/company-proxy/upstream-profile.mjs');
  assert.equal(windowsCrashName(-1073741819), '退出码 -1073741819 = 0xC0000005 内存访问违例');
  assert.equal(windowsCrashName(3221225477), '退出码 3221225477 = 0xC0000005 内存访问违例');
  assert.match(windowsCrashName(-1073740791), /0xC0000409 栈缓冲区溢出/);
  for (const c of [0, 1, 2, -1, 255, null]) assert.equal(windowsCrashName(c), '', String(c));
  const report = { cliStarted: true, stoppedBy: 'exit', elapsedMs: 50400, cliExitCode: -1073741819, logExists: false };
  const text = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', { version: '1.2615.02.02', detail: 'LOG_MISSING', report });
  assert.match(text, /CodeAgent 程序自己崩溃了（退出码 -1073741819 = 0xC0000005 内存访问违例），这不是账号问题/);
  assert.match(text, /一键升级/);
  assert.doesNotMatch(text, /账号本身现在用不了/);
  const { matchKnownIssue } = require('../core/known-issues');
  const m = matchKnownIssue({ area: 'session-create', details: '创建失败：' + text });
  assert.equal(m.id, 'codeagent-crashed');
  assert.deepEqual(m.action, { label: '一键升级', act: 'known:codeagent-upgrade' });
  assert.match(m.fix, /0xC0000005 内存访问违例/);
  // 旧版文案（用户 Issue #28 贴的原文）也认成崩溃。
  const old = '公司模型暂时用不了：首次签名初始化没完成（CodeAgent 命令行跑完了，但没有留下签名信息：签名日志没有生成）。\n本次探测约 50.4 秒后 CodeAgent 就退出了（退出码 -1073741819），未生成签名日志。\nCodeAgent 一启动就报错退出，最常见的原因是 CodeAgent 账号本身现在用不了。';
  const o = matchKnownIssue({ area: 'company-proxy', details: old });
  assert.equal(o.id, 'codeagent-crashed');
  assert.match(o.fix, /退出码 -1073741819/);
  // 普通非 0 退出码仍按账号问题处理。
  const one = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', { detail: 'LOG_MISSING', report: { ...report, cliExitCode: 1 } });
  assert.equal(matchKnownIssue({ area: 'session-create', details: one }).id, 'codeagent-account-unusable');
});

test('#28 返工：其他崩溃码（非法指令、缺 DLL、栈溢出）也认成崩溃，名称与提示一致', () => {
  const { matchKnownIssue } = require('../core/known-issues');
  for (const [code, name] of [[-1073741795, '0xC000001D 非法指令'], [-1073741515, '0xC0000135 缺少运行库 DLL'], [-1073741502, '0xC0000142 运行库初始化失败'], [3221225725, '0xC00000FD 栈溢出']]) {
    const m = matchKnownIssue({ area: 'company-proxy', details: `首次签名初始化没完成（…）。\n本次探测约 3.0 秒后 CodeAgent 就退出了（退出码 ${code}），未生成签名日志。` });
    assert.equal(m?.id, 'codeagent-crashed', String(code));
    assert.match(m.fix, new RegExp(name));
  }
  // 普通小退出码不算崩溃
  assert.notEqual(matchKnownIssue({ area: 'company-proxy', details: '首次签名初始化没完成（…）。\n本次探测约 3.0 秒后 CodeAgent 就退出了（退出码 1），未生成签名日志。' })?.id, 'codeagent-crashed');
});
