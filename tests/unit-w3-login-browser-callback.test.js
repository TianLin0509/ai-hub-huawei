'use strict';
// w3 登录：默认浏览器同父域回传（local-callback，2026-12-09；安全审查返工同日）。
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const L2 = require('../core/w3-login/local-callback');
const C = require('../core/w3-login/cookies');

// ---------------- Layer 2 ----------------
const loopLookup = async () => [{ address: '127.0.0.1', family: 4 }];
// 模拟浏览器：连 127.0.0.1，但 Host 头写 localhost.example.com:<端口>（等价于公司 DNS 解析后的真实请求）。
function browserGet(url, cookie, hostOverride) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { Host: hostOverride || u.host, ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body }));
    });
    req.on('error', reject);
  });
}
const accountCheck = good => async req => ({ status: 200, headers: {}, setCookie: [], text: (req.headers.Cookie || '').includes(good) ? '{"uid":"u1"}' : '{}' });

test('浏览器回传：浏览器已登录 w3 → 一次往返就收下 Cookie、核验通过，端口立刻关闭', async () => {
  let opened = '', pageP = null;
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, request: accountCheck('hwsso_login=AB+c/=='),
    openExternal: async url => { opened = url; pageP = browserGet(url, 'hwsso_login=AB+c/==; other=1'); } });
  const page = await pageP;
  assert.strictEqual(r.ok, true, r.reason);
  assert.deepStrictEqual([r.layer, r.outcome, r.xgate], [2, 'ok', 'unknown']);
  assert.match(opened, /^http:\/\/localhost\.example\.com:\d+\/w3-login\/[0-9a-f]{32}$/);
  assert.strictEqual(page.status, 200);
  assert.ok(!page.body.includes('AB+c'), '页面不回显 Cookie');
  const sso = r.cookies.find(c => c.name === 'hwsso_login');
  assert.deepStrictEqual([sso.domain, sso.value], ['.example.com', 'AB+c/==']);
  await new Promise(res => setTimeout(res, 400));
  await assert.rejects(browserGet(opened, ''), /ECONNREFUSED|ECONNRESET|socket hang up/, '只收一次，用完关端口');
});

test('浏览器回传：浏览器没登录 → 跳公司登录页（回跳地址带 nonce），登录完回来再收', async () => {
  let first = null;
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, request: accountCheck('hwsso_login=ok'),
    openExternal: async url => {
      first = await browserGet(url, '');
      const back = new URL(new URL(first.location).searchParams.get('redirect'));
      setTimeout(() => browserGet(back.toString(), 'hwsso_login=ok').catch(() => {}), 50);
    } });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(first.status, 302);
  assert.match(first.location, /^https:\/\/login\.example\.com\/login1\/\?redirect=http%3A%2F%2Flocalhost\.example\.com%3A\d+%2Fw3-login%2F[0-9a-f]{32}%2Fback$/);
});

test('浏览器回传：登录站跳回来仍核验不过（Secure Cookie 不经 http）→ 交给下一层', async () => {
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, request: accountCheck('never'),
    openExternal: async url => { setTimeout(() => browserGet(url + '/back', 'a=1').catch(() => {}), 20); } });
  assert.deepStrictEqual([r.outcome, r.reason, r.fallback], ['error', 'cb-no-cookie', true]);
});

test('浏览器回传：错 Host（DNS 重绑）与错 nonce 都不收；之后正确请求照常完成', async () => {
  const seen = [];
  let lastP = null;
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, request: accountCheck('hwsso_login=ok'),
    openExternal: async url => {
      const u = new URL(url);
      seen.push((await browserGet(url, 'hwsso_login=ok', `evil.com:${u.port}`)).status);
      seen.push((await browserGet(`http://${u.host}/w3-login/${'0'.repeat(32)}`, 'hwsso_login=ok')).status);
      lastP = browserGet(url, 'hwsso_login=ok');
    } });
  seen.push((await lastP).status);
  assert.deepStrictEqual(seen, [421, 404, 200]);
  assert.strictEqual(r.ok, true);
});

test('浏览器回传：不是用户点击不启动；localhost.<域> 不解析到本机时不起端口、交给下一层', async () => {
  let called = 0;
  const notUser = await L2.startLocalCallbackLogin({ domain: 'example.com', lookup: loopLookup, openExternal: async () => { called += 1; } });
  assert.deepStrictEqual([notUser.reason, called], ['cb-not-user', 0]);
  const badDns = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: async () => [{ address: '10.1.2.3', family: 4 }], openExternal: async () => { called += 1; } });
  assert.deepStrictEqual([badDns.reason, badDns.fallback, called], ['cb-dns', true, 0]);
  const mixed = await L2.checkLocalhostDns({ domain: 'example.com', lookup: async () => [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.1', family: 4 }] });
  assert.strictEqual(mixed.ok, false, '混有非回环地址也不行');
  const fail = await L2.checkLocalhostDns({ domain: 'example.com', lookup: async () => { throw new Error('ENOTFOUND'); } });
  assert.strictEqual(fail.ok, false);
});

test('浏览器回传：超时、取消都有终态并关端口；同一时间只允许一个', async () => {
  let url1 = '';
  const p1 = L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, timeoutMs: 300, request: accountCheck('x'), openExternal: async u => { url1 = u; } });
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(L2.isActive(), true);
  const busy = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, openExternal: async () => {} });
  assert.strictEqual(busy.reason, 'cb-busy');
  const r1 = await p1;
  assert.deepStrictEqual([r1.outcome, r1.reason, r1.fallback], ['need-login', 'timeout', false]);
  assert.strictEqual(L2.isActive(), false);
  await new Promise(r => setTimeout(r, 400));
  await assert.rejects(browserGet(url1, ''));
  const ac = new AbortController();
  const p2 = L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, signal: ac.signal, request: accountCheck('x'), openExternal: async () => { setTimeout(() => ac.abort(), 30); } });
  assert.strictEqual((await p2).reason, 'cancelled');
  const p3 = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, openExternal: async () => { throw new Error('no browser'); } });
  assert.strictEqual(p3.reason, 'cb-open-failed');
});

