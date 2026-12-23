'use strict';
// 2026-12-09 用户定：
//   1) 后台 welink-cli 在助理目录的凭据副本（welink-home）里跑，和用户终端里的 welink-cli 互不顶号；
//   2) 会前准备卡、今天栏的会议行有 HiMeeting 入会链接时出「立即入会」，主进程按白名单二次校验后才交给系统打开。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ML = require('../core/company-assistant/meeting-link');
const H = require('../core/company-assistant/welink-home');
const W = require('../core/company-assistant/welink');
const D = require('../core/company-assistant/data');
const R = require('../core/company-assistant/reminders');

// 走真实的 W.run（welink.js 已接上 welink-home.runIsolated）。
const isoRun = (args, options) => W.run(args, options);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'm25-welink-'));

// ---------- 入会链接白名单（红队） ----------
test('白名单只放行 joinwelink:// 与公司官方域名 https', () => {
  const ok = ['joinwelink://meeting?confId=987654321&pwd=123456', 'JoinWeLink://join/987654321', 'joinwelink://x/y?a=1#f'];
  for (const u of ok) assert.equal(ML.validateMeetingJoinUrl(u).ok, true, u);
  assert.equal(ML.validateMeetingJoinUrl('https://meeting.example.com/join?id=987654321', 'example.com').ok, true);
  assert.equal(ML.validateMeetingJoinUrl('https://example.com/j/1', 'example.com').ok, true);
});

test('红队：恶意协议、外部域名、拼接参数 100% 拦截', () => {
  const bad = [
    'cmd://calc', 'cmd.exe /c calc', 'file:///C:/Windows/System32/calc.exe', 'file://evil/share/x.exe', 'javascript:alert(1)', 'JAVASCRIPT:alert(1)',
    'vbscript:msgbox', 'data:text/html,<script>alert(1)</script>', 'ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'welink://open?x=1', 'http://meeting.example.com/join',
    'https://evil.com/join', 'https://example.com.evil.com/j', 'https://evilexample.com/j', 'https://user:pw@example.com/j', 'https://example.com:8443/j',
    'joinwelink://x" --gpu-launcher=calc', 'joinwelink://x --gpu-launcher=calc', 'joinwelink://x%22%20--gpu-launcher%3Dcalc', 'joinwelink://x?a=--renderer-cmd-prefix=calc',
    'joinwelink://x%2522%2520--a', 'joinwelink://x%25252522', "joinwelink://x'a", 'joinwelink://x\\..\\a', 'joinwelink://x/../../a', 'joinwelink://x|calc', 'joinwelink://x^calc',
    'joinwelink://x`calc`', 'joinwelink://x<script>', 'joinwelink://x\ncalc', 'joinwelink://x%0Acalc', 'joinwelink://x%00', 'joinwelink:x', 'joinwelink://', 'joinwelink:///x',
    'joinwelink://' + 'a'.repeat(2000), '', null, 123, { toString: () => 'joinwelink://a' },
  ];
  for (const u of bad) assert.equal(ML.validateMeetingJoinUrl(u, 'example.com').ok, false, String(u));
  // 不知道公司域名时任何 https 都不放行
  assert.equal(ML.validateMeetingJoinUrl('https://meeting.example.com/join', '').ok, false);
});

test('从日历正文（HTML、&amp;）提取入会链接与会议号；会议号不拼链接', () => {
  const raw = { id: 'e1', subject: '方案评审', start: '2026-12-09T14:00:00+08:00', end: '2026-12-09T15:00:00+08:00', location: '会议室 A',
    body: { content: '<p>点击入会：<a href="joinwelink://meeting?confId=987654321&amp;pwd=1234">joinwelink://meeting?confId=987654321&amp;pwd=1234</a></p><p>会议ID：987 654 321</p>' } };
  const info = ML.extractJoinInfo(raw);
  assert.equal(info.joinUrl, 'joinwelink://meeting?confId=987654321&pwd=1234');
  assert.equal(info.meetingNo, '987654321');
  assert.deepEqual(ML.extractJoinInfo({ body: '会议号：123456789，没有链接' }), { meetingNo: '123456789' });
  // 正文里混进来的恶意链接不被采用
  assert.deepEqual(ML.extractJoinInfo({ body: 'joinwelink://x%22%20--gpu-launcher=calc 和 https://evil.com/x' }), {});
  const ev = D.calendarEvents({ events: [raw] })[0];
  assert.equal(ev.joinUrl, info.joinUrl);
  assert.equal(ev.meetingNo, '987654321');
});

