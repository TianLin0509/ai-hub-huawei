'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const link = require('../core/weclaw-link');
const { WeclawLinkService } = require('../main/weclaw-link-service');
const { describe } = require('../renderer/weclaw-page');

// 假的员工助手本机服务：只在 localhost:3008 上回应（模拟 7.9 只听 ::1，127.0.0.1 连不上）。
function fakeWeclaw({ up = true } = {}) {
  const calls = [];
  let provider = null;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    calls.push({ host: u.host, path: u.pathname, method, body: init.body ? JSON.parse(init.body) : undefined });
    if (!fake.up || u.host !== 'localhost:3008') throw new Error('ECONNREFUSED');
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/config/opencode/global/models' && method === 'GET') {
      const providers = [{ id: 'myagent', options: {}, models: { q: {} } }];
      if (provider) providers.push({ id: link.PROVIDER_ID, options: provider.options, models: provider.models });
      return reply(200, { providers });
    }
    if (u.pathname.endsWith('/models/provider') && method === 'PUT') { if (fake.beforePut) await fake.beforePut(); provider =JSON.parse(init.body)[link.PROVIDER_ID]; return reply(200, { ok: true, pendingReload: false }); }
    if (u.pathname.endsWith(`/models/provider/${link.PROVIDER_ID}`) && method === 'DELETE') { if (!provider) return reply(404, { error: 'not found' }); provider = null; return reply(200, { ok: true }); }
    return reply(404, {});
  };
  const fake = { up, calls, fetchImpl, get provider() { return provider; } };
  return fake;
}
function fakeProxy(port = 54761) {
  const proxy = { state: 'stopped', port, syncs: 0,
    status() { return { state: this.state, port: this.state === 'running' ? this.port : 0 }; },
    async ensureReady() { this.state = 'running'; return this.status(); },
    async syncWithConfig() { this.syncs += 1; } };
  return proxy;
}
const MODELS = [{ id: 'Glm-5.3', label: 'GLM-5.3-CodeAgent', contextWindow: 202752, thinking: true }, { id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }];
function setup(t, opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weclaw-link-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const weclaw = fakeWeclaw(opts), proxy = fakeProxy();
  const service = new WeclawLinkService({ dataDir, proxy, fetchImpl: weclaw.fetchImpl, readEndpoint: () => ({ port: proxy.port, key: 'a'.repeat(48) }),
    listModels: () => MODELS, findInstall: () => 'C:/x/WeClaw Desktop.exe', log: { info() {} } });
  return { dataDir, weclaw, proxy, service };
}

test('配置：指向本机代理，默认固定本人账号，模型名带 HUB-H 前缀', () => {
  const p = link.buildProvider({ port: 54761, key: 'k', models: MODELS })[link.PROVIDER_ID];
  assert.equal(p.options.baseURL, 'http://127.0.0.1:54761/v1');
  assert.equal(p.options.apiKey, 'k.weclaw__pin_personal');
  assert.equal(p.options.modelOrigin, 'internal');
  assert.equal(p.models['Glm-5.3'].name, 'HUB-H · GLM-5.3-CodeAgent');
  assert.equal(p.models['Glm-5.3'].limit.context, 202752);
  assert.equal(link.buildProvider({ port: 1, key: 'k', models: MODELS, allowPool: true })[link.PROVIDER_ID].options.apiKey, 'k.weclaw');
  assert.throws(() => link.buildProvider({ port: 0, key: 'k', models: [] }));
});

test('一键接入：启动代理、经 localhost 合入、记下端口；状态显示已接入', async t => {
  const { weclaw, proxy, service, dataDir } = setup(t);
  const r = await service.connect();
  assert.equal(r.applied, true);
  assert.equal(proxy.state, 'running');
  assert.ok(proxy.syncs >= 1);
  assert.equal(weclaw.provider.options.baseURL, 'http://127.0.0.1:54761/v1');
  assert.ok(weclaw.calls.some(c => c.method === 'PUT' && c.host === 'localhost:3008'));
  assert.equal(link.readState(dataDir).port, 54761);
  const s = await service.status();
  assert.equal(s.linked.present, true);
  assert.equal(s.linked.port, 54761);
  assert.equal(s.stale, false);
  assert.equal(describe(s).linked[1], '已接入');
  assert.ok(!JSON.stringify(s).includes('a'.repeat(48)), '状态里不带主 key');
});

test('员工助手没开：先记下，打开后同步自动合入', async t => {
  const { weclaw, service } = setup(t, { up: false });
  const r = await service.connect();
  assert.equal(r.applied, false);
  assert.equal(describe(await service.status()).linked[1], '等员工助手打开');
  weclaw.up = true;
  await service.sync();
  assert.equal(weclaw.provider.options.baseURL, 'http://127.0.0.1:54761/v1');
});

test('HUB-H 重启换了端口：同步时自动重写；端口没变不重写', async t => {
  const { weclaw, proxy, service } = setup(t);
  await service.connect();
  const puts = () => weclaw.calls.filter(c => c.method === 'PUT').length;
  await service.sync();
  assert.equal(puts(), 1);
  proxy.port = 60001;
  assert.equal((await service.status()).stale, true);
  await service.sync();
  assert.equal(puts(), 2);
  assert.equal(weclaw.provider.options.baseURL, 'http://127.0.0.1:60001/v1');
});

test('代理没在跑时不拿 endpoint.json 里的旧端口去写', async t => {
  const { weclaw, proxy, service, dataDir } = setup(t);
  link.writeState(dataDir, { enabled: true, allowPool: false });
  proxy.state = 'stopped';
  const r = await service.sync();
  assert.equal(r.skipped, 'proxy-not-ready');
  assert.equal(weclaw.provider, null);
});