// ---------------- Cookie 罐 ----------------
test('浏览器回传：没传公司域就不起端口（域名不写死，由登录中心从门户地址推出）', async () => {
  let called = 0;
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, lookup: loopLookup, openExternal: async () => { called += 1; } });
  assert.deepStrictEqual([r.reason, called], ['cb-dns', 0]);
});

test('审查 P0-1：只收白名单单点 Cookie——本机其它端口 / 无关 Cookie 不外发、不交出；HttpOnly 按白名单表恢复，prepareCookies 照常过滤', async () => {
  const seen = [];
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup,
    request: async req => { seen.push(req.headers.Cookie); return { status: 200, headers: {}, setCookie: ['evil=1; Domain=example.com'], text: '{"uid":"u1"}' }; },
    openExternal: async url => { browserGet(url, 'local_dev_secret=from_other_port; hwsso_login=s+1/=; hwssot3=t3; login_sid=ls; JSESSIONID=x').catch(() => {}); } });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(seen.length, 1);
  assert.ok(!/local_dev_secret|JSESSIONID/.test(seen[0]), '白名单外的不外发给门户');
  assert.deepStrictEqual(r.cookies.map(c => c.name).sort(), ['hwsso_login', 'hwssot3', 'login_sid']);
  for (const c of r.cookies) {
    assert.deepStrictEqual([c.domain, c.path, c.secure, c.httpOnly, c.session], ['.example.com', '/', false, !!L2.ACCEPT[c.name].httpOnly, true], c.name);
  }
  assert.strictEqual(r.cookies.find(c => c.name === 'hwsso_login').value, 's+1/=', '值原样');
  assert.ok(!r.cookies.some(c => c.name === 'evil'), '门户回包的 Set-Cookie 不收');
  const { params, skipped } = C.prepareCookies(r.cookies, { portalUrl: 'https://w3.example.com/' });
  assert.deepStrictEqual([params.length, skipped], [3, 0]);
  assert.ok(params.every(p => p.httpOnly === !!L2.ACCEPT[p.name].httpOnly));
});

test('审查 P0-1：同名白名单 Cookie 出现两次（来源不明）整次作废；全不在白名单 → 不核验、交下一层', async () => {
  assert.strictEqual(L2.pickAccepted('hwsso_login=a; hwsso_login=b'), null);
  assert.deepStrictEqual(L2.pickAccepted('a=1; hwsso_login=x=y; b=2'), { hwsso_login: 'x=y' });
  let calls = 0;
  const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup,
    request: async () => { calls += 1; return { status: 200, headers: {}, text: '{"uid":"u"}' }; },
    openExternal: async url => { setTimeout(() => browserGet(url + '/back', 'foo=1; hwsso_login=a; hwsso_login=b').catch(() => {}), 10); } });
  assert.deepStrictEqual([r.reason, r.fallback, calls], ['cb-no-cookie', true, 0]);
});

test('审查 P1-2：openExternal 守卫只放行本次回调地址的形状', () => {
  const n = '0123456789abcdef0123456789abcdef';
  assert.strictEqual(L2.isCallbackUrl(`http://localhost.example.com:51234/w3-login/${n}`, 'example.com'), true);
  for (const bad of [
    `http://localhost.evil.com:8080/w3-login/${n}`, `http://localhost..:99999/w3-login/${n}`, `http://localhost.com:00/w3-login/${n}`,
    `http://localhost.example.com:80/w3-login/${n}`, `http://localhost.example.com:1023/w3-login/${n}`, `http://localhost.example.com/w3-login/${n}`,
    `https://localhost.example.com:51234/w3-login/${n}`, `http://u:p${String.fromCharCode(64)}localhost.example.com:51234/w3-login/${n}`,
    `http://localhost.example.com:51234/w3-login/${n}?x=1`, `http://localhost.example.com:51234/w3-login/${n}#a`,
    `http://localhost.example.com:51234/w3-login/${n.toUpperCase()}`, `http://localhost.example.com:51234/w3-login/${n}/back`,
    `file:///C:/x`, 'javascript:alert(1)', '',
  ]) assert.strictEqual(L2.isCallbackUrl(bad, 'example.com'), false, bad);
  assert.strictEqual(L2.isCallbackUrl(`http://localhost.example.com:51234/w3-login/${n}`, ''), false, '没有公司域一律不放');
  assert.deepStrictEqual(['https://w3.example.com/', 'https://w3.a.b.com/x', 'http://127.0.0.1:3000/', 'https://portal.example/', 'bad'].map(L2.portalDomain),
    ['example.com', 'a.b.com', '', '', '']);
});

