'use strict';
// Issue #40：文件预览打开 Markdown 文档，```mermaid 代码块画成图；坏图回退为源码加一行提示；深色主题画深色配色；图上「复制源码」可用。
// 真实隔离 Hub、隐藏窗口、断网（验证离线），不调用模型、不碰生产数据。用法：node tests/e2e-preview-mermaid-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/preview-mermaid-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-mermaid-')), data = path.join(root, 'data'), work = path.join(root, 'workspace');
  for (const d of [data, work]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  const wide = 'flowchart LR\n' + Array.from({ length: 24 }, (_, i) => `  N${i}[步骤 ${i}] --> N${i + 1}[步骤 ${i + 1}]`).join('\n');
  const doc = ['# 流程图预览', '', '```mermaid', 'flowchart TD', '  A[开始] --> B{判断}', '  B -->|是| C[处理]', '  B -->|否| D[结束]', '```', '',
    '## 宽图', '', '```mermaid', wide, '```', '', '## 坏图', '', '```mermaid', 'flowchart TD', '  A --> ((( 少了右括号', '```', '',
    '```js', 'const keep = "普通代码块不动";', '```', ''].join('\n');
  const file = path.join(work, 'mermaid-demo.md');
  fs.writeFileSync(file, doc);
  const result = { passed: false, checks: [], root }; let hub, c;
  const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
  const shot = async name => { await _waitMs(300); const png = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(png.data, 'base64')); };
  const state = `(()=>{const b=document.getElementById('preview-body');const w=[...b.querySelectorAll('.md-mermaid-wrap')];
    return {wraps:w.length,states:w.map(x=>x.dataset.mermaidState||''),imgs:b.querySelectorAll('.card-mermaid-img').length,
      dark:b.querySelectorAll('.card-mermaid-dark').length,note:(b.querySelector('.card-mermaid-note')||{}).textContent||'',
      jsPlain:!!b.querySelector('pre > code.language-js')&&!b.querySelector('pre > code.language-js').closest('.code-block-wrap')};})()`;
  // 懒渲染只画可视区里的图：逐张滚到眼前，等它画完或回退再看下一张。
  const drawAll = async () => {
    for (let i = 0; i < 3; i += 1) {
      const nth = `document.querySelectorAll('#preview-body .md-mermaid-wrap')[${i}]`;
      await c.eval(`${nth}.scrollIntoView({block:'center'})`);
      await until(`['shown','failed'].includes(${nth}.dataset.mermaidState)`, 60000);
    }
  };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'preview-mermaid', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: '', AI_HUB_LEGACY_WORKSPACE_ROOTS: '', CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline fixture' }, foreign: { ok: false, error: 'offline fixture' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof openPathInHub === "function"', 30000);
    // 1) 浅色主题：两张图画出来，坏图回退源码 + 提示，普通代码块不动
    await c.eval(`document.documentElement.setAttribute('data-theme','hub')`);
    await c.eval(`openPathInHub(${JSON.stringify(file)}, { preview: true })`);
    await until(`(document.getElementById('preview-body')?.innerText||'').includes('流程图预览')`);
    await drawAll();
    await until(`(()=>{const s=${state};return s.states.every(x=>x==='shown'||x==='failed')&&s.states.length===3;})()`, 60000);
    const light = await c.eval(state);
    result.light = light;
    assert.equal(light.wraps, 3); assert.equal(light.imgs, 2, 'two diagrams drawn');
    assert.deepEqual(light.states, ['shown', 'shown', 'failed']);
    assert.match(light.note, /按源码显示/); assert.equal(light.jsPlain, true); assert.equal(light.dark, 0);
    result.checks.push('light: 2 drawn, 1 fallback, js block untouched');
    // 宽图：图按实际宽度，外层可横向滚动
    result.wide = await c.eval(`(()=>{const f=document.querySelectorAll('#preview-body .card-mermaid-figure')[1];return {scroll:f.scrollWidth>f.clientWidth+2,overflowX:getComputedStyle(f).overflowX};})()`);
    assert.equal(result.wide.scroll, true, 'wide diagram should scroll'); assert.equal(result.wide.overflowX, 'auto');
    await c.eval(`document.querySelector('#preview-body .md-mermaid-wrap').scrollIntoView({block:'start'})`);
    await shot('01-light-1440');
    // 「复制源码」按钮在（不实际点：不写系统剪贴板；点击逻辑与会话卡片同一份，单测与卡片 e2e 已覆盖）
    assert.equal(await c.eval(`!!document.querySelector('#preview-body [data-action="card-mermaid-copy"]')`), true);
    result.checks.push('copy-source button present');
    // 「看源码」切换
    await c.eval(`document.querySelector('#preview-body [data-action="card-mermaid-source"]').click()`);
    assert.equal(await c.eval(`getComputedStyle(document.querySelector('#preview-body .md-mermaid-wrap pre')).display!=='none'`), true);
    // 2) 不关预览直接切到深色主题：已画好的图按 dark 配色重画
    await c.eval(`document.documentElement.setAttribute('data-theme','dark')`);
    await _waitMs(300);
    await drawAll();
    await until(`(()=>{const s=${state};return s.states.length===3&&s.states.every(x=>x==='shown'||x==='failed');})()`, 60000);
    result.dark = await c.eval(state);
    assert.equal(result.dark.dark, 2, 'dark theme diagrams');
    await c.eval(`document.querySelector('#preview-body .md-mermaid-wrap').scrollIntoView({block:'start'})`);
    await shot('02-dark-1440');
    result.passed = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    try { result.diag = await c.eval(state); } catch (e) { result.diagError = String(e); }
    try { if (c) await shot('99-failure'); } catch {}
  } finally {
    try { c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(e => { result.quitError = String(e); });
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
