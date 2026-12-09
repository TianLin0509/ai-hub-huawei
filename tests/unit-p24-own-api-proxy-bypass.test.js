'use strict';
// P24（2026-12-09）自有接口会话的代理绕行：公网接口不再强制直连。
// 真机：Claude Code 接 DeepSeek /anthropic，会话环境 NO_PROXY 里被加了 api.deepseek.com，
// 内网 / 私网地址仍然绕开代理（公司代理要鉴权，经代理会 407）。
const test = require('node:test');
const assert = require('node:assert/strict');
const proxy = require('../core/company-model-proxy');

const hosts = env => String(env.NO_PROXY || '').split(',').map(s => s.trim().toLowerCase());
const fresh = () => ({ HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost', no_proxy: 'localhost' });

test('公网自有接口：主机不进 NO_PROXY，照用会话里的代理', () => {
  for (const origin of ['https://api.deepseek.com', 'https://api.example.com:8443']) {
    const env = fresh();
    proxy.applyOwnEndpointNoProxy(env, { origin });
    assert.ok(!hosts(env).includes(new URL(origin).hostname), origin + ' 不该强制直连');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.ok(hosts(env).includes('127.0.0.1'), '本机地址照旧绕开代理');
  }
});

test('内网 / 私网 / 本机 / 单标签主机：照旧加进 NO_PROXY 直连', () => {
  for (const origin of ['http://10.1.2.3:8000', 'http://192.168.1.20', 'http://172.20.0.5:9000', 'http://100.88.1.1', 'http://llm-server:8080', 'http://llm.inner.example:8000', 'http://gpu01.corp.local', 'http://127.0.0.1:11434']) {
    const env = fresh();
    proxy.applyOwnEndpointNoProxy(env, { origin });
    assert.ok(hosts(env).includes(new URL(origin).hostname), origin + ' 应直连');
    assert.ok(hosts({ NO_PROXY: env.no_proxy }).includes(new URL(origin).hostname), '小写 no_proxy 同步');
  }
});

test('Claude Code 自有接口会话环境：公网接口不在 NO_PROXY 里', () => {
  const sm = require('../core/session-manager');
  const env = fresh();
  sm._private.applyCompanyOwnApiEnv(env, { CLAUDE_API_BASE_URL: 'https://api.deepseek.com/anthropic' }, 'deepseek-chat');
  assert.ok(!hosts(env).includes('api.deepseek.com'));
});

test('会话报连接被拒（ECONNREFUSED）：人话说可能要经代理 / 地址不对，旁边就是「重新测试连接」', () => {
  const help = require('../renderer/turn-error-help');
  const info = help.classifyError('API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)');
  assert.equal(info.kind, 'refused');
  assert.match(info.title, /连接被拒/);
  assert.match(info.detail, /代理/);
  assert.match(info.detail, /测试连接/);
  assert.equal(info.actions[0], 'company-api');
  const html = help.renderHelp(info, s => s, { askHub: false });
  assert.match(html, /重新测试连接/);
  // 其他网络波动仍归「暂时连不上」。
  assert.equal(help.classifyError('API Error: 503 upstream overloaded').kind, 'service');
});

test('「重新测试连接」按报错会话的类型打开对应工具页（审查 P2-1）', () => {
  const help = require('../renderer/turn-error-help');
  for (const [kind, want] of [['codex', 'codex'], ['deepseek-acp', 'deepseek-acp'], ['claude', 'claude'], ['codeagent', 'claude']]) {
    const opened = [];
    const win = { __companyApiOpen: k => opened.push(k), __hubSessionBasics: () => ({ kind }) };
    const card = { dataset: { sessionId: 's1' }, closest: () => null };
    help.runAction('company-api', { card, document: {}, window: win });
    assert.deepEqual(opened, [want], kind);
  }
});
