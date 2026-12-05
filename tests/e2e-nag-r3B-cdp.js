'use strict';
// 牛皮癣第三轮 R3B 的隔离 Hub 实测（替身 Claude，不连模型）：发消息、重发失败红字成功后消失、号池共享暂停提示条恢复后收起、
// 设置页地址变化一行小字、切会话。用法：node tests/e2e-nag-r3B-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR）
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-nag-r3b-'));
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
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'nag-r3b', extraEnv: env });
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
    step = '4 B35 重发失败留红字，再次重发成功后红字消失';
    const card = `[...document.querySelectorAll('#terminal-panel .turn-card')].filter(e=>e.querySelector('[data-action="regen"]')).pop()`;
    await until(`!!(${card})`, '回答卡片上的「重新生成…」', 20000);
    await c.eval(`(()=>{window.__r3bSend=0;const orig=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=(ch,...a)=>{if(ch==='session:send-prompt'){window.__r3bSend++;return Promise.resolve(window.__r3bSend===1?{ok:false,notSent:true,message:'消息未发送：CLI 暂时不能接收输入（演示）'}:{ok:true})}return orig(ch,...a)};turnCardRenderer.confirmCardResend=async()=>true;})()`);
    await c.eval(`(${card}).querySelector('[data-action="regen"]').click()`);
    await until(`(${card}).querySelector('.native-card-send-error')?.textContent.includes('演示')`, '重发失败红字出现', 10000);
    const red = await c.eval(`getComputedStyle((${card}).querySelector('.native-card-send-error')).color`);
    await c.eval(`(${card}).scrollIntoView({block:'center'})`);
    await shot('20261205-r3B-m41-B35-resend-failed.png');
    await c.eval(`(${card}).querySelector('[data-action="regen"]').click()`);
    await until(`!document.querySelector('#terminal-panel .native-card-send-error') && window.__r3bSend===2`, '重发成功后红字消失', 10000);
    await shot('20261205-r3B-m41-B35-resend-ok-cleared.png');
    report.b35Color = red;
    pass(step);

    step = '5 B04 号池共享暂停提示条：恢复后自动收起';
    const sticky = `[...document.querySelectorAll('#hub-sticky-notices > *')].map(e=>e.dataset.text).join('|')`;
    await c.eval(`ipcRenderer.emit('session-notice', {}, { message: '号池内网共享暂停：共享端口已被其他程序占用；关闭共享后换一个端口。Hub 每 30 秒自动重试，同事暂时连不上。（演示）', level: 'warning', persistent: true, noticeKind: 'blocking', noticeKey: 'lan-pool:host-error' })`);
    await until(`${sticky}.includes('号池内网共享暂停')`, '共享暂停提示条出现', 10000);
    await shot('20261205-r3B-m41-B04-paused.png');
    await c.eval(`ipcRenderer.emit('session-notice', {}, { message: '号池内网共享已自动恢复。', level: 'info', persistent: false, noticeKind: 'auto', dismissKey: 'lan-pool:host-error' })`);
    await until(`!${sticky}.includes('号池内网共享暂停')`, '恢复后提示条收起', 5000);
    await shot('20261205-r3B-m41-B04-recovered.png');
    pass(step);

    step = '6 B41 设置页地址变化只留一行小字（真实样式、模拟状态）';
    await c.eval(`(()=>{const v=require(['.','lan-pool-view'].join('/'));const d=document.createElement('dialog');d.id='r3b-lan';d.className='lp-dialog company-api-dialog';d.style.cssText='width:900px;max-height:none';
      d.innerHTML='<div class="lp-body">'+v.hostPanel({host:{enabled:true,port:18766,bindAddress:'10.9.8.8',interfaces:['10.9.8.8'],addresses:['http://10.9.8.8:18766'],members:[]},gateway:{running:true},stats:null,health:{phase:'serving',error:'',addressChanged:{from:'10.9.8.7',to:'10.9.8.8'}}})+'</div>';document.body.appendChild(d);d.showModal();})()`);
    await until(`!!document.querySelector('#r3b-lan [data-lan-address-changed]')`, '设置页地址变化一行字', 5000);
    assert.equal(await c.eval(`document.querySelectorAll('#r3b-lan .lp-banner').length`), 0, '地址变化不再是横条');
    await shot('20261205-r3B-m41-B41-settings-address.png');
    await c.eval(`document.getElementById('r3b-lan').close();document.getElementById('r3b-lan').remove()`);
    pass(step);

    step = '7 周边：切到主页再切回会话';
    await click('#btn-home');
    await until(`document.querySelector('#home-create-session')?.getBoundingClientRect().width>0`, '主页');
    await c.eval(`selectSession(${j(sid)})`);
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, '切回会话输入框可见', 15000);
    await shot('20261205-r3B-m41-switch-back.png');
    pass(step);

    assert.deepEqual(report.rendererErrors, [], '走完核心路径后界面脚本有报错');
    report.ok = true;
  } catch (error) {
    report.failedStep = step;
    report.error = error.stack || String(error);
    if (c) { try { fs.writeFileSync(path.join(out, '20261205-r3B-m41-failure.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch { /* 尽力截图 */ } }
    console.error(`FAIL ${step}: ${error.message}`);
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { report.exit = await gracefulQuit(hub); } catch (e) { report.exitError = e.message; if (report.ok) { report.ok = false; report.failedStep = '退出时 Hub 没收干净'; console.error('FAIL 退出时 Hub 没收干净：' + e.message); } } try { fs.writeFileSync(path.join(out, 'release-smoke-core-hub.log'), hub.log().join('\n')); } catch { /* 无日志 */ } }
    try { fs.writeFileSync(path.join(out, '20261205-r3B-m41.json'), JSON.stringify(report, null, 2)); } catch { /* 目录不可写 */ }
    console.log(JSON.stringify({ ok: report.ok, failedStep: report.failedStep || null, steps: report.steps.length, out }));
  }
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