test('允许号池：重写为不带 pin 的 key；断开：删掉配置、状态回到未接入', async t => {
  const { weclaw, service, dataDir } = setup(t);
  await service.connect();
  await service.setAllowPool(true);
  assert.equal(weclaw.provider.options.apiKey.endsWith('__pin_personal'), false);
  const r = await service.disconnect();
  assert.equal(r.removed, true);
  assert.equal(weclaw.provider, null);
  assert.equal(link.readState(dataDir).enabled, false);
  assert.equal(describe(await service.status()).linked[1], '未接入');
  // 用户已在员工助手里自己删掉：再断开也算成功
  assert.equal((await service.disconnect()).removed, true);
});

test('没装员工助手：页面提示没找到，接入按钮不可点', () => {
  const d = describe({ installed: false, running: false, enabled: false, proxy: { state: 'stopped' }, linked: { present: false, models: [] } });
  assert.equal(d.app[1], '没找到员工助手');
});

// ---- 审查补测（Codex 11-26）----
function setupWith(t, { key = 'a'.repeat(48), models = MODELS } = {}) {
  const ctx = setup(t);
  const env = { key, models };
  ctx.service.readEndpoint = () => ({ port: ctx.proxy.port, key: env.key });
  ctx.service.listModels = () => env.models;
  return { ...ctx, env };
}

test('同步正在写的时候点断开：断开最后生效，不被旧写入盖回去', async t => {
  const { weclaw, service, proxy, dataDir } = setup(t);
  await service.connect();
  proxy.port = 60002; // 让下一次同步要重写
  let release;
  weclaw.beforePut = () => new Promise(resolve => { release = resolve; });
  const syncing = service.sync();
  await new Promise(r => setTimeout(r, 20));
  const disconnecting = service.disconnect();
  release();
  await syncing; await disconnecting;
  weclaw.beforePut = null;
  assert.equal(weclaw.provider, null);
  assert.equal(link.readState(dataDir).enabled, false);
  await service.sync();
  assert.equal(weclaw.provider, null, '之后的同步也不再写回');
});

test('员工助手没开时断开：记下待移除，打开后自动删掉', async t => {
  const { weclaw, service, dataDir } = setup(t);
  await service.connect();
  weclaw.up = false;
  const r = await service.disconnect();
  assert.equal(r.removed, false);
  assert.equal(link.readState(dataDir).pendingRemove, true);
  assert.equal(describe(await service.status()).linked[1], '待移除');
  weclaw.up = true;
  await service.sync();
  assert.equal(weclaw.provider, null);
  assert.equal(link.readState(dataDir).pendingRemove, false);
});

