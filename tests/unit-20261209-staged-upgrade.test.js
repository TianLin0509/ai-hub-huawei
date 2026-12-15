'use strict';
// 2026-12-09：已下载好 282、还没重启时内源又发了 285——直接换成 285，重启一次到最新；
// 换的过程中断、校验失败、用户正点「立即重启」时，原来的 282 原样保留；同一目标版本只下一次；下载计数不重复。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const manifestLib = require('../core/app-update/manifest.js');
manifestLib.currentRuntime = () => ({ electron: '41.2.0', native: {} });
const { createAppUpdateController } = require('../main/app-update-controller.js');
const { packPayload } = require('../core/app-update/payload.js');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const SRC = { id: 'a', name: '源A', manifest: 'https://example.invalid/latest.json', files: 'https://example.invalid/v{version}/' };
const respJson = obj => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(obj) });
const respFile = buf => ({ ok: true, status: 200, headers: { get: k => (k === 'content-length' ? String(buf.length) : 'application/octet-stream') },
  body: { getReader() { let sent = false; return { read: async () => (sent ? { done: true } : (sent = true, { done: false, value: buf })), cancel: async () => {} }; } } });
const settle = async (pred, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise(r => setTimeout(r, 20)); } return false; };

// 一版「完整更新包」：和本机安装目录同结构，app.asar 内容按版本不同。
function makePayload(res, version) {
  const src = tmp('stup-src-');
  fs.writeFileSync(path.join(src, 'app.asar'), Buffer.concat([Buffer.from('asar-' + version + '-'), crypto.randomBytes(4096)]));
  fs.mkdirSync(path.join(src, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(src, 'app.asar.unpacked', 'icon.ico'), 'icon');
  const gzPath = path.join(tmp('stup-gz-'), 'pkg.gz'); packPayload(src, gzPath);
  return fs.readFileSync(gzPath);
}

// 2026-12-15（公司要求）：后台不再检查、不再静默下载/换包，正式运行 quietDelivery 恒 false；这里默认按正式运行。
// 已下好待重启时换成更新的版本，只在用户再点「检查更新」时发生（upgradeByUser）。
function setup({ current = '5.6.280', quietDelivery = false, recorder = null } = {}) {
  const res = tmp('stup-res-');
  fs.writeFileSync(path.join(res, 'app.asar'), crypto.randomBytes(2048));
  fs.mkdirSync(path.join(res, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(res, 'app.asar.unpacked', 'icon.ico'), 'icon');
  const files = {};
  const mk = (version, extra = {}) => {
    const gz = makePayload(res, version);
    const file = `H-${version}-update.gz`;
    files[file] = gz;
    return { schema: 1, version, notes: ['n'], runtime: { electron: '41.2.0', native: {} },
      incremental: { file, bytes: gz.length, sha256: sha(gz) },
      installer: { file: `H-Setup-${version}.exe`, bytes: 4096, sha256: sha(Buffer.alloc(4096)) }, ...extra };
  };
  const ctx = { manifest: mk('5.6.282'), requests: [], fileHook: null, files, mk };
  const fetchImpl = async (url, opts = {}) => {
    url = String(url); ctx.requests.push(url);
    if (url.endsWith('latest.json')) { if (ctx.manifestGate) await ctx.manifestGate; if (ctx.manifestDown) throw new TypeError('fetch failed'); return respJson(ctx.manifest); }
    const name = url.split('/').pop();
    if (ctx.fileHook) { const r = await ctx.fileHook(name, opts); if (r) return r; }
    if (files[name]) return respFile(files[name]);
    return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
  };
  const dataDir = tmp('stup-data-'); const spawned = [];
  const spawnImpl = (cmd, args) => { spawned.push({ cmd, args }); return { unref() {}, on() {} }; };
  const quits = [];
  const c = createAppUpdateController({ quietDelivery, app: { quit() { quits.push(1); } }, config: { sources: [SRC], releasePage: '' }, dataDir, currentVersion: current, fetchImpl,
    isPackaged: true, resourcesPath: res, env: { AI_HUB_UPDATE_RESOURCES: res, AI_HUB_UPDATE_PROGRESS_UI: '0' }, logger: { warn() {}, info() {} },
    prepareLaunch: () => null, spawnImpl, helperStartWaitMs: 200, ...(recorder ? { openxRecorder: recorder } : {}) });
  ctx.c = c; ctx.dataDir = dataDir; ctx.spawned = spawned; ctx.res = res; ctx.quits = quits;
  ctx.planFile = path.join(dataDir, 'app-update', 'plan.json');
  ctx.planVersion = () => JSON.parse(fs.readFileSync(ctx.planFile, 'utf8')).version;
  ctx.gzRequests = v => ctx.requests.filter(u => u.endsWith('.gz') && (!v || u.includes(v))).length;
  return ctx;
}

// 280 运行，用户点「检查更新」下好 282（未重启）。
async function staged282(opts) {
  const ctx = setup(opts);
  await ctx.c.checkByUser();
  await settle(() => ctx.c.getState().phase === 'ready');
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  assert.equal(ctx.planVersion(), '5.6.282');
  ctx.dir282 = JSON.parse(fs.readFileSync(ctx.planFile, 'utf8')).newDir;
  return ctx;
}

// 用户再点一次「检查更新」：查清单，有更新的版本就在后台把暂存换掉；这里等换包结束（换成或没换成）。
async function upgradeByUser(ctx) {
  await ctx.c.check({ silent: false });
  await settle(() => !ctx.c.getState().stagedUpgrade);
  await new Promise(r => setTimeout(r, 20));
}

test('暂存 282 → 内源发布 285：用户再点检查更新就换成 285，计划文件指向 285，旧的 282 解包目录清掉；后台检查不换', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  await ctx.c.check({ silent: true });
  assert.equal(ctx.c.getState().latest.version, '5.6.282', '后台检查不换包');
  assert.equal(ctx.gzRequests('5.6.285'), 0);
  await upgradeByUser(ctx);
  const s = ctx.c.getState();
  assert.equal(s.phase, 'ready');
  assert.equal(s.latest.version, '5.6.285');
  assert.deepEqual(s.stagedReplaced, { from: '5.6.282', to: '5.6.285' });
  assert.ok(!s.stagedUpgrade);
  assert.equal(ctx.planVersion(), '5.6.285');
  const plan = JSON.parse(fs.readFileSync(ctx.planFile, 'utf8'));
  assert.equal(plan.from, '5.6.280', '替换基线是当前运行的 280，不是暂存的 282');
  assert.ok(fs.existsSync(path.join(plan.newDir, 'app.asar')));
  assert.ok(fs.readFileSync(path.join(plan.newDir, 'app.asar'), 'latin1').startsWith('asar-5.6.285'));
  assert.ok(!fs.existsSync(ctx.dir282), '282 的解包目录已清掉');
  assert.equal(ctx.c.applyOnQuit(), false, '12-15：关 Hub 时不自动换上，点「立即重启」换的就是 285');
});

test('用户自己点下载的 282（非静默）也会换成 285；重启一次直达 285', async () => {
  const ctx = setup();
  await ctx.c.check({ silent: false });
  await ctx.c.download();
  assert.equal(ctx.c.getState().phase, 'ready');
  assert.ok(!ctx.c.getState().quiet);
  ctx.manifest = ctx.mk('5.6.285');
  await upgradeByUser(ctx);
  assert.equal(ctx.c.getState().latest.version, '5.6.285');
  ctx.c.apply();
  assert.equal(ctx.spawned.length, 1, '启动了一次替换脚本');
  assert.equal(ctx.planVersion(), '5.6.285');
});

test('用户手动点「检查更新」：只等查清单，下载在后台进行，完成后界面变成 285', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  let release; const gate = new Promise(r => { release = r; });
  ctx.fileHook = async name => { if (name.includes('5.6.285')) await gate; return null; };
  await ctx.c.check({ silent: false });
  assert.equal(ctx.c.getState().phase, 'ready');
  assert.equal(ctx.c.getState().stagedUpgrade.version, '5.6.285', '界面能看到正在后台下 285');
  release();
  assert.ok(await settle(() => ctx.c.getState().latest.version === '5.6.285'));
  assert.equal(ctx.planVersion(), '5.6.285');
});

