'use strict';
// 启动中心「装了但用不了」真机走查（2026-12-25）：隔离 Hub + 真实点击 + 1440×900 截图。
// 本机要有 Node 24.0～24.21。DSH 按真实包结构造的小脚本，engines 用 0.3.0-rc.4 的原值（要 24.22.3）；Node 组件用真实安装包。
// 流程：缺文件（跑不起来）→ Node 太低 → 点「查看并修复」打开组件中心 → 点那一行的修复按钮，装上新 Node → 启动中心恢复正常；最后看真没装时仍是「未安装」。
// 另走：建群面板的「需要处理」分组、英文界面不夹中文、Kimi 损坏点「重新安装」真装好、pi 损坏打开体检里自己那一行。
// 用法：node tests/e2e-launch-f1-repair-state-cdp.js --node-tgz <Node 组件包> --node-version 24.24.0 --kimi-tgz <Kimi 组件包> --kimi-version 2.11.0 [--out <目录>]
const fs = require('node:fs'), os = require('node:os'), net = require('node:net'), http = require('node:http'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const catalogLib = require('../core/cli-tools/catalog'), tar = require('../core/cli-tools/tar');
const arg = (n, d = '') => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const out = path.resolve(arg('--out', path.join(__dirname, '..', '.shots'))), sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const VERSION = '0.3.0-rc.4+tui.0.21.4', BIN_REL = 'node_modules/@deepseek-ai/dsh/lib/bin.js';
const BIN = "const v='0.3.0-rc.4';if(process.argv.includes('--version'))console.log(v);else if(process.argv.includes('--dump-config'))console.log('# == @deepseek-ai/dsh-base\\n# == @deepseek-harness-tui/dsh-tui');";
const FILES = [
  { name: 'node_modules/@deepseek-ai/dsh/package.json', data: JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', bin: { dsh: 'lib/bin.js' }, engines: { node: '^24.22.3 || >=26.13.1' } }) },
  { name: BIN_REL, data: BIN },
  { name: 'node_modules/@deepseek-harness-tui/dsh-tui/package.json', data: JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.21.4' }) }];
const report = { ok: false, node: process.version, checks: [], shots: [] };
const check = (name, value) => { assert.ok(value, name); report.checks.push(name); console.log('✓', name); };

async function main() {
  const minor = /^v24\.(\d+)\./.exec(process.version); assert.ok(minor && Number(minor[1]) < 22, '要用 Node 24.0～24.21 跑，现在是 ' + process.version);
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-f1-repair-')), home = path.join(root, 'home'), tools = path.join(root, 'tools'), fx = path.join(root, 'fx');
  const appData = path.join(home, 'AppData/Roaming'), localData = path.join(home, 'AppData/Local'); for (const d of [appData, localData, tools, fx]) fs.mkdirSync(d, { recursive: true });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); fs.writeFileSync(path.join(fx, 'public.hex'), publicKey.export({ type: 'spki', format: 'der' }).toString('hex'));
  const entry = (id, version, buf, install) => ({ id, name: id === 'dsh' ? 'DSH 运行环境' : 'Node.js 运行环境', version, kind: 'tgz', license: 'MIT', files: [{ name: `${id}.tgz`, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), url: `${id}/${version}/${id}.tgz` }], install });
  await tar.packTgz(FILES, path.join(fx, 'dsh.tgz')); const dshBuf = fs.readFileSync(path.join(fx, 'dsh.tgz')), nodeBuf = fs.readFileSync(arg('--node-tgz')), kimiBuf = fs.readFileSync(arg('--kimi-tgz'));
  const comps = [entry('dsh', VERSION, dshBuf, { requires: ['node'], minNode: 24, minNodeVersion: '24.22.3', versionArgs: ['--version'], check: [BIN_REL, 'node_modules/@deepseek-harness-tui/dsh-tui/package.json'] }),
    entry('node', arg('--node-version'), nodeBuf, { bin: 'node.exe', pathDirs: ['.'], versionArgs: ['--version'] }),
    { ...entry('kimi', arg('--kimi-version'), kimiBuf, { bin: 'kimi.exe', versionArgs: ['--version'] }), name: 'Kimi Code' }];
  const catalog = JSON.stringify(catalogLib.sign({ schema: 1, publishedAt: '2026-12-25T00:00:00Z', components: comps }, privateKey)); fs.writeFileSync(path.join(fx, 'snapshot.json'), catalog);
  const srv = http.createServer((q, r) => { const u = decodeURIComponent(q.url), body = u.endsWith('components.json') ? catalog : u.endsWith('/dsh.tgz') ? dshBuf : u.endsWith('/node.tgz') ? nodeBuf : u.endsWith('/kimi.tgz') ? kimiBuf : null; if (!body) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-length': Buffer.byteLength(body) }); r.end(q.method === 'HEAD' ? undefined : body); });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok)); const base = `http://127.0.0.1:${srv.address().port}`;
  // 用户自己装坏的 Kimi（不是有效程序）和 pi（缺文件）。
  const kimiExe = path.join(home, '.kimi-code/bin/kimi.exe'), piDir = path.join(appData, 'npm/node_modules/@earendil-works/pi-coding-agent');
  for (const [f, text] of [[kimiExe, 'broken'], [path.join(piDir, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.11.0', bin: { pi: 'dist/bundle/cli.js' }, engines: { node: '>=22.19.0' } })], [path.join(piDir, 'dist/bundle/cli.js'), "require('pi-missing-module')"], [path.join(appData, 'npm/pi.cmd'), '@node "%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\r\n']]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
  const rel = `dsh/${VERSION}`, bin = path.join(tools, rel, BIN_REL);
  for (const f of FILES) { const p = path.join(tools, rel, f.name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, f.data); }
  fs.writeFileSync(path.join(tools, 'installed.json'), JSON.stringify({ schema: 1, tools: { dsh: { version: VERSION, dir: rel, installedAt: '2026-12-25T00:00:00Z', sha256: comps[0].files[0].sha256 } } }));
  const sys = path.join(process.env.SystemRoot || 'C:/Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localData, CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'ws'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_CLI_TOOLS_DIR: tools, AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]), AI_HUB_CLI_COMPONENTS_SOURCES: JSON.stringify([{ id: 'local', name: '本机测试源', manifest: `${base}/components.json` }]),
    E2E_CLI_UPDATE_DIR: fx, E2E_CLI_UPDATE_BASE: base, NODE_OPTIONS: `--require "${path.join(__dirname, 'helpers', 'cli-update-e2e-hook.js').replace(/\\/g, '/')}"`,
    NVM_HOME: '', NVM_SYMLINK: '', [pathKey]: [path.dirname(process.execPath), sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(';'), ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' };
  let hub, cdp;
  const until = async (expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const v = await cdp.eval(expr).catch(() => false); if (v) return v; } throw Error('等超时：' + label); };
  const shot = async name => { await sleep(300); const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }), f = `20261225-f1-repair-${name}.jpg`; fs.writeFileSync(path.join(out, f), Buffer.from(data, 'base64')); report.shots.push(f); };
  const click = async sel => { const p = await until(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`, sel); for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 }); };
  const view = () => cdp.eval(`(()=>{const b=document.querySelector('.new-session-option[data-kind=deepseek]'),s=document.getElementById('lc-f1-status');return {verdict:b.dataset.harness,text:s.innerText,tone:s.dataset.tone,missing:!!b.closest('.lc-f1-missing-list')||window.LaunchF1.kindState('deepseek')==='missing',row:b.querySelector('.lc-f1-row-end').innerHTML}})()`);
  const relocate = async (want, text) => { await cdp.eval(`require('electron').ipcRenderer.invoke('harness:locate-all',{fresh:true}).then(()=>true)`, { timeoutMs: 60000 }); await until(`document.querySelector('.new-session-option[data-kind=deepseek]')?.dataset.harness===${JSON.stringify(want)}`, '结论变成 ' + want, 40000); await until(`${text}.test(document.getElementById('lc-f1-status').innerText)`, '状态行跟上', 5000).catch(() => {}); return view(); }; // 隐藏窗口按帧重画会慢半拍；等不到就照现状判
  try {
    fs.writeFileSync(bin, "require('@deepseek-ai/dsh-base');");
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'f1-repair', extraEnv: env });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await until('!!window.LaunchF1 && !!window.WorkspaceController && !!window.__envCheck', '界面就绪', 60000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval(`void window.WorkspaceController.openNewSessionModal({kind:'deepseek-acp'})`); await until(`document.querySelector('.new-session-option[data-kind=deepseek]')?.dataset.harness`, '定位结论', 60000);

    // Node 太低时先报 Node，看不到「缺文件」：先用够新的 Node 组件跑出「跑不起来」。
    const nodeDir = path.join(tools, 'node', arg('--node-version')); await require('../core/cli-tools/tar').extractTgz(arg('--node-tgz'), nodeDir, { strip: '' });
    const reg = path.join(tools, 'installed.json'), saved = fs.readFileSync(reg, 'utf8'), withNode = JSON.parse(saved); withNode.tools.node = { version: arg('--node-version'), dir: `node/${arg('--node-version')}`, bin: 'node.exe', installedAt: '2026-12-25T00:00:00Z', sha256: comps[1].files[0].sha256 };
    fs.writeFileSync(reg, JSON.stringify(withNode));
    let v = report.broken = await relocate('broken', /缺文件|找不到模块/); await shot('1-跑不起来');
    check(`跑不起来：${v.text.replace(/\s+/g, ' ')}`, !/未安装/.test(v.text) && !v.missing && v.tone === 'bad' && /缺文件|找不到模块/.test(v.text) && /查看并修复/.test(v.text) && /dot bad/.test(v.row));

    fs.writeFileSync(bin, BIN); fs.writeFileSync(reg, saved); fs.rmSync(path.join(root, 'tools', 'node'), { recursive: true, force: true });
    v = report.tooOld = await relocate('too-old', /本机 Node 是/); await shot('2-Node太低');
    check(`Node 太低：${v.text.replace(/\s+/g, ' ')}`, !/未安装/.test(v.text) && !v.missing && v.tone === 'warn' && v.text.includes('本机 Node 是 24.' + minor[1]) && /要 24\.22 以上/.test(v.text) && /dot warn/.test(v.row));
    await cdp.eval(`require('../core/i18n').setLanguage('en');window.LaunchF1.paint();true`);
    const en = report.english = await cdp.eval(`(()=>{const s=document.getElementById('lc-f1-status');return s.innerText+' | '+(document.querySelector('.new-session-option[data-kind=deepseek] .lc-f1-dot').title)})()`); await shot('2b-英文');
    check('英文界面不夹中文：' + en.replace(/\s+/g, ' '), !/[\u3400-\u9fff]/.test(en) && /needs attention: This computer has Node/.test(en));
    await cdp.eval(`require('../core/i18n').setLanguage('zh-CN');window.LaunchF1.paint();window.LaunchCenter.selectIntent('group');true`);
    const group = report.group = await until(`(()=>{const h=document.getElementById('mcm-f2-repair-head'),l=document.getElementById('mcm-f2-repair'),m=document.getElementById('mcm-f2-missing');return h&&!h.hidden&&h.getClientRects().length?{head:h.innerText,repair:l.innerText,missing:m.innerText}:null})()`, '建群面板的「需要处理」分组', 15000); await shot('2c-建群');
    check('建群面板：DSH 在「需要处理」、不在未安装：' + JSON.stringify(group).replace(/\\n/g, ' ').slice(0, 160), /需要处理/.test(group.head) && /DSH/.test(group.repair) && /去处理/.test(group.repair) && !/DSH/.test(group.missing));
    await cdp.eval(`window.LaunchCenter.selectIntent('session');true`); await sleep(400);
    await click('#lc-f1-status [data-f1-install=deepseek]');
    const ROW = '#env-check-dialog [data-ec-id=dsh]'; await until(`!!document.querySelector('${ROW} .ec-actions button:not([disabled])')`, '组件中心打开到 DSH 那一行', 10000); await until(`!!document.querySelector('${ROW} [data-ec-install=dsh]:not([disabled])')`, '修复按钮', 60000); await shot('3-组件中心');
    check('点「查看并修复」打开组件中心，停在 DSH 那一行，有修复按钮：' + await cdp.eval(`document.querySelector('${ROW} [data-ec-install=dsh]').textContent`), true);
    await click(`${ROW} [data-ec-install=dsh]`); await until(`document.querySelector('.new-session-option[data-kind=deepseek]').dataset.harness==='ok'`, '修好', 120000);
    const after = JSON.parse(fs.readFileSync(reg, 'utf8')).tools; check(`修好：补装了 Node ${after.node?.version}`, after.node?.version === arg('--node-version'));
    await cdp.eval(`document.querySelector('#env-check-dialog').close()`); await until(`!/需要处理/.test(document.getElementById('lc-f1-status').innerText)`, '状态行恢复', 5000).catch(() => {}); v = report.fixed = await view(); await shot('4-修好后');
    check(`修好后启动中心恢复正常：${v.text.replace(/\s+/g, ' ')}`, !/未安装|需要处理/.test(v.text) && !v.missing && !/修复/.test(v.row));

    fs.writeFileSync(reg, JSON.stringify({ schema: 1, tools: { node: after.node } })); fs.rmSync(path.join(tools, 'dsh'), { recursive: true, force: true });
    v = report.none = await relocate('not-found', /未安装/); await shot('5-真没装');
    check(`真没装：${v.text.replace(/\s+/g, ' ')}`, /DSH 未安装。安装完成后即可启动。/.test(v.text) && v.missing && />安装</.test(v.row));

    const card = k => `.new-session-option[data-kind=${k}]`, statusText = () => cdp.eval(`document.getElementById('lc-f1-status').innerText`);
    await until(`document.querySelector('${card('kimi')}').dataset.harness==='broken'`, 'Kimi 判为跑不起来', 20000);
    await click(card('kimi') + ' .ai-logo'); await until(`/Kimi Code 已安装，但需要处理/.test(document.getElementById('lc-f1-status').innerText)`, '选中坏的 Kimi 并看到原因', 10000); await shot('6-Kimi损坏');
    check('Kimi 损坏：' + (await statusText()).replace(/\s+/g, ' '), /重新安装/.test(await statusText()) && !(await cdp.eval(`!!document.querySelector('#env-check-dialog[open]')`)));
    const t0 = Date.now(); await click('#lc-f1-status [data-f1-install=kimi]'); await until(`/正在重新安装 Kimi Code/.test(document.getElementById('lc-f1-status').innerText)`, '点击后立刻显示正在装', 2000); report.kimiFeedbackMs = Date.now() - t0; await shot('7-Kimi重装中');
    await until(`document.querySelector('${card('kimi')}').dataset.harness==='ok'&&(s=>s.hidden||!/正在重新安装|需要处理/.test(s.innerText))(document.getElementById('lc-f1-status'))`, 'Kimi 修好', 150000); await shot('8-Kimi修好');
    check(`Kimi 点「重新安装」真修好（点击 ${report.kimiFeedbackMs} 毫秒内有反应），用上了 ${JSON.parse(fs.readFileSync(reg, 'utf8')).tools.kimi.version}`, true);
    await until(`document.querySelector('${card('pi')}').dataset.harness==='broken'`, 'pi 判为跑不起来', 20000);
    await click(card('pi') + ' [data-f1-install=pi]'); await until(`!!document.querySelector('#env-check-dialog[open] [data-ec-id=pi] [data-ec-fix]')`, '体检定位到 pi 那一行', 60000); await shot('9-pi体检');
    const pi = await cdp.eval(`document.querySelector('#env-check-dialog [data-ec-id=pi]').innerText`); check('pi 损坏：体检里有原因和「一键安装 pi」', /一键安装 pi/.test(pi) && /缺文件|找不到模块/.test(pi));
    report.ok = true;
  } catch (error) { report.error = String(error.stack || error).slice(0, 1200); try { report.last = await view(); await shot('error'); } catch { /* 界面没起来 */ } throw error; }
  finally {
    fs.writeFileSync(path.join(out, '20261225-f1-repair-e2e.json'), JSON.stringify(report, null, 2)); try { cdp?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {}); srv.closeAllConnections(); srv.close();
    if (root.startsWith(path.join(os.tmpdir(), 'hub-f1-repair-'))) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }
}
main().then(() => process.exit(0), error => { console.error(error.message); process.exit(1); });
