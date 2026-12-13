'use strict';
// #2225 输入框「@ 引用文件」在真实 Hub 界面里走一遍：隔离数据目录、隐藏窗口、Claude Code / Codex 用替身 CLI。
//   Claude 会话：打 @ → 最近文件；打 @rea → 过滤；↓ + Enter 插入标签块、不发送；标签文字是完整绝对路径；发送后发出的就是这个路径。
//   Codex 会话：同样弹出文件候选；空工作目录给「还没有文件」。1440×900 截图。
//   --mode before：对改前版本只截「打 @rea 后的样子」并记录有没有弹框。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const options = { entry: REPO, out: path.join(REPO, 'artifacts', 'composer-file-ref-' + Date.now()), mode: 'after', prefix: '' };
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].replace(/^--/, '');
  if (!(key in options) || !process.argv[i + 1]) throw Error('Expected --entry / --out / --mode / --prefix');
  options[key] = ['entry', 'out'].includes(key) ? path.resolve(process.argv[i + 1]) : process.argv[i + 1];
}

async function run() {
  fs.mkdirSync(options.out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fileref-e2e-'));
  const data = path.join(root, 'data'), work = path.join(root, 'work'), empty = path.join(root, 'empty'), home = path.join(root, 'home'), bin = path.join(root, 'bin');
  for (const dir of [data, work, empty, home, bin, path.join(work, '.git'), path.join(work, 'src'), path.join(work, 'docs'), path.join(work, 'node_modules', 'pkg')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  const fixtures = ['README.md', 'src/reader.js', 'src/main-entry.js', 'src/report-format.js', 'docs/guide.md', 'docs/release-notes.md', 'node_modules/pkg/readme.md'];
  fixtures.forEach((rel, i) => { const full = path.join(work, rel); fs.writeFileSync(full, 'x'); const t = new Date(Date.now() - (fixtures.length - i) * 60000); fs.utimesSync(full, t, t); });
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/fake-claude.ps1'), path.join(bin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo off\r\necho fake codex ready\r\npowershell -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 900"\r\n');

  const evidence = { entry: options.entry, mode: options.mode, root, checks: [], rendererErrors: [] };
  const check = (label, ok, detail) => { evidence.checks.push({ label, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); console.log((ok ? 'PASS ' : 'FAIL ') + label); };
  let hub, c, failure;
  try {
    hub = await launchIsolatedHub({ entryPath: options.entry, cwd: options.entry, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'composer-file-ref', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, USERPROFILE: home, HOME: home, PATH: bin + ';' + process.env.PATH,
      CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'), CODEX_HOME: path.join(root, 'codex-home'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    evidence.hubPid = hub.child?.pid || hub.pid;
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* CDP framing */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(150); }
      throw Error('Timeout ' + label + (last ? ': ' + last : ''));
    };
    const key = async k => {
      const codes = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 };
      for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: codes[k] });
    };
    const box = '#terminal-panel .floating-input-box';
    const focusBox = async () => {
      const xy = await wait(`(()=>{const e=document.querySelector(${JSON.stringify(box)});if(!e||e.offsetParent===null)return null;const r=e.getBoundingClientRect();return {x:r.x+20,y:r.y+r.height/2}})()`, 'composer');
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    const clear = () => c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(box)});b.focus();document.execCommand('selectAll');document.execCommand('delete');return b.textContent})()`);
    const popVisible = `(()=>[...document.querySelectorAll('.hub-mate-pop,.hub-slash-pop')].some(p=>!p.hidden&&p.getClientRects().length>0))()`;
    const fileRows = () => c.eval(`[...document.querySelectorAll('.hub-mate-pop:not([hidden]) .hub-file-row')].map(r=>r.title)`);
    const popText = () => c.eval(`[...document.querySelectorAll('.hub-mate-pop:not([hidden])')].map(p=>p.innerText).join('\\n')`);
    const shot = async name => fs.writeFileSync(path.join(options.out, options.prefix + name), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await wait('typeof selectSession === "function" && typeof themeController === "object"', 'renderer ready');
    await c.eval(`themeController.applyTheme('codex')`);
    await c.eval(`window.__sent=[];{const send=ipcRenderer.send.bind(ipcRenderer),invoke=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.send=(ch,p)=>{if(ch==='terminal-input')__sent.push(p);return send(ch,p)};ipcRenderer.invoke=(ch,p,...r)=>{if(ch==='session:send-prompt')__sent.push(p);return invoke(ch,p,...r)}}`);
    const openSession = async (kind, cwd, title) => {
      const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind, opts: { cwd, title } })})`);
      if (!created?.id) throw Error('create-session failed: ' + JSON.stringify(created));
      await c.eval(`selectSession(${JSON.stringify(created.id)})`);
      await wait(`(()=>{const b=document.querySelector(${JSON.stringify(box)});return b&&b.offsetParent!==null})()`, kind + ' composer', 45000);
      await sleep(1500);
      return created.id;
    };

    await openSession('claude', work, '引用文件 Claude');
    await focusBox(); await clear();
    await c.send('Input.insertText', { text: '请看 @rea' });
    await sleep(1500);
    evidence.popupAfterTyping = await c.eval(popVisible);
    if (options.mode === 'before') {
      check('改前：Claude 卡片输入框打「@rea」没有任何候选弹出', !evidence.popupAfterTyping);
      await shot('before.png');
      return;
    }
    await wait(`document.querySelectorAll('.hub-mate-pop:not([hidden]) .hub-file-row').length>0`, 'file rows', 15000);
    const rea = await fileRows();
    evidence.reaRows = rea;
    check('打 @rea 弹出文件候选，README.md 与 src/reader.js 都在、node_modules 里的不在',
      rea.includes(path.join(work, 'README.md')) && rea.includes(path.join(work, 'src', 'reader.js')) && !rea.some(p => p.includes('node_modules')), rea);
    await shot('after.png');
    await key('ArrowDown'); await sleep(100);
    const picked = await c.eval(`document.querySelector('.hub-mate-pop:not([hidden]) .hub-file-row[aria-selected=true]')?.title`);
    const sentBefore = await c.eval('__sent.length');
    await key('Enter'); await sleep(300);
    const chip = await c.eval(`(()=>{const k=document.querySelector(${JSON.stringify(box)}+' .fi-file-chip');return k?{text:k.textContent,label:k.dataset.label,title:k.title,shown:getComputedStyle(k,'::before').content}:null})()`);
    evidence.chip = chip;
    check('↓ + Enter 插入文件标签块（文字 = 完整绝对路径，标签显示 @文件名），不发送、框关闭',
      chip && chip.text === picked && chip.label === '@' + path.basename(picked) && (await c.eval('__sent.length')) === sentBefore && !(await c.eval(popVisible)), chip);
    await shot('after-chip.png');
    await c.send('Input.insertText', { text: '讲了什么' });
    await key('Enter'); await sleep(800);
    const sent = await c.eval('JSON.stringify(__sent.slice(' + sentBefore + '))');
    evidence.sent = sent;
    check('发送出去的文字里就是完整绝对路径', sent.includes(JSON.stringify(picked).slice(1, -1)), sent.slice(0, 400));

    await focusBox(); await clear();
    await c.send('Input.insertText', { text: '@' });
    await wait(`document.querySelectorAll('.hub-mate-pop:not([hidden]) .hub-file-row').length>0`, 'recent rows', 15000);
    const recent = await fileRows();
    evidence.recent = recent;
    check('只打 @ 列最近改过的文件（最新的在最前）', recent[0] === path.join(work, 'docs', 'release-notes.md'), recent);
    await key('Escape'); await sleep(150);
    check('Esc 关闭、@ 原样保留', (await c.eval(`document.querySelector(${JSON.stringify(box)}).textContent`)) === '@' && !(await c.eval(popVisible)));
    await clear();
    // 多行：Shift+Enter 换行后第二行行首打 @ 也要弹（复审 P1-2）。
    await c.send('Input.insertText', { text: '请对比下面两个文件：' });
    await c.eval(`document.execCommand('insertLineBreak')`);
    await c.send('Input.insertText', { text: '@rea' });
    let multi = false;
    try { await wait(`document.querySelectorAll('.hub-mate-pop:not([hidden]) .hub-file-row').length>0`, 'multiline rows', 8000); multi = true; } catch { /* 记为失败 */ }
    evidence.multilineHtml = await c.eval(`document.querySelector(${JSON.stringify(box)}).innerHTML`);
    check('Shift+Enter 换行后第二行行首打 @rea 也弹出文件候选', multi, evidence.multilineHtml);
    await key('Escape'); await clear();

    await openSession('codex', empty, '引用文件 Codex 空目录');
    await focusBox(); await clear();
    await c.send('Input.insertText', { text: '@' });
    await wait(popVisible, 'codex popup', 15000);
    await wait(`/还没有文件/.test([...document.querySelectorAll('.hub-mate-pop:not([hidden])')].map(p=>p.innerText).join(''))`, 'empty note', 15000);
    evidence.emptyText = await popText();
    check('Codex 空工作目录：弹框说「工作目录里还没有文件」', /工作目录里还没有文件/.test(evidence.emptyText), evidence.emptyText);
    await shot('after-empty.png');
    await key('Escape');
    check('渲染进程没有未捕获异常', evidence.rendererErrors.length === 0, evidence.rendererErrors);
  } catch (error) { failure = error; console.log('ERROR ' + error.message); }
  finally {
    try { c?.ws?.close?.(); } catch { /* already closed */ }
    if (hub) { try { await gracefulQuit(hub); } catch (e) { evidence.quitError = e.message; } }
    fs.writeFileSync(path.join(options.out, options.prefix + 'evidence.json'), JSON.stringify(evidence, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
  }
  if (failure || evidence.checks.some(x => !x.ok)) process.exitCode = 1;
}
run();
