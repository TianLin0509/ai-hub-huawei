'use strict';
// #3052：历史邮件快搜报 0xD6A4011D。Outlook 的 MAPI 错误码高四位会变，只有低四位可靠（011D = MAPI_E_FAILONEPROVIDER）。
// 旧代码只认完整的 8004xxxx，这类码原样甩给用户。用假返回测，不碰真实 Outlook。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runPs, friendlyError } = require('../core/outlook-mail/com-adapter');

const fakeSpawn = (stdout, code = 1) => () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
  child.stderr = { resume() {} }; child.kill = () => {};
  setImmediate(() => { child.stdout.emit('data', stdout); child.emit('close', code); });
  return child;
};

test('用户报的原样错误 0xD6A4011D：给白话原因和下一步，附错误码', async () => {
  const raw = '{"ok":false,"error":"Exception calling \\"GetEnumerator\\" with \\"0\\" argument(s): \\"(0xD6A4011D)\\""}';
  await assert.rejects(runPs('search', {}, { spawnImpl: fakeSpawn(raw) }), err => {
    assert.match(err.message, /邮箱或归档打不开/);
    assert.match(err.message, /已连接/);
    assert.match(err.message, /0xD6A4011D/);
    assert.doesNotMatch(err.message, /Exception calling/);
    return true;
  });
});

test('按低四位认：高四位不同的同一个码给同一句话；8004010F 的老写法照旧', () => {
  assert.match(friendlyError('(0x8004011D)'), /邮箱或归档打不开/);
  assert.match(friendlyError('MAPI 0x3A2C011D failed'), /邮箱或归档打不开/);
  assert.match(friendlyError('0x9D84010F'), /这封邮件找不到了/);
  assert.match(friendlyError('8004010F'), /这封邮件找不到了/);
  assert.match(friendlyError('0x12340115'), /连不上邮箱服务器/);
  assert.match(friendlyError('0xAB120111'), /还没登录邮箱/);
  assert.match(friendlyError('0xAB12011C'), /没有配置邮箱账户/);
  assert.match(friendlyError('Class not registered 80040154'), /本机没有经典版 Outlook/);
  assert.match(friendlyError('0x8001010A'), /Outlook 正忙/);
  assert.match(friendlyError('something else 0x80070005'), /^Outlook 操作没有完成/, '不认识的码照旧显示原文');
});