test('285 下载失败：保留 282 不受损，后台检查不重下', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  ctx.fileHook = async name => (name.includes('5.6.285') ? { ok: false, status: 500, headers: { get: () => '' }, text: async () => '' } : null);
  await upgradeByUser(ctx);
  const s = ctx.c.getState();
  assert.equal(s.phase, 'ready');
  assert.equal(s.latest.version, '5.6.282');
  assert.ok(!s.stagedUpgrade);
  assert.equal(ctx.planVersion(), '5.6.282');
  assert.ok(fs.existsSync(path.join(ctx.dir282, 'app.asar')), '282 解包文件还在');
  const n = ctx.gzRequests('5.6.285');
  await ctx.c.check({ silent: true });
  assert.equal(ctx.gzRequests('5.6.285'), n, '不每次检查都重下');
  assert.equal(ctx.c.getState().phase, 'ready', '照常可以重启换上 282');
});

test('285 校验失败（sha256 对不上）：保留 282', async () => {
  const ctx = await staged282();
  const m = ctx.mk('5.6.285');
  m.incremental = { ...m.incremental, sha256: '0'.repeat(64) };
  ctx.manifest = m;
  await upgradeByUser(ctx);
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  assert.equal(ctx.planVersion(), '5.6.282');
  assert.ok(fs.existsSync(path.join(ctx.dir282, 'app.asar')));
});