test('端口没变但钥匙变了、或模型清单变了：同步时重写', async t => {
  const { weclaw, service, env } = setupWith(t);
  await service.connect();
  const puts = () => weclaw.calls.filter(c => c.method === 'PUT').length;
  env.key = 'b'.repeat(48);
  assert.equal((await service.status()).stale, true);
  await service.sync();
  assert.equal(puts(), 2);
  assert.ok(weclaw.provider.options.apiKey.startsWith('b'.repeat(48)));
  env.models = [...MODELS, { id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash' }];
  await service.sync();
  assert.equal(puts(), 3);
  assert.ok(weclaw.provider.models['deepseek-v4.1-flash-1017']);
  await service.sync();
  assert.equal(puts(), 3, '一致时不重写');
});

test('上游未就绪：不显示全绿', () => {
  const d = describe({ installed: true, running: true, enabled: true, proxy: { state: 'not-ready', port: 1, message: '个人账号未登录' }, linked: { present: true, models: ['x'], pinned: true } });
  assert.equal(d.proxy[1], '上游未就绪');
  assert.equal(d.proxy[2], '个人账号未登录');
  assert.equal(d.linked[1], '已接入，暂不可用');
});

// ---- 第二版：四步清单、版本、在线、跳转、升级、试一次 ----
const { steps } = require('../renderer/weclaw-page');

test('版本比较与找员工助手下载好的安装包', () => {
  assert.equal(link.compareVersions('7.11.100-1130', '7.9.74-0924'), 1);
  assert.equal(link.compareVersions('7.11.100-1130', '7.11.100-1130.1'), -1);
  assert.equal(link.compareVersions('7.9.74', '7.9.74'), 0);
  const pkg = link.findDownloadedInstaller({ env: { APPDATA: 'C:/A' }, readdir: () => ['WeclawDesktop_Setup_7.9.74-0924.exe', 'x.tmp', 'WeclawDesktop_Setup_7.11.100-1130.exe'] });
  assert.equal(pkg.version, '7.11.100-1130');
  assert.match(pkg.file.split(String.fromCharCode(92)).join('/'), /weclaw-desktop\/upgrade-cache\/WeclawDesktop_Setup_7\.11\.100-1130\.exe$/);
  assert.equal(link.findDownloadedInstaller({ env: {}, readdir: () => [] }), null);
});

test('在线检查：自检接口 ok 且带账号才算已登录，页面拿不到账号本身', async () => {
  const mk = body => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  assert.deepEqual(await link.readHealth(mk({ status: 'ok', userId: 'u1' }), 'http://x'), { healthy: true, loggedIn: true });
  assert.deepEqual(await link.readHealth(mk({ status: 'ok' }), 'http://x'), { healthy: true, loggedIn: false });
  assert.deepEqual(await link.readHealth(async () => { throw new Error('down'); }, 'http://x'), { healthy: false, loggedIn: false });
});

test('试一次：解析流式回复，量首字', async () => {
  let t = 1000;
  const lines = ['data: {"choices":[{"delta":{"role":"assistant"}}]}\n', 'data: {"choices":[{"delta":{"content":"收"}}]}\n', 'data: {"choices":[{"delta":{"content":"到"}}]}\n', 'data: [DONE]\n'];
  const fetchImpl = async (url, init) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:5555\/v1\/chat\/completions$/);
    assert.equal(init.headers.Authorization, 'Bearer k.weclaw__pin_personal');
    return { ok: true, status: 200, body: (async function* () { for (const l of lines) { t += 400; yield Buffer.from(l); } })() };
  };
  const r = await link.probeModel({ fetchImpl, port: 5555, key: 'k.weclaw__pin_personal', model: 'Glm-5.3', now: () => t });
  assert.equal(r.ok, true);
  assert.equal(r.firstTokenMs, 800);
  assert.equal(r.reply, '收到');
  const bad = await link.probeModel({ fetchImpl: async () => ({ ok: false, status: 502, text: async () => 'upstream' }), port: 1, key: 'k', model: 'm' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /upstream/);
});

function setupV2(t, opts = {}) {
  const ctx = setup(t);
  const calls = { open: 0, external: [], installer: [] };
  Object.assign(ctx.service, {
    openPath: async () => { calls.open += 1; ctx.weclaw.up = true; return ''; },
    openExternal: async url => { calls.external.push(url); },
    readVersion: async () => opts.installed ?? '7.9.74-0924',
    findInstaller: () => (opts.noPkg ? null : { version: '7.11.100-1130', file: 'C:/A/WeclawDesktop_Setup_7.11.100-1130.exe' }),
    verifySignature: async () => ({ ok: opts.sigOk !== false, detail: opts.sigOk === false ? 'NotSigned' : 'Valid' }),
    stage: file => file,
    runInstaller: async file => { calls.installer.push(file); ctx.weclaw.up = false; return opts.installerCode ?? 0; },
    probe: async ({ model }) => ({ ok: true, firstTokenMs: 1900, totalMs: 2400, model, reply: '收到' }),
    relaunchDelayMs: 0,
  });
  return { ...ctx, calls };
}

test('四步：新版已下载时第 1 步要升级；升级核签名、跑安装包、装完重新打开员工助手', async t => {
  const { service, calls } = setupV2(t);
  let s = await service.status();
  assert.equal(s.version.upgradeAvailable, true);
  assert.equal(steps(s)[0].action.op, 'upgrade');
  const r = await service.upgrade();
  assert.equal(r.started, true);
  await service.upgradeDone;
  assert.equal(calls.installer.length, 1);
  assert.equal(calls.open, 1, '装完员工助手没开着，自动重新打开');
  assert.equal(service.lastUpgrade.ok, true);
});

test('四步：签名不对不装', async t => {
  const { service, calls } = setupV2(t, { sigOk: false });
  await assert.rejects(service.upgrade(), /签名/);
  assert.equal(calls.installer.length, 0);
});

test('四步：全新用户从头走到全绿；跳转用员工助手自己的协议', async t => {
  const { service, weclaw, calls } = setupV2(t, { installed: '7.11.100-1130' });
  weclaw.up = false;
  let st = steps(await service.status());
  assert.deepEqual(st.map(x => x.state), ['done', 'todo', 'todo', 'todo']);
  assert.equal(st[1].action.op, 'open');
  assert.equal(st[3].action.disabled, true, '没接入不能试');
  await service.open();
  assert.equal(calls.open, 1);
  st = steps(await service.status());
  assert.equal(st[1].state, 'todo', '假服务的自检没带账号，算没登录');
  await service.connect();
  const r = await service.test();
  assert.equal(r.firstTokenMs, 1900);
  st = steps(await service.status());
  assert.equal(st[2].state, 'done');
  assert.equal(st[3].state, 'done');
  assert.match(st[3].detail, /首字 1\.9 秒/);
  await service.newChat();
  assert.deepEqual(calls.external, ['weclaw://home/chat']);
});

test('四步：没接入时试一次直接报原因', async t => {
  const { service } = setupV2(t);
  await assert.rejects(service.test(), /接入 HUB-H/);
});

// ---- 审查补测（Codex 第 3 轮）----
test('升级：连点两下只起一个安装程序；签名失败也释放占位', async t => {
  const { service, calls } = setupV2(t);
  const [a, b] = await Promise.all([service.upgrade(), service.upgrade()]);
  await service.upgradeDone;
  assert.equal([a, b].filter(r => r.started).length, 1);
  assert.equal(calls.installer.length, 1);
  const bad = setupV2(t, { sigOk: false });
  await assert.rejects(bad.service.upgrade(), /签名/);
  assert.equal(bad.service.upgrading, null);
  assert.match(bad.service.lastUpgrade.error, /签名/);
});

test('升级：用户拒绝管理员权限报失败，不报成功', async t => {
  const { service, calls } = setupV2(t, { installerCode: 1223 });
  await service.upgrade(); await service.upgradeDone;
  assert.equal(service.lastUpgrade.ok, false);
  assert.match(service.lastUpgrade.error, /管理员权限/);
  assert.equal(calls.open, 0);
});

test('试一次：收到 [DONE] 就结束，不等连接关闭', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, body: (async function* () {
    yield Buffer.from(['data: {"choices":[{"delta":{"content":"收到"}}]}', '', 'data: [DONE]', ''].join(String.fromCharCode(10)));
    await new Promise(() => {}); // 连接一直不关
  })() });
  const r = await link.probeModel({ fetchImpl, port: 1, key: 'k', model: 'm', timeoutMs: 3000 });
  assert.equal(r.ok, true);
  assert.equal(r.reply, '收到');
});

