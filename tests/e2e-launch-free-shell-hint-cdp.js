'use strict';
// 启动中心「免费模型推荐用 DSH」真实界面（2026-12-10，产品负责人拍板：免费模型推荐下载使用 DSH，Claude Code 也行，UI 要提示新人安装）。
// 隔离数据目录 + 隐藏窗口 + 独立 CDP，1440×900：
//   已配好 key、DSH 和 Claude Code 都没装 → 打开启动中心选 DSH → 提示块在「进度 / 报错」前面，有「一键安装 DSH（推荐）」「改装 Claude Code」
//   → 第一次装失败：一句原因 + 按钮恢复可点 → 再点：按钮变「正在安装 DSH…」、进度条走 → 装好自动点选 DSH、提示收起。
// 组件下载要连内源，这里在页面里换成模拟结果（带真实格式的进度推送）；提示块、挂载位置、启动中心重画全部走真实代码。
// 用法：node tests/e2e-launch-free-shell-hint-cdp.js   截图目录 HUB_E2E_ARTIFACT_DIR
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const freeHint = require('../renderer/launch-free-shell-hint');
const [FIRST, SECOND] = freeHint.preferredOrder().map(id => freeHint.CHOICES[id]); // 推荐外壳看 FREE_LINE_PREFERRED（2026-12-11 起先推荐 Claude Code）

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'launch-free-shell-hint-shots'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const STUB = `(() => {
  const { ipcRenderer } = require('electron');
  if (ipcRenderer.__lfshStub) return true;
  ipcRenderer.__lfshStub = true;
  const orig = ipcRenderer.invoke.bind(ipcRenderer);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const calls = ipcRenderer.__lfshCalls = { install: 0 };
  let dsh = false;
  ipcRenderer.invoke = async (channel, ...args) => {
    if (channel === 'api-gateway:get') { const r = await orig(channel, ...args); return { ...r, gateway: { ...(r && r.gateway), keySet: true, models: ['deepseek-v4.1-flash'], model: 'deepseek-v4.1-flash' } }; }
    if (channel === 'cli-tools:state') return { available: true, tools: {}, installed: dsh ? { dsh: { version: '0.2.1' } } : {} };
    // 定位中心：装好前 DSH 未找到；装好后 fresh 重查会推 harness:changed，启动中心卡片据此标成已装（与真实链路一致）。
    // 启动中心另一路也会按 company-api:get 的 dshCliReady 画 DSH 徽标：装好后同样报已就绪（真实安装后它也是 true）。
    if (channel === 'company-api:get') { const r = await orig(channel, ...args).catch(() => ({})); return { ...(r || {}), dshCliReady: dsh, dshRuntimeInstalled: dsh }; }
    if (channel === 'harness:peek-all') { const r = await orig(channel, ...args).catch(() => ({})); return { ...(r || {}), dsh: { verdict: dsh ? 'ok' : 'missing' } }; }
    if (channel === 'harness:locate-all') {
      calls.locate = (calls.locate || 0) + 1;
      const r = await orig(channel, ...args).catch(() => ({}));
      if (dsh) setTimeout(() => ipcRenderer.emit('harness:changed', {}, { id: 'dsh', result: { verdict: 'ok' } }), 300);
      return { ...(r || {}), dsh: { verdict: dsh ? 'ok' : 'missing' } };
    }
    if (channel === 'cli-tools:install' && args[0] && args[0].id === 'dsh') {
      calls.install += 1;
      const total = 255 * 1048576;
      await wait(1200); // 主进程第一条进度要过一会儿才来：这段时间界面上也要有进度和已用秒数
      for (let i = 1; i <= 3; i++) { await wait(400); ipcRenderer.emit('download-progress:update', {}, { point: 'cli:dsh', phase: 'downloading', received: total * i / 3, total }); }
      if (calls.install === 1) return { ok: false, error: '下载中断（模拟）' };
      dsh = true;
      return { ok: true, total };
    }
    return orig(channel, ...args);
  };
  return true;
})()`;

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfsh-e2e-')), data = path.join(dir, 'data'), home = path.join(dir, 'home');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'lfsh', windowMode: 'hidden', extraEnv: {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'), PATH: `${system};${path.dirname(process.execPath)}` } });
  let cdp;
  try {
    cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(150); } throw new Error('等待超时：' + what); };
    const shot = async name => { await sleep(300); const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, name), Buffer.from((r.result || r).data, 'base64')); console.log('shot', name); };
    await until('!!(window.WorkspaceController && window.WorkspaceController.openNewSessionModal)', '启动中心就绪', 60000);
    assert.equal(await cdp.eval(STUB), true);
    await cdp.eval(`window.WorkspaceController.openNewSessionModal({ kind: 'deepseek-acp' })`);
    await until(`(() => { const h = document.querySelector('.launch-free-shell-hint'); return !!h && !h.hidden && h.textContent.includes(${JSON.stringify('一键安装 ' + FIRST.name)}); })()`, '提示块出现');
    const order = await cdp.eval(`(() => { const h = document.querySelector('.launch-free-shell-hint'); const a = document.getElementById('new-session-progress') || document.getElementById('new-session-error'); return !!(h && a && (h.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)); })()`);
    assert.equal(order, true, '提示在进度 / 报错前面');
    const text = await cdp.eval(`document.querySelector('.launch-free-shell-hint').textContent`);
    console.log('提示：', text.replace(/\s+/g, ' ').slice(0, 160));
    assert.ok(text.includes('免费模型推荐用 ' + FIRST.name), text); assert.ok(text.includes('改装 ' + SECOND.name), text); // 推荐外壳是主推荐、另一个是第二选项
    assert.equal(await cdp.eval(`document.querySelector('.launch-free-shell-hint .lfsh-btn.primary')?.dataset.lfsh || ''`), FIRST.id, '主按钮是推荐外壳');
    // 同屏只留一个 DSH 安装入口（负责人 #280）：提示块出现时，启动中心自己的「DSH 未安装 [安装]」状态条不可见；左栏工具的「安装」保留。
    await sleep(500);
    const f1 = JSON.parse(await cdp.eval(`(() => { const b = document.getElementById('lc-f1-status'); const inst = b && b.querySelector('[data-f1-install]'); return JSON.stringify({ exists: !!b, install: !!inst, visible: !!(b && inst && b.getClientRects().length && getComputedStyle(b).display !== 'none') }); })()`));
    console.log('启动中心安装状态条：', JSON.stringify(f1));
    assert.equal(f1.visible, false, '提示块出现时，启动中心那条「未安装 [安装]」不可见');
    await shot('01-两者都没装-提示.png');
    // 记下有没有替用户点选 DSH
    const hasOption = await cdp.eval(`(() => { window.__lfshPicked = 0; document.addEventListener('click', e => { if (e.target.closest && e.target.closest('.new-session-option[data-kind="deepseek"]')) window.__lfshPicked += 1; }, true); return !!document.querySelector('.new-session-option[data-kind="deepseek"]'); })()`);
    assert.equal(hasOption, true, '启动中心有 DSH 卡');
    await cdp.eval(`document.querySelector('[data-lfsh="dsh"]').click()`);
    await until(`/正在安装 DSH…/.test(document.querySelector('.launch-free-shell-hint').textContent)`, '点下即变「正在安装」', 3000);
    // 审查 P1-3：主进程第一条进度到之前（前 1.2 秒）就有进度条和「已用 N 秒」
    await until(`/已用 \\d+ 秒/.test(document.querySelector('.launch-free-shell-hint .lfsh-progress')?.textContent || '')`, '点下即有进度和已用秒数', 1000);
    // 安装中启动中心重画（审查 P1-3），进度条不被冲掉
    await cdp.eval(`window.WorkspaceController.openNewSessionModal({ preserveDraft: true })`);
    await sleep(150);
    assert.equal(await cdp.eval(`!!document.querySelector('.launch-free-shell-hint .lfsh-progress .dlp')`), true, '重画后进度条还在');
    await shot('02-安装中.png');
    await until(`/DSH 没装上：下载中断/.test(document.querySelector('.launch-free-shell-hint').textContent)`, '失败给原因', 15000);
    assert.equal(await cdp.eval(`!document.querySelector('[data-lfsh="dsh"]').disabled`), true, '失败后按钮可点（重试）');
    await shot('03-失败-可重试.png');
    await cdp.eval(`document.querySelector('[data-lfsh="dsh"]').click()`);
    await until('window.__lfshPicked > 0', '装好自动点选 DSH', 20000).catch(async e => { console.log('调试：', await cdp.eval(`JSON.stringify({ calls: require('electron').ipcRenderer.__lfshCalls, hint: document.querySelector('.launch-free-shell-hint')?.textContent.slice(0, 120), hidden: document.querySelector('.launch-free-shell-hint')?.hidden })`)); throw e; });
    await until(`(() => { const h = document.querySelector('.launch-free-shell-hint'); return !h || h.hidden; })()`, '装好后提示收起', 15000);
    assert.equal(await cdp.eval(`!document.getElementById('lc-f1-status')?.dataset.lfshHide`), true, '提示收起后去掉隐藏标记');
    // 审查 P0-1：装好后 DSH 卡已标成已装、没有弹出旧的「安装 DSH 运行环境」说明窗，启动中心状态条不再说未安装
    await sleep(800);
    const after = JSON.parse(await cdp.eval(`JSON.stringify({ installed: document.querySelector('.new-session-option[data-kind="deepseek"]')?.dataset.installed, dialog: [...document.querySelectorAll('.company-api-dialog, [data-cli-install]')].some(e => e.getClientRects().length > 0), status: document.getElementById('lc-f1-status')?.textContent || '', badges: [...(document.querySelector('.new-session-option[data-kind="deepseek"]')?.querySelectorAll('.company-cli-status') || [])].map(b => [b.hidden, b.textContent, b.dataset.status || b.dataset.verdict || '']), harness: document.querySelector('.new-session-option[data-kind="deepseek"]')?.dataset.harness || '', selected: document.querySelector('#lc-f1-title, .lc-f1-title')?.textContent || '' })`));
    console.log('装好后：', JSON.stringify(after));
    assert.equal(after.installed, '1', 'DSH 卡已标成已装');
    assert.equal(after.dialog, false, '没有弹出安装说明窗');
    // 状态条由 F1 在 requestAnimationFrame 里重画，隐藏窗口里帧会被节流：等它画到（最多 8 秒）。
    await until(`!/未安装/.test(document.getElementById('lc-f1-status')?.textContent || '')`, '状态条不再说未安装', 8000);
    await shot('04-装好-选中DSH.png');
    assert.equal(await cdp.eval('require("electron").ipcRenderer.__lfshCalls.install'), 2);
    console.log('PASS 截图：' + out);
  } finally {
    await gracefulQuit(hub).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().then(() => process.exit(0), error => { console.error('FAIL', error); process.exit(1); });