test('285 下载校验通过但解包失败（包内容损坏）：保留 282，282 的解包目录不被清', async () => {
  const ctx = await staged282();
  const bad = require('node:zlib').gzipSync(Buffer.concat([Buffer.from('not-a-payload'), crypto.randomBytes(4096)]), { level: 0 });
  const m = ctx.mk('5.6.285');
  ctx.files[m.incremental.file] = bad;
  m.incremental = { ...m.incremental, bytes: bad.length, sha256: sha(bad) };
  ctx.manifest = m;
  await upgradeByUser(ctx);
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  assert.equal(ctx.planVersion(), '5.6.282');
  assert.ok(fs.existsSync(path.join(ctx.dir282, 'app.asar')), '282 解包文件还在');
  assert.equal(ctx.c.getState().phase, 'ready');
});

test('重启竞态：285 还在下载时用户点「立即重启」——按 282 重启，285 下好也不替换', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  let release; const gate = new Promise(r => { release = r; });
  ctx.fileHook = async name => { if (name.includes('5.6.285')) await gate; return null; };
  const bg = ctx.c.check({ silent: false });
  assert.ok(await settle(() => !!ctx.c.getState().stagedUpgrade));
  ctx.c.apply();
  assert.equal(ctx.c.getState().phase, 'applying');
  assert.ok(!ctx.c.getState().stagedUpgrade);
  release();
  await bg;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.planVersion(), '5.6.282', '替换脚本读的计划仍是 282');
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  assert.ok(fs.existsSync(path.join(ctx.dir282, 'app.asar')));
});

test('换好 285 后再检查：同一目标版本不再下载', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  await upgradeByUser(ctx);
  assert.equal(ctx.c.getState().latest.version, '5.6.285');
  const n = ctx.gzRequests();
  await ctx.c.check({ silent: true });
  await ctx.c.check({ silent: false });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.gzRequests(), n);
  assert.equal(ctx.c.getState().latest.version, '5.6.285');
});

