'use strict';
// 一键反馈前先查版本（2026-12-16）：隔离 Hub + 本机假内源 Pages 索引（AI_HUB_OPENX_PAGES_URL），真实鼠标点「设置 → 一键反馈」。
// 回归：本机版本比索引里的最新版旧时，必须先弹「先升级」提示（修之前直接打开反馈窗，此测试失败）。
// 另核对：
//   - 「先升级」打开更新窗并发起一次手动检查（app-update:check，与设置里「检查更新」同一路；这里拦下不真去下载），不打开反馈窗；
//   - 10 分钟内再点一键反馈不再读索引；假内源只收到 hub-index.json 的请求，记账、浏览、下载接口 0 次；
//   - 「仍要反馈」打开反馈窗，正文（经真实主进程 IPC 生成的预览）末尾带「在用哪版、最新哪版」；
//   - 1440 与 1280 宽各截一张提示框；HUB_E2E_LANG=en 时截英文版。
// 不发送任何反馈。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const LANG = process.env.HUB_E2E_LANG === 'en' ? 'en' : 'zh-CN';
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'hub-feedback-version-gate-e2e'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const bump = v => { const [a, b, c] = String(v).split('.').map(Number); return `${a}.${b}.${c + 7}`; };

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const current = require('../package.json').version;
  const latest = bump(current);
  const requests = [];
  const files = v => [`AI-Hub-H-Setup-${v}.exe`, 'latest.json', 'latest.json.sig'].map((n, i) => ({ id: i + 1, originalFileName: n, url: 'https://127.0.0.1:9/never', tag: '' }));
  const pages = { schema: 1, projectId: require('../core/app-update/openx-source').PROJECT_ID, releases: [
    { id: 90002, version: latest, time: '2026-12-16 08:00', description: '', binaryPackages: files(latest) },
    { id: 90001, version: current, time: '2026-12-10 08:00', description: '', binaryPackages: files(current) },
  ] };
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url.startsWith('/hub-index.json')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(pages)); return; }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const pagesUrl = `http://127.0.0.1:${server.address().port}/hub-index.json`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-feedback-vgate-'));
  const home = path.join(root, 'home'), dataDir = path.join(root, 'data');
  for (const p of [home, dataDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(p, { recursive: true });
  if (LANG === 'en') fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ui: { language: 'en' } }, null, 2));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const extraEnv = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    AI_HUB_OPENX_PAGES_URL: pagesUrl,
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';') };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { lang: LANG, current, latest, steps: [], screenshots: [], requests };
  let hub, cdp;
  const rect = sel => cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2}:null;})()`);
  async function press(point) {
    assert.ok(point, 'click target visible');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function until(expression, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await cdp.eval(expression)) return true; } catch {} await sleep(50); }
    return false;
  }
  async function shot(name) {
    const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `20261216-feedback-version-gate-${name}.png`);
    fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
    report.screenshots.push(file);
  }
  const openFeedback = async () => {
    await require('./helpers/settings-navigator').openSettingsAt(cdp, async s => press(await rect(s)), 'help');
    await press(await rect('[data-setting-action="options-feedback"]'));
  };
  const gateOpen = '!!document.querySelector(".hf-vgate")?.open';
  const updateOpen = '[...document.querySelectorAll("dialog.app-update-dialog")].some(d => d.open && !d.classList.contains("hf-vgate") && !d.classList.contains("hub-feedback-dialog"))';
  const feedbackOpen = '!!document.querySelector(".hub-feedback-dialog")?.open';
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'feedback-version-gate', extraEnv });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.ok(await until('!!document.getElementById("options-feedback") && !!window.__hubFeedback', 30000), 'feedback menu entry');
    await cdp.eval(`(()=>{const ipc=require('electron').ipcRenderer;const invoke=ipc.invoke.bind(ipc);window.__t={send:0,check:0,versionCheck:0,previews:[]};
      ipc.invoke=(ch,...a)=>{if(/^hub-feedback:(send|welink-send|welink-copy-open|issue-submit|issue-copy-open)$/.test(ch)){window.__t.send++;return Promise.reject(Error('Test forbids outbound feedback'));}
        if(ch==='app-update:check'){window.__t.check++;return Promise.resolve({phase:'checking'});}
        if(ch==='hub-feedback:version-check')window.__t.versionCheck++;
        if(ch==='hub-feedback:preview')window.__t.previews.push(a[0]&&a[0].versionGate||null);
        return invoke(ch,...a);};return true})()`);
    const before = requests.length;

    // 1) 版本落后：点一键反馈先弹提示，不直接开反馈窗。
    await openFeedback();
    assert.ok(await until(gateOpen, 8000), 'outdated: upgrade prompt shown before feedback');
    assert.equal(await cdp.eval(feedbackOpen), false, 'feedback dialog not opened yet');
    const text = await cdp.eval('document.querySelector(".hf-vgate").innerText');
    report.steps.push({ step: 'gate', text });
    if (LANG === 'en') assert.match(text, new RegExp(`You are on v${current.replace(/\./g, '\\.')}; the latest is v${latest.replace(/\./g, '\\.')}`));
    else assert.match(text, new RegExp(`你在用 v${current.replace(/\./g, '\\.')}，最新是 v${latest.replace(/\./g, '\\.')}。`));
    await sleep(400);
    await shot(`${LANG}-1440`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    await shot(`${LANG}-1280`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 2) 「先升级」：打开更新窗 + 一次手动检查，不开反馈窗。
    await press(await rect('.hf-vgate [data-hf-vg="upgrade"]'));
    assert.ok(await until(`!document.querySelector(".hf-vgate")?.open && ${updateOpen}`, 4000), 'update window opened');
    await sleep(300);
    await shot(`${LANG}-after-upgrade-1440`);
    assert.equal(await cdp.eval('window.__t.check'), 1, 'one manual update check');
    assert.equal(await cdp.eval(feedbackOpen), false, 'upgrade path does not open feedback');
    report.steps.push({ step: 'upgrade', ok: true });
    await cdp.eval('[...document.querySelectorAll("dialog.app-update-dialog")].forEach(d => { if (d.open && !d.classList.contains("hf-vgate") && !d.classList.contains("hub-feedback-dialog")) d.close(); })');

    // 3) 10 分钟内再点：不再读索引；「仍要反馈」进反馈，正文带版本落后。
    const pagesReads = requests.slice(before).length;
    await openFeedback();
    assert.ok(await until(gateOpen, 8000), 'prompt again');
    assert.equal(requests.slice(before).length, pagesReads, 'cached within 10 minutes: no new index read');
    await press(await rect('.hf-vgate [data-hf-vg="feedback"]'));
    assert.ok(await until(feedbackOpen, 4000), 'report anyway opens feedback');
    const preview = await cdp.eval(`(async()=>{const r=await require('electron').ipcRenderer.invoke('hub-feedback:issue-preview',{description:'卡片不显示回答',versionGate:{status:'outdated',current:${JSON.stringify(current)},latest:${JSON.stringify(latest)}}});return JSON.stringify(r)})()`);
    report.steps.push({ step: 'anyway', previewHasNote: preview.includes(`最新是 v${latest}`) });
    assert.ok(preview.includes(`版本检查：落后，在用 v${current}，最新是 v${latest}`), 'issue body carries version note');
    assert.ok(await until('window.__t.previews.length > 0', 4000), 'feedback dialog asked for a preview');
    const gates = await cdp.eval('JSON.stringify(window.__t.previews)');
    report.steps.push({ step: 'ctx', gates });
    assert.deepEqual(JSON.parse(gates).at(-1), { status: 'outdated', current, latest }, 'renderer ctx carries versionGate');
    await press(await rect('[data-hf="cancel"]'));

    report.indexOnly = requests.every(u => u.startsWith('/hub-index.json'));
    assert.ok(report.indexOnly, 'fake source only saw hub-index.json: ' + JSON.stringify(requests));
    assert.equal(await cdp.eval('window.__t.send'), 0);
    report.versionChecks = await cdp.eval('window.__t.versionCheck');
    report.ok = true;
  } finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (cdp) await cdp.close().catch(() => {});
    server.close();
    fs.writeFileSync(path.join(out, `20261216-feedback-version-gate-${LANG}-result.json`), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify({ ok: report.ok, lang: LANG, requests, screenshots: report.screenshots }));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
