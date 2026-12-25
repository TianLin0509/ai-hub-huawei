'use strict';
// 真机（绿区）：CodeAgent 卡片里的终端命令。三步（第 2 步换 3 个新会话各做一次），任一步不过就停，不重试：
//   2b) 后台开着停 2.5 分钟再从卡片发 /about
//   4) 后台有草稿时从卡片发：不清、说原因、按钮能打开终端  5) 终端会话直接发 /about 3 次
//   1) 输入 /wel（不按回车）列表里有 /welink，随后退格清空  2) 发 /about，自动进后台终端并只代输一次  3) 点回卡片发一条带编号的普通消息，顺序正确、只有 1 条
// 账号：绿区原登录 ~/.cac 原地用（不复制）；WeLink 用替身、助理关（codeagent-login-dir.hubEnv）；数据目录在系统临时目录。
// node tests/e2e-20261225-card-terminal-command-real.js --codeagent-config=<用户目录>\.cac --on-test-machine --out <目录>
// 本机演练：加 --standin（serve 与终端都用替身，空用户目录，不带账号）。stdout 末尾一行 CARDCMD_DIGEST <json>。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const argv = process.argv.slice(2);
const STANDIN = argv.includes('--standin');
const entry = STANDIN ? null : require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
delete process.env.ELECTRON_RUN_AS_NODE;
const MODEL = 'deepseek-v4.1-flash-1017', LIMIT_MS = 18 * 60_000;
const TOKEN = 'CARDCMD-' + crypto.randomBytes(4).toString('hex');
const QUESTION = `只回复这个编号，不要用工具：${TOKEN}`;
const ALLOWED = ['/about', QUESTION];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cardcmd-'));
const oi = argv.indexOf('--out'), out = path.resolve(oi >= 0 ? argv[oi + 1] : path.join(root, 'out'));
const data = path.join(root, 'data'), work = path.join(root, 'work');
const proj = path.join(work, 'proj');
for (const d of [out, data, proj]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hide = s => String(s ?? '').split(os.homedir()).join('~').replace(/\b[a-z]{1,2}\d{8}\b/gi, '<id>').replace(/[\w.+-]+@[\w.-]+/g, '<mail>');
const R = { startedAt: new Date().toISOString(), steps: [], errors: [] };
// 数据目录里可能有指回 ~/.cac 的目录联接和硬链接：遇到联接只摘链接、绝不进去；硬链接只去掉这一个入口
function removeTree(dir) {
  for (const e of fs.readdirSync(dir)) {
    const f = path.join(dir, e), st = fs.lstatSync(f);
    if (st.isSymbolicLink()) { try { fs.unlinkSync(f); } catch { fs.rmdirSync(f); } } else if (st.isDirectory()) removeTree(f); else fs.unlinkSync(f);
  }
  fs.rmdirSync(dir);
}
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

function standinEnv() {
  const home = path.join(root, 'home'), dir = path.join(root, 'standin');
  for (const d of [dir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'codeagent', 'settings.json'), j({ model: 'GLM-5.2-WX-Auto' })); // 与真机一样记着自己的模型，终端会话不用开模型菜单
  const providers = path.join(dir, 'providers.json'), fx = n => j(path.join(__dirname, 'fixtures', n));
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 200000 } } }] }));
  const js = path.join(dir, 'standin.js');
  fs.writeFileSync(js, `if (process.argv[2]==='serve'){process.env.SERVE_FAKE_SESSION='1';process.env.SERVE_FAKE_PROMPT_LOG=${j(path.join(root, 'prompts.jsonl'))};process.env.SERVE_FAKE_PROVIDERS=${j(providers)};require(${fx('codeagent-serve-fake/codeagent-serve-fake.js')});}
else if(process.argv.includes('--server-url')||process.stdout.isTTY){process.stdin.on('data',d=>{globalThis.b=((globalThis.b||'')+d).replace(/\\x1b\\[20[01]~/g,'');if(/\\/about\\r/.test(globalThis.b)){globalThis.b='';setTimeout(()=>process.stdout.write('\\x1b[H\\x1b[J ┃  /about\\r\\n ┃  1分钟前\\r\\nNode v0 Bun v0 OS\\r\\n │ > Anything I can assist you with? │\\r\\n │ Bypass (Cycle shift+tab) | GLM-5.2   @  ▷ │'),300);}});require(${fx('codeagent-welink-tui-fake.js')}).run(${j(path.join(root, 'keys.jsonl'))},${j(path.join(root, 'linked'))});}
else require(${fx('codeagent-pool-fake/codeagent-fake.js')});`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  return { [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'), USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_CODEAGENT_COMMAND: cmd, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js') };
}

