'use strict';
// 谷歌登录交给真 Chrome（main/web-google-login.js）的纯逻辑：哪些地址要拦、回调怎么认、Cookie 怎么转写。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const g = require('../main/web-google-login');
const { SITES } = require('../main/web-sessions');

const PROD = {};
const OAUTH = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fauth.openai.com%2Fapi%2Faccounts%2Fcallback%2Fgoogle&response_type=code&scope=openid%20email&state=s1';

test('only Google sign-in pages in the main frame are handed to real Chrome; sign-out stays in the Hub', () => {
  assert.equal(g.isSignInUrl(OAUTH, PROD), true);
  assert.equal(g.isSignInUrl('https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fgemini.google.com%2Fapp', PROD), true);
  assert.equal(g.isSignInUrl('https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app', PROD), true);
  assert.equal(g.isSignInUrl('https://accounts.google.com/Logout?continue=https://gemini.google.com/', PROD), false);
  assert.equal(g.isSignInUrl('https://accounts.google.com/SignOutOptions?hl=zh-CN', PROD), false);
  assert.equal(g.isSignInUrl('https://myaccount.google.com/', PROD), false);
  assert.equal(g.isSignInUrl('https://chatgpt.com/auth/login', PROD), false);
  assert.equal(g.isSignInUrl('http://accounts.google.com/o/oauth2/v2/auth', PROD), false);
  assert.equal(g.isSignInUrl('not a url', PROD), false);
});

test('Google-owned sites sign in through passive links, which still show the sign-in page and go to real Chrome', () => {
  // 11-06 真实 Gemini 页面上「登录」的地址；v1.6.785 误把 passive 当静默检查放行，谷歌登录页在内嵌页里打开了。
  assert.equal(g.isSignInUrl('https://accounts.google.com/ServiceLogin?passive=1209600&osid=1&continue=https://gemini.google.com/app&followup=https://gemini.google.com/app&ec=GAZAkgU', PROD), true);
  // 谷歌跳转后的输入邮箱页同样带 passive（重定向时拦）。
  assert.equal(g.isSignInUrl('https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fgemini.google.com%2Fapp&followup=https%3A%2F%2Fgemini.google.com%2Fapp&osid=1&passive=1209600&flowName=GlifWebSignIn&flowEntry=ServiceLogin', PROD), true);
  assert.equal(g.isSignInUrl('https://accounts.google.com/ServiceLogin?service=mail&passive=true&continue=https://mail.google.com/mail/', PROD), true);
});

