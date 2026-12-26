'use strict';
// 组件中心一键更新真机走查（2026-12-25）：隔离 Hub + 真实鼠标点击 + 1440×900 截图。
// 场景：Hub 装过 DSH v1，全局 npm 里还有一份更旧的挡在前面 → 打开组件中心不连内源 → 点「检查」出现「更新到 v2」→
// 点更新看进度 → 立即用上 v2 → 详情里一键切回 v1 → 再切回 v2（不重新下载）。
// DSH 是按真实包结构造的小脚本（--version、--dump-config 两个入口真的由 Node 跑），组件目录和安装包来自本机假内源，签名用本次生成的测试钥匙。
// 用法：node tests/e2e-cli-component-update-cdp.js [--out <目录>] [--before]   --before：在改动前的代码上只截对照图
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const catalogLib = require('../core/cli-tools/catalog');
const tar = require('../core/cli-tools/tar');

const before = process.argv.includes('--before');
const at = process.argv.indexOf('--out');
const out = path.resolve(at > 0 ? process.argv[at + 1] : process.env.HUB_E2E_ARTIFACT_DIR || path.join(__dirname, '..', '.shots'));
const report = { ok: false, before, checks: [], screenshots: [], timings: {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const V0 = ['0.1.0', '0.15.0'], V1 = ['0.2.1-rc.2', '0.16.1'], V2 = ['0.3.0-rc.4', '0.21.3'];
const full = v => `${v[0]}+tui.${v[1]}`;
const BIN = `const fs=require('fs'),path=require('path');const v=JSON.parse(fs.readFileSync(path.join(__dirname,'..','package.json'),'utf8')).version;
if(process.argv.includes('--version'))console.log(v);else if(process.argv.includes('--dump-config'))console.log('# == @deepseek-ai/dsh-base\\n# == @deepseek-harness-tui/dsh-tui');`;
const dshFiles = v => [
  { name: 'node_modules/@deepseek-ai/dsh/package.json', data: JSON.stringify({ name: '@deepseek-ai/dsh', version: v[0], bin: { dsh: 'lib/bin.js' }, engines: { node: '>=22' } }) },
  { name: 'node_modules/@deepseek-ai/dsh/lib/bin.js', data: BIN },
  { name: 'node_modules/@deepseek-harness-tui/dsh-tui/package.json', data: JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: v[1] }) }];
