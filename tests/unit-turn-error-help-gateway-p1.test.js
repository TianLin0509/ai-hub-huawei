'use strict';
// Issue #197 #535 #562：公司模型网关 504 / 排队超时 / 连不上内网，卡片只写「模型服务暂时连不上」，用户看不懂该做什么。
// 这里锁住三件事：整页 HTML 的 504 也出卡；排队太久、连不上网关、网关超时各有一句人话和对症按钮。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyError } = require('../renderer/turn-error-help');

const PREFIX = 'API Error（这一轮没有完成）: ';
const html504 = '<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"/>'
  + '<title>504 Gateway Time-out</title><style>' + 'body{font-family:Arial;margin:0;padding:0}'.repeat(40) + '</style></head>'
  + '<body><h1>504 Gateway Time-out</h1><p>The gateway did not receive a timely response from the upstream server.</p></body></html>';

test('#197 #535：整页 HTML 的 504（超过 800 字）照样出卡，归到网关超时', () => {
  const text = PREFIX + 'unexpected status 504 Gateway Timeout: ' + html504;
  assert.ok(text.length > 800);
  const info = classifyError(text);
  assert.ok(info, '长 HTML 报错不能不出卡');
  assert.equal(info.kind, 'gateway-timeout');
  assert.match(info.title, /超时/);
  assert.deepEqual(info.actions.slice(0, 2), ['retry', 'model']);
});

test('#562：网关排队太久给「换个模型」在前，说清是模型没开始回答', () => {
  const text = PREFIX + 'unexpected status 504 Gateway Timeout: 网关排队太久：「deepseek-v4.1-flash」每次等 150 秒还没开始回答，已自动重试 1 次仍未成功。网关可能正忙，请稍后重发，或新建会话换个首字更快的模型（设置 → 自有 API → API 网关 → 一键体检 可以看各模型首字时间）。';
  const info = classifyError(text);
  assert.equal(info?.kind, 'gateway-busy');
  assert.match(info.title, /deepseek-v4\.1-flash/);
  assert.match(info.title, /排队/);
  assert.equal(info.actions[0], 'model');
  assert.ok(info.actions.includes('retry'));
});

test('连不上网关（不在内网）单独一类，不给「换模型」', () => {
  const text = PREFIX + 'unexpected status 502 Bad Gateway: 连不上网关：电脑可能不在公司内网（例如在家没连 VPN），或网关地址不对。连上内网后重发即可。';
  const info = classifyError(text);
  assert.equal(info?.kind, 'gateway-offline');
  assert.match(info.title, /内网/);
  assert.ok(!info.actions.includes('model'));
  assert.equal(info.actions[0], 'retry');
});

test('普通 500 upstream 仍是「模型服务暂时连不上」，没带 Hub 前缀的超长段落仍不当报错', () => {
  assert.equal(classifyError('API Error: 500 {"error":{"type":"api_error","message":"upstream connect error"}}')?.kind, 'service');
  assert.equal(classifyError('API Error: 504 ' + 'x'.repeat(900)), null);
});