test('会前准备卡带上 joinUrl 与会议号；https 候选按公司域名校验', () => {
  const now = Date.parse('2026-12-09T13:50:00+08:00'); // 周三
  const mk = (id, body) => D.calendarEvents({ events: [{ id, subject: '评审 ' + id, start: '2026-12-09T14:00:00+08:00', end: '2026-12-09T15:00:00+08:00', body }] })[0];
  const snapshot = { meetings: [], messages: {}, calendar: [mk('a', 'joinwelink://meeting?confId=111222333 会议号：111222333'), mk('b', 'https://meeting.evil.com/j/1'), mk('c', '无链接')] };
  const notices = R.dueNotices({ snapshot, settings: { workdays: [1, 2, 3, 4, 5], email: 'me@example.com' }, now }).filter(n => n.kind === 'meeting-prep');
  assert.equal(notices.length, 3);
  const byTitle = t => notices.find(n => n.title.includes(t));
  assert.equal(byTitle('评审 a').detail.joinUrl, 'joinwelink://meeting?confId=111222333');
  assert.match(byTitle('评审 a').text, /会议号：111 222 333/);
  assert.equal(byTitle('评审 b').detail.joinUrl, undefined, '外部域名不给按钮');
  assert.equal(byTitle('评审 c').detail.joinUrl, undefined);
});

test('https 候选：前面的外部会议链接不挡住后面的公司链接；joinwelink 优先；今天栏同样按域名过滤', () => {
  const info = ML.extractJoinInfo({ body: '外部：https://meeting.evil.com/j/1 公司：https://meeting.example.com/j/2 带端口：https://meeting.example.com:8443/x' });
  assert.deepEqual(info.joinUrls, ['https://meeting.evil.com/j/1', 'https://meeting.example.com/j/2']);
  assert.equal(ML.joinFor(info, 'example.com').joinUrl, 'https://meeting.example.com/j/2');
  assert.equal(ML.joinFor(info, '').joinUrl, undefined);
  assert.equal(ML.joinFor({ joinUrl: 'joinwelink://m?c=1', joinUrls: ['https://meeting.example.com/j/2'] }, 'example.com').joinUrl, 'joinwelink://m?c=1');
  const now = Date.parse('2026-12-09T13:50:00+08:00');
  const cal = D.calendarEvents({ events: [
    { id: 'x', subject: '外部会', start: '2026-12-09T14:00:00+08:00', end: '2026-12-09T15:00:00+08:00', body: 'https://meeting.evil.com/j/1' },
    { id: 'y', subject: '公司会', start: '2026-12-09T16:00:00+08:00', end: '2026-12-09T17:00:00+08:00', body: 'https://meeting.evil.com/j/1 https://meeting.example.com/j/9' }] });
  const brief = require('../core/company-assistant/brief').fallbackBrief({ meetings: [], calendar: cal, messages: {}, mails: [] }, { day: '2026-12-09', now, settings: { email: 'me@example.com' } });
  const rows = brief.sections.find(x => x.key === 'meetings').items;
  assert.equal(rows.find(r => r.subject === '外部会').joinUrl, undefined, '外部会议不出按钮');
  assert.equal(rows.find(r => r.subject === '公司会').joinUrl, 'https://meeting.example.com/j/9');
});

test('open-meeting IPC：主进程二次校验，只把合法链接交给 shell.openExternal', async t => {
  const opened = [];
  // 桩住 electron（公开版裸导出目录没有 node_modules 也能跑）
  const Module = require('node:module'), load = Module._load;
  const electron = { shell: { openExternal: async u => { opened.push(u); } } };
  t.mock.method(Module, '_load', function (request, ...args) { return request === 'electron' ? electron : load.call(this, request, ...args); });
  try {
    const handlers = {};
    const ipcMain = { handle: (name, fn) => { handlers[name] = fn; } };
    const dir = tmp();
    require('../main/ipc/company-assistant-handlers').registerCompanyAssistantIpc(ipcMain, { dir, deps: { dataDir: dir }, settings: () => ({ email: 'me@example.com' }), petReminders: {} });
    const open = url => handlers['company-assistant:open-meeting']({}, { url });
    for (const u of ['cmd://calc', 'file:///C:/x.exe', 'javascript:alert(1)', 'joinwelink://x%22%20--a', 'https://evil.com/j']) {
      const r = await open(u);
      assert.equal(r.ok, false, u);
      assert.match(r.error, /没有打开/);
    }
    assert.deepEqual(opened, []);
    assert.equal((await open('joinwelink://meeting?confId=1')).ok, true);
    // 公司域名：本机已知域名优先（发行版可能带默认域名），其次设置里的邮箱域名
    const site = require('../core/company-domain').knownDomain(dir).domain || 'example.com';
    assert.equal((await open('https://meeting.' + site + '/j/1')).ok, true);
    assert.deepEqual(opened, ['joinwelink://meeting?confId=1', 'https://meeting.' + site + '/j/1']);
    // 注册时顺带启用了凭据副本目录
    assert.equal(H.state().dir, path.join(dir, 'welink-home'));
  } finally {
    H.resetForTest();
    ML.configureDomain(null);
  }
});