test('四步：旧的测试结果在端口变了或代理没跑时不算全绿；本机服务不正常不算已登录', () => {
  const base = { installed: true, running: true, online: { healthy: true, loggedIn: true }, enabled: true, version: { installed: '7.11.100' },
    proxy: { state: 'running', port: 2 }, linked: { present: true, models: ['a'], pinned: true }, lastTest: { ok: true, firstTokenMs: 1000, totalMs: 1500, label: 'GLM', port: 1 } };
  assert.equal(steps(base)[3].state, 'todo');
  assert.equal(steps({ ...base, lastTest: { ...base.lastTest, port: 2 } })[3].state, 'done');
  assert.equal(steps({ ...base, lastTest: { ...base.lastTest, port: 2 }, proxy: { state: 'stopped', port: 0 } })[3].state, 'todo');
  assert.equal(steps({ ...base, online: { healthy: false, loggedIn: true } })[1].state, 'todo');
  assert.match(steps(base)[0].detail, /没有待安装的新版/);
});

// ---- 安装位置逐级兜底（2026-11-28 反馈：装了员工助手却「没找到」）
test('installCandidates：卸载登记目录、图标/卸载命令、协议命令、进程路径都换算成主程序路径', () => {
  const lines = [
    'dir|D:/Apps/UniAssistant',
    'file|"D:/Apps/UniAssistant/uninstall.exe"',
    'file|D:/Apps/UniAssistant/app.ico,0',
    'file|"E:/WC/WeClaw Desktop.exe" "%1"',
    'file|"C:/Program Files (x86)/UniAssistant/MyAgent.exe" "--url=%1"',
    'file|F:/x/WeClaw Desktop.exe',
    'junk',
  ].join('\n');
  const c = link.installCandidates(lines);
  assert.equal(c[0], path.join('D:/Apps/UniAssistant', 'WeClaw Desktop.exe'));
  assert.ok(c.includes('E:/WC/WeClaw Desktop.exe'));
  assert.ok(c.includes(path.join('C:/Program Files (x86)/UniAssistant', 'WeClaw Desktop.exe')));
  assert.ok(c.includes('F:/x/WeClaw Desktop.exe'));
  assert.equal(new Set(c).size, c.length, '去重');
  assert.ok(!c.some(f => /app\.ico/.test(f)), '图标不是 exe 时不当主程序');
});

test('locateInstall：默认位置没有时查登记，找到就记住；没找到 2 分钟内不重查，force 例外', async () => {
  link.resetLocated();
  const env = { ProgramFiles: 'C:/PF', LOCALAPPDATA: 'C:/LA' };
  const real = path.join('D:/Apps/UniAssistant', 'WeClaw Desktop.exe');
  let queries = 0, t = 1000;
  const exists = f => f === real;
  const query = async () => { queries++; return 'dir|D:/Apps/UniAssistant'; };
  const r = await link.locateInstall({ env, exists, platform: 'win32', query, now: () => t });
  assert.equal(r.file, real);
  assert.equal(link.findInstall({ env, exists }), real, '同步的 findInstall 也认得记住的位置');
  await link.locateInstall({ env, exists, platform: 'win32', query, now: () => t });
  assert.equal(queries, 1, '记住了就不再起 PowerShell');
  link.resetLocated();
  const none = async () => { queries++; return ''; };
  queries = 0;
  assert.equal((await link.locateInstall({ env, exists: () => false, platform: 'win32', query: none, now: () => t })).file, '');
  t += 1000;
  await link.locateInstall({ env, exists: () => false, platform: 'win32', query: none, now: () => t });
  assert.equal(queries, 1, '没找到时 2 分钟内不重查');
  await link.locateInstall({ env, exists: () => false, platform: 'win32', query: none, now: () => t, force: true });
  assert.equal(queries, 2, 'force 时立刻重查');
  assert.equal((await link.locateInstall({ env, exists: () => false, platform: 'linux', query: none, force: true })).file, '');
  link.resetLocated();
});

test('员工助手页状态：默认位置认不出时先逐级查，查到算已装', async () => {
  let found = '';
  const service = new WeclawLinkService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'weclaw-loc-')),
    proxy: { status: () => ({ state: 'stopped' }), ensureReady: async () => ({}) }, readEndpoint: () => ({}), listModels: () => [],
    fetchImpl: async () => { throw new Error('down'); }, findInstall: () => found, locateInstall: async () => { found = 'D:/Apps/UniAssistant/WeClaw Desktop.exe'; return { file: found }; },
    readVersion: async () => '7.11.100-1130', findInstaller: () => null, log: { info() {} } });
  const s = await service.status();
  assert.equal(s.installed, true);
  assert.equal(s.version.installed, '7.11.100-1130');
});

