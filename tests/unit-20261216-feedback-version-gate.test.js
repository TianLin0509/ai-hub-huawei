'use strict';
// 一键反馈前先查版本（2026-12-16：很多一键反馈源于版本太老，非最新先请用户升级）。
// 三种情形：已是最新 → 直接进反馈；版本落后 → 先提示（「先升级」走手动检查更新，「仍要反馈」正文带上版本落后）；
// 查不到 → 不拦，正文记「版本检查失败」。只读匿名 Pages 版本索引：记账、浏览、下载接口 0 次请求。
const test = require('node:test');
const assert = require('node:assert/strict');

const openx = require('../core/app-update/openx-source');
const { createVersionCheck, latestProgramVersion, noteFor, applyVersionNote, OK_TTL_MS, FAIL_TTL_MS } = require('../core/hub-feedback-version-check');
const { registerHubFeedbackIpc } = require('../main/hub-feedback-service');
const { createVersionGate } = require('../renderer/hub-feedback-version-gate');

const PAGES = 'https://pages.example.test/gitbook/project/7938/hub/_book/hub-index.json';
const pkg = name => [name, 'latest.json', 'latest.json.sig'].map((n, i) => ({ id: i + 1, originalFileName: n, url: 'https://files.example.test/' + n, tag: '' }));
function index(...rows) {
  return { schema: 1, projectId: openx.PROJECT_ID, releases: rows.map((r, i) => ({ id: 1000 + i, time: '2026-12-16', description: '', binaryPackages: pkg('AI-Hub-Setup.exe'), ...r })) };
}
// 只记录被请求的地址；Pages 返回给定的索引。任何别的地址（记账、浏览、下载、版本列表）都记下来并报错。
function fakeFetch(body, { fail = null } = {}) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url) !== PAGES) throw new Error('test forbids ' + url);
    if (fail) throw fail;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
}
function clock(start = 1_000_000) { let t = start; const now = () => t; now.add = ms => { t += ms; }; return now; }
function realCheck({ current, body, fail, now = clock() }) {
  openx._reset({ pagesUrl: PAGES });
  const fetchImpl = fakeFetch(body, { fail });
  const vc = createVersionCheck({ currentVersion: current, now, loadPages: () => openx.loadPages({ fetchImpl, now }) });
  return { vc, fetchImpl, now };
}
const notPages = calls => calls.filter(c => c.url !== PAGES);

test('已是最新：status=latest，只请求了 Pages 索引一次（记账、浏览、下载 0 次）', async () => {
  const { vc, fetchImpl } = realCheck({ current: '5.6.342', body: index({ version: '5.6.342' }, { version: '5.6.341' }, { version: 'room-runtime-9.9.9' }) });
  const r = await vc.check();
  assert.equal(r.status, 'latest');
  assert.equal(r.latest, '5.6.342');
  assert.equal(fetchImpl.calls.length, 1);
  assert.deepEqual(notPages(fetchImpl.calls), []);
  assert.equal(fetchImpl.calls[0].opts.redirect, 'error', '不跟随跳转');
  assert.ok(!fetchImpl.calls[0].opts.headers, '不带任何头（没有口令）');
});

test('版本落后：status=outdated，给出当前与最新；组件和 member-* 版本不算程序版', async () => {
  const { vc, fetchImpl } = realCheck({ current: 'v5.6.335', body: index({ version: 'member-v9.9.9' }, { version: 'ppt-doctor-7.0.0' }, { version: '5.6.342 更新包' }, { version: '5.6.340' }) });
  const r = await vc.check();
  assert.deepEqual({ status: r.status, current: r.current, latest: r.latest }, { status: 'outdated', current: '5.6.335', latest: '5.6.342' });
  assert.deepEqual(notPages(fetchImpl.calls), []);
});

