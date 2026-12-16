'use strict';
// 2026-12-15：welink-cli 续期后校验失败（凭据被写成缺 sign/nonce/timestamp）时的报错原文以「Token refresh completed」开头，
// 以前被 PROGRESS_LINE 整行当续期进度行去掉：authFailed 返回 false、loginState 为 unknown，界面认不出要重新扫码。
// 报错原文取自 12-15 黄区/绿区 welink-cli 1.0.20 真机输出。
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../core/company-assistant/welink');

const REAL = 'Error: Token refresh completed but verification failed: Response missing required fields (sign/nonce/timestamp).. Please run: welink-cli auth login';

test('续期后校验失败认得出要重新登录', () => {
  assert.equal(W.authFailed(REAL), true);
  assert.equal(W.authFailed('some output\n' + REAL + '\n'), true);
  const st = W.loginState(REAL);
  assert.equal(st.ok, false);
  assert.notEqual(st.reason, 'unknown');
});

test('正常续期进度行仍不算失败', () => {
  for (const p of ['Token expired, refreshing...', 'Token refreshed successfully', 'Token refresh successful', 'Token refresh completed',
    'Sign data expired, obtaining sign...', 'Sign data expired or missing, obtaining sign via WebSocket...', 'Hint: Token will auto-refresh on next command.'])
    assert.equal(W.authFailed(p + '\n{"code":"0"}'), false, p);
});

test('真正的失效照旧认得出', () => {
  for (const p of ['Token expired and refresh token invalid', 'Token refresh failed. Please run: welink-cli auth login', 'not logged in'])
    assert.equal(W.authFailed(p), true, p);
});
