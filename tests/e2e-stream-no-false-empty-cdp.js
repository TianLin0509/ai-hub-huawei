'use strict';
// 流式期间不得出现「没有正文」类占位（用户反馈复发）：隔离 Hub + 真实 Claude Code CLI + 本机反代 + 模拟部门网关。
// 模拟网关像 deepseek 一样先流式吐思考（reasoning）约 6 秒，再慢慢吐正文约 4 秒；流式期间每 500 ms 扫一次卡片区，
// 全程不得出现「没有正文 / 可切到后台终端查看 / 本轮已完成，没有回答正文 / 这一轮没有输出文字」。卡片（stream-json）与终端（pty）两种运行方式都跑。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.STREAM_E2E_OUT || path.join(os.tmpdir(), 'ui-stream'));
const KEY = 'sk-' + 'e2estreamempty'.repeat(3);
const MODELS = ['deepseek-v4.1-flash', 'glm-5.3-flash'];
const BAD = /没有正文|可切到后台终端查看|本轮已完成，没有回答正文|这一轮没有输出文字/;
const report = { ok: false, checks: [], scans: {}, shots: [] };
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of ['.exe', '.cmd', '']) if (dir && fs.existsSync(path.join(dir, name + ext))) return dir;
  }
  return null;
}
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n') : '';