test('差量包基线是 284（不是当前运行的 280）：改下完整更新包，一次到 285', async () => {
  const ctx = await staged282();
  const m = ctx.mk('5.6.285');
  m.incrementalDelta = { schema: 3, baseVersion: '5.6.284', file: 'H-5.6.285-update-delta.gz', bytes: 2048, sha256: '1'.repeat(64),
    requires: [{ path: 'app.asar', sha256: '3'.repeat(64) }, { path: 'app.asar.unpacked/core/app-update/asar-delta-capability.json', sha256: '4'.repeat(64) }],
    resultAsar: { sha256: '2'.repeat(64), bytes: 4096 } };
  ctx.manifest = m;
  await upgradeByUser(ctx);
  assert.equal(ctx.c.getState().latest.version, '5.6.285');
  assert.equal(ctx.c.getState().plan.variant, 'complete');
  assert.ok(!ctx.requests.some(u => u.includes('update-delta')), '没去下对不上基线的差量包');
});

test('下载计数：替换下载计一次 285，不重复计', async () => {
  const calls = [];
  const recorder = { isEnabled: () => true, isActive: () => true, statusFor: () => null, enqueuePending: t => calls.push(['pending', t.version]),
    record: async t => { calls.push(['record', t.version]); return { version: t.version.replace(/^v/, ''), status: 'recorded' }; },
    resumePending: async () => {}, setEnabled: () => true, diagnostics: () => ({}), dispose() {} };
  const ctx = await staged282({ recorder });
  ctx.manifest = ctx.mk('5.6.285');
  await upgradeByUser(ctx);
  await ctx.c.check({ silent: true });
  await ctx.c.check({ silent: false });
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(calls.filter(c => c[0] === 'record').map(c => c[1]), ['5.6.282', '5.6.285']);
});

test('用户关了自动更新：后台检查不替换；手动检查照常换', async () => {
  const ctx = await staged282();
  ctx.c.setQuietEnabled(false);
  ctx.manifest = ctx.mk('5.6.285');
  await ctx.c.check({ silent: true });
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  assert.equal(ctx.gzRequests('5.6.285'), 0);
  await ctx.c.check({ silent: false });
  assert.ok(await settle(() => ctx.c.getState().latest.version === '5.6.285'));
});

test('固定在某版本时不替换', async () => {
  const ctx = await staged282();
  ctx.c.pinCurrent();
  ctx.manifest = ctx.mk('5.6.285');
  await ctx.c.check({ silent: true });
  assert.equal(ctx.gzRequests('5.6.285'), 0);
});

// ---- 2026-12-12 异构审查（P1-1 ~ P1-4、P1-2）的复现用例 ----
// 可中断的闸门：285 的下载停在这里，直到放行或被中止（中止时像真 fetch 一样抛 AbortError）。
function gate285(ctx) {
  let release; const gate = new Promise(r => { release = r; });
  ctx.fileHook = async (name, opts) => {
    if (!name.includes('5.6.285')) return null;
    const sig = opts && opts.signal;
    await Promise.race([gate, new Promise((_, rej) => { if (!sig) return; const f = () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); if (sig.aborted) f(); else sig.addEventListener('abort', f, { once: true }); })]);
    return null;
  };
  return () => release();
}

test('审查 P1-1：后台换 285 途中固定当前版本——下载被中止，界面不残留「正在后台下载」', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  const release = gate285(ctx);
  const bg = ctx.c.check({ silent: false });
  assert.ok(await settle(() => !!ctx.c.getState().stagedUpgrade));
  ctx.c.pinCurrent();
  assert.ok(!ctx.c.getState().stagedUpgrade, '固定后立刻不显示正在下载');
  release(); await bg;
  await new Promise(r => setTimeout(r, 100));
  assert.ok(!ctx.c.getState().stagedUpgrade, '下载结束后也没有残留');
});