(async () => {
  let hub, c, sid, quitOk = true, ccid = ''; const ccids = new Set(), sids = [];
  const deadline = Date.now() + LIMIT_MS;
  const until = async (fn, label, ms) => { const end = Math.min(deadline, Date.now() + ms); while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(300); } throw Error('等待超时：' + label); };
  const box = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  const popup = `[...document.querySelectorAll('.fi-skill-picker')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0)`;
  const input = () => c.eval(`(${box})?.innerText.replace(/\\u200b/g,'').trim() ?? null`);
  const shot = async name => { try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261225-cardcmd-${name}.png`), Buffer.from(s.data, 'base64')); } catch {} };
  const click = async sel => {
    const p = await c.eval(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.getBoundingClientRect().width>0);if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return{x,y,hit:h===e||e.contains(h)}})()`);
    if (!p?.hit) throw Error('点不到 ' + sel);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  };
  const type = async text => { await click('.floating-input-box'); await sleep(150); await c.send('Input.insertText', { text }); await sleep(300); };
  // 唯一会按回车的地方
  const enter = async expected => {
    const now = await input();
    if (!ALLOWED.includes(expected) || now !== expected || /welink/i.test(now)) throw Error('输入框内容与预期不符，没有按回车：' + j(now));
    for (const e of [{ type: 'rawKeyDown' }, { type: 'char', text: '\r', unmodifiedText: '\r' }, { type: 'keyUp' }]) await c.send('Input.dispatchKeyEvent', { ...e, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  };
  const session = async () => (await c.eval(`ipcRenderer.invoke('get-sessions')`)).find(s => s.id === sid);
  const screen = () => c.eval(`(()=>{const t=terminalCache.get(${j(sid)})?.terminal;if(!t)return'';const b=t.buffer.active,a=[];for(let i=0;i<b.length;i++){const l=(b.getLine(i)?.translateToString(true)||'').trimEnd();if(l.trim())a.push(l)}return a.join('\\n')})()`);
  const inBackstage = v => c.eval(`document.getElementById('btn-backstage')?.getAttribute('aria-pressed')===${j(String(v))}`);
  const feedback = () => c.eval(`document.body.innerText`);
  // 新建一个会话并等它连上（第 2 步每次都用新会话：时机问题只出在终端刚打开时）
  const open = async () => {
    if (STANDIN) { // 替身不支持点名模型：走新建窗口的默认值
      await until(() => c.eval(`!!window.WorkspaceController?.openNewSessionModal`), '新建窗口可用', 30000);
      await c.eval(`window.WorkspaceController.openNewSessionModal({});true`);
      await until(() => c.eval(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'&&document.getElementById('new-session-run-mode')?.value==='serve'`), '新建窗口', 20000);
      await sleep(800); await click('#new-session-submit');
      sid = await until(() => c.eval(`ipcRenderer.invoke('get-sessions').then(l=>l.find(x=>!${j(sids)}.includes(x.id))?.id||'')`), '会话建好', 30000);
    } else {
      const created = await c.eval(`ipcRenderer.invoke('create-session', ${j({ kind: 'codeagent', opts: { cwd: proj, title: 'cardcmd', codeagentAccount: 'personal', codeagentRunMode: 'serve', model: MODEL, codeagentModelPick: true } })})`);
      sid = created?.id; if (!sid) throw Error('建会话失败 ' + j(created).slice(0, 200));
    }
    sids.push(sid);
    await until(() => c.eval(`sessions.has(${j(sid)})`), '会话出现', 20000);
    await c.eval(`selectSession(${j(sid)});true`);
    await until(() => c.eval(`activeSessionId===${j(sid)}&&!!(${box})`), '输入框', 60000);
    // 连上后再开始，并核对真的是卡片方式、点名的轻量模型
    const s0 = await until(async () => { const s = await session(); return s?.nativeRuntime?.connection === 'connected' || ['idle', 'ready'].includes(s?.nativeRuntime?.state) ? s : null; }, 'CodeAgent 连上', 90000);
    R.session = { mode: s0.codeagentRunMode, model: s0.model || s0.currentModel?.id || s0.currentModel || null, state: s0.nativeRuntime?.state, conn: s0.nativeRuntime?.connection };
    if (s0.codeagentRunMode !== 'serve' || (!STANDIN && !/flash/i.test(j(R.session.model)))) throw Error('会话方式或模型不对 ' + j(R.session));
    await sleep(1500);
  };
  const step = async (name, run) => { const at = Date.now(); const row = { name, ok: false }; R.steps.push(row);
    try { Object.assign(row, await run()); } catch (e) { row.error = hide(e.message).slice(0, 300); }
    row.sec = Math.round((Date.now() - at) / 1000); await shot(R.steps.length + (row.ok ? '-ok' : '-fail')); console.log(j({ name, ok: row.ok, sec: row.sec, error: row.error }));
    if (!row.ok) throw Error('停在：' + name); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'cardcmd', windowMode: 'hidden', extraEnv: {
      ...(STANDIN ? standinEnv() : entry.hubEnv(data)), AI_HUB_WORKSPACE_ROOT: work, CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
      WELINK_STANDIN_LOG: path.join(root, 'welink-calls.jsonl'), WELINK_STANDIN_STATE: path.join(root, 'welink-state'), AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url || ''));
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(() => c.eval(`typeof selectSession==='function'&&typeof applyViewMode==='function'`), '界面就绪', 60000);
    await open();

    await step('1-列表里有 /welink（没有按回车）', async () => {
      await type('/wel');
      const row = await until(() => c.eval(`((${popup})?.innerText||'').split('\\n').map(x=>x.trim()).filter(Boolean).join(' | ')`).then(t => /\/welink/.test(t) ? t : ''), '列表里有 /welink', 40000);
      await shot('1-list');
      const kept = await input();
      for (let i = 0; i < 4; i++) for (const t of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type: t, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
      await sleep(400);
      const left = await input();
      return { ok: kept === '/wel' && left === '' && await inBackstage(false), list: row.slice(0, 200), kept, left };
    });
    // 第 1～3 个：新会话直接发；第 4 个：先点开后台停一阵（欢迎页动画一直刷）再点回卡片发，走「已开着的终端」那条路
    for (const n of [4, 1, 2, 3]) {
    if (sids.length > 1 || n !== 4) { ccids.add((await session())?.ccSessionId || ''); await open(); }
    await step(n === 4 ? '2b-后台开着停一阵再从卡片发 /about' : `2-/about 自动进真终端并只代输一次（第 ${n} 个会话）`, async () => {
      if (n === 4) { await click('#btn-backstage'); await until(() => inBackstage(true), '打开后台', 40000); await sleep(STANDIN ? 6000 : 150000);
        await click('#btn-backstage'); await until(() => inBackstage(false), '点回卡片', 20000); await sleep(500); }
      await type('/about'); await sleep(500);
      const before = (await screen()).length;
      await enter('/about');
      const sentAt = Date.now();
      const text = await until(async () => { const t = await feedback(); return /没有这个命令|识别不了|没有执行|没有发出|没有提交|没确认/.test(t) ? 'BAD' : (await inBackstage(true)) ? 'OK' : ''; }, '切到后台', 90000);
      if (text === 'BAD') return { ok: false, page: hide((await feedback()).match(/.{0,80}(?:没有这个命令|识别不了|没有执行|没有发出|没有提交|没确认).{0,80}/)?.[0]) };
      const doneSec = Math.round((Date.now() - sentAt) / 100) / 10;
      const shown = await until(async () => { const t = await screen(); return /\bNode\b/i.test(t) && /\bBun\b/i.test(t) ? t : ''; }, '终端里出现运行环境信息', 40000).catch(() => '');
      await sleep(2500);
      const last = await screen();
      const echoes = (last.match(/(?:^|\s)\/about(?=\s|$)/gm) || []).length;
      return { ok: !!shown && echoes <= 1, before, echoes, doneSec, screen: hide(last).split('\n').slice(-28).map(l => l.trim().replace(/\s{3,}/g, '  ').slice(0, 110)).join('\n').slice(0, shown ? 420 : 1300) };
    });
    }
    await step('3-点回卡片发普通消息，顺序对、只有 1 条', async () => {
      await click('#btn-backstage'); await until(() => inBackstage(false), '回到卡片', 20000);
      await until(async () => (await input()) === '', '输入框是空的', 10000);
      await type(QUESTION); await enter(QUESTION);
      const cards = `[...document.querySelectorAll('#msg-overlay .turn-card')].filter(e=>e.getClientRects().length)`;
      const view = await until(async () => { const v = await c.eval(`(()=>{const a=${cards}.map(e=>({user:e.classList.contains('user'),text:e.innerText}));return a})()`);
        const st = (await session())?.nativeRuntime?.state; const at = v.findIndex(x => x.user && x.text.includes(TOKEN));
        return at >= 0 && v.slice(at + 1).some(x => !x.user && (STANDIN || x.text.includes(TOKEN))) && !['running', 'waiting'].includes(st) ? v : null; }, '这条消息有回答', 150000);
      await sleep(3000);
      const users = view.map((x, i) => [x, i]).filter(([x]) => x.user && x.text.includes(TOKEN));
      const aboutAt = view.findIndex(x => /\/about/.test(x.text));
      ccid = (await session())?.ccSessionId || ''; ccids.add(ccid);
      // 原生会话记录：带编号的用户消息正好 1 条；/about 没有被当成普通话发给模型
      const rec = transcript(ccid);
      return { ok: users.length === 1 && (aboutAt < 0 || aboutAt < users[0][1]) && (STANDIN || rec.users === 1), cards: view.length, userCards: users.length, aboutCard: aboutAt, transcript: rec };
    });
    // 输入框第一个字的颜色和光标位置（xterm 自己的记录）：占位灰字与用户打的字要分得开
    const ink = () => c.eval(`(()=>{const t=terminalCache.get(${j(sid)}).terminal,b=t.buffer.active;for(let y=t.rows-1;y>=0;y--){const l=b.getLine(b.baseY+y),x=(l?.translateToString(true)||'').search(/^\\s*[│┃]\\s*>/)<0?-1:l.translateToString(true).indexOf('>')+2;if(x>1){const q=l.getCell(x);return{dim:q.isDim(),mode:q.getFgColorMode(),fg:q.getFgColor(),ch:q.getChars(),x,cursor:[b.cursorX,b.cursorY-y]}}}return null})()`);
    await step('4-后台有草稿时从卡片发 /about：不清、说原因、按钮能打开终端', async () => {
      await click('#btn-backstage'); await until(() => inBackstage(true), '打开后台', 40000);
      await until(async () => /Anything I can assist/.test(await screen()), '空输入框', 40000); await sleep(1500);
      const blank = await ink();
      await click('.xterm-screen'); await c.send('Input.insertText', { text: 'keep-my-draft' }); // 只打字，绝不按回车
      await until(async () => /> keep-my-draft/.test(await screen()), '草稿在框里', 10000); const draft = await ink();
      await click('#btn-backstage'); await until(() => inBackstage(false), '回到卡片', 20000); await sleep(6000);
      await type('/about'); await enter('/about');
      const said = await until(async () => (await feedback()).match(/终端里有没发出的内容[^\n]*/)?.[0], '说明有没发出的内容', 40000);
      await click('.codex-command-feedback-open'); await until(() => inBackstage(true), '按钮打开终端', 20000); await sleep(1000);
      const kept = /> keep-my-draft/.test(await screen());
      // 推荐输入能不能和草稿分开，靠这两样；分不开只会多拦（安全），所以只报告、不判失败
      const hintReady = !!blank && blank.cursor[0] === blank.x && blank.cursor[1] === 0 && (!!blank.dim || !!blank.mode && (blank.mode !== draft?.mode || blank.fg !== draft?.fg));
      return { ok: kept && !/> \/about/.test(await screen()), said, kept, hintReady, blank, draft };
    });
    for (let n = 1; n <= 3; n++) await step(`5-终端会话直接发 /about（第 ${n} 个会话）`, async () => {
      ccids.add((await session())?.ccSessionId || '');
      const made = await c.eval(`ipcRenderer.invoke('create-session', ${j({ kind: 'codeagent', opts: { cwd: proj, title: 'cardcmd', codeagentRunMode: 'pty', codeagentFollowCli: true, codeagentModelPick: false, ...(STANDIN ? {} : { codeagentAccount: 'personal' }) } })})`);
      sid = made?.id; if (!sid) throw Error('建会话失败 ' + j(made).slice(0, 200)); sids.push(sid);
      await until(() => c.eval(`sessions.has(${j(sid)})`), '会话出现', 20000); await c.eval(`selectSession(${j(sid)});applyViewMode('pty');true`);
      if ((await session())?.codeagentModelPick) throw Error('这个会话要开 /model 菜单，停手'); // 跟随 CodeAgent 自己的模型，绝不开模型菜单
      const at = Date.now(), text = '/about'; if (!ALLOWED.includes(text)) throw Error('不在白名单');
      await c.eval(`window.__sent=null;ipcRenderer.invoke('session:send-prompt', ${j({ sessionId: sid, text, clientSubmissionId: crypto.randomUUID(), waitForCliReady: true, codeagentInteractiveCommand: true })}).then(r=>{window.__sent=r},e=>{window.__sent={ok:false,message:e.message}});true`);
      const r = await until(() => c.eval('window.__sent'), '发送有结果', 120000);
      const doneSec = Math.round((Date.now() - at) / 100) / 10; await sleep(1500);
      const last = await screen(), ran = /\bNode\b/i.test(last) && /\bBun\b/i.test(last);
      // 说成功就得真执行了；没确认、没执行都要如实说
      return { ok: ran && r.ok === true && !r.unconfirmed, honest: ran || !r.ok || !!r.unconfirmed, ran, doneSec, result: { ok: r.ok, unconfirmed: r.unconfirmed, code: r.code, sendStatus: r.sendStatus, message: hide(r.message || '').slice(0, 120) }, screen: ran ? '' : hide(last).slice(-700) };
    });
    R.ok = true;
  } catch (e) { R.ok = false; R.errors.push(hide(e.message).slice(0, 300)); if (c) await shot('error'); }
  finally {
    if (c && sid) await session().then(s => ccids.add(s?.ccSessionId || '')).catch(() => {});
    if (c) for (const id of sids) await c.eval(`ipcRenderer.invoke('close-session', ${j(id)}).then(()=>true).catch(()=>false)`).catch(() => {});
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub, { timeoutMs: 30000 }).catch(e => { quitOk = false; R.errors.push('退出 ' + hide(e.message)); });
  }
  try { R.welinkCalls = fs.readFileSync(path.join(root, 'welink-calls.jsonl'), 'utf8').trim().split('\n').length; } catch { R.welinkCalls = 0; }
  if (entry) try { const f = entry.finish({ dataDir: data, sessionIds: [...ccids].filter(Boolean), quitOk }); R.finish = { removed: f.removed.length, settingsUnchanged: f.settingsUnchanged, fatal: f.fatal.slice(0, 5).map(hide) }; if (!f.settingsUnchanged) R.ok = false; } catch (e) { R.ok = false; R.errors.push('收尾 ' + hide(e.message)); }
  fs.writeFileSync(path.join(out, '20261225-cardcmd-report.json'), j(R, null, 1));
  if (quitOk && !STANDIN) try { await sleep(1500); removeTree(root); } catch (e) { R.errors.push('临时目录没删净 ' + e.code); }
  console.log('CARDCMD_DIGEST ' + j({ ...R, steps: R.steps.map(x => x.ok ? { ...x, screen: undefined, list: undefined } : x) }).slice(0, 5200));
  process.exit(R.ok ? 0 : 1);

  function transcript(id) {
    const res = { users: 0, aboutAsPrompt: 0, files: 0 }; if (!id) return res;
    const seen = new Set();
    for (const base of [entry?.dir && path.join(entry.dir, 'projects'), path.join(data, 'codeagent-card-config')].filter(Boolean)) (function walk(dir, depth) {
      if (depth > 4) return; let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of es) { const f = path.join(dir, e.name);
        if (e.isDirectory()) walk(f, depth + 1);
        else if (e.name === id + '.jsonl') { res.files++; for (const line of fs.readFileSync(f, 'utf8').split('\n')) { let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.type !== 'user' || m.isMeta || seen.has(m.uuid)) continue; seen.add(m.uuid); const t = typeof m.message?.content === 'string' ? m.message.content : (m.message?.content || []).map(x => x.text || '').join('');
          if (t.includes(TOKEN)) res.users++; if (/^\s*\/about\s*$/.test(t)) res.aboutAsPrompt++; } } } })(base, 0);
    return res;
  }
})();