test('查不到（离线）：status=failed，不抛错；1 分钟内不重读，过后再读', async () => {
  const now = clock();
  const { vc, fetchImpl } = realCheck({ current: '5.6.335', body: null, fail: new Error('getaddrinfo ENOTFOUND'), now });
  const r = await vc.check();
  assert.equal(r.status, 'failed');
  assert.match(r.reason, /ENOTFOUND/);
  await vc.check();
  assert.equal(fetchImpl.calls.length, 1, '失败结果 1 分钟内复用');
  now.add(FAIL_TTL_MS + 1);
  await vc.check();
  assert.equal(fetchImpl.calls.length, 2);
  assert.deepEqual(notPages(fetchImpl.calls), []);
});

test('10 分钟内复用上次结果，不再请求；超过 10 分钟再查一次', async () => {
  const now = clock();
  const { vc, fetchImpl } = realCheck({ current: '5.6.335', body: index({ version: '5.6.342' }), now });
  await vc.check();
  now.add(OK_TTL_MS - 1000);
  const again = await vc.check();
  assert.equal(again.status, 'outdated');
  assert.equal(fetchImpl.calls.length, 1);
  now.add(2000);
  await vc.check();
  assert.equal(fetchImpl.calls.length, 2);
});

test('索引卡住：3 秒总预算到点算 failed，不让反馈窗一直等', async () => {
  const vc = createVersionCheck({ currentVersion: '5.6.335', budgetMs: 30, loadPages: () => new Promise(() => {}) });
  const started = Date.now();
  const r = await vc.check();
  assert.equal(r.status, 'failed');
  assert.ok(Date.now() - started < 1000);
});

test('没传全的发布不算最新（缺清单或签名，手动更新也不会采用；审查 P1-6）', () => {
  const only = (...names) => names.map(n => ({ originalFileName: n, url: 'https://f/' + n }));
  const details = new Map([['1', []], ['2', only('latest.json', 'AIHubHuawei-5.6.344-update.gz')], ['3', only('latest.json', 'latest.json.sig')],
    ['5', only('latest.json', 'latest.json.sig', 'AIHubHuawei-5.6.343-update.gz')], ['4', pkg('a.exe')],
    ['6', [{ originalFileName: 'latest.json', url: 'http://f/1' }, { originalFileName: 'latest.json.sig', url: 'http://f/2' }, { originalFileName: 'a.exe', url: 'http://f/3' }]]]);
  const records = [{ id: 1, version: '5.6.347' }, { id: 6, version: '5.6.346' }, { id: 2, version: '5.6.345' }, { id: 3, version: '5.6.344' },
    { id: 4, version: '5.6.342' }, { id: 5, version: '5.6.343' }];
  assert.equal(latestProgramVersion({ records, details }), '5.6.343', '缺签名、缺程序包、非 https 地址的都跳过');
});

test('本机比索引还新（开发版）算最新', async () => {
  const { vc } = realCheck({ current: '5.6.350', body: index({ version: '5.6.342' }) });
  assert.equal((await vc.check()).status, 'latest');
});

const OUTDATED = { status: 'outdated', current: '5.6.335', latest: '5.6.342' };
const NOTE = '落后，在用 v5.6.335，最新是 v5.6.342（已提示先升级，用户选择仍要反馈）';

test('版本备注是单独字段，不改用户正文（审查 P1-1/2/3）；界面直接送来的备注不认', () => {
  const out = applyVersionNote({ description: '卡片不显示', welinkDescription: '卡片不显示\n诊断', versionNote: '伪造', versionGate: OUTDATED });
  assert.equal(out.versionGate, undefined);
  assert.equal(out.description, '卡片不显示');
  assert.equal(out.welinkDescription, '卡片不显示\n诊断');
  assert.equal(out.versionNote, NOTE);
  assert.equal(applyVersionNote({ description: 'x', versionNote: '伪造' }).versionNote, undefined);
  assert.equal(noteFor({ status: 'failed', reason: '超时\n第二行' }), '版本检查失败（超时 第二行）');
  assert.equal(noteFor({ status: 'latest', current: '5.6.342', latest: '5.6.342' }), '');
  assert.equal(noteFor({ status: 'outdated', current: '<x>', latest: '5.6.342' }), '', '版本号不像版本号就不写');
});

