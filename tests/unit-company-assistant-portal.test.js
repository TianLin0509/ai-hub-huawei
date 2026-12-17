'use strict';
// 助理页「待办」Tab 门户组的读取状态行（2026-12-10，门户页删除后搬来）：原因沿用后台分类、按原因给下一步按钮、缺域名就地填、读取中有进度。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const PT = require('../renderer/company-assistant-portal');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const st = (lastResult, extra = {}) => ({ ok: true, url: 'https://w3.corp.example/', lastResult, lastSuccessAt: null, todo: [], ...extra });

test('功能没开（拿不到状态）：门户组不加任何东西', () => {
  assert.deepEqual(PT.portalStatus({ st: null }, esc), { head: '', line: '' });
});

test('读取成功：组标题旁有「刷新」，组里不多一行', () => {
  const r = PT.portalStatus({ st: st({ ok: true, at: new Date().toISOString() }, { lastSuccessAt: new Date().toISOString() }) }, esc);
  assert.match(r.head, /data-ca="w3p:sync"[^>]*>刷新</);
  assert.equal(r.line, '');
});

test('每类失败都有一句人话原因、下一步和对应按钮', () => {
  const cases = [
    [{ kind: 'domain', needsDomain: true }, /没找到公司域名/, ['w3p:save-domain'], /data-w3-domain/],
    [{ kind: 'no-edge' }, /没找到 Edge/, ['w3p:sync', 'w3p:feedback']],
    [{ kind: 'login', needsLogin: true }, /停在登录页/, ['w3p:relogin', 'w3p:open']],
    [{ kind: 'unreachable', netError: 'DNS_PROBE_FINISHED_NXDOMAIN', finalHost: 'chromewebdata' }, /门户页面没打开/, ['w3p:sync', 'w3p:open'], /解析不了门户的地址/],
    [{ kind: 'timeout' }, /读待办超时/, ['w3p:sync']],
  ];
  for (const [res, title, acts, extra] of cases) {
    const { line } = PT.portalStatus({ st: st({ ok: false, at: new Date().toISOString(), ...res }) }, esc);
    assert.match(line, title, res.kind);
    assert.match(line, /下一步：/, res.kind);
    for (const a of acts) assert.match(line, new RegExp(`data-ca="${a}"`), `${res.kind} 缺 ${a}`);
    if (extra) assert.match(line, extra, res.kind);
    assert.doesNotMatch(line, /chromewebdata<|>chromewebdata/, res.kind);
  }
});

test('w3 登录中心开着时，没登录改成「登录 w3」', () => {
  const { line } = PT.portalStatus({ st: st({ ok: false, kind: 'login', needsLogin: true, at: new Date().toISOString() }), w3: { enabled: true } }, esc);
  assert.match(line, /门户需要先登录 w3/);
  assert.match(line, /data-ca="w3p:w3login"[^>]*>登录 w3</);
  assert.match(line, /登录 w3<\/button><button type="button" class="ca-w3-btn" data-ca="w3p:w3manual">手动登录</, '「手动登录」紧跟「登录 w3」、次要样式');
  const busy = PT.portalStatus({ st: st({ ok: false, kind: 'login', needsLogin: true, at: new Date().toISOString() }), w3: { enabled: true, state: 'logging-in' } }, esc).line;
  assert.match(busy, /data-ca="w3p:w3manual">手动登录</, '正在登录时「手动登录」不置灰');
});

test('读取中：显示在做哪一步和已用秒数，不给重复点的按钮', () => {
  const at = Date.now() - 3000;
  const { line } = PT.portalStatus({ st: st(null), busy: { kind: 'sync', at } }, esc);
  assert.match(line, /正在读取门户/);
  assert.match(line, /data-w3-elapsed="\d+">已用 3 秒/);
  assert.doesNotMatch(line, /data-ca="w3p:/);
  assert.match(PT.portalStatus({ st: st(null), busy: { kind: 'relogin', at } }, esc).line, /每一步最长约 2 分钟/);
});

test('步骤码翻成人话，不带路径或账号', () => {
  const text = PT.stepText({ step: 'P1-C0:EBUSY-L1-B0:L1' });
  assert.match(text, /Edge 开着，Cookie 文件被占用/);
  assert.match(text, /门户停在登录页/);
  assert.match(text, /空白配置.*也没成，仍停在登录页/);
  assert.match(PT.stepText({ step: 'W3-L1-B0:N1' }), /共享资料.*空白配置/);
});

test('网络错误码说人话', () => {
  assert.match(PT.netWhy({ netError: 'ERR_PROXY_CONNECTION_FAILED' }), /代理/);
  assert.match(PT.netWhy({ netError: 'ERR_CERT_AUTHORITY_INVALID' }), /证书/);
  assert.match(PT.netWhy({ finalHost: 'chromewebdata' }), /无法访问此页面/);
  assert.equal(PT.netWhy({ finalHost: 'w3.corp.example' }), '');
});

test('助理页接线：门户组用状态行，总览不放；按钮走 w3Action，读完落到终态', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  assert.match(src, /portalSec\(of\('portal'\)\)/);
  assert.match(src, /if \(verb === 'w3p'\) return w3Action\(arg, button\)/);
  assert.match(src, /w3ui\.busy = \{ kind: what, at: Date\.now\(\) \}; render\(\)/, '点下去立刻显示进行中');
  assert.match(src, /w3ui\.busy = null;[\s\S]{0,200}render\(\)/, '结束后一定重画成终态');
  assert.match(src, /company-w3:set-settings/);
});