async function startGateway() {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== 'Bearer ' + KEY) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token"}}'); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
    if (req.url.startsWith('/api/usage/token')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":{"total_used":1,"unlimited_quota":true}}'); }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const users = (body.messages || []).filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n');
    const slow = /SLOW\d/.test(users) && !(body.messages || []).some(m => m.role === 'assistant' && /SLOWDONE/.test(textOf(m.content)));
    const id = 'chat-' + Date.now();
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id, object: 'chat.completion', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
    if (slow) {
      const think = "The user asks whether they can choose my thinking depth. In Claude Code there's effort levels. Let me think about how to explain it clearly. ".split(' ');
      for (const w of think) { send({ id, model: body.model, choices: [{ index: 0, delta: { reasoning: w + ' ' } }] }); await sleep(260); }
      const words = '可以。 在设置里 选择 思考深度， 分为 低、 中、 高 三档。 SLOWDONE'.split(' ');
      for (const w of words) { send({ id, model: body.model, choices: [{ index: 0, delta: { content: w } }] }); await sleep(450); }
    } else send({ id, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] });
    send({ id, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 20, total_tokens: 25 } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stream-empty-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claudeDir = path.join(root, 'claude');
  for (const dir of [home, data, claudeDir, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(data, 'api-gateway')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
  const gw = await startGateway();
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  fs.writeFileSync(path.join(home, '.continue', 'config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: gw.origin + '/v1', apiKey: KEY, model: MODELS[0] }] }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const cliDirs = ['claude', 'node'].map(whichDir);
  assert.ok(cliDirs.every(Boolean), 'claude and node must be installed');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    [pathKey]: [...new Set(cliDirs), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  let hub, cdp;
  const check = (name, value, detail) => { report.checks.push({ name, ok: !!value, ...(value ? {} : { detail }) }); if (!value) throw new Error('检查失败：' + name + ' ' + JSON.stringify(detail ?? '').slice(0, 600)); };
  const ev = expression => cdp.eval(expression);
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await ev(expression).catch(() => false)) return; await sleep(150); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await ev(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  }
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `20261206-stream-${name}-1440x900.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64')); report.shots.push(file);
  }
  const sendCard = async text => {
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, 'composer', 60000);
    await click('#terminal-panel .floating-input-box');
    await cdp.send('Input.insertText', { text });
    await sleep(200);
    await click('#terminal-panel .floating-input-send');
  };
  async function openLauncher(kind) {
    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:${JSON.stringify(kind)}})`);
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 15000);
    const sel = `.new-session-option[data-kind="${kind}"]`;
    for (let i = 0; i < 5; i++) {
      await click(sel).catch(() => {});
      if (await ev(`document.querySelector(${JSON.stringify(sel)})?.getAttribute('aria-pressed')==='true'`)) break;
      await sleep(400);
    }
    await sleep(600);
  }
  let adopted = false;
  async function create(mode) {
    await openLauncher('claude');
    if (!adopted) {
      await until('document.querySelector("#new-session-gw-setup .gw-inline-hit")?.innerText.includes("Continue")', 'gateway key detected', 25000);
      await click('#new-session-gw-setup [data-gwi=adopt]');
      adopted = true;
    }
    await until('document.querySelectorAll("#new-session-model-cards .session-model-card[data-source=gateway]").length >= 2', 'gateway cards', 30000);
    await until('!document.getElementById("new-session-run-mode-field").hidden', '运行方式可见', 15000);
    await ev(`(()=>{const s=document.getElementById('new-session-run-mode');s.value=${JSON.stringify(mode)};s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await sleep(500);
    const before = JSON.stringify(await ev('[...sessions.keys()]'));
    await click('#new-session-submit');
    await until(`[...sessions.values()].some(x=>!${before}.includes(x.id)) || !!document.getElementById('new-session-error')?.innerText.trim()`, 'session created', 60000);
    const error = await ev('document.getElementById("new-session-error")?.innerText.trim() || ""');
    assert.equal(error, '', error);
    return ev(`[...sessions.values()].find(x=>!${before}.includes(x.id)).id`);
  }
  // 流式期间每 500 ms 扫一次卡片区，记下有没有出现误导占位，以及「正在生成…」出现过没有。
  async function streamScan(label, tag, timeoutMs = 90000) {
    const scan = { samples: 0, bad: [], sawGenerating: false, sawThinking: false };
    report.scans[label] = scan;
    const end = Date.now() + timeoutMs;
    let shotTaken = false;
    while (Date.now() < end) {
      const s = await ev(`(()=>{const o=document.getElementById('msg-overlay');const t=o?o.innerText:'';return {t:t.slice(-4000),done:t.includes('SLOWDONE')}})()`).catch(() => null);
      if (s) {
        scan.samples++;
        const m = s.t.match(BAD);
        if (m) { scan.bad.push({ at: scan.samples, text: m[0] }); if (scan.bad.length === 1) await shot(`${label}-BAD`); }
        if (/正在生成…/.test(s.t)) scan.sawGenerating = true;
        if (/thinking depth/.test(s.t)) { scan.sawThinking = true; if (!shotTaken) { shotTaken = true; await shot(`${label}-streaming`); } }
        if (s.done) break;
      }
      await sleep(500);
    }
    await sleep(1500);
    await shot(`${label}-done`);
    check(`${label}：流式期间扫描 ${scan.samples} 次，不出现「没有正文」类占位`, scan.bad.length === 0, scan.bad.slice(0, 3));
    check(`${label}：答完正文显示完整`, await ev(`document.getElementById('msg-overlay')?.innerText.includes('SLOWDONE')`));
    return scan;
  }
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'stream-empty', windowMode: 'hidden', extraEnv: env });
    for (const end = Date.now() + 90000; !cdp;) {
      try { cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url)); }
      catch (error) { if (Date.now() > end) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!document.getElementById("btn-new")', 'main page', 40000);
    await sleep(2500);
    for (const mode of (process.env.STREAM_E2E_MODES || 'serve,pty').split(',')) {
      const id = await create(mode);
      await sleep(mode === 'pty' ? 8000 : 3000);
      await sendCard(`SLOW1 能选思考深度吗`);
      await streamScan(mode === 'serve' ? 'card' : 'pty', 'SLOW1');
      report[mode + 'Session'] = await ev(`(()=>{const s=sessions.get(${JSON.stringify(id)});return {backend:s?.runtimeBackend||null,agent:s?.agentRuntime||null,card:s?.cardRunMode||null}})()`);
    }
    report.uiChecksPassed = true;
  } catch (error) {
    report.error = error.stack;
    if (cdp) await shot('failure').catch(() => {});
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) {
      try { report.exit = await gracefulQuit(hub); } catch (error) { report.teardownError = error.stack; }
      finally { hub.child.stdout?.destroy(); hub.child.stderr?.destroy(); }
    }
    gw.server.close();
    report.ok = !!report.uiChecksPassed;
    fs.writeFileSync(path.join(out, '20261206-stream-e2e-result.json'), JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程还占着 */ }
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks, scans: report.scans, error: String(report.error || '').slice(0, 600) }, null, 1));
    if (!report.ok) process.exitCode = 1;
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