test('精简反馈与公开 Issue：长正文、诊断段都挤不掉版本备注；备注不进 Issue 指纹，去重不受影响', () => {
  const { slimFeedback } = require('../core/hub-feedback-slim');
  const { buildPublicIssue } = require('../core/hub-feedback-issue');
  const long = '卡片不显示回答。'.repeat(500);
  const slim = slimFeedback({ info: { productName: 'AI HUB', version: '5.6.335' }, description: long + '\n\n【本机 CLI 识别结论】\n- claude 正常', ctx: { versionNote: NOTE } });
  assert.ok(slim.text.includes('- 版本检查：' + NOTE), slim.text.slice(0, 400));
  const base = { info: { productName: 'AI HUB', version: '5.6.335' }, title: '卡片不显示', description: long };
  const withNote = buildPublicIssue({ ...base, ctx: { versionNote: NOTE } });
  const without = buildPublicIssue({ ...base, ctx: {} });
  assert.ok(withNote.body.includes('版本检查：' + NOTE));
  assert.equal(withNote.fingerprint, without.fingerprint);
  assert.deepEqual(withNote.risks, without.risks);
});

test('IPC：七个入口都把 versionGate 换成 versionNote，正文原样；没开版本检查时返回 off', async () => {
  const handlers = new Map();
  const got = {};
  const svc = new Proxy({}, { get: (_t, name) => (p => { got[name] = p; return { ok: true }; }) });
  registerHubFeedbackIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, svc);
  const ev = { sender: { send() {} } };
  const chans = [['hub-feedback:send', 'send'], ['hub-feedback:welink-send', 'sendWelink'], ['hub-feedback:welink-copy-open', 'copyOpenWelink'],
    ['hub-feedback:issue-submit', 'submitIssue'], ['hub-feedback:issue-copy-open', 'copyOpenIssue'], ['hub-feedback:issue-preview', 'previewIssue'], ['hub-feedback:preview', 'preview']];
  for (const [ch] of chans) await handlers.get(ch)(ev, { description: 'a', versionGate: { status: 'failed', reason: 'ENOTFOUND' } });
  for (const [, name] of chans) {
    assert.equal(got[name].description, 'a', name);
    assert.equal(got[name].versionNote, '版本检查失败（ENOTFOUND）', name);
    assert.equal(got[name].versionGate, undefined, name);
  }
  assert.deepEqual(await handlers.get('hub-feedback:version-check')(ev, {}), { status: 'off' });
});

