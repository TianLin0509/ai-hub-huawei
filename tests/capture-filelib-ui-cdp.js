'use strict';
// 文件库 + 统一搜索（2026-12-11）界面截图：隔离 Hub（独立数据目录、独立 CDP 端口、隐藏窗口），1440×900。
// 后端 filelib:* / unisearch:* 用 tests/helpers/filelib-mock-ipc.js 在渲染进程里接管（仅测试），其余 IPC 走真实主进程。
// 用法：node tests/capture-filelib-ui-cdp.js <输出目录> [前缀]
//   另外量一次各页面在 1440×900 下有没有纵向滚动（文档、三栏、下拉），结果打印成 JSON。
const path = require('node:path'), fs = require('node:fs'), os = require('node:os'), net = require('node:net');
const repo = path.resolve(__dirname, '..');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const outDir = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'filelib-shots'));
const prefix = process.argv[3] || '20261211-ui';
fs.mkdirSync(outDir, { recursive: true });

// 预览用的几份真实小文件（CSV 表格、Markdown），放在临时目录里，结束后删掉。
function seedFiles(root) {
  const d = path.join(root, '信道仿真-对齐线-3');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SRS调度对齐-六小区对比.csv'), '小区,仿真A,仿真B,差值 dB\nC1,12.41,12.41,0.00\nC2,9.87,9.87,0.00\nC3,11.02,10.64,0.38\nC4,8.75,8.75,0.00\nC5,10.33,10.33,0.00\nC6,7.96,7.96,0.00\n');
  fs.writeFileSync(path.join(d, '对齐线3-首个不一致定位.md'), '# 对齐线 3：首个不一致定位\n\n- 第 37 拍 C3 的 SRS 周期被覆盖为 40 ms\n- 参考平台侧配置是 20 ms\n- 先回到 20 拍确认零不一致，再放大到 100 拍\n');
  fs.writeFileSync(path.join(d, 'srs_align_probe.py'), 'import numpy as np\n\n\ndef first_mismatch(a, b, tol=1e-6):\n    """返回第一个不一致的拍号"""\n    for i, (x, y) in enumerate(zip(a, b)):\n        if abs(x - y) > tol:\n            return i\n    return -1\n');
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fl-ui-')), data = path.join(root, 'data'), work = path.join(root, 'work'), demo = path.join(root, 'demo');
  for (const d of [data, work, demo]) fs.mkdirSync(d, { recursive: true });
  seedFiles(demo);
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_CONFIG_DIR: path.join(root, 'c'), CODEX_HOME: path.join(root, 'x') };
  const report = {};
  let hub;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'fl-ui', extraEnv });
    const c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    // 窗口隐藏、不抢焦点：让页面以为自己有焦点，输入框的 focus 事件照常触发。
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    for (let i = 0; i < 200; i++) { try { if (await c.eval('typeof selectSession === "function" && !!window.__unifiedSearch')) break; } catch { /* 还在加载 */ } await sleep(200); }
    await sleep(2500);
    const mockPath = JSON.stringify(path.join(repo, 'tests', 'helpers', 'filelib-mock-ipc.js'));
    const shot = async name => { await sleep(350); const file = path.join(outDir, `${prefix}-${name}.png`); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); console.log('shot', file); };
    const install = async (scenario, delays = {}) => c.eval(`(() => { try { window.__flMock?.dispose(); } catch {}
      window.__flMock = require(${mockPath}).install(require('electron').ipcRenderer, { scenario: ${JSON.stringify(scenario)}, root: ${JSON.stringify(demo)}, delays: ${JSON.stringify(delays)} });
      window.__unifiedSearch.close(); window.__fileLibrary.close(); const us = document.getElementById('unisearch-input'); if (us) us.value = ''; document.activeElement?.blur?.(); return true; })()`);
    // 一屏检查：文档、各栏、下拉有没有纵向溢出。
    const measure = async label => {
      report[label] = await c.eval(`(() => {
        const over = el => el ? { h: el.clientHeight, sh: el.scrollHeight, overflow: el.scrollHeight - el.clientHeight > 1 } : null;
        const pick = s => [...document.querySelectorAll(s)].filter(e => e.offsetParent !== null || getComputedStyle(e).position === 'fixed').filter(e => !e.closest('[hidden]'));
        return { doc: over(document.scrollingElement), cols: pick('.fl-col, .fl-list').map(e => ({ cls: e.className, ...over(e) })), drop: over(pick('#unisearch-drop')[0]) };
      })()`);
    };
    // 照用户路径点左栏「文件库」按钮打开（按钮不在时退回直接调用）。
    const openFilelib = async () => { await c.eval(`(() => { const b = document.getElementById('btn-file-library'); if (b && b.offsetParent !== null) b.click(); else window.__fileLibrary.open(); return true; })()`); await sleep(900); };
    // 左栏当前项：哪些入口带高亮（active / cw-current / aria-current）。
    const railCurrent = () => c.eval(`[...document.querySelectorAll('#scene-rail .btn-shell-nav, #scene-rail button')].filter(b => b.classList.contains('active') || b.classList.contains('cw-current') || b.getAttribute('aria-current') === 'page').map(b => b.id).join(',')`);

    // 1. 文件库正常态
    await install('normal');
    await openFilelib();
    await measure('filelib-normal'); report.railFilelib = await railCurrent(); await shot('文件库-正常');
    // 2. 全新用户
    await install('fresh');
    await openFilelib();
    await measure('filelib-fresh'); await shot('文件库-全新用户');
    // 3. 索引建立中（文件库 + 顶栏下拉）
    await install('building');
    await openFilelib();
    await measure('filelib-building'); await shot('文件库-索引建立中');
    await c.eval(`(() => { const i = document.getElementById('unisearch-input'); i.focus(); i.value = 'SRS 对齐'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(700); await c.eval(`window.__flMock.pushIndex({ state: 'building', done: 63, total: 100, searchable: 9412 })`); await sleep(300);
    await measure('dropdown-building'); await shot('下拉-索引建立中');
    // 4. 顶栏下拉（正常）
    await install('normal');
    await openFilelib();
    await c.eval(`(() => { const i = document.getElementById('unisearch-input'); i.focus(); i.value = 'SRS 对齐'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(700);
    await c.eval(`document.getElementById('unisearch-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`); await sleep(150);
    await c.eval(`document.getElementById('unisearch-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
    await measure('dropdown'); await shot('顶栏下拉');
    // 4b. Ctrl+K（空输入）：常用操作 + 打开中的会话，原命令面板的入口都在
    await c.eval(`(() => { const i = document.getElementById('unisearch-input'); i.value = ''; i.blur(); window.__unifiedSearch.close(); return true; })()`);
    await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
    await sleep(500);
    report.ctrlK = await c.eval(`({ open: window.__unifiedSearch.isDropOpen(), focused: document.activeElement && document.activeElement.id, oldPalette: !!document.querySelector('#hub-cmdk-overlay[style*="flex"]') })`);
    await shot('CtrlK-空输入');
    await c.eval(`(() => { const i = document.getElementById('unisearch-input'); i.value = '考勤'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(600);
    report.featureGroup = await c.eval(`window.__unifiedSearch.state().dropdown.groups.map(g => g.source + ':' + g.items.length).join(',')`);
    await shot('CtrlK-功能组');
    // 5. 结果页：邮件慢源进行中 + PPT 失败
    await install('slow', { ppt: 500, meetings: 700 });
    await c.eval(`window.__unifiedSearch.openResults('SRS 对齐')`);
    await sleep(3600);
    await measure('results-slow'); report.railResults = await railCurrent(); await shot('结果-慢源与失败');
    // 6. 结果页：搜索中（所有慢源都还没回来）
    await install('slow', { ppt: 60000, meetings: 60000 });
    await c.eval(`window.__unifiedSearch.openResults('PUCCH 格式4 跳频')`);
    await sleep(1300);
    await shot('结果-搜索中');
    // 6b. 结果页：空结果（各来源都搜完了）
    await install('normal', { ppt: 300, meetings: 300, outlook: 600 });
    await c.eval(`window.__unifiedSearch.openResults('PUCCH 格式4 跳频')`);
    await sleep(1500);
    await measure('results-empty'); await shot('结果-空结果');
    // 7. 后端未就绪（No handler）
    await install('missing');
    await openFilelib();
    await shot('文件库-服务未就绪');
    // 8. 深色主题
    await install('normal');
    await c.eval(`(() => { document.documentElement.setAttribute('data-theme', 'dark'); return true; })()`);
    await openFilelib();
    await measure('filelib-dark'); await shot('深色-文件库');
    await c.eval(`window.__unifiedSearch.openResults('SRS 对齐')`);
    await sleep(3200);
    await measure('results-dark-full'); report.resultsDarkCount = await c.eval(`document.querySelectorAll('#unisearch-page .us-row').length`);
    await shot('深色-结果');
    console.log(JSON.stringify(report, null, 1));
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    if (hub) await gracefulQuit(hub).catch(e => console.error('quit', e.message));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程刚退，稍后系统清 */ }
  }
})();
