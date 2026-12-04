'use strict';
// 提示降级第二批（D12 / B01 / T12）的隔离 Hub 实测：沿用发版冒烟的启动与新建会话步骤（替身 Claude，不连模型），
// 再验证：正看着的会话答完不弹桌面小卡、Hub 在后台照常弹；纯告知说明进状态行 ⓘ、带按钮的仍常驻；按键被拦改输入栏灰字。
// 用法：node tests/e2e-nag-batchB-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR）
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-nag-batchb-'));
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
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = path.join(home, 'fake-claude-trace.log');
  const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };

  const report = { ok: false, root, out, steps: [], rendererErrors: [] };
  let step = '启动';
  const pass = name => { report.steps.push({ name, ok: true, at: Date.now() }); console.log('PASS ' + name); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'nag-batchb', extraEnv: env });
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

    step = '3 新建普通会话并发出';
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

    const shot = async name => { await sleep(400); fs.writeFileSync(path.join(out, name), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
    const sid = await c.eval('activeSessionId');
    // 截下发往系统通知的内容（只截 desktop-notification:show，其余照常发）
    await c.eval(`(()=>{window.__nagSent=[];const orig=ipcRenderer.send;ipcRenderer.send=function(ch,p){if(ch==='desktop-notification:show'){window.__nagSent.push(p.sessionId);return}return orig.apply(this,arguments)}})()`);
    const say = async text => {
      await click('#terminal-panel .floating-input-box');
      await c.send('Input.insertText', { text });
      await enter();
      await until(`document.querySelector('#terminal-panel')?.textContent.includes(${j('FAKE-REPLY: ' + text)})`, '回复显示：' + text, 45000);
      await sleep(3000);
    };

    step = '5 D12 正看着的会话答完不弹桌面小卡';
    await c.eval(`document.hasFocus=()=>true`);
    await say('nag-front-' + Date.now());
    assert.deepEqual(await c.eval('window.__nagSent'), [], 'Hub 在前台且正看着这个会话：不该弹');
    await shot('nag-D12-front-no-popup.png');
    pass(step);

    step = '6 D12 Hub 在后台时照常弹';
    await c.eval(`document.hasFocus=()=>false`);
    await say('nag-back-' + Date.now());
    assert.ok((await c.eval('window.__nagSent')).includes(sid), 'Hub 在后台：应弹桌面小卡');
    await c.eval(`document.hasFocus=()=>true`);
    pass(step);

    step = '7 B01 纯说明类（连接设置冲突说明）进状态行 ⓘ，不出常驻浮条';
    const sticky = `[...document.querySelectorAll('#hub-sticky-notices *')].map(e=>e.textContent).join('|')`;
    await c.eval(`ipcRenderer.emit('session-notice', {}, { sessionId: ${j(sid)}, persistent: true, level: 'warning', message: '检测到 Claude 配置中的连接设置与 Hub 冲突（演示），本会话优先使用 Hub 选择的连接设置；原配置文件未修改。' })`);
    await until(`(()=>{const b=document.querySelector('#terminal-panel .composer-info-notes');return b&&!b.hidden&&b.getBoundingClientRect().width>0})()`, '状态行 ⓘ 出现', 10000);
    assert.ok(!(await c.eval(sticky)).includes('连接设置与 Hub 冲突'), '纯说明不该进右上角常驻浮条');
    await shot('nag-B01-info-icon.png');
    await click('#terminal-panel .composer-info-notes');
    await until(`document.querySelector('#terminal-panel .composer-info-notes-detail')?.textContent.includes('连接设置与 Hub 冲突')`, '点开 ⓘ 看到原文', 5000);
    await shot('nag-B01-info-open.png');
    await click('#terminal-panel .composer-info-notes');
    pass(step);

    step = '8 B01 要用户动手的仍做常驻浮条';
    await c.eval(`ipcRenderer.emit('session-notice', {}, { sessionId: ${j(sid)}, persistent: true, noticeKind: 'blocking', level: 'warning', message: '公司模型需要重新登录（演示）', action: 'codeagent-login' })`);
    await until(`${sticky}.includes('需要重新登录')`, '带按钮的提示进常驻浮条', 10000);
    await shot('nag-B01-sticky-action.png');
    pass(step);

    step = '8b B01 模型降级提示做常驻浮条（不进 ⓘ、不被闸门静默）';
    // 和主进程真实发法一致：只带 noticeType，不带 noticeKind，走真实提示闸门。
    await c.eval(`ipcRenderer.emit('session-notice', {}, { sessionId: ${j(sid)}, persistent: true, noticeType: 'model-downgrade', level: 'warning', message: '原模型 X 不可用，已换成 Y（演示）' })`);
    await until(`${sticky}.includes('已换成 Y')`, '模型降级提示进常驻浮条', 10000);
    assert.ok(!(await c.eval(`(document.querySelector('#terminal-panel .composer-info-notes')?.title || '').includes('已换成 Y')`)), '模型降级不该收进 ⓘ');
    await shot('nag-B01-sticky-downgrade.png');
    pass(step);

    step = '9 T12 按键被拦：输入栏灰字，不弹 toast';
    await c.eval(`(()=>{const s=sessions.get(${j(sid)});s.channelPrimary='structured';})()`);
    const toasts = `document.querySelectorAll('.toast, .hub-toast, #toast-container > *').length`;
    const toastBefore = await c.eval(toasts);
    await c.eval(`ipcRenderer.emit('channel-input-dropped', {}, { sessionId: ${j(sid)}, reason: '此刻由卡片在写，这几下按键没有送进终端（演示）' })`);
    await until(`document.querySelector('#terminal-panel .composer-status-detail')?.textContent.includes('没有送进终端')`, '输入栏灰字出现', 10000);
    assert.equal(await c.eval(toasts), toastBefore, '不再弹 toast');
    await shot('nag-T12-status-text.png');
    await until(`!document.querySelector('#terminal-panel .composer-status-detail')?.textContent.includes('没有送进终端')`, '一阵子没再被拦后灰字自动消失', 15000);
    await c.eval(`(()=>{const s=sessions.get(${j(sid)});delete s.channelPrimary;})()`);
    pass(step);

    assert.deepEqual(report.rendererErrors, [], '走完核心路径后界面脚本有报错');
    report.ok = true;
  } catch (error) {
    report.failedStep = step;
    report.error = error.stack || String(error);
    if (c) { try { fs.writeFileSync(path.join(out, 'nag-batchb-failure.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch { /* 尽力截图 */ } }
    console.error(`FAIL ${step}: ${error.message}`);
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { report.exit = await gracefulQuit(hub); } catch (e) { report.exitError = e.message; if (report.ok) { report.ok = false; report.failedStep = '退出时 Hub 没收干净'; console.error('FAIL 退出时 Hub 没收干净：' + e.message); } } try { fs.writeFileSync(path.join(out, 'release-smoke-core-hub.log'), hub.log().join('\n')); } catch { /* 无日志 */ } }
    try { fs.writeFileSync(path.join(out, 'nag-batchb.json'), JSON.stringify(report, null, 2)); } catch { /* 目录不可写 */ }
    console.log(JSON.stringify({ ok: report.ok, failedStep: report.failedStep || null, steps: report.steps.length, out }));
  }
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