test('真实服务 + 真实 IPC：内网发出的正文、WeLink 私聊正文、内源 Issue 正文、Issue 失败改发 WeLink 的正文都带版本备注', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createHubFeedbackService } = require('../main/hub-feedback-service');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vgate-svc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = { intranet: [], welink: [], issue: [] };
  let issueFails = false;
  const svc = createHubFeedbackService({
    edition: 'member', info: () => ({ version: '5.6.335', platform: 'test' }),
    logsDir: path.join(root, 'logs'), downloadsDir: () => path.join(root, 'downloads'), logger: { warn() {}, info() {} },
    receiverAddress: { resolve: async () => ({ urls: ['http://10.20.30.40:18767'], openxReachable: true }) },
    intranetFetch: async (_url, init) => { calls.intranet.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, id: '20261216T000000Z-0000abcd' }) }; },
    welink: { to: 'maint', hasCli: () => true, parseJson: s => { try { return JSON.parse(s); } catch { return null; } },
      run: async args => { if (args[0] === 'auth') return { code: 0, stdout: 'UID: someone' }; calls.welink.push(args); return { code: 0, stdout: '{"code":0}' }; },
      writeClipboard: async () => ({ ok: true }), openDesktop: async () => ({ ok: true }) },
    openxIssue: { issuesUrl: 'https://codehub.example.invalid/g/r/issues', state: async () => ({ enabled: true, canDirectSubmit: true }),
      submit: async opts => { calls.issue.push(opts); return issueFails ? { ok: false, reason: '内源 503' } : { ok: true, iid: 7, webUrl: 'https://codehub.example.invalid/g/r/issues/7' }; },
      buildNewIssueUrl: () => 'https://codehub.example.invalid/g/r/issues/new', writeClipboard: async () => ({ ok: true }), openExternal: async () => ({ ok: true }) },
  });
  const handlers = new Map();
  registerHubFeedbackIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, svc);
  const ev = { sender: { send() {} } };
  const long = '卡片不显示回答。'.repeat(300);
  await handlers.get('hub-feedback:send')(ev, { description: long, versionGate: OUTDATED });
  assert.ok(JSON.stringify(calls.intranet).includes(NOTE), '内网');
  await handlers.get('hub-feedback:welink-send')(ev, { description: long + '\n\n【本机 CLI 识别结论】\n- claude 正常', versionGate: OUTDATED });
  assert.ok(JSON.stringify(calls.welink).includes(NOTE), 'WeLink');
  await handlers.get('hub-feedback:issue-submit')(ev, { title: '卡片不显示', description: '卡片不显示回答', versionGate: OUTDATED });
  assert.ok(JSON.stringify(calls.issue).includes(NOTE), '内源 Issue');
  issueFails = true; calls.welink.length = 0;
  const r = await handlers.get('hub-feedback:issue-submit')(ev, { title: '另一条', description: '另一个问题', versionGate: OUTDATED });
  assert.equal(r && r.via, 'welink-fallback');
  assert.ok(JSON.stringify(calls.welink).includes(NOTE), 'Issue 失败改发 WeLink');
});

// ---- 界面：最小假 DOM 跑真实的 renderer/hub-feedback-version-gate.js ----
function fakeDoc() {
  const doc = { appended: [], body: { appendChild: el => doc.appended.push(el) } };
  doc.createElement = () => {
    const listeners = {};
    const el = { open: false, className: '', innerHTML: '', attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(type, fn) { listeners[type] = fn; },
      showModal() { this.open = true; }, close() { this.open = false; },
      querySelector() { return { focus() {} }; },
      fire(type, event) { listeners[type](event); } };
    el.click = act => el.fire('click', { target: { closest: () => ({ dataset: { hfVg: act } }) } });
    return el;
  };
  return doc;
}
function gateWith(result, { delayMs = 0 } = {}) {
  const doc = fakeDoc();
  const calls = { invoke: [], upgrade: 0, toasts: [] };
  const gate = createVersionGate({ doc, slowMs: 5,
    invoke: ch => { calls.invoke.push(ch); return new Promise((res, rej) => setTimeout(() => (result instanceof Error ? rej(result) : res(result)), delayMs)); },
    openUpdate: () => { calls.upgrade++; }, toast: t => calls.toasts.push(t) });
  return { gate, doc, calls };
}
const tick = () => new Promise(r => setTimeout(r, 0));

test('界面·已是最新：不弹任何提示，直接进反馈', async () => {
  const { gate, doc, calls } = gateWith({ status: 'latest', current: '5.6.342', latest: '5.6.342' });
  assert.deepEqual(await gate.run(), { proceed: true, versionGate: null });
  assert.equal(doc.appended.length, 0);
  assert.deepEqual(calls.invoke, ['hub-feedback:version-check']);
});

