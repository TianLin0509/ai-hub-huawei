'use strict';
// 发版冒烟·刚就绪就新建（2026-12-13 体检，总负责人 #1509）：开机后马上新建会话是用户每天的第一步。
// 体检在绿区真机看到：Hub 刚就绪就点「创建会话」偶尔 30 秒没有任何反应（按钮不动、没有会话、没有提示）。这条冒烟按这个节奏走：
//   1. 界面一就绪（不等别的）就打开启动中心，选 CodeAgent（替身）点「创建」：从按钮收到点击起 0.5 秒内必须出现进度（禁用或带「…」的文字），
//      60 秒内要么建出会话、要么出现看得见的报错或安装说明——不许静默；
//   2. 再让安装检测卡住 40 秒（开局时它排在执行策略探测后面，慢的时候十几秒；修前这时按钮一动不动、之后的点击全被吞掉），
//      选 CodeAgent 点「创建」：0.5 秒内仍须有进度，30 秒内建出会话、给出报错或弹出安装说明；
//   3. 紧接着选 Claude Code（替身 CLI）点「创建」：同样 0.5 秒内有进度，会话必须建出来。
// HUB_SMOKE_EXE=<装好的 AI Hub Community.exe>：用安装包跑（发版准入要用这次要发的包）；不给就用当前代码树。
// 由 scripts/release-smoke.js 调度；也可单独跑：node tests/e2e-release-smoke-launch-early-cdp.js
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { revealLaunchControl } = require('./helpers/launch-f1-open');

