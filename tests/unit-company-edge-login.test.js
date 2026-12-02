'use strict';
// 2026-12-02：需要登录的公司功能（考勤、帖子、门户待办）不再弹 Hub 登录窗口，一律用无头 Edge 复用本机登录状态免密读；
// 停在登录页时体检本机 xGate，提醒「没运行」或「没打开 w3 免密登录」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { probeXgate, loginHint, diagnoseLogin } = require('../core/company-xgate');
const { CompanyAttendance } = require('../core/company-attendance/service');

const card = (d) => ({ attendanceDate: d, earlyClockInTime: '08:50', lateClockInTime: '19:30', earlyClockTag: '智,S', lateClockTag: '智,S' });

test('xGate 体检：端口在听 = running，没人听 = absent', async (t) => {
  const server = net.createServer((s) => s.end());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;
  assert.equal(await probeXgate({ port, hosts: ['127.0.0.1'] }), 'running');
  await new Promise((r) => server.close(r));
  assert.equal(await probeXgate({ port, hosts: ['127.0.0.1'], timeoutMs: 500 }), 'absent');
});

test('提醒文字：没运行时让先启动 xGate；在运行时指向「w3 免密登录」开关', async () => {
  assert.match(loginHint('absent').text, /没检测到 xGate.*启动 xGate/);
  assert.match(loginHint('running').text, /xGate 里没打开「w3 免密登录」/);
  assert.match((await diagnoseLogin({ probe: async () => { throw new Error('x'); } })).text, /w3 免密登录/);
});

function make({ hub, edge, edgeBrowser } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-edge-login-'));
  const calls = { hub: 0, hubLogin: 0, edge: 0, edgeBrowser: 0 };
  const svc = new CompanyAttendance({
    dataDir, noTimer: true, now: () => new Date('2026-12-02T09:00:00'), accountEmail: () => 'someone@corp.example',
    browser: { capture: async (req) => { calls.hub += 1; return hub ? hub(req) : { needsLogin: true, json: [] }; }, login: async () => { calls.hubLogin += 1; return { ok: true }; } },
    edgeCapture: edge ? async (o) => { calls.edge += 1; return edge(o); } : null,
    edgeBrowser: edgeBrowser ? { capture: async (o) => { calls.edgeBrowser += 1; return edgeBrowser(o); } } : null,
    diagnoseLogin: async () => loginHint('running'),
  });
  return { svc, calls, dataDir };
}

test('考勤：先走无头 Edge，读到就不碰 Hub 窗口', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: true, via: 'edge', records: [card('2026-12-01')] }) });
  const r = await svc.sync();
  assert.equal(r.ok, true); assert.equal(r.via, 'edge');
  assert.equal(calls.edge, 1); assert.equal(calls.hub, 0);
});

test('考勤：Edge 停在登录页就不再试 Hub 窗口（省掉白等），结果带 xGate 提醒', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, needsLogin: true, error: '需要登录（停在 login.corp.example）' }) });
  const r = await svc.sync();
  assert.equal(r.ok, false); assert.equal(r.needsLogin, true);
  assert.equal(calls.hub, 0);
  assert.match(r.loginHint.text, /w3 免密登录/);
  assert.match(svc.status().lastResult.loginHint.text, /xGate/);
});

test('考勤：Edge 起不来（不是登录问题）才退到 Hub 隐藏窗口', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '本机没有找到 Edge' }),
    hub: async () => ({ json: [{ url: 'https://x/attendanceCompanion/services/attendance/card/queryCardRecord', json: [card('2026-12-01')] }] }) });
  const r = await svc.sync();
  assert.equal(r.ok, true); assert.equal(r.via, 'hub'); assert.equal(calls.hub, 1);
});

test('考勤「重试免密登录」：不弹 Hub 登录窗口，直接用 Edge 读；成功返回读到的天数', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: true, via: 'edge', records: [card('2026-12-01'), card('2026-12-02')] }) });
  const r = await svc.login();
  assert.equal(r.ok, true); assert.equal(r.entry.got, 2);
  assert.equal(calls.hubLogin, 0);
  const { svc: s2, calls: c2 } = make({ edge: async () => ({ ok: false, needsLogin: true }) });
  const r2 = await s2.login();
  assert.equal(r2.ok, false); assert.match(r2.error, /w3 免密登录/);
  assert.equal(c2.hubLogin, 0); assert.equal(c2.hub, 0);
});

test('考勤 OD 页也走无头 Edge（通用取数）', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '不该走专用通道' }),
    edgeBrowser: async () => ({ needsLogin: false, json: [{ url: 'https://x/attendanceCompanion/services/attendance/card/queryCardRecord', json: [card('2026-12-01')] }] }) });
  svc.setSettings({ page: 'servicetime' });
  const r = await svc.sync();
  assert.equal(r.ok, true); assert.equal(r.via, 'edge');
  assert.equal(calls.edgeBrowser, 1); assert.equal(calls.hub, 0); assert.equal(calls.edge, 0);
});

test('考勤：Edge 起不来、Hub 窗口停在登录页，也算「要登录」，给出免密提醒（审查 #2）', async () => {
  const { svc } = make({ edge: async () => ({ ok: false, error: '本机没有找到 Edge', unavailable: true }), hub: async () => ({ needsLogin: true, json: [] }) });
  const r = await svc.sync();
  assert.equal(r.ok, false); assert.equal(r.needsLogin, true);
  assert.match(r.loginHint.text, /w3 免密登录/);
});

test('xGate 体检本身出错时报「未知」，不误报「没运行」（审查 #6）', async () => {
  assert.equal(await probeXgate({ connect: () => { throw new Error('boom'); } }), 'unknown');
});

const { CompanyForum } = require('../core/company-forum/service');
function forumOf({ hub, edge }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-edge-login-'));
  const forum = new CompanyForum({ dataDir, noTimer: true, noCollect: true, accountEmail: () => 'user@corp.example',
    browser: { capture: hub }, edgeBrowser: { capture: edge }, diagnoseLogin: async () => loginHint('running') });
  forum.setSettings({ summarize: 0 });
  return forum;
}
async function settled(forum, id) { for (let i = 0; i < 400 && forum.status().sites.find(s => s.id === id).login === 'waiting'; i += 1) await new Promise(r => setTimeout(r, 5)); return forum.status().sites.find(s => s.id === id); }
const landed = a => { try { return new URL(a.url).searchParams.get('redirect') || a.url; } catch { return a.url; } };
const okPage = a => ({ finalUrl: landed(a), text: '论坛正常内容 '.repeat(20), textLength: 140, needsLogin: false, json: [], sections: [], links: [] });

test('帖子：点重试免密登录不改掉「Hub 窗口优先」的路线，其他靠 Hub 窗口登着的站不受连累（审查 #1）', async () => {
  const forum = forumOf({ hub: async a => okPage(a), edge: async a => ({ finalUrl: a.url, text: '请输入账号', textLength: 5, needsLogin: true, json: [] }) });
  forum.saveState({ route: 'hub' });
  await forum.login('jx');
  const site = await settled(forum, 'jx');
  assert.equal(site.login, 'ok');
  assert.equal(forum.state().route, 'hub');
});

test('帖子：两条通道都打不开时，登录结果是失败并带原因，不显示成功（审查 #3）', async () => {
  const boom = async () => { throw new Error('浏览器起不来'); };
  const forum = forumOf({ hub: boom, edge: boom });
  await forum.login('jx');
  const site = await settled(forum, 'jx');
  assert.equal(site.login, 'closed');
  assert.match(site.loginError, /没打开/);
});
