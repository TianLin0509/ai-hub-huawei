'use strict';
// 卡片模式统计行真实界面验收：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，CodeAgent 用替身
// （serve 走 tests/fixtures/codeagent-serve-fake 的脚本会话，回答带真机形状的 tokens 与思考分片）。
// 用户路径：启动中心点 CodeAgent 卡片模式 → 创建会话 → 输入「改文件」回车 → 等答完：
//   回答下方一行「上下文 · ⇡ ⇣ 缓存 · 思考 · ▸ 工具 N 条 · 时间」，不出现金额；点「▸ 工具 N 条」展开卡头的工具明细；
//   6 套主题下这一行文字与底色对比度达标（≥ 3）。
// 用法：node tests/e2e-card-stats-row-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/card-stats-row）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/card-stats-row');
const THEMES = ['codex', 'hub', 'claude', 'slate', 'dark', 'frost'];

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-stats.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-card-stats-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [home, data, out, work, path.join(work, 'src'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, 'src', 'app.js'), 'const a = 1;\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { startedAt: new Date().toISOString(), root, checks: {}, shots: [], themes: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label + ' (' + String(last).slice(0, 200) + ')');
  };
  async function clickAt(point) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(x=>x.getBoundingClientRect().width>0).pop();if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await clickAt(point);
  }
  const INPUT = '.terminal-panel.active .floating-input-box, .floating-input-box';
  const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  async function sendText(text) {
    await click(INPUT); await sleep(150);
    await cdp.send('Input.insertText', { text }); await sleep(200);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  }
  async function shot(name, clip) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    const file = path.join(out, '20261206-m3-' + name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  const FOOT = `[...document.querySelectorAll('.turn-card .turn-foot-meta')].filter(x=>x.getBoundingClientRect().width>0).pop()`;

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'card-stats-row', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await until('!!document.querySelector(".new-session-option[data-kind=\\"codeagent\\"]")', 'codeagent tile');
    await click('.new-session-option[data-kind="codeagent"]');
    await sleep(600);
    await cdp.eval(`(()=>{const s=document.querySelector('#new-session-run-mode');if(s&&s.value!=='serve'){s.value='serve';s.dispatchEvent(new Event('change',{bubbles:true}));}return s?s.value:null;})()`);
    await sleep(400);
    await cdp.eval(`(()=>{const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${JSON.stringify(work)};i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}return !!i;})()`);
    await click('#new-session-submit');
    await until(`!!(${visibleInput})`, 'input box', 60000);
    await sleep(1500);

    await sendText('请改文件，看统计行');
    await until(`document.body.innerText.includes('已把 src/app.js 里的 a 改成 2')`, 'edit reply', 30000);
    const footText = await until(`(()=>{const f=${FOOT};return f&&/上下文/.test(f.innerText)?f.innerText.replace(/\\s+/g,' ').trim():null;})()`, 'stats row with context', 30000);
    await sleep(800);
    const final = await cdp.eval(`(()=>{const f=${FOOT};const card=f.closest('.turn-card');const r=f.getBoundingClientRect();const box=document.querySelector('.floating-input-box');const b=box?box.getBoundingClientRect():null;
      return {text:f.innerText.replace(/\\s+/g,' ').trim(),rect:{x:r.x,y:r.y,w:r.width,h:r.height},card:(()=>{const c=card.getBoundingClientRect();return {x:c.x,y:c.y,w:c.width,h:c.height};})(),
        inputTop:b?b.top:null,headSpeed:!!card.querySelector('.turn-head .turn-speed'),docScroll:document.documentElement.scrollHeight>window.innerHeight};})()`);
    report.checks.footText = final.text;
    report.checks.has = Object.fromEntries(['上下文', '⇡', '⇣', '缓存', '思考', '工具', ':'].map(k => [k, final.text.includes(k)]));
    report.checks.noMoney = !final.text.includes('$');
    report.checks.notOverInput = final.inputTop == null || final.rect.y + final.rect.h <= final.inputTop + 1;
    report.checks.docScroll = final.docScroll;
    await shot('统计行-浅色-1440x900');
    await shot('统计行-浅色-特写', { x: Math.max(0, final.card.x - 10), y: Math.max(0, final.rect.y - 160), width: Math.min(1440, final.card.w + 20), height: 200 });

    await click('.turn-card [data-foot-tools]');
    const opened = await until(`(()=>{const f=${FOOT};const d=f&&f.closest('.turn-card').querySelector('.turn-head details.chat-process');return d&&d.open;})()`, 'tools expanded', 5000).catch(() => false);
    report.checks.toolsExpand = !!opened;
    await shot('点工具N条后展开明细-1440x900');
    // 再点一次收起，箭头变回 ▸
    await click('.turn-card [data-foot-tools]');
    const closed = await until(`(()=>{const f=${FOOT};const d=f&&f.closest('.turn-card').querySelector('.turn-head details.chat-process');const b=f&&f.querySelector('[data-foot-tools]');return d&&!d.open&&b&&b.textContent.trim().startsWith('▸')&&b.getAttribute('aria-expanded')==='false';})()`, 'tools collapsed', 5000).catch(() => false);
    report.checks.toolsCollapse = !!closed;

    for (const theme of THEMES) {
      await cdp.eval(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
      await sleep(500);
      const stat = await cdp.eval(`(()=>{
        const f=${FOOT};const parse=c=>{const m=c.match(/[\\d.]+/g)||[];return m.map(Number);};
        const lum=([r,g,b])=>{const t=[r,g,b].map(v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);});return 0.2126*t[0]+0.7152*t[1]+0.0722*t[2];};
        const bgOf=e=>{for(let x=e;x;x=x.parentElement){const c=parse(getComputedStyle(x).backgroundColor);if(c.length>=3&&(c[3]===undefined||c[3]>0.5))return c.slice(0,3);}return [255,255,255];};
        const items=[...f.querySelectorAll('span:not(.sep), button')].filter(e=>e.innerText.trim()&&e.children.length===0);
        return items.map(e=>{const fg=parse(getComputedStyle(e).color).slice(0,3),bg=bgOf(e);const a=lum(fg),b=lum(bg);return {text:e.innerText.trim().slice(0,20),ratio:Math.round(((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05))*100)/100};});
      })()`);
      const min = Math.min(...stat.map(s => s.ratio));
      report.themes.push({ theme, min, items: stat });
      // 每个主题拍整屏（裁剪截图在隐藏窗口里偶发超时）；超时重试一次。
      try { await shot(`统计行-主题-${theme}-1440x900`); } catch { await sleep(1500); await shot(`统计行-主题-${theme}-1440x900`); }
    }
    report.checks.contrastOk = report.themes.every(t => t.min >= 3);
    report.ok = Object.values(report.checks.has).every(Boolean) && report.checks.noMoney && report.checks.toolsExpand && report.checks.toolsCollapse && report.checks.notOverInput && report.checks.contrastOk;
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    try { await shot('error'); } catch { /* 截不到就算了 */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.quitError = e.message; }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261206-m3-card-stats-row-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks, themes: report.themes.map(t => `${t.theme}:${t.min}`), error: report.error ? String(report.error).split('\n')[0] : undefined }));
  if (!report.ok) process.exitCode = 1;
}
main();
