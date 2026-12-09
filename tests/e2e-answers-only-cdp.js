'use strict';
// 📌 回答进白色卡片 +「只看回答」开关（2026-12-09）真实界面验收：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，
// CodeAgent 用替身（serve 走 tests/fixtures/codeagent-serve-fake 的脚本会话「只看回答验收」剧本），不花模型钱。
//   node tests/e2e-answers-only-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/answers-only）
// ① 运行中：多行 📌 回答完整显示在白色回答气泡里，不在灰色进展里、不被截成两行；思考和普通进展仍在灰色进展里。
// ② 输入框工具行「文件」后面就是「只看回答」。
// ③ 点开：灰色进展、工具、文件改动都藏起来，提问和 📌 回答仍在；运行状态一行仍在。
// ④ 回合结束后最终回答与前面的 📌 回答都在；再点一次恢复完整显示；选择记在本机。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const j = JSON.stringify;
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/answers-only');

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
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-answers.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${j(providers)};
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-answers-only-'));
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
    SERVE_FAKE_ANSWERS_HOLD_MS: '20000',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { startedAt: new Date().toISOString(), root, checks: [], shots: [], states: {} };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label + ' (' + String(last).slice(0, 200) + ')');
  };
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${j(selector)})].filter(x=>x.getBoundingClientRect().width>0).pop();if(!e)throw Error('Missing '+${j(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await sleep(300);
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
  async function shot(name) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, '20261209-hubh-answers-only-' + name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  function check(ok, label, detail) { report.checks.push({ ok: !!ok, label }); if (!ok) throw new Error(label + ' ' + j(detail)); }
  const CARD = `[...document.querySelectorAll('.msg-overlay .turn-card.assistant')].filter(c=>/巡检正常|全部完成/.test(c.textContent)).pop()`;
  const shown = el => `(e=>!!e && e.getClientRects().length>0 && getComputedStyle(e).display!=='none')(${el})`;
  const anyShown = sel => `[...c.querySelectorAll(${j(sel)})].some(e=>e.getClientRects().length>0)`;
  const state = () => cdp.eval(`(()=>{const c=${CARD};if(!c)return null;const bubble=c.querySelector('.chat-message-bubble');const tl=c.querySelector('.chat-progress-timeline');
    const user=[...document.querySelectorAll('.msg-overlay .turn-card.user')].find(u=>/只看回答验收/.test(u.textContent));
    const bt=bubble?bubble.innerText:'';const tt=tl?tl.innerText:'';
    return {phase:c.dataset.phase,bubbleShown:${shown('bubble')},bubbleBg:bubble?getComputedStyle(bubble.querySelector('.turn-body')||bubble).backgroundColor:'',
      bubbleHasPin1:/收到，已按低 CPU 策略开跑/.test(bt),bubbleHasThird1:/第三行细节/.test(bt),bubbleHasPin2:/巡检正常/.test(bt),bubbleHasThird2:/继续后台静默推进/.test(bt),
      bubbleHasThought:/Distributed pipelines|Telemetry/.test(bt),bubbleHasFinal:/全部完成/.test(bt),
      tlShown:${shown('tl')},tlHasPin:/📌/.test(tt),tlHasThought:/Telemetry confirms/.test(tt),tlHasSpoken:/正在上传数据包/.test(tt),
      processShown:${anyShown('.chat-process, .turn-foot-tools, .tc-cluster-list')},filesShown:${anyShown('.turn-files')},
      liveShown:${anyShown('.turn-live-line')},hasLive:!!c.querySelector('.turn-live'),
      userShown:${shown('user')},cardShown:${shown('c')},rootOn:document.documentElement.classList.contains('hub-answers-only')}})()`);

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'answers-only', extraEnv: env, windowMode: 'hidden' });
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
    await cdp.eval(`(()=>{const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${j(work)};i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}return !!i;})()`);
    await click('#new-session-submit');
    await until(`!!(${visibleInput})`, 'input box', 60000);
    await sleep(1500);

    const order = await cdp.eval(`[...document.querySelectorAll('.composer-session-actions > *')].filter(e=>e.getClientRects().length>0).map(e=>e.classList.contains('composer-files-btn')?'文件':e.classList.contains('composer-answers-only-btn')?e.textContent:(e.textContent.trim()||e.id||e.className))`);
    report.states.order = order;
    const fi = order.indexOf('文件');
    check(fi >= 0 && order[fi + 1] === '只看回答', '输入框工具行「文件」后面紧跟「只看回答」按钮', { order });

    await sendText('只看回答验收：长任务中途汇报');
    // 复审 P1-1：普通进展刚到、下一条 📌 还没来时（替身留了 3 秒空档），它在灰色进展里，不跳进白色回答气泡。
    const EARLY = `[...document.querySelectorAll('.msg-overlay .turn-card.assistant')].filter(c=>/收到，已按低 CPU 策略开跑/.test(c.textContent)).pop()`;
    await until(`(()=>{const c=${EARLY};return !!c && /正在上传数据包/.test(c.textContent) && !/巡检正常/.test(c.textContent)})()`, 'plain note before next pin', 30000);
    await sleep(400);
    const early = await cdp.eval(`(()=>{const c=${EARLY};const b=c.querySelector('.chat-message-bubble');const t=c.querySelector('.chat-progress-timeline');
      return {next:/巡检正常/.test(c.textContent),bubble:b?b.innerText:'',timeline:t?t.innerText:''}})()`);
    report.states.plainNoteBeforeNextPin = early;
    check(!early.next && !/正在上传数据包/.test(early.bubble) && /正在上传数据包/.test(early.timeline) && /收到，已按低 CPU 策略开跑/.test(early.bubble),
      '运行中普通进展刚到（下一条 📌 未到）：留在灰色进展，不跳进白色回答气泡', early);
    await until(`(()=>{const c=${CARD};return !!c && /继续后台静默推进/.test(c.textContent) && /Validation loss/.test(c.textContent)})()`, 'all steps shown', 30000);
    await sleep(800);
    let s = await state();
    report.states.normalRunning = s;
    check(s.bubbleShown && s.bubbleHasPin1 && s.bubbleHasPin2, '运行中：两段 📌 回答都在白色回答气泡里', s);
    check(s.bubbleHasThird1 && s.bubbleHasThird2, '多行 📌 回答完整显示（第三行也在），没被截成两行', s);
    check(!s.tlHasPin && !s.bubbleHasThought, '📌 回答不在灰色进展里；思考也没混进回答', s);
    check(s.tlShown && s.tlHasThought && s.tlHasSpoken, '思考和普通进展仍在灰色进展里', s);
    check(s.phase !== 'commentary', '运行中的卡片不再按透明「进展卡」显示', s);
    await cdp.eval(`${CARD}.scrollIntoView({block:'start'})`); await shot('01-normal-running');

    await click('.composer-answers-only-btn');
    s = await state();
    const pressed = await cdp.eval(`document.querySelector('.composer-answers-only-btn').getAttribute('aria-pressed')`);
    report.states.answersOnlyRunning = { ...s, pressed };
    check(s.rootOn && pressed === 'true', '点「只看回答」后进入只看回答模式，按钮显示按下', { ...s, pressed });
    check(!s.tlShown && !s.processShown && !s.filesShown, '只看回答：灰色进展、工具、文件改动都隐藏', s);
    check(s.cardShown && s.bubbleShown && s.bubbleHasPin1 && s.bubbleHasPin2 && s.userShown, '只看回答：提问和 📌 回答仍在', s);
    check(!s.hasLive || s.liveShown, '只看回答：运行状态一行仍可见', s);
    await cdp.eval(`${CARD}.scrollIntoView({block:'start'})`); await shot('02-answers-only-running');

    await until(`(()=>{const c=${CARD};return !!c && /全部完成/.test(c.textContent)})()`, 'turn finished', 40000);
    await sleep(1500);
    s = await state();
    report.states.answersOnlyDone = s;
    check(s.bubbleHasFinal && s.bubbleHasPin1 && s.bubbleHasPin2 && s.cardShown, '结束后：最终回答和前面的 📌 回答都在白色卡片里', s);
    check(!s.tlShown && !s.processShown && !s.filesShown, '结束后仍只看回答：进展、工具、文件改动隐藏', s);
    await cdp.eval(`${CARD}.scrollIntoView({block:'start'})`); await shot('03-answers-only-done');

    await click('.composer-answers-only-btn');
    s = await state();
    report.states.restored = s;
    check(!s.rootOn && s.tlShown && s.tlHasThought, '再点一次恢复完整显示，思考与进展回来', s);
    const stored = await cdp.eval(`localStorage.getItem('hub.answersOnly.v1')`);
    check(stored === '0', '选择记在本机', { stored });
    await cdp.eval(`${CARD}.scrollIntoView({block:'start'})`); await shot('04-restored');
    report.ok = true;
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    try { await shot('error'); } catch { /* 截不到就算了 */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.quitError = e.message; }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261209-hubh-answers-only-report.json'), j(report, null, 2));
  }
  console.log(j({ ok: report.ok, checks: report.checks.map(c => (c.ok ? '✓ ' : '✗ ') + c.label), shots: report.shots, error: report.error ? String(report.error).split('\n')[0].slice(0, 600) : undefined }, null, 1));
  if (!report.ok) process.exitCode = 1;
}
main();
