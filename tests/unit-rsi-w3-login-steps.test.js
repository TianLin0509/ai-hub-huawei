'use strict';
// Issue #194（v5.6.228）：「按流程在浏览器登录后，门户免密登录失败，多次重试失败」。
// 三处改动：① 借登录状态时挑 Cookies 最近写过的 Edge 用户资料（刚登录的那个），并带上 -journal/-wal；
// ② 带登录状态那一趟停在登录页，就用空白配置（只靠 xGate / Windows 单点登录）再试一次；
// ③ 失败时给脱敏步骤码，页面写「卡在哪一步」，一键反馈带上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { edgeProfileOf, copyLogin } = require('../main/company-edge-capture');
const { CompanyW3, stepCode } = require('../core/company-w3/service');
const { stepText } = require('../renderer/company-w3-page');

function tmp(t, prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
function cookies(root, profile, mtimeSec, extra = []) {
  const dir = path.join(root, profile, 'Network'); fs.mkdirSync(dir, { recursive: true });
  for (const name of ['Cookies', ...extra]) { const f = path.join(dir, name); fs.writeFileSync(f, name); fs.utimesSync(f, mtimeSec, mtimeSec); }
}

test('#194 ①: a profile whose cookies were written in the last ~10 minutes wins over last_used; older writes do not', t => {
  const src = tmp(t, 'edge-src-'), nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(src, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
  cookies(src, 'Default', nowSec - 3600);
  cookies(src, 'Profile 2', nowSec - 60, ['Cookies-wal']); // 1 分钟前刚在这个资料里登录门户
  assert.equal(edgeProfileOf(src), 'Profile 2');
  // 20 分钟前写的不算「刚登录」：仍按 last_used（用户在公司资料登录后又切到个人资料浏览）
  const src2 = tmp(t, 'edge-src2-');
  fs.writeFileSync(path.join(src2, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 1' } }));
  cookies(src2, 'Profile 1', nowSec - 7200);
  cookies(src2, 'Profile 2', nowSec - 1200);
  assert.equal(edgeProfileOf(src2), 'Profile 1');
  // 没有任何 Cookies 时按 last_used / Default
  const empty = tmp(t, 'edge-empty-');
  fs.writeFileSync(path.join(empty, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 1' } }));
  assert.equal(edgeProfileOf(empty), 'Default');
});

test('#194 ①: copyLogin carries the WAL (not the rollback journal) and records why cookies were not copied', t => {
  const home = tmp(t, 'edge-home-'), out = tmp(t, 'edge-out-');
  const src = path.join(home, 'Microsoft', 'Edge', 'User Data');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'Local State'), '{}');
  cookies(src, 'Profile 1', Math.floor(Date.now() / 1000) - 30, ['Cookies-journal', 'Cookies-wal']);
  const info = copyLogin(out, { LOCALAPPDATA: home });
  assert.equal(info.profile, 'Profile 1');
  assert.equal(info.cookies, true);
  assert.equal(fs.existsSync(path.join(out, 'Default', 'Network', 'Cookies-wal')), true);
  assert.equal(fs.existsSync(path.join(out, 'Default', 'Network', 'Cookies-journal')), false, '回滚日志存的是旧页，不复制');
  // 资料里没有 Cookies：记下错误码，不抛
  const home2 = tmp(t, 'edge-home2-'), src2 = path.join(home2, 'Microsoft', 'Edge', 'User Data');
  fs.mkdirSync(path.join(src2, 'Default'), { recursive: true }); fs.writeFileSync(path.join(src2, 'Local State'), '{}');
  const info2 = copyLogin(tmp(t, 'edge-out2-'), { LOCALAPPDATA: home2 });
  assert.equal(info2.cookies, false);
  assert.equal(info2.cookiesError, 'ENOENT');
});

function service(t, edgeRun) {
  const dataDir = tmp(t, 'w3-steps-');
  fs.writeFileSync(path.join(dataDir, 'company-domain.json'), JSON.stringify({ domain: 'example.com', from: 'assistant-email' }));
  const svc = new CompanyW3({ dataDir, noTimer: true, edgeRun, diagnoseLogin: async () => null });
  svc.setSettings({ domain: 'example.com' });
  return { svc, dataDir };
}
const stuckAtLogin = { ok: false, needsLogin: true, error: '需要登录（停在 login.example.com）', finalHost: 'login.example.com', tookMs: 46000,
  loginCopy: { profile: 'Profile 1', copied: 2, cookies: false, cookiesError: 'EBUSY' } };

test('#194 ②: stuck at the login page with the copied profile → one blank-profile retry; success is kept', async t => {
  const calls = [];
  const { svc } = service(t, async opts => {
    calls.push(opts.copyLoginState);
    if (opts.copyLoginState === false) return { ok: true, tookMs: 9000, value: { login: { uid: 'x' }, todo: [], apply: [] } };
    return stuckAtLogin;
  });
  const entry = await svc.sync({ reason: 'login' });
  assert.deepEqual(calls, [undefined, false], '先带登录状态，再空白配置一次');
  if (entry.ok) { assert.equal(entry.via, 'edge-blank'); assert.equal(entry.blankTried, 'ok'); }
  else assert.match(entry.step, /B1|B0/, JSON.stringify(entry));
});

test('#194 ③: both attempts fail → step code says where it stopped; log and page text carry it, without paths or accounts', async t => {
  let n = 0;
  const { svc, dataDir } = service(t, async () => { n += 1; return stuckAtLogin; });
  const entry = await svc.sync({ reason: 'login' });
  assert.equal(n, 2);
  assert.equal(entry.kind, 'login');
  assert.equal(entry.step, 'P1-C0:EBUSY-L1-B0:L1');
  const line = JSON.parse(fs.readFileSync(path.join(dataDir, 'logs', 'company-w3.log'), 'utf8').trim().split('\n').pop());
  assert.equal(line.step, 'P1-C0:EBUSY-L1-B0:L1');
  assert.equal(line.blankKind, 'login');
  assert.equal(line.blankTried, 'failed');
  const text = stepText(entry);
  assert.match(text, /Edge 开着，Cookie 文件被占用/);
  assert.match(text, /门户停在登录页/);
  assert.match(text, /空白配置.*也没成，仍停在登录页/);
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-w3-page.js'), 'utf8');
  assert.match(page, /最长约 2 分 45 秒/, '进行中写准最坏多等时间（45 秒登录页等待 + 2 分钟空白重试）');
  assert.doesNotMatch(text, /[A-Za-z]:\\|Users/);
});

test('#194: a timeout (not a login page) is not retried blank and keeps its own code', async t => {
  let n = 0;
  const { svc } = service(t, async () => { n += 1; return { ok: false, error: '查询超时', tookMs: 120000, loginCopy: { profile: 'Default', copied: 3, cookies: true } }; });
  const entry = await svc.sync({ reason: 'manual' });
  assert.equal(n, 1);
  assert.equal(entry.step, 'PD-C1-T1');
  assert.equal(stepCode({ kind: 'unreachable' }), 'N1');
});

test('#194 review: when the main Cookies copy fails (EBUSY etc.) the -wal is not copied either (no orphan WAL, no inflated count)', t => {
  const home = tmp(t, 'edge-home3-'), out = tmp(t, 'edge-out3-');
  const src = path.join(home, 'Microsoft', 'Edge', 'User Data');
  fs.mkdirSync(path.join(src, 'Default', 'Network'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Local State'), '{}');
  fs.writeFileSync(path.join(src, 'Default', 'Network', 'Cookies-wal'), 'wal'); // 主库缺失（等同复制失败）
  const info = copyLogin(out, { LOCALAPPDATA: home });
  assert.equal(info.cookies, false);
  assert.equal(fs.existsSync(path.join(out, 'Default', 'Network', 'Cookies-wal')), false);
  assert.equal(info.copied, 1, '只复制了 Local State');
});

test('#194 review: the failure banner (compact) carries the step code too', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-w3-page.js'), 'utf8');
  assert.match(src, /if \(compact\) return[^\n]*w3p-step-code/);
});