test('审查 P1-1：后台换 285 途中点「回到最新版」——最终停在 285、无残留、285 解包完整', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  const release = gate285(ctx);
  const bg = ctx.c.check({ silent: false });
  assert.ok(await settle(() => !!ctx.c.getState().stagedUpgrade));
  const back = ctx.c.returnToLatest();
  await new Promise(r => setTimeout(r, 50));
  release();
  await bg; await back;
  assert.ok(await settle(() => ctx.c.getState().phase === 'ready' && ctx.c.getState().latest.version === '5.6.285'), String(ctx.c.getState().phase));
  await new Promise(r => setTimeout(r, 100));
  assert.ok(!ctx.c.getState().stagedUpgrade, '没有残留「正在后台下载」');
  assert.equal(ctx.planVersion(), '5.6.285');
  assert.ok(fs.existsSync(path.join(JSON.parse(fs.readFileSync(ctx.planFile, 'utf8')).newDir, 'app.asar')), '285 解包文件完整');
});

test('审查 P1-3：后台正在下 285 时用户手动点「检查更新」——马上返回，不等整段下载', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  const release = gate285(ctx);
  const bg = ctx.c.check({ silent: false });
  assert.ok(await settle(() => !!ctx.c.getState().stagedUpgrade));
  const quick = await Promise.race([ctx.c.check({ silent: false }).then(() => 'returned'), new Promise(r => setTimeout(() => r('blocked'), 1000))]);
  release(); await bg;
  assert.equal(quick, 'returned');
});

test('审查 P1-3（2026-12-15 #1738 改）：菜单只打开更新窗不自动查；已下好待重启时窗里仍有「检查更新」，用户点了才查', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app-update.js'), 'utf8');
  const handler = src.slice(src.indexOf("item.addEventListener('click'"), src.indexOf('menu.appendChild(item)'));
  assert.doesNotMatch(handler, /ipcRenderer\.invoke\('app-update:check'\)/);
  assert.match(src, /canRecheck \? '<button class="au-btn" data-au="retry" data-au-recheck>检查更新<\/button>'/);
  assert.match(src, /action === 'retry'\) \{ await ipcRenderer\.invoke\('app-update:check'\)/);
});

test('审查 P1-4：换 285 被取消后，用户手动检查仍会重新下载 285', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  const release = gate285(ctx);
  const bg = ctx.c.check({ silent: false });
  assert.ok(await settle(() => !!ctx.c.getState().stagedUpgrade));
  ctx.c.cancel();
  await bg;
  await settle(() => !ctx.c.getState().stagedUpgrade);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  ctx.fileHook = null; release();
  await ctx.c.check({ silent: false });
  assert.ok(await settle(() => ctx.c.getState().latest.version === '5.6.285'), '手动检查重新换成 285');
});

test('审查 P1-4：下 285 失败一次后，用户再点检查更新可以重试', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  ctx.fileHook = async name => (name.includes('5.6.285') ? { ok: false, status: 500, headers: { get: () => '' }, text: async () => '' } : null);
  await upgradeByUser(ctx);
  assert.equal(ctx.c.getState().latest.version, '5.6.282');
  ctx.fileHook = null;
  await ctx.c.check({ silent: false });
  assert.ok(await settle(() => ctx.c.getState().latest.version === '5.6.285'));
});

const applyLib = require('../core/app-update/apply.js');
test('审查 P1-2：备用解包目录与要保留的目录同名（同一毫秒）时，保留的目录不被删', () => {
  const root = tmp('stup-fresh-');
  const keep = path.join(root, 'new-1000');
  fs.mkdirSync(keep); fs.writeFileSync(path.join(keep, 'app.asar'), '282');
  const got = applyLib.freshStageDir(root, path.join(root, 'new-1000'), { keep, now: () => 1000 });
  assert.notEqual(path.resolve(got).toLowerCase(), path.resolve(keep).toLowerCase());
  assert.ok(fs.existsSync(path.join(keep, 'app.asar')), '282 解包文件还在');
  // 原目录删不掉、改用备用目录时也一样避开
  const locked = Object.assign(new Error('busy'), { code: 'EPERM' });
  const base = path.join(root, 'new');
  const got2 = applyLib.freshStageDir(root, base, { keep, now: () => 1000, rm: (d, o) => { if (path.resolve(d) === path.resolve(base)) throw locked; return fs.rmSync(d, o); } });
  assert.notEqual(path.resolve(got2).toLowerCase(), path.resolve(keep).toLowerCase());
  assert.ok(fs.existsSync(path.join(keep, 'app.asar')));
});