const REPO = path.resolve(__dirname, '..');
const exe = process.env.HUB_SMOKE_EXE || '';
const FEEDBACK_MS = 500;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-smoke-early-'));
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
    [pathKey]: [fakeBin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');

  const report = { ok: false, root, out, exe: exe || null, steps: [], rendererErrors: [] };
  let step = '启动';
  const pass = (name, extra = {}) => { report.steps.push({ name, ok: true, at: Date.now(), ...extra }); console.log('PASS ' + name + (Object.keys(extra).length ? ' ' + j(extra) : '')); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'release-smoke-launch-early', extraEnv: env,
      ...(exe ? { executablePath: exe, cwd: path.dirname(exe) } : {}) });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* 非 JSON 帧 */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 30000) => {
      let last; for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(100); }
      throw Error(`等待超时：${what}${last ? '（' + last + '）' : ''}`);
    };
    // 真实鼠标点在控件中心；被别的元素盖住就算失败（用户点不到）
    const click = async selector => {
      const at = await until(`(()=>{const e=document.querySelector(${j(selector)});if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, '可点：' + selector, 20000);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...at });
    };
    const openLaunch = async () => {
      const opener = await until(`['#btn-new-more','#home-create-session','#btn-new'].find(s=>{const e=document.querySelector(s);return e&&!e.disabled&&e.getBoundingClientRect().width>0})||''`, '新建会话入口', 30000);
      // 偶发「点了没打开」（393 车测 5 轮里 1 次）没留下现场、定不了因：记下点击落在谁身上、早期点击怎么收尾，失败时一起写进报错。
      await c.eval(`(()=>{const L=window.__smokeOpen=[];const t=e=>e&&e.nodeType===1?e.tagName.toLowerCase()+(e.id?'#'+e.id:''):'';
        const E=()=>{const k=window.__hubEarlyClicks;return k?{ready:k.ready(),pending:k.pending(),outcome:k.outcome()}:null};
        for(const n of ['mousedown','mouseup','click'])window.addEventListener(n,e=>{if(L.length<12)L.push([Math.round(performance.now()),n,t(e.target),!!(e.target.closest&&e.target.closest(${j(opener)})),E()])},true);return 1})()`);
      await click(opener);
      try {
        await until(`!!document.querySelector('.new-session-option')&&document.querySelector('.new-session-option').getBoundingClientRect().width>0`, '启动中心打开', 15000);
      } catch (error) {
        const scene = await c.eval(`(()=>{const m=document.getElementById('new-session-menu'),b=document.querySelector(${j(opener)}),k=window.__hubEarlyClicks,r=b&&b.getBoundingClientRect();
          return {now:Math.round(performance.now()),events:window.__smokeOpen,menu:m&&m.style.display,early:k&&{ready:k.ready(),pending:k.pending(),outcome:k.outcome()},
            button:r&&[r.x,r.y,r.width,r.height].map(Math.round),options:document.querySelectorAll('.new-session-option').length,dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>d.id)}})()`).catch(e => ({ evalError: e.message }));
        report.openScene = { opener, ...scene };
        error.message += ' 现场：' + j(report.openScene);
        throw error;
      }
    };
    // 点「创建」后按钮必须在 FEEDBACK_MS 内出现进度（禁用，或换成「检查 CodeAgent…」「检查内存…」这类带「…」的文字）。
    // 在页面里计时：从按钮收到 click 事件起，到按钮第一次变化为止（MutationObserver 不依赖重绘，隐藏窗口也准）。
    const armFeedback = () => c.eval(`(()=>{window.__smokeFb={click:null,change:null,txt:'',log:[],last:''};
      if(!window.__smokeFbOn){window.__smokeFbOn=1;
        document.addEventListener('click',e=>{const F=window.__smokeFb;if(F&&F.click===null&&e.target&&e.target.closest&&e.target.closest('#new-session-submit'))F.click=performance.now();},true);
        new MutationObserver(()=>{const F=window.__smokeFb,b=document.getElementById('new-session-submit');if(!F||F.click===null||!b)return;
          const t=(b.textContent||'').trim();const sig=(b.disabled?'D|':'E|')+t.slice(0,24);if(sig!==F.last&&F.log.length<60){F.last=sig;F.log.push([Math.round(performance.now()-F.click),sig]);}
          if(F.change===null&&(b.disabled||t.includes('…'))){F.change=performance.now();F.txt=t.slice(0,24);}})
          .observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['disabled']});}
      return 1})()`);
    const clickCreateExpectFeedback = async label => {
      await until(`(()=>{const s=document.querySelector('#new-session-submit');return !!s&&!s.disabled})()`, label + '：创建按钮可点', 30000);
      await armFeedback();
      await click('#new-session-submit');
      const fb = await until(`(()=>{const F=window.__smokeFb;return F&&F.change!==null?{ms:Math.round(F.change-F.click),txt:F.txt}:null})()`, label + '：按钮进度', 1500).catch(() => null);
      assert.ok(await c.eval(`window.__smokeFb.click!==null`), `${label}：点击没有落到「创建」按钮上`);
      assert.ok(fb && fb.ms <= FEEDBACK_MS, `${label}：点「创建」后 ${FEEDBACK_MS} 毫秒内按钮没有任何进度（${fb ? '实测 ' + fb.ms + ' 毫秒' : '1.5 秒内都没有'}）——用户会以为没点上`);
      return fb;
    };
    const sessionCount = () => c.eval(`ipcRenderer.invoke('get-sessions').then(s=>s.length)`);
    const launchOpen = () => c.eval(`!!document.querySelector('.new-session-option')&&document.querySelector('.new-session-option').getBoundingClientRect().width>0`);
    const errorText = () => c.eval(`(()=>{const e=document.getElementById('new-session-error');return e&&!e.hidden&&e.getBoundingClientRect().width>0?e.textContent.trim():''})()`);
    // 看得见的结果：建出会话、启动中心里新出现的报错（#new-session-error）、或 CodeAgent 安装说明弹窗（dialog#codeagent-install-guide）。
    const outcomeOf = (before, errBefore) => `(async()=>{const n=(await ipcRenderer.invoke('get-sessions')).length;if(n>${before})return 'session';
        const e=document.getElementById('new-session-error');const t=e&&!e.hidden&&e.getBoundingClientRect().width>0?e.textContent.trim():'';if(t&&t!==${j(errBefore)})return 'error:'+t.slice(0,60);
        if(document.querySelector('dialog#codeagent-install-guide[open]'))return 'guide';
        return '';})()`;
    const escape = async () => {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await sleep(400);
    };
    const closeGuide = () => c.eval(`(()=>{const d=document.querySelector('dialog#codeagent-install-guide[open]');if(d)d.close();return !!d})()`);
    const createCodeagent = async (label, ms) => {
      if (!(await launchOpen())) await openLaunch();
      await click('.new-session-option[data-kind="codeagent"]');
      const before = await sessionCount(), errBefore = await errorText();
      const fb = await clickCreateExpectFeedback(label);
      return { fb, wait: () => until(outcomeOf(before, errBefore), `${label}：${ms / 1000} 秒内建出会话、给出报错或弹出安装说明`, ms) };
    };

    step = '1 刚就绪就新建 CodeAgent 会话';
    await until(`typeof selectSession==='function' && !!window.LaunchCenter && document.readyState==='complete'`, '界面就绪', 90000);
    const readyAt = Date.now();
    await openLaunch();
    // 成员版启动中心必有 CodeAgent；没有就是这条冒烟测不了，直接判失败。
    assert.ok(await c.eval(`!!document.querySelector('.new-session-option[data-kind="codeagent"]')`), '启动中心里没有 CodeAgent 选项');
    const first = await createCodeagent('CodeAgent', 60000);
    const outcome1 = await first.wait();
    pass(step, { sinceReadyMs: Date.now() - readyAt, feedbackMs: first.fb.ms, feedback: first.fb.txt, outcome: String(outcome1).slice(0, 80) });
    // 不论结果如何都回到主页，下一步重新打开启动中心（重新打开会再查一次安装，下一步要拖慢的就是这一次）。
    await closeGuide();
    if (await launchOpen()) await escape();

    step = '2 CodeAgent 安装检测卡住时点创建';
    // 让本页之后的安装检测（community:setup）晚 40 秒才返回，只拖慢这一项，走完恢复；记下拦到几次，确认这次点击确实碰上了拖慢。
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;ipc.__smokeInvoke=ipc.__smokeInvoke||ipc.invoke;const orig=ipc.__smokeInvoke.bind(ipc);window.__smokeStallHits=0;
      ipc.invoke=(ch,...a)=>{if(ch!=='community:setup')return orig(ch,...a);window.__smokeStallHits++;return new Promise((ok,no)=>setTimeout(()=>orig(ch,...a).then(ok,no),40000));};return 1})()`);
    try {
      const t0 = Date.now();
      const second = await createCodeagent('CodeAgent（安装检测卡住）', 30000);
      const hits = await c.eval('window.__smokeStallHits');
      assert.ok(hits >= 1, '拖慢没生效（安装检测在注入前已在途），这一步没测到检测慢的情况');
      const outcome2 = await second.wait();
      // 拦截次数只说明有模块碰上了拖慢；再看按钮：第一段进度（如「检查 CodeAgent…」）至少挂了 3 秒，才算这次点击确实在等被拖慢的检测。
      const log = await c.eval('window.__smokeFb.log');
      const head = String(second.fb.txt).slice(0, 5);
      const left = log.find(([t, sig]) => t >= second.fb.ms && !sig.slice(2).startsWith(head));
      assert.ok(!left || left[0] >= 3000, `拖慢没作用到这次点击：第一段进度「${second.fb.txt}」${left ? left[0] : '?'} 毫秒就结束了（按钮变化 ${j(log.slice(0, 8))}）`);
      pass(step, { feedbackMs: second.fb.ms, feedback: second.fb.txt, stallHits: hits, firstPhaseMs: left ? left[0] : null, outcomeMs: Date.now() - t0, outcome: String(outcome2).slice(0, 80) });
    } finally {
      await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;if(ipc.__smokeInvoke){ipc.invoke=ipc.__smokeInvoke;delete ipc.__smokeInvoke}return 1})()`).catch(() => {});
    }
    await closeGuide();
    if (await launchOpen()) await escape();

    step = '3 紧接着新建 Claude Code 会话';
    if (!(await launchOpen())) await openLaunch();
    // 检测结果回来时卡片会移位，按坐标点可能点空：点完核对选中了没有，没中再点（最多 3 次）。
    for (let i = 1; i <= 3; i += 1) {
      await click('.new-session-option[data-kind="claude"]');
      if (await until(`!!document.querySelector('.new-session-option[data-kind="claude"]')?.classList.contains('selected')`, '选中 Claude Code', 3000).then(() => true, () => false)) break;
      console.log(`第 ${i} 次没点中 Claude Code，重新点`);
    }
    const own = '#new-session-model-cards [data-model-card="own"]';
    const hasOwn = await until(`!!document.querySelector(${j(own)})`, '「沿用本机 CLI 配置」模型卡', 20000).catch(() => false);
    if (hasOwn) {
      await revealLaunchControl(c, own, click);
      await click(own);
      await until(`document.querySelector(${j(own)})?.getAttribute('aria-checked')==='true'`, '选中沿用本机 CLI 配置', 5000);
    }
    const before2 = await sessionCount();
    const fb2 = await clickCreateExpectFeedback('Claude Code');
    await until(`ipcRenderer.invoke('get-sessions').then(s=>s.length>${before2})`, 'Claude Code：会话已创建', 60000);
    pass(step, { feedbackMs: fb2.ms, feedback: fb2.txt });

    assert.deepEqual(report.rendererErrors, [], '走完后界面脚本有报错');
    report.ok = true;
  } catch (error) {
    report.failedStep = step;
    report.error = error.stack || String(error);
    if (c) { try { fs.writeFileSync(path.join(out, 'release-smoke-launch-early-failure.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch { /* 尽力截图 */ } }
    console.error(`FAIL ${step}: ${error.message}`);
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { report.exit = await gracefulQuit(hub); } catch (e) { report.exitError = e.message; if (report.ok) { report.ok = false; report.failedStep = '退出时 Hub 没收干净'; console.error('FAIL 退出时 Hub 没收干净: ' + e.message); } } }
    try { fs.writeFileSync(path.join(out, 'release-smoke-launch-early.json'), JSON.stringify(report, null, 2)); } catch { /* 目录不可写 */ }
    console.log(JSON.stringify({ ok: report.ok, failedStep: report.failedStep || null, steps: report.steps.length, out }));
  }
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
