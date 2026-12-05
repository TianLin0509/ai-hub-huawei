'use strict';
// Issue #161（公司助理对话一条消息发出两遍）：隔离 Hub 真界面，假 CodeAgent，不连 WeLink。
// 路径：打开助理 → 输入框回车与发送按钮几乎同时触发 → 主进程同一句连收两次 → 对话里只记一条；
// 隔 3 秒后有意再发同一句照常记；关掉助理页再打开，输入框仍可用。
// 用法：node tests/e2e-assistant-no-double-send-cdp.js [截图目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/assistant-no-double-send');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const J = JSON.stringify;

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-assistant-dedupe-'));
  const result = { passed: false, checks: [], fixture: '隔离 Hub 真界面，假 CodeAgent；不连 WeLink；问题能否答出不在本检查范围' };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'assistant-dedupe', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: J({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(s.data, 'base64')); };
    const userLines = text => c.eval(`(async()=>{const r=await require('electron').ipcRenderer.invoke('company-assistant:status');return (r.chat||[]).filter(e=>e.q===${J(text)}).length})()`);
    await until(`(()=>{const b=document.getElementById('btn-company-assistant');return !!b&&b.offsetWidth>0})()`);
    await c.eval(`document.getElementById('btn-company-assistant').click()`);
    await until(`(()=>{const p=document.getElementById('company-assistant-page');return !!p&&!p.hidden})()`);
    result.checks.push('打开公司助理页');
    // 1) 界面：同一帧里回车 + 点发送按钮
    const t1 = '帮我看下今天有什么会（双触发测试）';
    await c.eval(`(()=>{const p=document.getElementById('company-assistant-page'),i=p.querySelector('[data-slot="form"] textarea');i.focus();i.value=${J(t1)};
      i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));p.querySelector('.ca-send')?.click();return true})()`);
    // 2) 主进程：同一句连收两次（模拟界面重发）
    const t2 = '再确认一下明天的安排（主进程双收测试）';
    result.ipcDouble = await c.eval(`(async()=>{const ipc=require('electron').ipcRenderer;const [a,b]=await Promise.all([ipc.invoke('company-assistant:ask',{text:${J(t2)}}),ipc.invoke('company-assistant:ask',{text:${J(t2)}})]);return {sameId:a.item.id===b.item.id}})()`);
    await _waitMs(1500);
    result.t1Lines = await userLines(t1); result.t2Lines = await userLines(t2);
    assert.equal(result.t1Lines, 1, '回车与按钮同时触发只记一条'); result.checks.push('回车+发送按钮同时触发：对话里只有 1 条');
    assert.equal(result.ipcDouble.sameId, true); assert.equal(result.t2Lines, 1, '主进程同一句连收两次只记一条'); result.checks.push('主进程 3 秒内同一句收两次：当成同一条，只记 1 条');
    await shot('1-after-double-trigger');
    // 3) 有意重发：隔 3 秒以上再发同一句，照常记
    await _waitMs(3200);
    await c.eval(`(()=>{const p=document.getElementById('company-assistant-page'),i=p.querySelector('[data-slot="form"] textarea');i.value=${J(t1)};p.querySelector('[data-slot="form"]').requestSubmit();return true})()`);
    await _waitMs(1500);
    result.t1LinesAfterResend = await userLines(t1);
    assert.equal(result.t1LinesAfterResend, 2, '隔 3 秒有意重发照常记'); result.checks.push('隔 3 秒后有意再发同一句：照常记第 2 条');
    // 4) 周边：切到别的页再回公司助理，输入框可用、对话还在
    await c.eval(`document.getElementById('btn-company-assistant').click()`); await _waitMs(600);
    await c.eval(`(()=>{const p=document.getElementById('company-assistant-page');if(!p||p.hidden)document.getElementById('btn-company-assistant').click();return true})()`);
    await until(`(()=>{const p=document.getElementById('company-assistant-page');return !!p&&!p.hidden})()`);
    result.inputUsable = await c.eval(`(()=>{const i=document.querySelector('#company-assistant-page [data-slot="form"] textarea');return !!i&&!i.disabled})()`);
    assert.ok(result.inputUsable); result.checks.push('关掉再打开公司助理页：输入框可用');
    await shot('2-after-resend');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; result.logTail = error.logTail; process.exitCode = 1;
    if (c) try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'failure.png'), Buffer.from(s.data, 'base64')); } catch {}
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub);
    if (c) await c.close();
    fs.writeFileSync(path.join(out, 'result.json'), J(result, null, 2));
    console.log(J({ passed: result.passed, checks: result.checks, error: result.error && result.error.slice(0, 600) }));
  }
})();
