'use strict';
// 提示降级批 D（D30 D33 D35 D36 D37 D41 D54 D56；D35/D36 在本版本或隔离环境没有入口时记跳过）的隔离 Hub 实测：沿用发版冒烟的启动、设置页、新建会话并发出步骤（替身 Claude，不连模型），
// 加一步切会话；再按真实点击路径触发 6 处失败，断言不弹模态（dialog[open] / .hub-dialog），只出不挡操作的报错条或右下角轻提示。
// 用法：node tests/e2e-nag-batchD-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR）
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-nag-batchd-'));
  const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(root, 'artifacts'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'workspaces'), fakeBin = path.join(home, 'fake-bin');
  for (const dir of [out, home, data, work, fakeBin, path.join(root, 'scan'), path.join(root, 'personal'), path.join(root, 'empty'),
    path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/fake-claude.ps1'), path.join(fakeBin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: work,
    // node 给替身 CodeAgent 用；其余只留系统目录，免得找到本机真实 CLI
    [pathKey]: [fakeBin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), AI_HUB_HELP_ASK_ENGINE: 'codeagent',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_BOOT_SPLASH: '1', // 打开开场动画，测 D30 播完不再弹「可以换」
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = path.join(home, 'fake-claude-trace.log');
  const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };

  const report = { ok: false, root, out, steps: [], rendererErrors: [] };
  let step = '启动';
  const pass = name => { report.steps.push({ name, ok: true, at: Date.now() }); console.log('PASS ' + name); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'nag-batchd', extraEnv: env });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url));
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* 非 JSON 帧 */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 30000) => {
      let last; for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
      throw Error(`等待超时：${what}${last ? '（' + last + '）' : ''}`);
    };
    // 真实鼠标点在控件中心；被别的元素盖住就算失败（用户点不到）
    const click = async selector => {
      const xy = await until(`(()=>{const e=document.querySelector(${j(selector)});if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return r.width&&r.height&&(h===e||e.contains(h))?{x,y}:null})()`, '可点击 ' + selector);
      // 面板滑入等动画中坐标会变：两次读到的位置一致才点
      let at = xy;
      for (let i = 0; i < 20; i++) {
        await sleep(80);
        const again = await c.eval(`(()=>{const r=document.querySelector(${j(selector)})?.getBoundingClientRect();return r?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`);
        if (again && Math.abs(again.x - at.x) < 1 && Math.abs(again.y - at.y) < 1) break;
        at = again || at;
      }
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...at });
    };
    const enter = async () => {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };

    step = '0 D30 开场动画播完不再弹「开场动画可以换」';
    const splashSeen = await until(`!!document.getElementById('boot-splash-layer')`, '开场动画出现', 20000).catch(() => false);
    if (!splashSeen) { report.d30Skipped = '开场动画没有播放'; console.log('SKIP ' + step); }
    else {
      await until(`!document.getElementById('boot-splash-layer')`, '开场动画播完', 30000);
      await sleep(2000);
      assert.equal(await c.eval(`!!document.getElementById('boot-splash-toast')`), false, 'D30 播完不该再弹右下角提示');
      assert.equal(await c.eval(`document.querySelectorAll('dialog[open], dialog.hub-dialog').length`), 0, 'D30 播完不该有模态');
      fs.writeFileSync(path.join(out, 'nag-D30-splash-done-no-toast.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      (report.shots ||= []).push(path.join(out, 'nag-D30-splash-done-no-toast.png'));
      pass(step);
    }

    step = '1 首页';
    await until(`typeof selectSession==='function' && !!window.LaunchCenter && document.readyState==='complete'`, '界面就绪', 90000);
    await click('#btn-home');
    await until(`document.querySelector('#home-create-session')?.getBoundingClientRect().width>0`, '主页新建会话按钮');
    assert.deepEqual(report.rendererErrors, [], '首页加载时界面脚本报错');
    pass(step);

    step = '2 设置页';
    await click('#btn-options');
    await until(`document.getElementById('options-settings')?.getBoundingClientRect().width>0`, '菜单展开');
    await click('#options-settings');
    await until(`!document.getElementById('config-modal').classList.contains('hidden') && !document.getElementById('config-save').disabled`, '设置弹窗打开');
    const tabs = await c.eval(`[...document.querySelectorAll('#cfg-tabs [data-cfg-tab-btn]')].filter(b=>!b.hidden).map(b=>b.dataset.cfgTabBtn)`);
    assert.ok(tabs.length >= 3, '设置页签少于 3 个：' + j(tabs));
    for (const tab of tabs) {
      await click(`#cfg-tab-${tab}`);
      await until(`document.querySelector('#cfg-tab-${tab}')?.getAttribute('aria-selected')==='true' || document.querySelector('#cfg-tab-${tab}')?.classList.contains('active')`, '切到页签 ' + tab, 5000);
    }
    await click('#config-close');
    await until(`document.getElementById('config-modal').classList.contains('hidden')`, '设置关闭');
    pass(step);

    const createSession = async () => {
    await click('#btn-home');
    await click('#home-create-session');
    await click('.new-session-option[data-kind="claude"]');
    // 公司版默认卡是经 CodeAgent 中转的公司模型；冒烟没有真 CodeAgent，点「沿用本机 CLI 配置」（有这张卡时）
    const own = '#new-session-model-cards [data-model-card="own"]';
    // 模型卡在选中工具后异步渲染（容器渲染前是隐藏的，不能拿可见性判断「没有卡」）：最多等 20 秒
    const hasOwn = await until(`!!document.querySelector(${j(own)})`, '「沿用本机 CLI 配置」模型卡', 20000).catch(() => false);
    if (hasOwn) {
      await click(own);
      await until(`document.querySelector(${j(own)})?.getAttribute('aria-checked')==='true'`, '选中沿用本机 CLI 配置', 5000);
    }
    await until(`document.querySelector('#new-session-submit')?.textContent.trim()==='创建会话'`, '创建按钮');
    const before = await c.eval(`ipcRenderer.invoke('get-sessions').then(s=>s.length)`);
    await click('#new-session-submit');
    await until(`ipcRenderer.invoke('get-sessions').then(s=>s.length>${before})`, '会话已创建');
    };
    step = '3 新建普通会话并发出';
    await createSession();
    const composer = `document.querySelector('#terminal-panel .floating-input-box')`;
    await until(`(()=>{const b=${composer};return b&&b.offsetParent!==null})()`, '会话输入框出现', 45000);
    for (const end = Date.now() + 90000; !/SessionStart exit=0/.test(traceText());) { if (Date.now() > end) throw Error('替身 CLI 没起来'); await sleep(300); }
    await sleep(1200);
    const ping = 'smoke-ping-' + Date.now();
    await click('#terminal-panel .floating-input-box');
    await c.send('Input.insertText', { text: ping });
    await enter();
    for (const end = Date.now() + 30000; !traceText().includes('prompt: ' + ping);) { if (Date.now() > end) throw Error('回车后 CLI 没收到这句（输入框按回车没发出去）'); await sleep(300); }
    await until(`!${composer}.textContent.trim()`, '发送后输入框清空', 10000);
    await until(`document.querySelector('#terminal-panel')?.textContent.includes(${j('FAKE-REPLY: ' + ping)})`, '回复显示在会话里', 45000);
    pass(step);

    const shot = async (name, wait = 300) => { await sleep(wait); const file = path.join(out, name); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); (report.shots ||= []).push(file); };
    const sid = await c.eval('activeSessionId');

    step = '4 切会话（新建第二个再切回第一个）';
    await createSession();
    report.sid2 = await until(`activeSessionId && activeSessionId!==${j(sid)} ? activeSessionId : null`, '切到第二个会话');
    await until(`(()=>{const b=${composer};return b&&b.offsetParent!==null})()`, '第二个会话输入框出现', 45000);
    await click(`.session-item[data-session-id=${j(sid)}]`);
    await until(`activeSessionId===${j(sid)} && document.querySelector('#terminal-panel')?.textContent.includes(${j('FAKE-REPLY: ' + ping)})`, '切回第一个会话并看到它的聊天', 15000);
    await shot('nag-D-switch-session.png');
    pass(step);

    const sameIpc = await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;if(!window.__nagOrigInvoke){window.__nagOrigInvoke=ipc.invoke;window.__nagFail={};ipc.invoke=function(ch,...a){const f=window.__nagFail[ch];if(f){window.__nagHits=(window.__nagHits||[]).concat(ch);return f(...a)}return window.__nagOrigInvoke.call(this,ch,...a)}}return ipc===ipcRenderer})()`);
    assert.ok(sameIpc, '界面脚本的 ipcRenderer 与 require 拿到的不是同一个对象，模拟注入不生效');
    const failIpc = (channel, kind, message) => c.eval(`(window.__nagFail[${j(channel)}]=()=>${kind === 'reject' ? `Promise.reject(new Error(${j(message)}))` : `Promise.resolve({ok:false,message:${j(message)},error:${j(message)}})`},true)`);
    const clearFail = () => c.eval(`(window.__nagFail={},window.__nagHits=[],true)`);
    const modalCount = `document.querySelectorAll('dialog[open], dialog.hub-dialog, .hub-alert').length`;
    const noModal = async what => assert.equal(await c.eval(modalCount), 0, what + '：不该出现模态框');
    const clearToasts = () => c.eval(`(document.getElementById('hub-err-toast')?.remove(),document.getElementById('gc-fork-toast')?.remove(),true)`);
    const errBar = text => until(`(()=>{const e=document.getElementById('hub-err-toast');return !!e&&e.getBoundingClientRect().width>0&&e.textContent.includes(${j(text)})})()`, '报错条出现：' + text, 10000);
    const softToast = text => until(`(()=>{const e=document.getElementById('gc-fork-toast');return !!e&&e.getBoundingClientRect().width>0&&e.textContent.includes(${j(text)})})()`, '轻提示出现：' + text, 10000);
    const esc = async () => { for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); };
    const visible = sel => c.eval(`(()=>{const e=document.querySelector(${j(sel)});return !!e&&!e.hidden&&e.getBoundingClientRect().width>0})()`);

    const hover = async sel => { const at = await until(`(()=>{const r=document.querySelector(${j(sel)})?.getBoundingClientRect();return r&&r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`, '悬停 ' + sel, 10000); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 400 }); await sleep(100); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at }); await sleep(200); }; // 先移开再移回，列表重绘后 :hover 才会重新生效

    // 轻提示约 2.6 秒自动收起，而隐藏窗口里截一张图要等下一帧、可能就超过 2.6 秒：
    // 先断言它真实出现（可见、文字对），再仅为截图暂停它的收起计时器，截完立即收起，不影响后续步骤
    const shotSoftToast = async (name, text) => {
      await softToast(text);
      await c.eval(`(()=>{const e=document.getElementById('gc-fork-toast');clearTimeout(e._hideTimer);return true})()`);
      await shot(name, 0);
      await c.eval(`(()=>{const e=document.getElementById('gc-fork-toast');if(e)e.style.display='none';return true})()`);
    };

    step = '5 D33 关闭并休眠失败 → 报错条（模拟 close-session 返回失败）';
    await clearFail(); await clearToasts();
    await failIpc('close-session', 'resolve', '关闭休眠失败（模拟）：后台进程没有应答');
    await click('.btn-close-session');
    await errBar('关闭休眠失败（模拟）');
    await noModal('D33');
    assert.equal(await c.eval(`sessions.has(${j(sid)})`), true, 'D33 失败后会话仍在');
    await shot('nag-D33-close-sleep-fail.png');
    await click('#terminal-panel .floating-input-box'); // 报错条不挡操作：输入框照样点得到
    pass(step);

    step = '6 D35 新建 AI Hub 失败 → 报错条（模拟 hub:new-instance 抛错）';
    await clearFail(); await clearToasts();
    await failIpc('hub:new-instance', 'reject', '模拟：第二个 Hub 进程没能启动');
    // 公司版裁掉了多实例（edition-trim.js multiInstance），左上角没有这个入口：记为跳过，由 D56 顶替
    if (!await visible('#btn-new-hub')) { report.d35Skipped = '本版本隐藏了「新建 AI Hub 实例」入口（multiInstance 关闭）'; console.log('SKIP ' + step + '：' + report.d35Skipped); }
    else {
    await click('#btn-new-hub');
    await errBar('新建 AI Hub 失败');
    assert.ok((await c.eval('window.__nagHits')).includes('hub:new-instance'), 'D35 应走到被模拟的通道');
    await noModal('D35');
    await until(`!document.getElementById('btn-new-hub').disabled`, '左上角图标恢复可点', 5000);
    await shot('nag-D35-new-hub-fail.png');
    pass(step);
    }

    step = '7 D37 引用会话失败 → 报错条（模拟 session-reference:list 抛错）';
    await clearFail(); await clearToasts();
    await failIpc('session-reference:list', 'reject', '模拟：会话清单读不到');
    const refSel = '#terminal-panel .fi-bridge-reference';
    if (!await visible(refSel)) {
      // 「引用会话」可能收在输入栏工具菜单里：先点开菜单
      const toolsBtn = await c.eval(`(()=>{const e=[...document.querySelectorAll('#terminal-panel button')].find(b=>/composer-tools/.test(b.className)&&b.getBoundingClientRect().width>0);return e?'#terminal-panel button.'+[...e.classList].join('.'):null})()`);
      report.d37ToolsBtn = toolsBtn;
      if (toolsBtn) { await click(toolsBtn); await sleep(400); }
    }
    if (await visible(refSel)) await click(refSel);
    else { report.d37DomClick = true; await c.eval(`document.querySelector(${j(refSel)}).click()`); }
    await errBar('读取会话清单失败');
    await noModal('D37');
    await shot('nag-D37-reference-fail.png');
    await esc();
    pass(step);

    step = '8 D36 换场景失败 → 报错条（模拟 session-reference:resolve 抛错）';
    await clearFail(); await clearToasts();
    const sceneChip = '#terminal-panel .composer-scene';
    const chipShown = await until(`(()=>{const e=document.querySelector(${j(sceneChip)});return !!e&&!e.hidden&&e.getBoundingClientRect().width>0})()`, '场景按钮', 8000).catch(() => false);
    if (!chipShown) { report.d36Skipped = '隔离环境没有可选场景，场景按钮不显示'; console.log('SKIP ' + step + '：' + report.d36Skipped); }
    else {
      await failIpc('session-reference:resolve', 'reject', '模拟：聊天记录没写出来');
      await click(sceneChip);
      await until(`document.querySelectorAll('#terminal-panel .composer-scene-popover .cs-item:not(.on)').length>0`, '场景菜单展开', 8000);
      await click('#terminal-panel .composer-scene-popover .cs-item:not(.on)');
      // 已经聊过：菜单内就地确认「新开会话并引用」（不是模态），点了才真正去换
      if (await until(`!!document.querySelector('#terminal-panel .composer-scene-popover .cs-go')`, '就地确认', 3000).catch(() => false)) await click('#terminal-panel .composer-scene-popover .cs-go');
      await errBar('换场景失败');
      await noModal('D36');
      await shot('nag-D36-scene-fail.png');
      await esc();
      pass(step);
    }

    step = '9 D41 批量休眠失败 → 报错条（模拟 suspend-idle-sessions 返回失败；开工确认框按设计保留）';
    await clearFail(); await clearToasts();
    await failIpc('suspend-idle-sessions', 'resolve', '批量休眠失败（模拟）：巡检器没有应答');
    await click('#btn-options');
    await until(`document.getElementById('options-suspend-idle')?.getBoundingClientRect().width>0`, '菜单展开');
    await click('#options-suspend-idle');
    await until(`!!document.querySelector('dialog.hub-dialog[open] .hub-button-primary')`, '巡检确认框', 15000);
    await click('dialog.hub-dialog[open] .hub-button-primary');
    await errBar('批量休眠失败（模拟）');
    await until(`${modalCount}===0`, '确认框关闭后不再弹模态', 5000);
    await noModal('D41');
    await shot('nag-D41-suspend-idle-fail.png');
    pass(step);

    step = '10 D54 侧栏目录「休眠」这组失败 → 报错条（模拟 suspend-session 返回失败）';
    await clearFail(); await clearToasts();
    // 准备：经真实 IPC 建一个目录，把第二个会话放进去（手动归档模式下「休眠」按钮挂在目录标题上）
    const folderId = await c.eval(`ipcRenderer.invoke('sidebar-folders:create',{name:'批D测试目录'}).then(r=>{const f=r.state.folders.find(x=>x.name==='批D测试目录');return ipcRenderer.invoke('sidebar-folders:assign',{key:'session:'+${j(report.sid2)},folderId:f.id}).then(a=>a.ok?f.id:Promise.reject(new Error(a.error)))})`);
    const folderSel = `.sidebar-folder[data-sidebar-folder=${j(folderId)}]`;
    await failIpc('suspend-session', 'resolve', '模拟：CLI 没有退出');
    const secAction = `${folderSel} [data-folder-action="archive"]`;
    await until(`!!document.querySelector(${j(secAction)})`, '侧栏目录标题上的休眠按钮', 10000);
    await hover(`${folderSel} .sidebar-folder-header`); // 目录按钮悬停才显示，和用户操作一致
    await click(secAction);
    await errBar('部分会话未归档'); await shot('nag-D54-sidebar-archive-fail.png');
    await noModal('D54');
    assert.ok((await c.eval('window.__nagHits')).includes('suspend-session'), 'D54 应走到被模拟的通道');
    pass(step);

    step = '11 D56 侧栏删除目录失败 → 报错条（模拟 sidebar-folders:remove 返回失败；删除确认框按设计保留）';
    await clearFail(); await clearToasts();
    await failIpc('sidebar-folders:remove', 'resolve', '模拟：目录文件被占用');
    await hover(`${folderSel} .sidebar-folder-header`);
    await click(`${folderSel} [data-folder-action="remove"]`);
    await until(`!!document.querySelector('dialog.hub-dialog[open] .hub-button-primary')`, '删除目录确认框', 10000);
    await click('dialog.hub-dialog[open] .hub-button-primary');
    await errBar('删除目录失败'); await shot('nag-D56-folder-remove-fail.png');
    await until(`${modalCount}===0`, '确认框关闭后不再弹模态', 5000);
    await noModal('D56');
    assert.ok(await c.eval(`!!document.querySelector(${j(folderSel)})`), 'D56 失败后目录仍在');
    pass(step);

    await clearFail();
    assert.deepEqual(report.rendererErrors, [], '走完核心路径后界面脚本有报错');
    report.ok = true;
  } catch (error) {
    report.failedStep = step;
    report.error = error.stack || String(error);
    if (c) { try { fs.writeFileSync(path.join(out, 'nag-batchd-failure.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch { /* 尽力截图 */ } }
    console.error(`FAIL ${step}: ${error.message}`);
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { report.exit = await gracefulQuit(hub); } catch (e) { report.exitError = e.message; if (report.ok) { report.ok = false; report.failedStep = '退出时 Hub 没收干净'; console.error('FAIL 退出时 Hub 没收干净：' + e.message); } } try { fs.writeFileSync(path.join(out, 'release-smoke-core-hub.log'), hub.log().join('\n')); } catch { /* 无日志 */ } }
    try { fs.writeFileSync(path.join(out, 'nag-batchd.json'), JSON.stringify(report, null, 2)); } catch { /* 目录不可写 */ }
    console.log(JSON.stringify({ ok: report.ok, failedStep: report.failedStep || null, steps: report.steps.length, out }));
  }
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