test('审查 P1-4：单实例锁在 DNS 之前占住——慢 DNS 下并发两次只起一个端口；取消透传到核验请求；结束后不再回调 onOpened', async () => {
  let opened = 0;
  const slow = async () => { await new Promise(r => setTimeout(r, 80)); return [{ address: '127.0.0.1', family: 4 }]; };
  const ac1 = new AbortController();
  const p1 = L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: slow, signal: ac1.signal, openExternal: async () => { opened += 1; } });
  const r2 = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: slow, openExternal: async () => { opened += 1; } });
  assert.deepStrictEqual([r2.reason, r2.fallback], ['cb-busy', false]);
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(opened, 1);
  ac1.abort();
  assert.strictEqual((await p1).reason, 'cancelled');
  assert.strictEqual(L2.isActive(), false);
  // DNS 期间取消：不起端口、释放锁。
  const ac2 = new AbortController();
  const p2 = L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: slow, signal: ac2.signal, openExternal: async () => { opened += 1; } });
  ac2.abort();
  assert.strictEqual((await p2).reason, 'cancelled');
  assert.deepStrictEqual([opened, L2.isActive()], [1, false]);
  // 核验请求收到 signal，取消时被中止。
  let gotSignal = null;
  const ac3 = new AbortController();
  const p3 = L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, signal: ac3.signal,
    request: req => new Promise((_, rej) => { gotSignal = req.signal; req.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))); }),
    openExternal: async url => { browserGet(url, 'hwsso_login=a').catch(() => {}); } });
  await new Promise(r => setTimeout(r, 100));
  assert.ok(gotSignal && !gotSignal.aborted);
  ac3.abort();
  assert.strictEqual((await p3).reason, 'cancelled');
  assert.strictEqual(gotSignal.aborted, true, '取消后在途核验请求被中止');
  // openExternal 期间就结束了（取消）：不再回调 onOpened。
  let onOpened = 0;
  const ac4 = new AbortController();
  const r4 = await L2.startLocalCallbackLogin({ userInitiated: true, domain: 'example.com', lookup: loopLookup, signal: ac4.signal, onOpened: () => { onOpened += 1; },
    openExternal: async () => { ac4.abort(); await new Promise(r => setTimeout(r, 20)); } });
  assert.deepStrictEqual([r4.reason, onOpened], ['cancelled', 0]);
});

test('审查 P2-1：DNS 只认 127.0.0.1（127.0.0.2 不算）', async () => {
  assert.strictEqual((await L2.checkLocalhostDns({ domain: 'example.com', lookup: async () => [{ address: '127.0.0.2', family: 4 }] })).ok, false);
  assert.strictEqual((await L2.checkLocalhostDns({ domain: 'example.com', lookup: async () => [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }] })).ok, true);
});

test('审查 P0-1：白名单按绿区真机属性定——7 个单点 Cookie 全部恢复 HttpOnly；页面脚本写的 lang / idss_cid / env_token 不收', () => {
  assert.deepStrictEqual(Object.keys(L2.ACCEPT).sort(), ['hwsso_login', 'hwssot', 'hwssot3', 'login_logFlag', 'login_sid', 'login_uid', 'suid']);
  assert.ok(Object.values(L2.ACCEPT).every(a => a.httpOnly === true));
  const picked = L2.pickAccepted('lang=zh; idss_cid=c; env_token=e; hwsso_login=a; suid=s');
  assert.deepStrictEqual(Object.keys(picked).sort(), ['hwsso_login', 'suid']);
  assert.ok(L2.toCdpCookies(picked, 'example.com').every(c => c.httpOnly && c.domain === '.example.com' && c.path === '/' && c.session && !c.secure));
});

test('复审 P2-1：openExternal 守卫要求规范化后与原串一字不差', () => {
  const n = '0123456789abcdef0123456789abcdef';
  const ok = `http://localhost.example.com:51234/w3-login/${n}`;
  assert.strictEqual(L2.isCallbackUrl(ok, 'example.com'), true);
  for (const variant of [
    `HTTP://localhost.example.com:51234/w3-login/${n}`, `http://LOCALHOST.example.com:51234/w3-login/${n}`,
    `http://localhost.example.com:051234/w3-login/${n}`, `http:\\localhost.example.com:51234/w3-login/${n}`,
    `http://localhost.example.com:51234/w3-login/./${n}`, `http://localhost.example.com:51234//w3-login/${n}`,
    ` ${ok}`, `${ok} `, `${ok}\n`,
  ]) assert.strictEqual(L2.isCallbackUrl(variant, 'example.com'), false, JSON.stringify(variant));
});