test('审查 P1-2：写替换脚本失败时，计划文件仍是原来那一版', async () => {
  const ctx = await staged282();
  const p = applyLib.stagingPaths(ctx.dataDir);
  fs.rmSync(p.helper, { force: true }); fs.mkdirSync(p.helper);   // 让写脚本这一步失败
  const gz = path.join(tmp('stup-gz2-'), 'p.gz'); fs.writeFileSync(gz, makePayload(ctx.res, '5.6.285'));
  assert.throws(() => applyLib.stageIncremental({ dataDir: ctx.dataDir, payloadFile: gz, resourcesDir: ctx.res, version: '5.6.285', from: '5.6.280', exe: 'x', keepDir: ctx.dir282 }));
  assert.equal(ctx.planVersion(), '5.6.282');
});

test('#579 手动检查（已下好 282、内源没有更新的）：先显示「正在确认」，结束显示「已是最新 282」', async () => {
  const ctx = await staged282();
  const run = ctx.c.check({ silent: false });
  assert.equal(ctx.c.getState().stagedCheck.status, 'checking', '点下去当场就显示「正在确认」');
  await run;
  const s = ctx.c.getState();
  assert.equal(s.phase, 'ready');
  assert.equal(s.stagedCheck.status, 'latest');
  assert.equal(s.stagedCheck.version, '5.6.282');
});

test('#579 手动检查网络失败：落到「没查成 + 原因」终态，已下好的 282 照常可重启', async () => {
  const ctx = await staged282();
  ctx.manifestDown = true;
  await ctx.c.check({ silent: false });
  const s = ctx.c.getState();
  assert.equal(s.phase, 'ready');
  assert.equal(s.stagedCheck.status, 'failed');
  assert.ok(s.stagedCheck.reason && s.stagedCheck.reason.length > 4, s.stagedCheck.reason);
  assert.equal(s.latest.version, '5.6.282');
  assert.equal(ctx.planVersion(), '5.6.282');
});

test('#579 手动检查触发的替换下载失败：显示失败原因；再点一次检查更新会真的重试', async () => {
  const ctx = await staged282();
  ctx.manifest = ctx.mk('5.6.285');
  let fail = true;
  ctx.fileHook = async name => (name.includes('5.6.285') && fail ? { ok: false, status: 500, headers: { get: () => '' }, text: async () => '' } : null);
  await ctx.c.check({ silent: false });
  assert.ok(await settle(() => (ctx.c.getState().stagedCheck || {}).status === 'failed'));
  assert.match(ctx.c.getState().stagedCheck.reason, /5\.6\.285/);
  assert.equal(ctx.planVersion(), '5.6.282');
  fail = false;
  await ctx.c.check({ silent: false });
  assert.ok(await settle(() => ctx.c.getState().latest.version === '5.6.285'));
  assert.equal(ctx.c.getState().stagedCheck, null);
  assert.equal(ctx.planVersion(), '5.6.285');
});

test('#579 后台静默检查不写「检查结果」这一行（界面不打扰）', async () => {
  const ctx = await staged282();
  await ctx.c.check({ silent: true });
  assert.ok(!ctx.c.getState().stagedCheck);
  ctx.manifestDown = true;
  await ctx.c.check({ silent: true });
  assert.ok(!ctx.c.getState().stagedCheck);
});

