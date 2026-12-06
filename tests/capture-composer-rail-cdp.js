'use strict';
// Session composer capture (1440x900): isolated data dir, hidden window, fake CodeAgent.
//   node tests/capture-composer-rail-cdp.js --out <file.png> [--entry <hub repo>] [--kind codeagent|powershell]
// Prints JSON: visible controls in the session composer (class, label, box) and whether any removed control is present.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
// Controls removed from the session composer rail: voice, prompt polish (+ its agent entry), collapse, large editor.
const REMOVED = ['.voice-mic', '.prompt-polish-tools', '.fa-entry', '.composer-collapse', '.composer-expand-editor'];

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

const DESCRIBE = `(() => {
  const bar = document.querySelector('#terminal-panel .floating-input-bar') || document.querySelector('.floating-input-bar');
  if (!bar) return null;
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const box = e => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(','); };
  const label = e => '.' + String(e.className || e.tagName).split(' ').join('.') + ' "' + (e.innerText || e.getAttribute('aria-label') || e.title || '').trim().replace(/\\s+/g, ' ').slice(0, 30) + '"';
  const r = bar.getBoundingClientRect();
  return {
    controls: [...bar.querySelectorAll('button, [role=separator], .composer-chip')].filter(vis).map(e => label(e) + ' @' + box(e)),
    removedPresent: ${JSON.stringify(REMOVED)}.filter(s => [...bar.querySelectorAll(s)].some(vis)),
    clip: { x: 0, y: Math.max(0, r.y - 12), width: innerWidth, height: Math.min(innerHeight, r.bottom + 4) - Math.max(0, r.y - 12), scale: 1 },
    inputH: Math.round(bar.querySelector('.floating-input, [contenteditable]')?.getBoundingClientRect().height || 0),
  };
})()`;

async function run() {
  const out = arg('out', path.join(REPO, 'artifacts', 'composer.png'));
  const entry = path.resolve(arg('entry', REPO)), kind = arg('kind', 'codeagent');
  const typed = arg('type', '');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-composer-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const evidence = { entry, kind, rendererErrors: [] };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: entry, cwd: entry, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'composer-capture', extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    const wait = async (expr, what, timeout = 30000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
      throw Error('Timeout ' + what + (last ? ': ' + last : ''));
    };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function"', 'renderer ready');
    await sleep(1500);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind, opts: { cwd: work, title: '示例：输入框' } })})`);
    evidence.created = !!created?.id;
    await sleep(3000);
    if (created?.id) await c.eval(`selectSession(${JSON.stringify(created.id)})`);
    await sleep(2500);
    await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 10 });
    await sleep(500);
    const before = await wait(DESCRIBE, 'composer');
    evidence.before = { ...before, clip: undefined };
    if (typed) {
      // Auto-grow check: type several lines, the input must get taller without any manual resize control.
      await c.eval(`(()=>{const i=document.querySelector('#terminal-panel .floating-input-bar [contenteditable]');i.focus();document.execCommand('insertText',false,${JSON.stringify(typed)});})()`);
      await sleep(800);
      evidence.afterTyping = { inputH: (await c.eval(DESCRIBE)).inputH, text: await c.eval(`(()=>{const i=document.querySelector('#terminal-panel .floating-input-bar [contenteditable]');return {len:i.innerText.length,scrollH:i.scrollHeight,clientH:i.clientHeight}})()`) };
      await c.eval(`(()=>{const i=document.querySelector('#terminal-panel .floating-input-bar [contenteditable]');i.focus();document.execCommand('selectAll');document.execCommand('delete');})()`);
      await sleep(500);
    }
    const image = Buffer.from((await c.send('Page.captureScreenshot', { format: 'png', clip: before.clip })).data, 'base64');
    fs.writeFileSync(out, image); evidence.shot = out;
    const tools = arg('tools-out', '');
    if (tools) {
      // Open the「工具」menu and capture the rail plus the popover above it.
      await c.eval(`document.querySelector('#terminal-panel .composer-tools-toggle')?.click()`);
      await sleep(500);
      evidence.toolsMenu = await c.eval(`(()=>{const m=document.querySelector('#terminal-panel .composer-tools-popover');if(!m||m.hidden)return null;const r=m.getBoundingClientRect();return {items:[...m.querySelectorAll('button')].map(b=>b.innerText.trim()),top:Math.round(r.top)}})()`);
      const top = Math.max(0, (evidence.toolsMenu?.top ?? before.clip.y) - 12);
      const clip = { x: 0, y: top, width: 900, height: before.clip.y + before.clip.height - top, scale: 1 };
      fs.writeFileSync(tools, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png', clip })).data, 'base64'));
      evidence.toolsShot = tools;
      // Real mouse click on「添加附件」inside the menu must open the native file chooser (intercepted here).
      let chooser = false;
      const onMsg = raw => { try { if (JSON.parse(raw).method === 'Page.fileChooserOpened') chooser = true; } catch {} };
      c.ws.on('message', onMsg);
      await c.send('Page.enable');
      await c.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const xy = await c.eval(`(()=>{const b=document.querySelector('#terminal-panel .composer-tools-popover .composer-attach');if(!b||!b.getClientRects().length)return null;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (xy) for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
      for (let i = 0; i < 20 && !chooser; i++) await sleep(100);
      evidence.attachOpensChooser = chooser;
      evidence.menuClosedAfterAttach = await c.eval(`!!document.querySelector('#terminal-panel .composer-tools-popover')?.hidden`);
    }
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  console.log(JSON.stringify(evidence, null, 1));
}
run().catch(e => { console.error(e.stack || e.message); process.exit(1); });