test('升级签名核对（Issue #125）：已装主程序没签名时按发行方证书主题摘要核对（CN、O、C 各只一个）；已装签了名时仍要同一签名方；伪造的主题不放行', () => {
  const { judgeSignatures, isPublisher, rdnFields, subjectDigest } = require('../main/weclaw-link-service');
  // 用虚构发行方走和真实发行方同一条路径：摘要由注入的虚构主题算出
  const NAME = 'Example Corp Co., Ltd.';
  const PUB_RDN = ['C=XX', 'S=Somewhere', 'L=Sometown', `O=${NAME}`, `CN=${NAME}`];
  const PUB = subjectDigest(PUB_RDN);
  const opt = { publisherDigest: PUB };
  const SIGNED = { status: 'Valid', subject: `CN="${NAME}", O="${NAME}", L=Sometown, S=Somewhere, C=XX`, rdn: PUB_RDN };
  const OTHER = { status: 'Valid', subject: 'CN=Other Corp, O=Other Corp, C=US', rdn: ['C=US', 'O=Other Corp', 'CN=Other Corp'] };
  const NOT = { status: 'NotSigned', subject: '', rdn: [] };
  const spoof = rdn => ({ status: 'Valid', subject: 'x', rdn });
  assert.match(PUB, /^[0-9a-f]{64}$/);
  assert.equal(subjectDigest(['c=xx', ` o=  ${NAME.toUpperCase()} `, `cn=${NAME}`]), PUB, '规范化：去首尾空白、不分大小写');
  // 7.11.100 实测形态：已装主程序 NotSigned，安装包由发行方签名
  assert.equal(judgeSignatures({ installer: SIGNED, installed: NOT }, opt).ok, true);
  assert.equal(judgeSignatures({ installer: OTHER, installed: NOT }, opt).ok, false, '别的签名方不放行');
  assert.equal(judgeSignatures({ installer: SIGNED, installed: NOT }).ok, false, '不是内置发行方摘要：不放行');
  // 伪造：值里藏「C=XX」（OU="X,C=XX,Y"，Decode 后仍是 OU 自己的一行）
  assert.equal(isPublisher(['C=US', 'OU=X,C=XX,Y', `O=${NAME}`, `CN=${NAME}`], PUB), false, 'OU 里藏 C 不算');
  assert.equal(isPublisher(['OU=X,C=XX,Y', `O=${NAME}`, `CN=${NAME}`], PUB), false, '没有 C 不算');
  assert.equal(isPublisher(['C=XX', `O=${NAME}`, 'CN=Evil Corp'], PUB), false, 'CN 不对不算');
  assert.equal(isPublisher(['C=XX', `O=Evil, O=${NAME}`, `CN=${NAME}`], PUB), false, 'O 的值是整行，拼接骗不过');
  assert.equal(isPublisher(['C=XX', 'C=US', `O=${NAME}`, `CN=${NAME}`], PUB), false, '同一项出现两次不算');
  assert.equal(isPublisher(['C=XX', 'garbage line', `O=${NAME}`, `CN=${NAME}`], PUB), false, '读不懂的行整体判无效');
  assert.equal(judgeSignatures({ installer: spoof(['C=XX', `O=${NAME}`, `CN=${NAME}`, 'C=US']), installed: NOT }, opt).ok, false);
  assert.deepEqual(rdnFields(['OU=a=b,c', 'cn=x']), { OU: ['a=b,c'], CN: ['x'] });
  // 已装签了名：仍要同一签名方
  assert.equal(judgeSignatures({ installer: SIGNED, installed: { ...SIGNED } }, opt).ok, true, '原来的同签名方照旧');
  const diff = judgeSignatures({ installer: OTHER, installed: SIGNED }, opt);
  assert.equal(diff.ok, false); assert.match(diff.detail, /签名方和已装的员工助手不一致.*Other Corp.*Example Corp/);
  // 安装包无效一律不装；已装程序签名被改坏不装
  for (const status of ['NotSigned', 'HashMismatch', 'UnknownError', '']) assert.equal(judgeSignatures({ installer: { ...SIGNED, status }, installed: NOT }, opt).ok, false, '安装包签名无效：' + status);
  const bad = judgeSignatures({ installer: SIGNED, installed: { ...SIGNED, status: 'HashMismatch' } }, opt);
  assert.equal(bad.ok, false); assert.match(bad.detail, /已装的员工助手 HashMismatch/);
  assert.match(judgeSignatures({ installer: OTHER, installed: NOT }, opt).detail, /安装包 Valid，已装的员工助手 NotSigned/, '提示里两边状态都写清');
  assert.equal(judgeSignatures({}).ok, false, '读不出结果不装');
});

test('内置发行方摘要格式：64 位小写十六进制，源码里不放可读的发行方名称', () => {
  const { WECLAW_PUBLISHER_DIGEST } = require('../main/weclaw-link-service');
  assert.match(WECLAW_PUBLISHER_DIGEST, /^[0-9a-f]{64}$/);
});

test('签名核对脚本：结果用 JSON 回传、主题由 Windows 按 RDN 拆分，不拼分隔符串', async () => {
  const { verifySameSigner, SIGNATURE_SCRIPT, subjectDigest } = require('../main/weclaw-link-service');
  assert.match(SIGNATURE_SCRIPT, /ConvertTo-Json/);
  assert.match(SIGNATURE_SCRIPT, /UseNewLines,DoNotUseQuotes/);
  assert.doesNotMatch(SIGNATURE_SCRIPT, /"\|"/);
  const rdn = ['C=XX', 'O=Example Corp', 'CN=Example Corp'];
  const reply = stdout => verifySameSigner('pkg.exe', 'installed.exe', { execFile: (_f, _a, _o, cb) => cb(null, stdout), publisherDigest: subjectDigest(rdn) });
  const pub = { status: 'Valid', subject: 'S', rdn };
  assert.equal((await reply('﻿' + JSON.stringify({ installer: pub, installed: { status: 'NotSigned', subject: '', rdn: [] } }))).ok, true);
  assert.equal((await reply('Valid|NotSigned|x|y')).ok, false, '不是 JSON：不装');
  assert.equal((await verifySameSigner('pkg.exe', '')).ok, false);
});