test('#579 复审 P2-1：开始换包、或固定版本时，清掉上一次「检查更新」的结果行', async () => {
  const ctx = await staged282();
  ctx.manifestDown = true;
  await ctx.c.check({ silent: false });
  assert.equal(ctx.c.getState().stagedCheck.status, 'failed');
  ctx.manifestDown = false;
  ctx.manifest = ctx.mk('5.6.285');
  let hold;
  ctx.fileHook = name => (name.includes('5.6.285') ? new Promise(r => { hold = r; }) : null);
  const run = ctx.c.check({ silent: false });
  assert.ok(await settle(() => !!ctx.c.getState().stagedUpgrade));
  assert.equal(ctx.c.getState().stagedCheck, null, '开始换包时，旧的「没查成」不再挂着');
  hold(null);
  await run;
  await settle(() => !ctx.c.getState().stagedUpgrade);
  ctx.manifestDown = true;
  await ctx.c.check({ silent: false });
  assert.equal(ctx.c.getState().stagedCheck.status, 'failed');
  ctx.c.pinCurrent();
  assert.equal(ctx.c.getState().stagedCheck, null, '固定版本时，结果行随之清掉');
});

test('#579 复审 P1-3：已下好待重启、又固定了版本 → 手动「检查更新」落到「已固定」终态，不查不换', async () => {
  const ctx = setup();
  await ctx.c.check({ silent: false });
  await ctx.c.download();
  assert.equal(ctx.c.getState().phase, 'ready');
  ctx.c.pinCurrent();
  assert.equal(ctx.c.getState().phase, 'ready');
  ctx.manifest = ctx.mk('5.6.285');
  const before = ctx.requests.length;
  await ctx.c.check({ silent: false });
  const s = ctx.c.getState();
  assert.equal(s.stagedCheck && s.stagedCheck.status, 'pinned', '有明确终态，不是没有反应');
  assert.equal(s.stagedCheck.version, '5.6.280');
  assert.equal(ctx.requests.length, before, '固定期间不连内源');
  assert.equal(ctx.planVersion(), '5.6.282');
  // 渲染层（源码断言，真实界面见 tests/e2e-20261212-579-recheck-cdp.js）：固定时画「已固定」这一行、不放「检查更新」按钮。
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app-update.js'), 'utf8');
  assert.match(src, /sc\.status === 'pinned'[^\n]*data-au-staged-check="pinned"[^\n]*回到最新版/);
  assert.match(src, /const canRecheck = !s\.pinned && !\(latest && latest\.rollback\)/);
});

test('#579 复审 P2-5：「已是最新」用中性说法、不用绿底「已确认」；需要完整包时写明「完整安装包」', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app-update.js'), 'utf8');
  assert.match(src, /au-msg info" data-au-staged-check="latest">刚向公司内源查过，当前没有发现比 v/);
  assert.doesNotMatch(src, /已确认 v\$\{curV\} 就是内源上的最新版/);
  assert.match(src, /data-au-staged-check="later">[^\n]*需要完整安装包/);
});

// —— #579 合 C20 复审（2026-12-12）：固定版本 / 回到最新版 与在途复查、换包打架 ——
async function manualReady282() {
  const ctx = setup();
  await ctx.c.check({ silent: false });
  await ctx.c.download();
  assert.equal(ctx.c.getState().phase, 'ready');
  assert.ok(!ctx.c.getState().quiet);
  return ctx;
}
function holdManifest(ctx) { let release; ctx.manifestGate = new Promise(r => { release = r; }); return () => { ctx.manifestGate = null; release(); }; }

test('合 C20 复审 P1-1：手动下载待重启、检查结果「没查成」后固定当前版本 → 结果行和「重试」一起清掉', async () => {
  const ctx = await manualReady282();
  ctx.manifestDown = true;
  await ctx.c.check({ silent: false });
  assert.equal(ctx.c.getState().stagedCheck.status, 'failed');
  ctx.c.pinCurrent();
  assert.equal(ctx.c.getState().phase, 'ready');
  assert.equal(ctx.c.getState().stagedCheck, null);
});