// ---------- welink-home 凭据副本 ----------
// 假 welink-cli：凭据放在 os.homedir()/.welink-cli（和真机一样认 USERPROFILE）；每次查询都「自动续期」改写自己那份。
// FAKE_BIND=1 模拟凭据和路径绑定（换了家目录就解不开）。
function fakeCli(dir) {
  const file = path.join(dir, 'fake-welink-cli.js');
  fs.writeFileSync(file, `
const fs = require('fs'), path = require('path'), os = require('os');
const home = os.homedir(), dir = path.join(home, '.welink-cli'), cred = path.join(dir, 'credentials.json');
const [g, s] = process.argv.slice(2);
const read = () => { try { return JSON.parse(fs.readFileSync(cred, 'utf8')); } catch { return null; } };
if (g === 'auth' && s === 'login') { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(cred, JSON.stringify({ uid: 'u-login', token: 'fresh', home })); console.log('Login success'); process.exit(0); }
if (g === 'auth' && s === 'logout') { fs.rmSync(cred, { force: true }); console.log('Logged out'); process.exit(0); }
const c = read();
if (!c || (process.env.FAKE_BIND === '1' && c.home !== home)) { console.log('Credentials:\\n  Status:       not authenticated'); process.exit(1); }
fs.writeFileSync(cred, JSON.stringify({ ...c, token: c.token + '+refreshed' }));
console.log(JSON.stringify({ home, uid: c.uid, token: c.token }));
`);
  return file;
}
function setup({ bind = false } = {}) {
  const root = tmp(), user = path.join(root, 'user'), assistant = path.join(root, 'assistant');
  fs.mkdirSync(path.join(user, '.welink-cli'), { recursive: true });
  fs.mkdirSync(assistant, { recursive: true });
  const cli = fakeCli(root);
  const env = { ...process.env, USERPROFILE: user, HOME: user, APPDATA: path.join(user, 'AppData', 'Roaming'), ...(bind ? { FAKE_BIND: '1' } : {}) };
  delete env.CLAUDE_HUB_WELINK_HOME; delete env.CLAUDE_HUB_ASSISTANT_DIR;
  const iso = path.join(assistant, 'welink-home');
  const userCred = path.join(user, '.welink-cli', 'credentials.json');
  const writeUser = (obj, mtime = Date.now()) => { fs.writeFileSync(userCred, JSON.stringify(obj)); fs.utimesSync(userCred, new Date(mtime), new Date(mtime)); };
  return { root, user, iso, cli, env, userCred, writeUser, isoCred: path.join(iso, '.welink-cli', 'credentials.json'), readJ: f => JSON.parse(fs.readFileSync(f, 'utf8')) };
}

test('后台查询在副本里跑：首次同步，续期只改副本，用户那份一个字节不动；APPDATA 原样保留', async () => {
  H.resetForTest();
  const t = setup();
  t.writeUser({ uid: 'u1', token: 'T0', home: t.user }, Date.now() - 60000);
  const before = fs.readFileSync(t.userCred, 'utf8'), beforeM = fs.statSync(t.userCred).mtimeMs;
  const seen = [];
  const spawnFn = (cmd, argv, opts) => { seen.push(opts); return require('node:child_process').spawn(cmd, argv, opts); };
  const r = await isoRun(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: t.iso, spawnFn });
  const out = JSON.parse(r.stdout.trim());
  assert.equal(path.resolve(out.home), path.resolve(t.iso));
  assert.equal(out.token, 'T0');
  assert.equal(fs.readFileSync(t.userCred, 'utf8'), before, '用户凭据内容不变');
  assert.equal(fs.statSync(t.userCred).mtimeMs, beforeM, '用户凭据修改时间不变');
  assert.equal(t.readJ(t.isoCred).token, 'T0+refreshed', '续期写进副本');
  assert.equal(seen[0].windowsHide, true);
  assert.equal(seen[0].env.APPDATA, t.env.APPDATA);
  assert.equal(path.resolve(seen[0].env.USERPROFILE), path.resolve(t.iso));
  // 第二次：用户那份没变，副本更新 → 不覆盖副本
  const r2 = JSON.parse((await isoRun(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: t.iso })).stdout.trim());
  assert.equal(r2.token, 'T0+refreshed');
});