const write = (root, files) => { for (const f of files) { const p = path.join(root, f.name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, f.data); } };

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-up-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), tools = path.join(root, 'tools'), fx = path.join(root, 'fixture');
  const appData = path.join(home, 'AppData/Roaming'), localData = path.join(home, 'AppData/Local');
  for (const d of [home, data, tools, fx, appData, localData]) fs.mkdirSync(d, { recursive: true });

  // 假内源：签名目录、版本索引、安装包（慢速发送，看得到进度）。
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(fx, 'public.hex'), publicKey.export({ type: 'spki', format: 'der' }).toString('hex'));
  const pack = async v => {
    const file = path.join(fx, `dsh-${v[0]}.tgz`);
    await tar.packTgz([...dshFiles(v), { name: 'node_modules/filler.bin', data: crypto.randomBytes(12 * 1024 * 1024) }], file);
    const buf = fs.readFileSync(file), name = `dsh-runtime-${v[0]}-tui-${v[1]}-win32-x64.tgz`;
    return { buf, name, entry: { id: 'dsh', name: 'DSH 运行环境', version: full(v), kind: 'tgz', license: 'MIT', files: [{ name, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), url: `dsh/${full(v)}/${name}` }],
      install: { requires: ['node'], minNode: 22, minNodeVersion: '22.0.0', versionArgs: ['--version'], check: ['node_modules/@deepseek-ai/dsh/lib/bin.js', 'node_modules/@deepseek-harness-tui/dsh-tui/package.json'] } } };
  };
  const p1 = await pack(V1), p2 = await pack(V2);
  const sign = (when, p) => JSON.stringify(catalogLib.sign({ schema: 1, publishedAt: when, components: [p.entry] }, privateKey));
  fs.writeFileSync(path.join(fx, 'snapshot.json'), sign('2026-12-01T00:00:00Z', p1));
  const index = JSON.stringify({ schema: 1, projectId: 7938, releases: [[1, p1], [2, p2]].map(([id, p]) => ({ id, version: `cli-dsh-${p.entry.version}`, time: '2026-12-20 00:00:00', binaryPackages: [{ id, originalFileName: p.name, url: new URL(`files/${id}/${encodeURIComponent(p.name)}`, require('../core/app-update/openx-config').fileSite).href }] })) });
  const srv = http.createServer(async (q, r) => {
    const url = decodeURIComponent(q.url.split('?')[0]);
    const body = url === '/cli-components.json' ? Buffer.from(sign('2026-12-24T00:00:00Z', p2)) : url === '/hub-index.json' ? Buffer.from(index) : url.endsWith('/' + p2.name) ? p2.buf : url.endsWith('/' + p1.name) ? p1.buf : null;
    if (!body) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': url.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'content-length': body.length });
    if (q.method === 'HEAD') return r.end();
    for (let i = 0; i < body.length && !r.destroyed; i += 512 * 1024) { r.write(body.subarray(i, i + 512 * 1024)); if (body.length > 1e6) await sleep(150); }
    r.end();
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;

  // 这台「同事电脑」：Hub 装过 v1，全局 npm 里有一份更旧的。
  const rel = `dsh/${full(V1)}`;
  write(path.join(tools, rel), dshFiles(V1));
  fs.writeFileSync(path.join(tools, 'installed.json'), JSON.stringify({ schema: 1, tools: { dsh: { version: full(V1), dir: rel, installedAt: '2026-12-01T00:00:00Z', sha256: p1.entry.files[0].sha256 } } }));
  write(path.join(appData, 'npm'), dshFiles(V0));

  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localData, CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    AI_HUB_CLI_TOOLS_DIR: tools, AI_HUB_OPENX_CLI_CATALOG_URL: `${base}/cli-components.json`, AI_HUB_OPENX_PAGES_URL: `${base}/hub-index.json`, AI_HUB_UPDATE_SOURCES: '',
    E2E_CLI_UPDATE_DIR: fx, E2E_CLI_UPDATE_BASE: base, NODE_OPTIONS: `--require "${path.join(__dirname, 'helpers', 'cli-update-e2e-hook.js').replace(/\\/g, '/')}"`,
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'), ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' };
  const netLog = () => { try { return fs.readFileSync(path.join(fx, 'net.log'), 'utf8').split('\n').filter(l => l.startsWith('openx ')); } catch { return []; } };
  const tgzHits = () => netLog().filter(l => l.endsWith('.tgz')).length;

  let hub, cdp;
  const check = (name, value) => { assert.ok(value, name); report.checks.push(name); console.log('✓', name); };
  const until = async (expr, label, timeout = 30000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(60); } throw new Error('等待超时：' + label); };
  const D = '#env-check-dialog', ROW = `${D} [data-ec-id=dsh]`;
  const rowText = () => cdp.eval(`document.querySelector(${JSON.stringify(ROW)})?.textContent || ''`);
  const has = s => `!!document.querySelector(${JSON.stringify(s)})`;
  async function click(sel) {
    const p = await cdp.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw Error('找不到 ' + ${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
  }
  async function shot(name) {
    await sleep(250);
    const img = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 62 });
    const file = path.join(out, `20261225-cli-upgrade-${name}.jpg`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64')); report.screenshots.push(path.basename(file));
  }
  const idle = () => until(`!document.querySelector('${D} [data-ec=rerun]').disabled && !/切换中|取消/.test(document.querySelector('${D} [data-ec=list]').textContent)`, '体检空闲', 90000);
  const version = v => until(`document.querySelector(${JSON.stringify(ROW + ' .hx-meta')})?.textContent.includes('v${v[0]}')`, `DSH 行变成 v${v[0]}`, 60000);
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'cli-update', extraEnv: env });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await until('!!window.__componentCenter', '界面就绪', 60000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval('void window.__componentCenter.open()');
    await until(has(`${ROW}[data-hx-verdict=ok]`), 'DSH 行', 90000); await idle();
    check('前提：默认选中的是 npm 里更旧的 v0.1.0', (await rowText()).includes('v0.1.0'));
    if (before) { await shot('before-组件中心'); await click(`${ROW} [data-ec-toggle=dsh]`); await sleep(400); await shot('before-详情'); report.ok = true; return; }
    check('打开组件中心没有连内源', netLog().length === 0);
    check('旧版能用：行仍是绿灯「能用」，不报警', await cdp.eval(`document.querySelector(${JSON.stringify(ROW)}).classList.contains('ec-ok')`));

    await click(`${ROW} [data-dl-act=retest]`);
    await until(has(`${ROW} [data-ec-update=dsh]`), '点「检查」后出现更新按钮');
    const btn = await cdp.eval(`(() => { const b = document.querySelector(${JSON.stringify(ROW + ' [data-ec-update=dsh]')}); return { text: b.textContent, title: b.title }; })()`);
    check(`按钮写「${btn.text}」，悬停写全称和大小`, btn.text === '更新到 v0.3.0-rc.4' && btn.title.includes(full(V2)) && /MB$/.test(btn.title));
    await shot('after-1-可更新');

    let t0 = Date.now(); await click(`${ROW} [data-ec-update=dsh]`);
    await until(has(`${ROW} [data-ec-cancel=dsh]`), '点击后立刻变化', 2000); report.timings.clickFeedbackMs = Date.now() - t0;
    check(`点击到界面变化 ${report.timings.clickFeedbackMs} 毫秒（要求 1 秒内）`, report.timings.clickFeedbackMs < 1000);
    await until(`/%/.test(document.querySelector('${D} [data-ec-prog=dsh]')?.textContent || '')`, '进度百分比'); await sleep(800);
    await shot('after-2-更新中');
    await version(V2); await idle(); report.timings.updateMs = Date.now() - t0;
    check('更新完成：盖过 npm 里的旧版，立即用 v0.3.0-rc.4，更新按钮消失', !(await cdp.eval(has(`${ROW} [data-ec-update=dsh]`))));
    check('提示说清新建会话生效、可以切回', /更新好了/.test(await cdp.eval(`document.querySelector('${D} [data-ec=msg]').textContent`)));
    check('上一版目录完整保留', fs.existsSync(path.join(tools, rel, 'node_modules/@deepseek-ai/dsh/lib/bin.js')));
    await shot('after-3-更新完成');

    if (!(await cdp.eval(has(`${ROW} [data-hx-panel=dsh]`)))) await click(`${ROW} [data-ec-toggle=dsh]`);
    const use = v => `[...document.querySelectorAll('${D} [data-hx-act=use]')].find(b => b.closest('.hx-cand').textContent.includes('v${v[0]}'))`;
    await until(`!!(${use(V1)})`, '详情里有上一版');
    check('详情列出「Hub 保留的上一版」，按钮写「切回此版」', await cdp.eval(`(${use(V1)}).textContent === '切回此版' && (${use(V1)}).closest('.hx-cand').textContent.includes('Hub 保留的上一版')`));
    await shot('after-4-详情切回');
    const pathOf = v => cdp.eval(`(${use(v)}).dataset.hxPath`);
    const hits = tgzHits();
    t0 = Date.now(); await click(`${D} [data-hx-path="${(await pathOf(V1)).replace(/\\/g, '\\\\')}"]`);
    await version(V1); await idle(); report.timings.switchBackMs = Date.now() - t0;
    check('一键切回 v0.2.1-rc.2', true);
    await until(`!!(${use(V2)})`, '切回后仍列出新版'); await shot('after-5-已切回旧版');
    await click(`${D} [data-hx-path="${(await pathOf(V2)).replace(/\\/g, '\\\\')}"]`);
    await version(V2); await idle();
    check('再切回 v0.3.0-rc.4；来回切都没有重新下载', tgzHits() === hits);
    check('来回切之后没有留下写死的路径（以后更新跟着走）', await cdp.eval(`document.querySelector('${D} [data-hx-act=clear][data-hx-id=dsh]').disabled`));
    await shot('after-6-再切回新版');
    report.ok = true;
  } catch (error) {
    report.error = String(error.stack || error).slice(0, 1500);
    report.hubLog = String(error.logTail || hub?.log?.().slice(-30).join('\n') || '').slice(-3000);
    try { report.row = await rowText(); report.msg = await cdp.eval(`document.querySelector('${D} [data-ec=msg]')?.textContent`); await shot('error'); } catch { /* 界面没起来 */ }
    throw error;
  } finally {
    report.net = netLog();
    fs.writeFileSync(path.join(out, `20261225-cli-upgrade-e2e-${before ? 'before' : 'after'}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, timings: report.timings, error: report.error, hubLog: report.hubLog, shots: report.screenshots }));
    try { cdp?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    srv.closeAllConnections(); srv.close();
  }
}
main().then(() => process.exit(0), error => { console.error(error.message); process.exit(1); });