// ---- Issue #180：员工助手已自升到 7.11.122，HUB-H 仍按旧版本判断 ----
test('#180 版本按数字逐段比，不按字符串比', () => {
  assert.equal(link.compareVersions('7.11.122', '7.11.100'), 1);
  assert.equal(link.compareVersions('7.11.100', '7.11.99'), 1);
  assert.equal(link.compareVersions('7.11.99', '7.11.100'), -1);
  assert.equal(link.compareVersions('7.11.122-1204', '7.11.100-1130'), 1);
  assert.equal(link.isNewerVersion('7.11.122-1204', '7.11.100-1130'), true);
  assert.equal(link.isNewerVersion('7.11.100', '7.11.99'), true);
  // 主程序文件版本只有三段：同一版带构建后缀的安装包不算新版
  assert.equal(link.isNewerVersion('7.11.122-1204', '7.11.122'), false);
  assert.equal(link.isNewerVersion('7.11.122-1204', '7.11.122-1204'), false);
  assert.equal(link.isNewerVersion('', '7.11.122'), false);
  assert.equal(link.isNewerVersion('7.11.122', ''), false);
});

test('#180 主程序文件版本规整：去掉末尾 .0，空值与乱码读不出', () => {
  assert.equal(link.normalizeFileVersion('7.11.122.0|7.11.122.0'), '7.11.122');
  assert.equal(link.normalizeFileVersion('|7.11.122.0'), '7.11.122');
  assert.equal(link.normalizeFileVersion('7.11.122.5|'), '7.11.122', '第 4 段是修订号，不当构建号');
  assert.equal(link.normalizeFileVersion('7, 11, 122, 0'), '7.11.122');
  assert.equal(link.normalizeFileVersion('0.0.0.0|'), '');
  assert.equal(link.normalizeFileVersion(''), '');
});

test('#180 已装版本：卸载登记多份取最高；主程序更新而登记还是旧号时以主程序为准', () => {
  assert.deepEqual(link.pickInstalledVersion(['7.11.100-1130', '7.11.122-1204'], ''), { version: '7.11.122-1204', source: 'registry' });
  assert.deepEqual(link.pickInstalledVersion(['7.11.100-1130'], '7.11.122'), { version: '7.11.122', source: 'file' });
  // 同一版：保留登记里带构建后缀的完整写法
  assert.deepEqual(link.pickInstalledVersion(['7.11.122-1204'], '7.11.122'), { version: '7.11.122-1204', source: 'registry' });
  assert.deepEqual(link.pickInstalledVersion([], '7.11.122'), { version: '7.11.122', source: 'file' });
  assert.deepEqual(link.pickInstalledVersion([], ''), { version: '', source: '' });
});

test('#180 readInstalledVersion：三处登记都读（不再找到第一份就停），并读主程序版本', async () => {
  const queried = [];
  const execFile = (cmd, args, _o, cb) => {
    queried.push(args[1]);
    const ver = /WOW6432Node/.test(args[1]) ? '7.11.100-1130' : /HKCU/.test(args[1]) ? '7.11.122-1204' : '';
    if (!ver) return cb(new Error('not found'), '');
    cb(null, `\r\n${args[1]}\r\n    DisplayVersion    REG_SZ    ${ver}\r\n`);
  };
  assert.equal(await link.readInstalledVersion({ execFile }), '7.11.122-1204');
  assert.equal(queried.length, 3);
  const onlyOld = (c, a, o, cb) => (/WOW6432Node/.test(a[1]) ? cb(null, '    DisplayVersion    REG_SZ    7.11.100-1130') : cb(new Error('x'), ''));
  const seen = [];
  const v = await link.readInstalledVersion({ execFile: onlyOld, exe: 'X:/fake/WeClaw Desktop.exe', readFile: async exe => { seen.push(exe); return '7.11.122'; } });
  assert.equal(v, '7.11.122');
  assert.deepEqual(seen, ['X:/fake/WeClaw Desktop.exe']);
});

test('#180 主程序版本按文件大小+修改时间缓存，文件变了才重读', async () => {
  link.resetFileVersionCache();
  let calls = 0, mtimeMs = 1;
  const opts = { platform: 'win32', stat: () => ({ size: 10, mtimeMs }), query: async () => { calls += 1; return calls === 1 ? '7.11.100.0|' : '7.11.122.0|'; } };
  assert.equal(await link.readFileVersion('X:/fake/a.exe', opts), '7.11.100');
  assert.equal(await link.readFileVersion('X:/fake/a.exe', opts), '7.11.100');
  assert.equal(calls, 1);
  mtimeMs = 2;
  assert.equal(await link.readFileVersion('X:/fake/a.exe', opts), '7.11.122');
  assert.equal(calls, 2);
  assert.equal(await link.readFileVersion('X:/fake/a.exe', { ...opts, platform: 'linux' }), '');
  assert.equal(await link.readFileVersion('X:/fake/missing.exe', { ...opts, stat: () => { throw new Error('ENOENT'); } }), '');
  link.resetFileVersionCache();
});

test('#180 页面：已自升到 7.11.122、缓存里还留着同版安装包时，第 1 步不再提示升级', async t => {
  const { service } = setupV2(t, { installed: '7.11.122' });
  service.findInstaller = () => ({ version: '7.11.122-1204', file: 'C:/A/WeclawDesktop_Setup_7.11.122-1204.exe' });
  const s = await service.status();
  assert.equal(s.version.installed, '7.11.122');
  assert.equal(s.version.upgradeAvailable, false);
  assert.equal(steps(s)[0].state, 'done');
  assert.match(steps(s)[0].detail, /7\.11\.122/);
});

test('#180 状态把已找到的主程序路径交给版本读取', async t => {
  const { service } = setupV2(t);
  let got;
  service.readVersion = async exe => { got = exe; return '7.11.122'; };
  await service.status();
  assert.ok(got, '读版本时带上主程序路径');
});