test('用户在终端重新登录（用户那份更新）→ 下一次单向同步覆盖副本；多余旧文件清掉', async () => {
  H.resetForTest();
  const t = setup();
  t.writeUser({ uid: 'u1', token: 'T0', home: t.user }, Date.now() - 60000);
  fs.writeFileSync(path.join(t.user, '.welink-cli', 'old-cache.json'), '{}');
  await isoRun(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: t.iso });
  assert.ok(fs.existsSync(path.join(t.iso, '.welink-cli', 'old-cache.json')));
  fs.rmSync(path.join(t.user, '.welink-cli', 'old-cache.json'));
  t.writeUser({ uid: 'u2', token: 'NEW', home: t.user }, Date.now() + 5000);
  const out = JSON.parse((await isoRun(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: t.iso })).stdout.trim());
  assert.equal(out.uid, 'u2');
  assert.equal(out.token, 'NEW');
  assert.ok(!fs.existsSync(path.join(t.iso, '.welink-cli', 'old-cache.json')));
  assert.equal(t.readJ(t.userCred).token, 'NEW', '用户那份仍不被改');
});

test('Hub 里扫码登录作用在用户那份并立刻同步副本；退出登录清掉副本、不动用户目录其他文件', async () => {
  H.resetForTest();
  const t = setup();
  fs.writeFileSync(path.join(t.user, 'keep-me.txt'), 'x');
  await isoRun(['auth', 'login'], { cli: t.cli, env: t.env, home: t.iso, allowSetup: true });
  assert.equal(t.readJ(t.userCred).token, 'fresh');
  assert.equal(t.readJ(t.isoCred).token, 'fresh', '登录后副本立刻同步');
  await isoRun(['auth', 'logout'], { cli: t.cli, env: t.env, home: t.iso, allowSetup: true });
  assert.ok(!fs.existsSync(t.userCred), '用户那份按原行为退出');
  assert.ok(!fs.existsSync(path.join(t.iso, '.welink-cli')), '副本清掉');
  assert.ok(fs.existsSync(path.join(t.user, 'keep-me.txt')), '用户目录其他文件不动');
  // 没有任何凭据时照常在用户目录跑（和以前一样提示未登录），不报错
  const r = await isoRun(['auth', 'status'], { cli: t.cli, env: t.env, home: t.iso });
  assert.match(r.stdout, /not authenticated/);
});

test('隔离在这台电脑走不通（凭据绑路径）→ 自动改回用户目录，查询照常成功', async () => {
  H.resetForTest();
  const t = setup({ bind: true });
  t.writeUser({ uid: 'u1', token: 'T0', home: t.user });
  const r = await isoRun(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: t.iso });
  const out = JSON.parse(r.stdout.trim());
  assert.equal(path.resolve(out.home), path.resolve(t.user));
  assert.ok(H.state().disabled, '记下隔离不可用');
  H.resetForTest();
});

test('home 为空串时不隔离（与旧行为完全一致）；clear 只认 welink-home 目录', async () => {
  H.resetForTest();
  const t = setup();
  t.writeUser({ uid: 'u1', token: 'T0', home: t.user });
  const out = JSON.parse((await isoRun(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: '' })).stdout.trim());
  assert.equal(path.resolve(out.home), path.resolve(t.user));
  assert.throws(() => H.clear(t.user), /welink-home/);
  assert.throws(() => H.syncFromGlobal({ iso: t.root }), /welink-home/);
});

test('用户目录这次也失败（离线、退出码非 0）时不关掉隔离', async () => {
  H.resetForTest();
  const t = setup({ bind: true });
  t.writeUser({ uid: 'u1', token: 'T0', home: t.user });
  // 模拟离线：用户目录那次返回退出码 7 且没有认证失败字样
  let calls = 0;
  const spawnRun = async (args, o) => { calls += 1; return path.resolve(o.env.USERPROFILE) === path.resolve(t.iso) ? { code: 1, stdout: 'not authenticated', stderr: '' } : { code: 7, stdout: '', stderr: 'network unreachable' }; };
  const r = await H.runIsolated(['im', 'query-recent-conversation'], { cli: t.cli, env: t.env, home: t.iso }, spawnRun, W.authFailed);
  assert.equal(r.code, 7);
  assert.equal(calls, 2, '副本一次、直接用用户那份一次；不先覆盖副本再试');
  assert.equal(H.state().disabled, null, '离线不算隔离走不通');
  H.resetForTest();
});
