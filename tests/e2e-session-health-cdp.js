'use strict';
// 会话「详细信息 · 体检」真实界面验收（2026-12-11）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，CodeAgent 用替身
// （serve 走 tests/fixtures/codeagent-serve-fake；「跑测试」那一轮有一条失败的 npm test）。
// 用户路径：建 CodeAgent 卡片会话 → 发「改文件」「跑测试」→ 右键会话「详细信息 · 体检」→ 一屏看完（1440×900、1280×800 无滚动）
//   → 错误轮旁「问问 Agent」点下立刻「发送中…」、随后「已发给 Agent」，会话里出现这条排查提问 → 侧栏「详细信息」行尾「体检」也能打开
//   → 打开一键反馈，附带清单里有「本会话开发者指标」；拦下外发，用同一 slimFeedback 生成附件正文，检查已脱敏。
// 用法：node tests/e2e-session-health-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/session-health）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { slimFeedback, leakCheck } = require('../core/hub-feedback-slim');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/session-health');
const TAG = '20261211-m12-体检';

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
  const js = path.join(dir, 'codeagent-standin-health.js');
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-session-health-'));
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
  const report = { startedAt: new Date().toISOString(), root, checks: {}, shots: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(200); }
    throw new Error('Timed out: ' + label + ' (' + String(last).slice(0, 200) + ')');
  };
  async function mouse(point, button = 'left') {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button, clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount: 1, ...point });
  }
  const pointOf = selector => cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(x=>x.getBoundingClientRect().width>0).pop();if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  const click = async (selector, button) => mouse(await pointOf(selector), button);
  const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  async function sendText(text) {
    await click('.terminal-panel.active .floating-input-box, .floating-input-box'); await sleep(150);
    await cdp.send('Input.insertText', { text }); await sleep(200);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  }
  async function shot(name) {
    await sleep(350);
    let image;
    try { image = await cdp.send('Page.captureScreenshot', { format: 'png' }); } catch { await sleep(1500); image = await cdp.send('Page.captureScreenshot', { format: 'png' }); }
    const file = path.join(out, `${TAG}-${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  async function viewport(width, height) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
  }
  // 一屏：小窗本身、左右两列都不出纵向滚动，小窗整个在视口里。
  const fitsExpr = `(()=>{const d=document.querySelector('.shd-dialog');if(!d||!d.open)return null;const r=d.getBoundingClientRect();
    const cols=[...d.querySelectorAll('.shd-col,.shd-body,.shd-block')].map(e=>({cls:e.className,over:e.scrollHeight-e.clientHeight}));
    return {inView:r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth,maxOver:Math.max(0,...cols.map(c=>c.over)),worst:cols.sort((a,b)=>b.over-a.over)[0],docScroll:document.documentElement.scrollHeight>innerHeight+1,h:Math.round(r.height),w:Math.round(r.width)};})()`;

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'session-health', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await viewport(1440, 900);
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

    await sendText('请改文件');
    await until(`document.body.innerText.includes('已把 src/app.js 里的 a 改成 2')`, 'edit reply', 30000);
    await sleep(800);
    await sendText('请跑测试');
    await until(`document.body.innerText.includes('单测有 2 个失败')`, 'test reply', 30000);
    await sleep(1200);

    // 右键会话行 →「详细信息 · 体检」
    const sid = await cdp.eval('window.__hubFeedbackSessionId?.()');
    report.checks.sessionId = !!sid;
    await click(`#session-list .session-item[data-session-id="${sid}"], #session-list [data-session-id="${sid}"]`, 'right');
    await until(`getComputedStyle(document.querySelector('[data-action="health"]')).display!=='none'&&document.querySelector('#context-menu').style.display==='block'`, 'context menu with health', 5000);
    await click('[data-action="health"]');
    // 绝不没有响应：点下后 300 毫秒内小窗已打开且有内容（加载态或结果）
    await sleep(300);
    report.checks.immediate = await cdp.eval(`(()=>{const d=document.querySelector('.shd-dialog');return !!(d&&d.open&&d.querySelector('.shd-body').innerText.trim());})()`);
    await until(`!!document.querySelector('.shd-dialog .shd-grid')`, 'health grid', 15000);
    const content = await cdp.eval(`(()=>{const d=document.querySelector('.shd-dialog');return {text:d.innerText,asks:d.querySelectorAll('[data-shd-ask]').length,tab:d.querySelector('[data-shd-tab][aria-selected="true"]')?.textContent};})()`);
    report.checks.tab = content.tab;
    report.checks.hasRounds = /2\s*轮对话/.test(content.text.replace(/\n/g, ' '));
    report.checks.failedRoundShown = /第 2 轮/.test(content.text) && /npm test/.test(content.text);
    report.checks.askButton = content.asks >= 1;
    report.checks.trailPlain = /跑了命令 npm test（失败）/.test(content.text) && /改了 app\.js|读了 app\.js/.test(content.text);
    report.checks.speedShown = /每轮用时（中位）/.test(content.text) && /首次响应（中位）/.test(content.text);
    report.checks.noDevMetricsInUi = !/缓存|命中率/.test(content.text);
    report.text = content.text;
    // HUB_E2E_CARD_STYLE=clean：切到「清爽 · 纸面」卡片视图再验（该开关合入前的分支上没有，就照旧经典）。
    if (process.env.HUB_E2E_CARD_STYLE) {
      await cdp.eval(`(()=>{const b=document.querySelector('[data-card-style-pick="${process.env.HUB_E2E_CARD_STYLE}"]');if(b)b.click();return !!b;})()`);
      await sleep(800);
    }
    report.cardStyle = await cdp.eval('document.documentElement.dataset.cardStyle||"(无此开关)"');
    report.fit1440 = await cdp.eval(fitsExpr);
    await shot('体检-经典-1440x900');
    await viewport(1280, 800);
    report.fit1280 = await cdp.eval(fitsExpr);
    await shot('体检-经典-1280x800');
    const prevTheme = await cdp.eval('document.documentElement.dataset.theme||""');
    await cdp.eval(`document.documentElement.dataset.theme='dark'`);
    await sleep(400);
    report.fitDark = await cdp.eval(fitsExpr);
    await shot('体检-深色-1280x800');
    await cdp.eval(`document.documentElement.dataset.theme=${JSON.stringify(prevTheme)}`);
    await viewport(1440, 900);
    // 概况页签
    await click('.shd-dialog [data-shd-tab="basic"]');
    report.checks.basicTab = await until(`/模型/.test(document.querySelector('.shd-dialog .shd-basic')?.innerText||'')`, 'basic tab', 3000).then(() => true, () => false);
    await shot('概况-1440x900');
    // 切回体检：极少数情况下模拟点击在高负载下丢失，补点一次并记下次数（报告里 tabClickRetries）。
    report.tabClickRetries = 0;
    for (let i = 0; i < 3; i++) {
      await click('.shd-dialog [data-shd-tab="health"]');
      if (await until(`!!document.querySelector('.shd-dialog [data-shd-ask]')`, 'back to health', 2000).then(() => true, () => false)) break;
      report.tabClickRetries++;
    }
    await until(`!!document.querySelector('.shd-dialog [data-shd-ask]')`, 'back to health', 1000);

    // 「问问 Agent」：点下立刻发送中，随后已发给 Agent，会话里出现排查提问并有回答
    await click('.shd-dialog [data-shd-ask]');
    report.checks.askImmediate = await cdp.eval(`/发送中…|已发给 Agent/.test(document.querySelector('.shd-dialog [data-shd-ask]')?.textContent||'')`);
    report.checks.askSent = await until(`/已发给 Agent/.test(document.querySelector('.shd-dialog [data-shd-ask]')?.textContent||'')`, 'ask sent', 20000).then(() => true, () => false);
    await shot('问问Agent-已发送-1440x900');
    await click('.shd-dialog [data-shd="close"]');
    // 排查提问出现在会话里，且 Agent 随后又答了一轮（替身对含「跑测试」的提问照旧回放那一轮）。
    report.checks.askReply = await until(`(()=>{const t=document.body.innerText;const at=t.indexOf('请帮我排查第 2 轮的问题');return at>=0&&t.indexOf('单测有 2 个失败',at)>at&&!/\\[\\{type/.test(t.slice(at,at+400));})()`, 'ask reply', 30000).then(() => true, () => false);
    await shot('问问Agent-会话里的回答-1440x900');

    // 侧栏「详细信息」行尾的「体检」
    await cdp.eval(`(()=>{const b=document.getElementById('btn-session-details');if(b&&b.getAttribute('aria-pressed')!=='true')b.click();return !!b;})()`);
    report.checks.sidebarChip = await until(`!!document.querySelector('.sl-health')&&document.querySelector('.sl-health').getBoundingClientRect().width>0`, 'sidebar chip', 5000).then(() => true, () => false);
    // 详情行末尾的「上下文 %」不能被侧栏裁掉（审查建议 6.1，纸面窄侧栏尤其要看）
    report.sidebarDetails = await cdp.eval(`(()=>{const d=document.querySelector('.sl-details');if(!d)return null;const box=e=>{if(!e)return null;const r=e.getBoundingClientRect();return {l:Math.round(r.left),r:Math.round(r.right),w:Math.round(r.width),sw:e.scrollWidth,cw:e.clientWidth};};
      const item=d.closest('.session-item'),list=document.getElementById('session-list'),ctx=d.querySelector('.sl-detail-context');
      const clip=[item,list].filter(Boolean).map(e=>e.getBoundingClientRect().right);
      return {item:box(item),list:box(list),details:box(d),ctx:box(ctx),model:box(d.querySelector('.sl-detail-model')),itemDisplay:item&&getComputedStyle(item).display,ctxText:ctx&&ctx.textContent,ctxInside:!ctx||ctx.getBoundingClientRect().right<=Math.min(...clip)+0.5};})()`);
    report.checks.sidebarContextVisible = !!(report.sidebarDetails && report.sidebarDetails.ctxInside);
    if (report.checks.sidebarChip) {
      await click('.sl-health');
      report.checks.sidebarChipOpens = await until(`document.querySelector('.shd-dialog')?.open`, 'chip opens', 3000).then(() => true, () => false);
      await shot('侧栏体检入口打开-1440x900');
      await click('.shd-dialog [data-shd="close"]');
    }

    await cdp.eval(`(()=>{const T=Date.now()-3600e3;const m=new Map();for(let i=0;i<10;i++){const t=T+i*300e3;
      m.set('u'+i,{id:'u'+i,role:'user',text:'第 '+(i+1)+' 问',ts:t});
      m.set('a'+i,{id:'a'+i,role:'assistant',ts:t,tsEnd:t+(i%5===0?240e3:20e3),displayMessages:[{ts:t+2000}],usage:{input_tokens:1000,output_tokens:200},
        toolCalls:i<4?[{name:'Bash',input:{command:'mysql -u root -pSuperSecret123 -e "select 1"'},isError:true,exitCode:1,result:'ERROR 1045 (28000): Access denied',startedAt:t+1000,durationMs:1000}]:[]});}
      window.__realTurns=window._sessionTurns;window._sessionTurns=m;return true;})()`);
    await click(`#session-list [data-session-id="${sid}"]`, 'right');
    await until(`document.querySelector('#context-menu').style.display==='block'`, 'context menu again', 5000);
    await click('[data-action="health"]');
    await until(`/10\\s*轮对话/.test(document.querySelector('.shd-dialog')?.innerText||'')`, 'stress summary', 10000);
    const stressText = await cdp.eval(`document.querySelector('.shd-dialog').innerText`);
    report.checks.stressNoSecret = !/SuperSecret|root|select 1/.test(stressText) && /mysql …/.test(stressText);
    report.checks.stressQuotaVisible = await cdp.eval(`(()=>{const q=document.querySelector('.shd-dialog .shd-quota');if(!q)return false;const r=q.getBoundingClientRect(),c=q.closest('.shd-col').getBoundingClientRect();return r.bottom<=c.bottom+1&&r.height>0;})()`);
    report.fitStress1440 = await cdp.eval(fitsExpr);
    await shot('长会话压力-1440x900');
    await viewport(1280, 800);
    report.fitStress1280 = await cdp.eval(fitsExpr);
    report.checks.stressQuotaVisible1280 = await cdp.eval(`(()=>{const q=document.querySelector('.shd-dialog .shd-quota');if(!q)return false;const col=q.closest('.shd-col');col.scrollTop=col.scrollHeight;const r=q.getBoundingClientRect(),c=col.getBoundingClientRect();return r.bottom<=c.bottom+1;})()`);
    await shot('长会话压力-1280x800');
    await viewport(1440, 900);
    await click('.shd-dialog [data-shd="close"]');
    await cdp.eval(`(()=>{window._sessionTurns=window.__realTurns;return true;})()`);

    // 一键反馈：拦下外发，记下预览请求带的开发者指标
    await cdp.eval(`(()=>{const ipc=require('electron').ipcRenderer;const invoke=ipc.invoke.bind(ipc);window.__fbPayloads=[];ipc.invoke=(channel,...args)=>{if(/^hub-feedback:(send|welink-send|issue-submit|welink-copy-open|issue-copy-open)$/.test(channel)){window.__fbPayloads.push({channel,blocked:true});return Promise.reject(Error('Test forbids outbound feedback'));}if(channel==='hub-feedback:preview')window.__fbPayloads.push({channel,payload:args[0]});return invoke(channel,...args);};return true;})()`);
    // 有新版本时会先问「先升级再反馈」，open() 要等用户选完才返回：不等它，见到提示就点「仍要反馈」。
    await cdp.eval('void window.__hubFeedback?.open?.();1');
    await until(`!!document.querySelector('.hub-feedback-dialog[open]')||!!document.querySelector('.hf-vgate[open] [data-hf-vg="feedback"]')`, 'feedback or version gate', 15000);
    if (await cdp.eval(`!!document.querySelector('.hf-vgate[open] [data-hf-vg="feedback"]')`)) await click('.hf-vgate[open] [data-hf-vg="feedback"]');
    report.checks.feedbackItem = await until(`/本会话开发者指标/.test(document.querySelector('.hub-feedback-dialog [data-hf="items"]')?.textContent||'')`, 'feedback dev metrics item', 15000).then(() => true, () => false);
    await shot('一键反馈-附带清单-1440x900');
    // 指标不挡清单显示：第一次预览不带，读到后补一次带指标的预览。
    await until(`window.__fbPayloads.some(p=>p.channel==='hub-feedback:preview'&&p.payload&&p.payload.devMetrics)`, 'preview with dev metrics', 8000).catch(() => null);
    const payload = await cdp.eval(`(window.__fbPayloads.filter(p=>p.channel==='hub-feedback:preview'&&p.payload&&p.payload.devMetrics).pop()||{}).payload||null`);
    const devMetrics = payload?.devMetrics || '';
    report.checks.devMetricsSent = /缓存读/.test(devMetrics) && /命中率/.test(devMetrics) && /第 2 轮报错/.test(devMetrics);
    const slim = slimFeedback({ info: { productName: 'AI HUB-H', version: 'e2e' }, description: '体检验收：故意让单测失败', logsDir: path.join(data, 'logs'), devMetrics, ctx: { kind: payload?.kind || '' } });
    const at = slim.text.indexOf('## 本会话开发者指标');
    report.attachmentSnippet = at >= 0 ? slim.text.slice(at, at + 900) : '';
    report.checks.attachmentHasSection = at >= 0;
    report.checks.attachmentClean = leakCheck(slim.text).length === 0 && !slim.text.includes(home) && !/\b10\.\d+\.\d+\.\d+\b/.test(slim.text);
    fs.writeFileSync(path.join(out, `${TAG}-一键反馈附件片段.md`), report.attachmentSnippet, 'utf8');
    report.checks.noOutbound = !(await cdp.eval('window.__fbPayloads.some(p=>p.blocked)'));

    const fitOk = f => f && f.inView && f.maxOver <= 1 && !f.docScroll;
    report.checks.fit1440 = fitOk(report.fit1440);
    report.checks.fit1280 = fitOk(report.fit1280);
    report.checks.fitDark = fitOk(report.fitDark);
    report.checks.fitStress1440 = fitOk(report.fitStress1440);
    const must = ['immediate', 'hasRounds', 'failedRoundShown', 'askButton', 'trailPlain', 'speedShown', 'noDevMetricsInUi', 'basicTab', 'askImmediate', 'askSent', 'askReply',
      'sidebarChip', 'sidebarChipOpens', 'sidebarContextVisible', 'feedbackItem', 'devMetricsSent', 'attachmentHasSection', 'attachmentClean', 'noOutbound', 'fit1440', 'fit1280', 'fitDark',
      'stressNoSecret', 'stressQuotaVisible', 'stressQuotaVisible1280', 'fitStress1440'];
    report.failed = must.filter(k => report.checks[k] !== true);
    report.ok = report.failed.length === 0;
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    try { await shot('error'); } catch { /* 截不到就算了 */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.quitError = e.message; }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, `${TAG}-report.json`), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, failed: report.failed, fit: [report.fit1440, report.fit1280], error: report.error ? String(report.error).split('\n')[0] : undefined, out }));
  if (!report.ok) process.exitCode = 1;
}
main();