test('界面·版本落后：先弹提示，写明当前和最新；「先升级」打开手动更新且不进反馈', async () => {
  const { gate, doc, calls } = gateWith({ status: 'outdated', current: '5.6.335', latest: '5.6.342' });
  const pending = gate.run();
  await tick(); await tick();
  const dlg = doc.appended[0];
  assert.ok(dlg && dlg.open, '弹出了升级提示');
  assert.match(dlg.innerHTML, /你在用 v5\.6\.335，最新是 v5\.6\.342。/);
  assert.match(dlg.innerHTML, /新版可能已经修好了你要反馈的问题。/);
  assert.match(dlg.innerHTML, /class="au-btn primary" data-hf-vg="upgrade">先升级</);
  assert.match(dlg.innerHTML, /class="hf-vg-anyway" data-hf-vg="feedback">仍要反馈</);
  dlg.click('upgrade');
  const r = await pending;
  assert.equal(r.proceed, false);
  assert.equal(calls.upgrade, 1);
  assert.equal(dlg.open, false);
});

test('界面·版本落后：「仍要反馈」照常进反馈，并带上版本落后信息', async () => {
  const { gate, doc, calls } = gateWith({ status: 'outdated', current: '5.6.335', latest: '5.6.342' });
  const pending = gate.run();
  await tick(); await tick();
  doc.appended[0].click('feedback');
  assert.deepEqual(await pending, { proceed: true, versionGate: { status: 'outdated', current: '5.6.335', latest: '5.6.342' } });
  assert.equal(calls.upgrade, 0);
});

test('界面·版本落后：Esc 关掉提示，既不升级也不进反馈', async () => {
  const { gate, doc, calls } = gateWith({ status: 'outdated', current: '5.6.335', latest: '5.6.342' });
  const pending = gate.run();
  await tick(); await tick();
  let prevented = false;
  doc.appended[0].fire('cancel', { preventDefault: () => { prevented = true; } });
  const r = await pending;
  assert.equal(r.proceed, false);
  assert.ok(prevented);
  assert.equal(calls.upgrade, 0);
});

test('界面·查不到：不拦，直接进反馈，带「版本检查失败」；查得慢先提示一句', async () => {
  const { gate, doc, calls } = gateWith({ status: 'failed', reason: '超时' }, { delayMs: 40 });
  assert.deepEqual(await gate.run(), { proceed: true, versionGate: { status: 'failed', reason: '超时' } });
  assert.equal(doc.appended.length, 0);
  assert.deepEqual(calls.toasts, ['正在确认是否最新版…']);
  const broken = gateWith(new Error('No handler registered'));
  const r = await broken.gate.run();
  assert.equal(r.proceed, true);
  assert.equal(r.versionGate.status, 'failed');
});

test('界面·连点两次只查一次', async () => {
  const { gate, calls } = gateWith({ status: 'latest', current: '5.6.342', latest: '5.6.342' }, { delayMs: 10 });
  await Promise.all([gate.run(), gate.run()]);
  assert.equal(calls.invoke.length, 1);
});

test('界面·已是最新但索引回得慢（几百毫秒）：不出「正在确认」提示，也不弹窗（审查 P1-4）', async () => {
  const doc = fakeDoc();
  const toasts = [];
  const gate = createVersionGate({ doc, invoke: () => new Promise(res => setTimeout(() => res({ status: 'latest', current: '5.6.342', latest: '5.6.342' }), 500)),
    openUpdate: () => {}, toast: t => toasts.push(t) });
  assert.deepEqual(await gate.run(), { proceed: true, versionGate: null });
  assert.deepEqual(toasts, []);
  assert.equal(doc.appended.length, 0);
});

test('界面·提示框被别处直接关掉：算取消，之后再点一键反馈照常能查（审查 P1：不能永久卡住）', async () => {
  const { gate, doc, calls } = gateWith({ status: 'outdated', current: '5.6.335', latest: '5.6.342' });
  const first = gate.run();
  await tick(); await tick();
  const dlg = doc.appended[0];
  dlg.close(); dlg.fire('close');
  assert.equal((await first).proceed, false);
  const second = gate.run();
  await tick(); await tick();
  dlg.click('feedback');
  assert.equal((await second).proceed, true);
  assert.equal(calls.invoke.length, 2);
});