test('silent OAuth checks bounce straight back, so they never pop up real Chrome', () => {
  assert.equal(g.isSignInUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x&prompt=none&redirect_uri=https%3A%2F%2Fa.example%2Fcb', PROD), false);
  assert.equal(g.isSignInUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x&prompt=select_account&redirect_uri=https%3A%2F%2Fa.example%2Fcb', PROD), true);
});

test('the local fake Google is honoured only inside an isolated data directory', () => {
  const fx = { HUB_WEB_LOGIN_FIXTURE_GOOGLE: 'http://127.0.0.1:5123' };
  assert.equal(g.isSignInUrl('http://127.0.0.1:5123/o/oauth2/v2/auth', fx), false, '生产实例不能认测试夹具');
  assert.equal(g.isSignInUrl('http://127.0.0.1:5123/o/oauth2/v2/auth', { ...fx, CLAUDE_HUB_DATA_DIR: 'D:/tmp/hub' }), true);
  assert.equal(g.isSignInUrl(OAUTH, { ...fx, CLAUDE_HUB_DATA_DIR: 'D:/tmp/hub' }), false, '测试实例只认夹具');
  assert.equal(g.isSignInUrl('http://127.0.0.1:5123/x', { HUB_WEB_LOGIN_FIXTURE_GOOGLE: 'https://evil.example', CLAUDE_HUB_DATA_DIR: 'x' }), false);
});

test('the callback address comes from redirect_uri, also when nested in continue', () => {
  assert.deepEqual(g.redirectTarget(OAUTH), { origin: 'https://auth.openai.com', path: '/api/accounts/callback/google' });
  const nested = 'https://accounts.google.com/v3/signin/identifier?continue=' + encodeURIComponent('https://accounts.google.com/signin/oauth/consent?authuser=0&client_id=x&redirect_uri=' + encodeURIComponent('https://auth.example.com/cb'));
  assert.deepEqual(g.redirectTarget(nested), { origin: 'https://auth.example.com', path: '/cb' });
  assert.equal(g.redirectTarget('https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app'), null);
  assert.equal(g.redirectTarget('https://accounts.google.com/o/oauth2/auth?redirect_uri=storagerelay%3A%2F%2Fhttps%2Fchatgpt.com'), null, '弹窗式一键登录没有可交接的回调');
  assert.deepEqual(g.redirectTarget('https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A4000%2Fcallback'), { origin: 'http://127.0.0.1:4000', path: '/callback' });
  assert.equal(g.redirectTarget('https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Fexample.com%2Fcb'), null, '非回环的 http 回调不接');
});

test('the callback is captured before real Chrome sends it, whether it arrives as a navigation or a redirect', () => {
  const ctx = { mode: 'oauth', target: g.redirectTarget(OAUTH), doneOrigin: 'https://chatgpt.com', env: PROD };
  const cb = 'https://auth.openai.com/api/accounts/callback/google?state=s1&code=4%2F0Ab';
  assert.equal(g.decide(ctx, { url: 'https://accounts.google.com/signin/oauth/consent?x=1', method: 'GET' }), 'continue');
  assert.equal(g.decide(ctx, { url: 'https://auth.openai.com/log-in', method: 'GET' }), 'continue', '同站其他页面不是回调');
  assert.deepEqual(g.decide(ctx, { url: cb, method: 'GET', headers: {} }), { capture: cb, method: 'GET', postData: '', contentType: '' });
  const redirect = g.decide(ctx, { url: 'https://accounts.google.com/signin/oauth/approve', method: 'POST' }, { status: 302, headers: [{ name: 'Location', value: cb }] });
  assert.deepEqual(redirect, { capture: cb, method: 'GET' });
  assert.equal(g.decide(ctx, { url: 'https://accounts.google.com/x' }, { status: 302, headers: [{ name: 'location', value: 'https://accounts.google.com/y' }] }), 'continue');
  assert.equal(g.decide(ctx, { url: 'https://accounts.google.com/x' }, { status: 200, headers: [] }), 'continue');
  const post = g.decide(ctx, { url: cb, method: 'POST', postData: 'code=1&state=s1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(post.method, 'POST'); assert.equal(post.postData, 'code=1&state=s1'); assert.equal(post.contentType, 'application/x-www-form-urlencoded');
});

test('without a known callback, the first page outside Google is the callback', () => {
  const ctx = { mode: 'oauth', target: null, doneOrigin: 'https://www.kimi.com', env: PROD };
  for (const url of ['https://accounts.google.com/v3/signin/challenge/pwd', 'https://accounts.youtube.com/accounts/SetSID', 'https://www.google.com.hk/', 'https://ssl.gstatic.com/x', 'https://myaccount.google.com/'])
    assert.equal(g.decide(ctx, { url, method: 'GET' }), 'continue', url);
  assert.equal(g.decide(ctx, { url: 'https://www.kimi.com/api/oauth/google?code=1', method: 'GET' }).capture, 'https://www.kimi.com/api/oauth/google?code=1');
});

test('Gemini sign-in finishes when real Chrome comes back to the Gemini site', () => {
  const ctx = { mode: 'cookies', target: null, doneOrigin: 'https://gemini.google.com', env: PROD };
  assert.equal(g.decide(ctx, { url: 'https://accounts.google.com/v3/signin/challenge/pwd' }), 'continue');
  assert.equal(g.decide(ctx, { url: 'https://gemini.google.com/app?hl=zh' }), 'done');
  assert.equal(g.decide(ctx, { url: 'https://gemini.google.com/app' }, { status: 302, headers: [] }), 'continue');
  assert.equal(g.continueUrl('https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp%3Fhl%3Dzh', 'https://gemini.google.com/app'), 'https://gemini.google.com/app?hl=zh');
  assert.equal(g.continueUrl('https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fevil.example%2F', 'https://gemini.google.com/app'), 'https://gemini.google.com/app');
});

test('only the Google login of the site domain is synced, and a real login is required', () => {
  const all = [
    { name: 'SID', domain: '.google.com' }, { name: '__Secure-1PSID', domain: '.google.com' }, { name: '__Host-GAPS', domain: 'accounts.google.com' },
    { name: 'NID', domain: '.google.com', partitionKey: { topLevelSite: 'https://x.com' } }, { name: 'VISITOR', domain: '.youtube.com' }, { name: 'x', domain: 'chatgpt.com' },
  ];
  assert.deepEqual(g.loginCookies(all, 'gemini.google.com').map(c => c.name), ['SID', '__Secure-1PSID', '__Host-GAPS']);
  assert.equal(g.hasGoogleLogin(g.loginCookies(all, 'gemini.google.com')), true);
  assert.equal(g.hasGoogleLogin([{ name: 'NID' }, { name: '__Host-GAPS' }]), false, '只有登录前的临时 Cookie 不算登录');
  assert.deepEqual(g.loginCookies([{ name: 'SID', domain: '127.0.0.1' }], '127.0.0.1').map(c => c.name), ['SID']);
});

test('cookies are written back with the rules browsers enforce for __Host- and __Secure- names', () => {
  assert.deepEqual(g.electronCookie({ name: '__Secure-1PSID', value: 'v', domain: '.google.com', path: '/', expires: 1830000000.5, session: false, secure: true, httpOnly: true, sameSite: 'None' }),
    { url: 'https://google.com/', name: '__Secure-1PSID', value: 'v', path: '/', secure: true, httpOnly: true, domain: '.google.com', expirationDate: 1830000000.5, sameSite: 'no_restriction' });
  const host = g.electronCookie({ name: '__Host-GAPS', value: 'v', domain: 'accounts.google.com', path: '/', expires: -1, session: true, secure: true, httpOnly: true, sameSite: 'Lax' });
  assert.equal(host.url, 'https://accounts.google.com/'); assert.equal(host.domain, undefined); assert.equal(host.expirationDate, undefined); assert.equal(host.sameSite, 'lax');
  assert.equal(g.electronCookie({ name: 'NID', value: 'v', domain: '.google.com', partitionKey: {} }), null);
  assert.equal(g.electronCookie({ name: 'SID', value: 'v', domain: '127.0.0.1', path: '/', secure: false }).url, 'http://127.0.0.1/');
});

test('real Chrome starts with its own profile, the Hub proxy, a fixed debugging port, no device binding and no automation switches', () => {
  const args = g.helperArgs({ profile: 'D:/h/main', proxyArgs: ['--proxy-server=http://127.0.0.1:7890'], startUrl: 'file:///D:/h/web-login-start.html', port: 49280 });
  assert.deepEqual(args.slice(0, 3), ['--proxy-server=http://127.0.0.1:7890', '--user-data-dir=D:/h/main', '--remote-debugging-port=49280']);
  assert.ok(args.includes(g.NO_DEVICE_BINDING));
  // 这些开关都会让网页看到 navigator.webdriver=true，谷歌在输完邮箱时据此拒绝登录。
  // 随机端口（=0）也算：v1.6.785/786 用的就是它，11-07 用户真实登录被拒（rrk=46）。
  assert.ok(!args.some(a => /enable-automation|headless|disable-blink-features|--user-agent|remote-debugging-pipe|remote-debugging-port=0$/.test(a)), args.join(' '));
  assert.equal(args.at(-1), 'file:///D:/h/web-login-start.html');
  assert.ok(g.helperArgs({ profile: 'p', headless: true, startUrl: 'u', port: 50000 }).includes('--headless=new'));
  assert.ok(g.helperArgs({ profile: 'p', startUrl: 'u', port: 50000, hideAutomation: true }).includes(g.HIDE_AUTOMATION));
  for (const port of [0, undefined, 80, 70000, '9222']) assert.throws(() => g.helperArgs({ profile: 'p', startUrl: 'u', port }), /调试端口无效/);
});

test('the start page reports whether pages can see the automation flag through its title alone', () => {
  const script = g.START_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
  const run = (webdriver, hash = '') => {
    const note = { hidden: true };
    const ctx = { navigator: { webdriver }, location: { hash }, document: { title: '', getElementById: id => (id === 'hide-note' ? note : null) } };
    vm.runInNewContext(script, ctx);
    return { title: ctx.document.title, note: !note.hidden };
  };
  assert.deepEqual(run(false), { title: g.START_TITLE, note: false });
  assert.deepEqual(run(true), { title: g.AUTOMATED_TITLE, note: false });
  assert.deepEqual(run(false, '#hide'), { title: g.START_TITLE, note: true });
  const before = g.START_HTML.match(/<title>(.*?)<\/title>/)[1];
  assert.ok(before !== g.START_TITLE && before !== g.AUTOMATED_TITLE, '加载前的标题不能和检查结果相同，否则脚本没跑也会被当成「看不到」');
});

test('if pages can see the automation flag, the helper reopens normally, then hides the flag, then gives up', () => {
  assert.equal(g.automationVerdict({ automated: false, launched: true, hidden: false }), 'go');
  assert.equal(g.automationVerdict({ automated: null, launched: true, hidden: false }), 'go');
  assert.equal(g.automationVerdict({ automated: true, launched: false, hidden: false }), 'relaunch');
  assert.equal(g.automationVerdict({ automated: true, launched: true, hidden: false }), 'relaunch-hidden');
  assert.equal(g.automationVerdict({ automated: true, launched: true, hidden: true }), 'fail');
});

test('Gemini syncs the Google login; ChatGPT hands over the callback', () => {
  assert.deepEqual(Object.keys(SITES).filter(k => SITES[k].google), ['gemini']);
});
