'use strict';
// 「规则 › 本地资料夹」真实界面端到端（隔离 Hub、隐藏窗口、独立数据目录，不碰生产 Hub）。
// 走用户真实路径：打开规则页 → 切到「本地资料夹」→ 空状态（后台占用 0 MB）→ 把测试资料夹拖进面板 →
// 看到格式分布 → 在「毫秒试搜」里输入中文回车 → 片段、页码 / 工作表行号与耗时 → 关掉开关回到 0 MB。
// 截图：LD_SHOTS=<目录>（默认不存图）。运行：node tests/e2e-local-docs-ui-cdp.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs: sleep } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const fx = require('./fixtures/local-docs-fixtures');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = process.env.LD_SHOTS || '';
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

(async () => {
  // 系统临时目录在 AppData 里时资料夹会被当作敏感目录拒收：改用仓库旁的临时目录
  const base = /[\\/]appdata[\\/]/i.test(os.tmpdir()) ? path.join(ROOT, '.ld-test-tmp') : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const testRoot = fs.mkdtempSync(path.join(base, 'hub-local-docs-e2e-'));
  const dataDir = path.join(testRoot, 'data');
  const work = path.join(testRoot, '无线方案资料');
  fs.mkdirSync(work, { recursive: true });
  fx.writeSampleFolder(work);
  const result = { steps: [], shots: [] };
  const step = (name, detail = '') => { result.steps.push(detail ? `${name}：${detail}` : name); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: ROOT, cwd: ROOT, dataDir, port: await freePort(), windowMode: 'hidden', label: 'local-docs',
      extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    const wait = async (expr, label, tries = 150) => { for (let i = 0; i < tries; i++) { if (await c.eval(expr)) return; await sleep(200); } throw new Error('界面等待超时：' + (label || expr)); };
    const text = sel => c.eval(`(document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim()`);
    const shot = async name => {
      if (!SHOTS) return '';
      fs.mkdirSync(SHOTS, { recursive: true });
      await sleep(400);
      const s = await c.send('Page.captureScreenshot', { format: 'png' });
      const f = path.join(SHOTS, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); return f;
    };
    const noPageScroll = () => c.eval(`(() => { const b = document.querySelector('#rl-body'); return b ? b.scrollHeight <= b.clientHeight + 1 : false; })()`);

    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('!!document.getElementById("btn-rules")', '规则入口');
    const rulesShown = 'getComputedStyle(document.getElementById("rules-panel")).display !== "none" && !!document.querySelector("#rules-panel .rl-tab[data-view=docs]")';
    for (let i = 0; i < 20 && !(await c.eval(rulesShown)); i++) {
      await c.eval('(() => { const b = document.getElementById("btn-rules"); if (b && b.offsetParent) b.click(); else window.__rulesShow?.(); return true; })()');
      await sleep(1000);
    }
    await wait(rulesShown, '规则页');
    assert.equal(await text('#rules-panel .rl-tab[data-view=docs]'), '本地资料夹');
    await c.eval('document.querySelector("#rules-panel .rl-tab[data-view=docs]").click()');
    await wait('!!document.querySelector("#rules-panel .ld-drop")', '空状态拖拽卡');
    const badge0 = await text('[data-ld-badge]');
    assert.match(badge0, /后台占用 0 MB/);
    assert.match(await text('.ld-drop'), /拖拽 1–5 个常用工作资料夹/);
    assert.equal(fs.existsSync(path.join(dataDir, 'local-docs')), false, '只打开页面不建任何文件（没加载服务）');
    assert.ok(await noPageScroll(), '空状态一屏放得下');
    step('空状态', badge0);
    await shot('20261209-m35-local-docs-1-empty.png');

    // 把测试资料夹拖进面板（CDP 真实拖放事件，携带文件夹路径）
    const box = await c.eval(`(() => { const r = document.querySelector('.ld-drop').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    const data = { items: [], files: [work], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await c.send('Input.dispatchDragEvent', { type, x: box.x, y: box.y, data });
    await wait('!!document.querySelector("[data-ld-folder]")', '资料夹出现在列表', 200);
    await wait('!document.querySelector("[data-ld-progress]")', '建索引完成', 200);
    const dist = await text('.ld-dist');
    assert.match(dist, /^6 份文档 · Word 1 \/ Excel 1 \/ PDF 1 \/ PPT 1 \/ MD 1 \/ CSV 1$/);
    assert.match(await text('[data-ld-badge]'), /已启用 1 个 · 共 6 份文档/);
    assert.match(await text('.ld-folder .rl-path'), /无线方案资料$/);
    assert.match(await c.eval('[...document.querySelectorAll(".ld-folder-ops .rl-btn")].map(b => b.textContent).join("|")'), /移除索引（不删原文件）/);
    step('拖入资料夹', dist);

    // 毫秒试搜：输入中文、回车
    await c.eval('document.querySelector("[data-ld-query]").focus(); true');
    await c.send('Input.insertText', { text: '跨站协同' });
    for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await wait('!!document.querySelector("[data-ld-stat]")', '检索结果');
    const stat = await text('[data-ld-stat]');
    assert.match(stat, /^耗时 [\d.]+ ms · 命中 5 处$/);
    const hits = await c.eval('[...document.querySelectorAll(".ld-hit")].map(h => ({ title: h.querySelector(".ld-hit-title").textContent, loc: h.querySelector(".rl-pill").textContent, marks: h.querySelectorAll(".ld-mark").length }))');
    assert.equal(hits.length, 5);
    assert.ok(hits.some(h => /^工作表: 参数总表 · 第 \d+–\d+ 行$/.test(h.loc)), '有工作表行号出处：' + JSON.stringify(hits));
    assert.ok(hits.some(h => /^第 \d+ 页/.test(h.loc)), '有页码出处');
    assert.ok(hits.every(h => h.marks > 0), '片段里关键词标亮');
    assert.ok(await noPageScroll(), '有结果时整页仍一屏');
    const overflow = await c.eval(`[...document.querySelectorAll('#rules-panel .ld-view button')].filter(b => b.offsetParent && b.scrollWidth > b.clientWidth + 1).map(b => b.textContent)`);
    assert.deepEqual(overflow, [], '按钮文字没有被挤压截断');
    step('试搜', `${stat}；${hits.map(h => h.loc).join(' / ')}`);
    await shot('20261209-m35-local-docs-2-indexed-search.png');

    // 关掉开关：回到未启用、后台 0 MB
    await c.eval('document.querySelector(".ld-folder .rl-switch").click(); true');
    await wait('/当前未启用/.test(document.querySelector("[data-ld-badge]")?.textContent || "")', '关闭后徽章');
    assert.equal(fs.existsSync(path.join(dataDir, 'local-docs', 'endpoint.json')), false, '全关后本机接口已撤');
    step('全关', await text('[data-ld-badge]'));
    // 原文件一个不少
    assert.equal(fs.readdirSync(work).length, 6);

    console.log(JSON.stringify(result, null, 2));
    console.log('PASS 本地资料夹：空状态 0 MB、拖入建索引、毫秒试搜出处与耗时、全关回 0');
  } catch (e) {
    console.log(JSON.stringify(result, null, 2));
    console.error('FAIL', (e && e.stack) || e);
    process.exitCode = 1;
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退 */ }
    try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  }
})();