// ---- #180 审查返工：按 12-06 真机取证的写法（ProductVersion 7.11.100.1，FileVersion 7.11.100-1130.1） ----
test('#180 真机写法：已装 7.11.100.1 / 7.11.100-1130.1 对安装包 7.11.100-1130 同版不提示，对 7.11.122-1204 提示', () => {
  for (const installed of ['7.11.100.1', '7.11.100-1130.1', '7.11.100-1130']) {
    assert.equal(link.isNewerVersion('7.11.100-1130', installed), false, installed + ' 与同版安装包');
    assert.equal(link.isNewerVersion('7.11.122-1204', installed), true, installed + ' 与新版安装包');
  }
  assert.equal(link.isNewerVersion('7.11.122-1204', '7.11.122.1'), false);
  assert.equal(link.isNewerVersion('7.11.122-1205', '7.11.122-1204.1'), true, '同三段时有构建号就比构建号');
  assert.equal(link.isNewerVersion('7.11.100', '7.11.99'), true);
  assert.equal(link.isNewerVersion('7.11.99', '7.11.100'), false);
});

test('#180 真机写法：文件版本优先取 FileVersion 的构建号，只有 ProductVersion 时取前三段', () => {
  assert.equal(link.normalizeFileVersion('7.11.100-1130.1|7.11.100.1'), '7.11.100-1130');
  assert.equal(link.normalizeFileVersion('|7.11.100.1'), '7.11.100');
  assert.equal(link.normalizeFileVersion('7.11.100.1|7.11.100-1130.1'), '7.11.100-1130');
  // 登记还是旧号、主程序已是新版：以主程序为准；同版时保留登记写法
  assert.deepEqual(link.pickInstalledVersion(['7.11.100-1130'], '7.11.122-1204'), { version: '7.11.122-1204', source: 'file' });
  assert.deepEqual(link.pickInstalledVersion(['7.11.100-1130'], '7.11.100-1130'), { version: '7.11.100-1130', source: 'registry' });
  assert.deepEqual(link.pickInstalledVersion(['7.11.100-1130'], '7.11.100'), { version: '7.11.100-1130', source: 'registry' });
});

test('#180 兜底：文件版本主版本号和登记对不上时不采用', () => {
  assert.deepEqual(link.pickInstalledVersion(['7.11.100-1130'], '30.4.2'), { version: '7.11.100-1130', source: 'registry' });
  assert.deepEqual(link.pickInstalledVersion([], '30.4.2'), { version: '30.4.2', source: 'file' }, '没有登记可比时照用');
});

test('#180 文件版本读失败（空结果）不长期记着：10 分钟后重读', async () => {
  link.resetFileVersionCache();
  let calls = 0, t = 1000;
  const opts = { platform: 'win32', now: () => t, stat: () => ({ size: 1, mtimeMs: 1 }), query: async () => { calls += 1; return calls === 1 ? '' : '7.11.122-1204.1|7.11.122.1'; } };
  assert.equal(await link.readFileVersion('X:/fake/w.exe', opts), '');
  assert.equal(await link.readFileVersion('X:/fake/w.exe', opts), '');
  assert.equal(calls, 1, '10 分钟内不反复起 PowerShell');
  t += 10 * 60 * 1000 + 1;
  assert.equal(await link.readFileVersion('X:/fake/w.exe', opts), '7.11.122-1204');
  assert.equal(calls, 2);
  link.resetFileVersionCache();
});

test('#180 登记读取：60 秒内复用，同时来的查询合并成一次', async () => {
  link.resetFileVersionCache();
  let calls = 0, t = 0;
  const query = async () => { calls += 1; await new Promise(r => setImmediate(r)); return ['7.11.100-1130']; };
  const [a, b] = await Promise.all([link.readRegistryVersions({ query, now: () => t }), link.readRegistryVersions({ query, now: () => t })]);
  assert.deepEqual(a, ['7.11.100-1130']); assert.deepEqual(b, a);
  assert.equal(calls, 1);
  t += 30000; await link.readRegistryVersions({ query, now: () => t });
  assert.equal(calls, 1);
  t += 31000; await link.readRegistryVersions({ query, now: () => t });
  assert.equal(calls, 2);
  link.resetFileVersionCache();
});

test('#180 一键升级收尾清掉版本缓存：装完不再显示旧版本、也不锁住装机瞬间读到的空值', async t => {
  const { service } = setupV2(t);
  let resets = 0;
  service.resetVersionCache = () => { resets += 1; };
  await service.upgrade();
  await service.upgradeDone;
  assert.ok(resets >= 1, '升级完成后清缓存');
  // 真缓存：先记住空值，清掉后能马上重读到新版本
  link.resetFileVersionCache();
  let calls = 0;
  const opts = { platform: 'win32', now: () => 1, stat: () => ({ size: 1, mtimeMs: 1 }), query: async () => { calls += 1; return calls === 1 ? '' : '7.11.122-1204.1|7.11.122.1'; } };
  assert.equal(await link.readFileVersion('X:/fake/w.exe', opts), '');
  new WeclawLinkService({ dataDir: os.tmpdir(), proxy: {}, readEndpoint: () => ({}), listModels: () => [] }).resetVersionCache();
  assert.equal(await link.readFileVersion('X:/fake/w.exe', opts), '7.11.122-1204', '默认的清缓存就是清版本缓存');
  link.resetFileVersionCache();
});

test('#180 升级失败收尾也清版本缓存', async t => {
  const { service } = setupV2(t, { installerCode: 2 });
  let resets = 0;
  service.resetVersionCache = () => { resets += 1; };
  await service.upgrade();
  await service.upgradeDone;
  assert.equal(service.lastUpgrade.ok, false);
  assert.ok(resets >= 1);
});