test('合 C20 复审 P1-1：手动复查在途时固定当前版本 → 复查回来也不换包、不下载', async () => {
  const ctx = await manualReady282();
  ctx.manifest = ctx.mk('5.6.285');
  const release = holdManifest(ctx);
  const run = ctx.c.check({ silent: false });
  assert.ok(await settle(() => (ctx.c.getState().stagedCheck || {}).status === 'checking'));
  ctx.c.pinCurrent();
  release(); await run;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.gzRequests('5.6.285'), 0, '固定后没有去下 285');
  assert.ok(!ctx.c.getState().stagedUpgrade, '没有「正在后台下载」');
  assert.equal(ctx.planVersion(), '5.6.282');
});

test('合 C20 复审 P1-1：差量包下载失败前已被固定 → 不再回落去下完整更新包', async () => {
  const ctx = await staged282();
  const cap = 'app.asar.unpacked/core/app-update/asar-delta-capability.json';
  fs.mkdirSync(path.join(ctx.res, path.dirname(cap)), { recursive: true });
  fs.writeFileSync(path.join(ctx.res, cap), '{"asarDelta":1}');
  const m = ctx.mk('5.6.285');
  m.incrementalDelta = { schema: 3, baseVersion: '5.6.280', file: 'H-5.6.285-update-delta.gz', bytes: 2048, sha256: '1'.repeat(64),
    requires: [{ path: 'app.asar', sha256: sha(fs.readFileSync(path.join(ctx.res, 'app.asar'))) }, { path: cap, sha256: sha(fs.readFileSync(path.join(ctx.res, cap))) }],
    resultAsar: { sha256: '2'.repeat(64), bytes: 4096 } };
  ctx.manifest = m;
  let release; const gate = new Promise(r => { release = r; });
  // 差量包：等放行后回 404（不理会取消，模拟服务器慢、取消没传到）。
  ctx.fileHook = async name => (name.includes('update-delta') ? (await gate, { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' }) : null);
  const bg = ctx.c.check({ silent: false });
  assert.ok(await settle(() => ctx.requests.some(u => u.includes('update-delta'))), '先去下差量包');
  ctx.c.pinCurrent();
  release(); await bg;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.requests.filter(u => u.endsWith('H-5.6.285-update.gz')).length, 0, '固定后没有回落去下完整更新包');
});

test('合 C20 复审 P1-2：待重启复查在途时点「回到最新版」→ 中止旧复查，真的重查并下好最新版', async () => {
  const ctx2 = await manualReady282();
  ctx2.manifest = ctx2.mk('5.6.285');
  const release = holdManifest(ctx2);
  const run = ctx2.c.check({ silent: false });
  assert.ok(await settle(() => (ctx2.c.getState().stagedCheck || {}).status === 'checking'));
  const back = ctx2.c.returnToLatest();
  setTimeout(release, 50);
  await back; await run.catch(() => {});
  assert.ok(await settle(() => ctx2.c.getState().phase === 'ready' && ctx2.c.getState().latest && ctx2.c.getState().latest.version === '5.6.285'),
    '回到最新版后应当下好 285，实际 ' + JSON.stringify({ phase: ctx2.c.getState().phase, latest: ctx2.c.getState().latest && ctx2.c.getState().latest.version }));
});

test('合 C20 复审 P2-3：复查在途时点「立即重启」又被取消 → 旧复查回来不再换包、不写结果行', async () => {
  const ctx = await manualReady282();
  ctx.manifest = ctx.mk('5.6.285');
  const release = holdManifest(ctx);
  const run = ctx.c.check({ silent: false });
  assert.ok(await settle(() => (ctx.c.getState().stagedCheck || {}).status === 'checking'));
  ctx.c.apply();
  ctx.c.applyCancelled('测试');
  assert.equal(ctx.c.getState().phase, 'ready');
  release(); await run;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.gzRequests('5.6.285'), 0, '没有去下 285');
  assert.ok(!ctx.c.getState().stagedCheck, '没有旧复查写回的结果行');
});
