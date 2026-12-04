'use strict';
// 结构化 Claude 的「/effort <档>」与「停止时排队的话放回输入框」隔离实例实测（1440×900，隐藏窗口）。
// 真实主进程原生驱动 + 协议夹具（tests/fixtures/claude-stream.js --fixture=steer，不调模型），界面按同事的操作路径：
// 输入框打字回车发 /effort max → 思考档显示 max；发一句开工 → 跑着时再打两句（插话）→ 点 ■ 停止 → 两句按顺序回到输入框；
// 周边：停止后再发一句照常完成；切到别的会话再切回来，输入框内容还在。
//   node tests/e2e-structured-effort-stop-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/structured-effort-stop');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-effort-stop-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  const proj = path.join(work, 'proj');
  for (const p of [dataDir, proj, path.join(root, 'claude')]) fs.mkdirSync(p, { recursive: true });
  const result = { ok: false, steps: [], screenshots: [], fixture: '隔离 Hub（隐藏窗口）+ 真实主进程结构化 Claude 驱动 + 协议夹具 claude-stream.js steer 模式；不登录、不调模型' };
  const record = () => fs.writeFileSync(path.join(out, '20261204-m20-effort-stop-结果.json'), JSON.stringify(result, null, 2));
  const step = text => { result.steps.push(text); record(); console.log('PASS ' + text); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'effort-stop', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_CLAUDE_STREAM_FIXTURE: path.join(repo, 'tests', 'fixtures', 'claude-stream.js'),
      CLAUDE_HUB_CLAUDE_FIXTURE_MODE: 'steer', CLAUDE_HUB_FIXTURE_TOOL_MS: '20000',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 页面还没好 */ } await _waitMs(150); } throw Error('timeout: ' + label); };
    const shot = async name => { await _waitMs(600); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261204-m20-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); result.screenshots.push(file); record(); };
    await until(`document.readyState==='complete' && typeof selectSession==='function'`, 'renderer ready');

    const sid = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'claude',opts:{cwd:${JSON.stringify(proj)},title:'结构化 · 停止与思考档',channelPrimary:'structured',channelRuntime:'structured',effort:'low',model:'claude-opus-5-5'}});return r?.id||r?.session?.id||r?.sessionId||''})()`);
    assert.ok(sid, 'session created');
    const S = JSON.stringify(sid);
    await until(`sessions.get(${S})?.runtimeBackend==='claude-stream-json'`, 'structured claude');
    await c.eval(`selectSession(${S})`);
    await until(`activeSessionId===${S}`, 'active');
    try { await c.eval(`applyViewMode('card')`); } catch {}
    const box = `document.querySelector('.floating-input-bar[data-session-id=${JSON.stringify(sid).replace(/"/g, '\\"')}] .floating-input-box')`;
    const boxSel = `.floating-input-bar[data-session-id="${sid}"] .floating-input-box`;
    await until(`!!document.querySelector(${JSON.stringify(boxSel)})`, 'composer');
    const boxText = () => c.eval(`readContenteditablePlainText(document.querySelector(${JSON.stringify(boxSel)}))`);
    // 真实输入：聚焦输入框 → 逐字插入 → 回车。
    const type = async text => {
      await c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(boxSel)});b.focus();placeCaretAtContenteditableEnd?.(b);})()`);
      await c.send('Input.insertText', { text });
      await _waitMs(150);
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };
    void box;

    // ① /effort max：输入框里打字回车，引擎确认后会话元数据与界面思考档都是 max。
    const before = await c.eval(`sessions.get(${S}).effort||''`);
    await type('/effort max');
    await until(`sessions.get(${S}).effort==='max'`, 'effort meta max', 20000);
    step(`输入框发 /effort max：会话思考档 ${before || '(默认)'} → max（引擎确认后同步）`);
    const chip = await c.eval(`[...document.querySelectorAll('button,span,div')].filter(n=>n.offsetParent&&/思考|effort/i.test(n.title||'')).map(n=>n.textContent.trim()).filter(Boolean).slice(0,3).join(' | ')`);
    result.effortChip = chip; record();
    await shot('1-effort-max');

    // ② 发一句开工（夹具跑 20 秒工具），跑着时再打两句（插话），点 ■ 停止。
    await c.eval('window.__t0=Date.now()');
    await type('先跑一遍测试');
    await until(`sessions.get(${S}).nativeRuntime?.state==='running'`, 'turn running', 20000);
    result.runningAt = await c.eval('Date.now()-window.__t0');
    await _waitMs(800);
    await type('顺便看下日志 A1');
    await _waitMs(300);
    await type('再加一条 B2');
    await _waitMs(500);
    await shot('2-running-with-steers');
    const stopSel = `.floating-input-bar[data-session-id="${sid}"] .floating-input-stop`;
    await until(`!!document.querySelector(${JSON.stringify(stopSel)})`, 'stop button');
    await c.eval(`(()=>{const o=ipcRenderer.invoke.bind(ipcRenderer);window.__inv=[];ipcRenderer.invoke=async(ch,a)=>{const r=await o(ch,a);if(/interrupt|steer|stop/i.test(ch))window.__inv.push([ch,JSON.stringify(r).slice(0,300)]);return r;};})()`);
    result.beforeStop = await c.eval(`JSON.stringify({state:sessions.get(${S}).nativeRuntime?.state,rev:sessions.get(${S}).nativeRuntime?.revision,t:Date.now()-window.__t0})`);
    await c.eval(`document.querySelector(${JSON.stringify(stopSel)}).click()`);
    await _waitMs(1500);
    result.stopCalls = await c.eval(`JSON.stringify(window.__inv)`); result.afterStop = await c.eval(`JSON.stringify({state:sessions.get(${S}).nativeRuntime?.state,c:sessions.get(${S}).nativeRuntime?.cancellation,r:sessions.get(${S}).nativeRuntime?.returnedToInput})`); record();
    await until(`/顺便看下日志 A1[\\s\\S]*再加一条 B2/.test(readContenteditablePlainText(document.querySelector(${JSON.stringify(boxSel)})))`, 'returned to composer', 15000);
    const returned = await boxText();
    step('点 ■ 停止：跑着时打的两句按发出顺序回到输入框：' + JSON.stringify(returned));
    const toast = await c.eval(`[...document.querySelectorAll('.toast,[class*=toast]')].map(n=>n.textContent.trim()).filter(t=>/放回输入框/.test(t)).join(' | ')`);
    result.toast = toast; record();
    if (toast) step('提示条：' + toast);
    await shot('3-stopped-returned');
    await until(`['interrupted','idle','completed'].includes(sessions.get(${S}).nativeRuntime?.state)`, 'stopped', 15000);
    step('本轮已停：状态 ' + await c.eval(`sessions.get(${S}).nativeRuntime?.state`));

    // ③ 周边：停止后清空输入框再发一句，照常完成（会话没被卡住，放回的话也没被自动发出）。
    await c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(boxSel)});replaceContenteditableText(b,'');saveFloatingInputDraft(${S},b);})()`);
    const turnsBefore = await c.eval(`sessions.get(${S}).nativeRuntime?.revision||0`);
    await type('停止后再问一句');
    await until(`sessions.get(${S}).nativeRuntime?.state==='running'`, 'second turn running', 20000);
    await until(`['completed','idle'].includes(sessions.get(${S}).nativeRuntime?.state)`, 'second turn done', 45000);
    step('停止后再发一句：照常跑完（状态 ' + await c.eval(`sessions.get(${S}).nativeRuntime?.state`) + '），revision ' + turnsBefore + ' → ' + await c.eval(`sessions.get(${S}).nativeRuntime?.revision`));
    await shot('4-after-stop-next-turn');

    // ④ 周边：输入框留一句草稿，切到别的会话再切回来，草稿还在；思考档仍是 max。
    await c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(boxSel)});b.focus();})()`);
    await c.send('Input.insertText', { text: '切走前的草稿 C3' });
    await _waitMs(300);
    const other = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'另一个会话'}});return r?.id||r?.session?.id||r?.sessionId||''})()`);
    await until(`sessions.has(${JSON.stringify(other)})`, 'other session');
    await c.eval(`selectSession(${JSON.stringify(other)})`);
    await until(`activeSessionId===${JSON.stringify(other)}`, 'switched away');
    await _waitMs(500);
    await c.eval(`selectSession(${S})`);
    await until(`activeSessionId===${S}`, 'switched back');
    await until(`/切走前的草稿 C3/.test(readContenteditablePlainText(document.querySelector(${JSON.stringify(boxSel)})))`, 'draft kept', 8000);
    assert.equal(await c.eval(`sessions.get(${S}).effort`), 'max');
    step('切到别的会话再切回：草稿还在，思考档仍是 max');
    await shot('5-switch-back');
    result.ok = true; record();
    console.log(JSON.stringify({ ok: true, steps: result.steps.length, out }));
  } catch (error) {
    result.error = String(error.stack || error);
    try { result.debug = await c.eval(`(()=>{const s=sessions.get([...sessions.keys()].find(k=>sessions.get(k).kind==='claude'));return JSON.stringify({rt:s?.nativeRuntime&&{state:s.nativeRuntime.state,returned:s.nativeRuntime.returnedToInput,cancellation:s.nativeRuntime.cancellation},box:[...document.querySelectorAll('.floating-input-box')].map(b=>b.textContent)})})()`); } catch {}
    record();
    try { fs.writeFileSync(path.join(out, '20261204-m20-effort-stop-hub-log.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    console.error(error); process.exitCode = 1;
  } finally {
    try { c?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
})();
