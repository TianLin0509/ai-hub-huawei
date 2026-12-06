'use strict';
// 一键反馈脱敏补漏（2026-12-06，w3 登录中心复审）：Cookie 整行头、PRIVATE-TOKEN / CSRF 令牌、登录站跳转地址里的一次性票据。
const test = require('node:test');
const assert = require('node:assert');
const { redact, SCENE_LOGS } = require('../core/hub-feedback');
const r = s => redact(s, { home: '', user: '' });

test('Cookie 头整行隐去（不只隐去第一个值）', () => {
  assert.strictEqual(r('Cookie: sso_a=abc; sid=xyz'), 'Cookie: <已隐去>');
  assert.strictEqual(r('set-cookie: a=1; Path=/'), 'set-cookie: <已隐去>');
});
test('PRIVATE-TOKEN 与 CSRF 令牌隐去', () => {
  assert.strictEqual(r('PRIVATE-TOKEN: glpat-abcdef123456'), 'PRIVATE-TOKEN: <已隐去>');
  assert.strictEqual(r('x_login_csrf_token=deadbeef99'), 'x_login_csrf_token=<已隐去>');
});
test('登录站地址只留域名和路径，普通地址不动', () => {
  assert.strictEqual(r('goto https://login.example.com/sso/cb?ticket=ST-1&service=x done'), 'goto https://login.example.com/sso/cb?<参数已隐去> done');
  assert.strictEqual(r('https://portal.example.com/next?id=5'), 'https://portal.example.com/next?id=5');
});

test('非登录站回调的 ticket、code 和 fragment token 隐去，w3 反馈附登录日志', () => {
  for (const suffix of ['?ticket=one-use', '?x=9&code=one-use', '#/done?access_token=one-use', '?code%3done-use']) {
    assert.equal(r('https://portal.example.com/callback' + suffix), 'https://portal.example.com/callback?<参数已隐去>');
  }
  assert.equal(SCENE_LOGS.w3.test('w3-login.log'), true);
});