test('包3#7：启动时不查员工助手安装（0 子进程、未接入时 0 定时器），打开员工助手页再查', async t => {
  const { registerWeclawLinkIpc } = require('../main/ipc/weclaw-link-handlers');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weclaw-lazy-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const activeTimers = new Set();
  const createdTimers = [];
  const fakeTimers = {
    setTimeout(fn, ms) { const x = { kind: 'timeout', fn, ms, unref() {} }; activeTimers.add(x); createdTimers.push(x); return x; },
    clearTimeout(x) { activeTimers.delete(x); },
    setInterval(fn, ms) { const x = { kind: 'interval', fn, ms, unref() {} }; activeTimers.add(x); createdTimers.push(x); return x; },
    clearInterval(x) { activeTimers.delete(x); },
  };
  let locateCalls = 0, readVerCalls = 0, fetchCalls = 0, foundPath = '';
  const weclaw = fakeWeclaw({ up: true });
  const proxy = fakeProxy();
  const svc = new WeclawLinkService({
    dataDir,
    proxy,
    readEndpoint: () => ({ port: proxy.port, key: 'a'.repeat(48) }),
    listModels: () => MODELS,
    fetchImpl: async (...args) => { fetchCalls += 1; return weclaw.fetchImpl(...args); },
    findInstall: () => foundPath,
    locateInstall: async () => { locateCalls += 1; foundPath = 'D:/Custom/WeClaw Desktop.exe'; return { file: foundPath, via: 'registry-or-process' }; },
    readVersion: async () => { readVerCalls += 1; return '7.11.122'; },
    findInstaller: () => null,
    log: { info() {} },
    timers: fakeTimers,
  });
  t.after(() => svc.stop());

  const ipcHandlers = {};
  registerWeclawLinkIpc({ handle: (ch, fn) => { ipcHandlers[ch] = fn; } }, () => svc);

  // 1) 启动 + 侧栏入口快速探测：0 次 locateInstall（0 子进程）、0 次版本读取、0 次 HTTP、0 定时器
  svc.start();
  assert.equal(activeTimers.size, 0, '未接入且无待移除时应 0 个定时器');
  assert.equal(createdTimers.length, 0);
  const quick = await ipcHandlers['weclaw:status']({}, { quick: true });
  assert.deepEqual(quick, { ok: true, available: true });
  assert.equal(locateCalls, 0, '启动与侧栏探测不应调 locateInstall（0 子进程）');
  assert.equal(readVerCalls, 0);
  assert.equal(fetchCalls, 0);

  // 2) 用户打开员工助手页（调完整 weclaw:status）→ 才按需查安装并识别到自选目录
  const full = await ipcHandlers['weclaw:status']({}, {});
  assert.equal(locateCalls, 1, '打开员工助手页时按需查一次安装');
  assert.equal(full.installed, true);
  assert.equal(full.version.installed, '7.11.122');

  // 3) 接入后挂上 60s 同步定时器；断开并移除后清零定时器
  await svc.connect();
  assert.equal(activeTimers.size, 1);
  await svc.disconnect();
  assert.equal(activeTimers.size, 0, '断开并已移除后应清零定时器');
});

test('包3#7 返工：自选目录定位后落盘 weclaw-install.json，重启清内存后无需再扫即可认出，卸载后不误判', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weclaw-custom-dir-'));
  const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weclaw-custom-app-'));
  t.after(() => {
    link.resetLocated({ clearDir: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(customRoot, { recursive: true, force: true });
  });
  const customExe = path.join(customRoot, 'UniAssistant', link.EXE_NAME);
  fs.mkdirSync(path.dirname(customExe), { recursive: true });
  fs.writeFileSync(customExe, 'fake-exe');

  link.resetLocated({ clearDir: true });
  let queryCalls = 0;
  // 默认目录为空（env={}），首次打开员工助手页走 locateInstall 查注册表定位到自选目录并落盘
  const found = await link.locateInstall({
    dataDir,
    env: {},
    platform: 'win32',
    query: async () => { queryCalls += 1; return `dir|${path.dirname(customExe)}`; },
  });
  assert.equal(found.file, customExe);
  assert.equal(queryCalls, 1);
  assert.equal(fs.existsSync(link.installCachePath(dataDir)), true, '应落盘 weclaw-install.json');

  // 模拟 Hub 重启：彻底清空内存 located，启动时不调用 locateInstall（0 子进程）
  link.resetLocated({ clearDir: true });
  assert.equal(link.findInstall({ env: {}, dataDir }), customExe, '未打开员工助手页前直接读落盘位置即可认出自选目录');

  // 通过 setInstallCacheDir 设置默认数据目录后，无参 findInstall 也能认出自选目录
  link.setInstallCacheDir(dataDir);
  assert.equal(link.findInstall({ env: {} }), customExe);

  // 重启后再次 locateInstall 命中落盘缓存，不再起 PowerShell
  const again = await link.locateInstall({
    dataDir,
    env: {},
    platform: 'win32',
    query: async () => { queryCalls += 1; return ''; },
  });
  assert.equal(again.file, customExe);
  assert.equal(queryCalls, 1, '命中有效落盘缓存时不再起 PowerShell');

  // 若用户卸载员工助手（主程序文件已被删），不得误判为已安装
  fs.rmSync(customExe, { force: true });
  link.resetLocated({ clearDir: false });
  assert.equal(link.findInstall({ env: {}, dataDir }), '', '主程序已删除时应返回空串');
});
