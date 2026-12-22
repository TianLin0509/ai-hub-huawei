'use strict';
// 长回答自动折（版本验收用）：隔离数据目录、空 HOME 的真实 Hub + 假 CodeAgent，不带账号、不联网、不碰系统剪贴板。
// 从新建会话、发一句、流式收到一篇没写分界标记的长回答开始，依次验：
//   自动折 → 展开 → 复制全文 → 搜索命中自动展开 →「以后都展开」→ 关掉 Hub 重开同一会话仍展开 →「恢复折叠」。
// 用法：node tests/e2e-20261222-brief-fold-codeagent-cdp.js [截图目录]；VIEW=classic|clean 选卡片样式（默认 classic）。
//       HUB_E2E_EXE=<安装包里的 exe> 时直接测安装好的程序，不设则用源码启动。
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const VIEW = process.env.VIEW === 'clean' ? 'clean' : 'classic';
const out = path.resolve(process.argv[2] || 'artifacts/20261222-brief-fold-codeagent');
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const ANSWER = `**三个方案里推荐缓存方案，两天能上线。**

${'缓存方案只改读取一层，写入路径和现有接口都不动，出问题可以直接关掉开关退回原状。'.repeat(4)}

## 各区域对比

| 区域 | W48 | W49 | 判断 |
| --- | --- | --- | --- |
| 华东 | 0.51 | 0.62 | 超过 |
| 华南 | 0.44 | 0.41 | 正常 |

## 依据

${'华东本周新增的问题主要来自两个新接入的模块，老模块与上周持平；把这两个模块剔除后，缺陷密度与上周基本一致。'.repeat(8)}

## 后续安排

- 「订单同步」补空订单号与重复提交的用例，预计 1 天。
- 「报表导出」补跨月导出的用例，并给接口超时加一次重试，预计 1.5 天。
`;

function writeStandIn(root) {
  const dir = path.join(root, 'standin'); fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json'), reply = path.join(dir, 'reply.md'), js = path.join(dir, 'standin.js'), cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  fs.writeFileSync(reply, ANSWER);
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  Object.assign(process.env, { SERVE_FAKE_SESSION: '1', SERVE_FAKE_PROVIDERS: ${j(providers)}, SERVE_FAKE_REPLY_FILE: ${j(reply)}, SERVE_FAKE_STORE: ${j(path.join(dir, 'sessions.json'))} });
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
`);
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-brief-ca-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work'), caDir = path.join(root, 'codeagent');
  for (const d of [home, data, work, caDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CLAUDE_HUB_E2E_FAKE_CLIPBOARD: '1', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root), AI_HUB_CODEAGENT_CONFIG_DIR: caDir,
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    CLAUDE_PROXY: 'http://127.0.0.1:9', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = path.join(root, 'empty');
  const failures = [], report = {};
  let hub = null, c = null;
  const check = (name, ok, detail) => { report[name] = { ok: !!ok, detail }; if (!ok) failures.push(name); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + String(j(detail)).slice(0, 400)); };
  const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(200); } throw Error('等待超时：' + what + ' ' + String(last).slice(0, 200)); };
  const shot = async name => { await sleep(300); fs.writeFileSync(path.join(out, `20261222-brief-fold-codeagent-${VIEW}-${name}.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  const click = async sel => {
    const p = await c.eval(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].filter(x=>x.getClientRects().length).pop();if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+Math.min(30,r.width/2),y:r.y+Math.min(12,r.height/2)}})()`);
    if (!p) throw Error('点不到 ' + sel);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    await sleep(300);
  };
  const start = async () => {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'brief-fold-codeagent', extraEnv: env, ...(process.env.HUB_E2E_EXE ? { executablePath: path.resolve(process.env.HUB_E2E_EXE), cwd: path.dirname(path.resolve(process.env.HUB_E2E_EXE)) } : {}) });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', '界面就绪');
    await until(`!!document.querySelector('[data-card-style-pick="${VIEW}"]')`, '卡片样式开关');
    await c.eval(`document.querySelector('[data-card-style-pick="${VIEW}"]').click()`);
    await sleep(1500);
  };
  const create = async () => {
    const before = await c.eval('activeSessionId');
    await c.eval('window.WorkspaceController.openNewSessionModal({})');
    await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width>0 && !!document.querySelector('.new-session-option[data-kind="codeagent"]')`, '新建会话窗口');
    await sleep(800); await click('.new-session-option[data-kind="codeagent"]');
    await c.eval(`(()=>{const s=document.querySelector('#new-session-run-mode');if(s&&s.value!=='serve'){s.value='serve';s.dispatchEvent(new Event('change',{bubbles:true}))}const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${j(work)};for(const t of ['input','change'])i.dispatchEvent(new Event(t,{bubbles:true}))}return true})()`);
    await sleep(400); await click('#new-session-submit');
    await until(`activeSessionId && activeSessionId!==${j(before)} && [...document.querySelectorAll('.floating-input-box')].some(x=>x.getBoundingClientRect().width>0)`, '新会话输入框');
    await sleep(1500);
    return c.eval('activeSessionId');
  };
  const send = async text => {
    await click('.floating-input-box'); await c.send('Input.insertText', { text }); await sleep(200);
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }); await c.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', ...key }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const CARD = `[...document.querySelectorAll('#msg-overlay .turn-card.assistant')].filter(k=>k.textContent.includes('推荐缓存方案')).pop()`;
  const open = async id => {
    await click(`.session-item[data-session-id="${id}"]`);
    await until(`activeSessionId===${j(id)}`, '切到会话');
    if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
    await until(`!!(${CARD})`, '长回答的卡片');
    await sleep(900);
  };
  const fold = () => c.eval(`(()=>{const k=${CARD},d=k?.querySelector('details.brief-detail'),s=d?.querySelector('summary');return{folded:!!d,open:!!d?.open,label:(s?.querySelector('.brief-toggle')?.innerText||'').replace(/\\s+/g,' ').trim(),
    always:s?.querySelector('.brief-always')?.getClientRects().length?s.querySelector('.brief-always').textContent.trim():'',brief:k.innerText.includes('推荐缓存方案'),detail:k.innerText.includes('跨月导出')}})()`);
  try {
    await start();
    const id = await create();
    await send('长回答验收：三个方案选哪个上线最快？');
    await until(`(${CARD})?.textContent.includes('预计 1.5 天')`, '收到整篇回答');
    await sleep(2500);
    let f = await fold();
    check('正看着写完的那条不当面收起', !f.folded && f.detail, f);
    const other = await create(); // 离开再回来：正看着写完的那条不当面收起，回来时才折
    check('建了两个不同的会话', id && other && id !== other, { id, other });
    await open(id);
    f = await fold(); await shot('1-自动折');
    check('没写分界标记的长回答自动折：精要露出，后半段收成一行', f.folded && !f.open && f.brief && !f.detail && /展开详情 · [\d,]+ 字/.test(f.label), f);
    await click('details.brief-detail > summary .brief-toggle'); f = await fold(); await shot('2-展开');
    check('点「展开详情」原位展开，右侧有「以后都展开」', f.open && f.detail && f.always === '以后都展开', f);
    await click('details.brief-detail > summary .brief-toggle'); f = await fold();
    check('再点收起', f.folded && !f.open && !f.detail, f);

    const fake = await c.eval(`process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE==='1'`);
    check('测试用的是内存剪贴板，不碰系统剪贴板', fake, { fake });
    if (fake) {
      await c.eval(`require('electron').clipboard.writeText('')`);
      const hit = await c.eval(`(()=>{const b=(${CARD}).querySelector('[data-action="copy"], [data-action="conversation-copy"], [data-action="reply-copy"]');if(!b)return null;b.click();return b.dataset.action})()`);
      await sleep(700);
      const text = await c.eval(`require('electron').clipboard.readText()`);
      check('折着的时候点「复制」拿到全文，不带按钮文字和标记', hit && text.includes('推荐缓存方案') && text.includes('跨月导出') && !/展开详情|以后都展开|hub:detail/.test(text), { hit, chars: text.length });
    }

    await c.eval(`(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'f',code:'KeyF',ctrlKey:true,bubbles:true}));return true})()`);
    await until(`!!document.getElementById('terminal-search-input')?.getClientRects().length`, '搜索框', 8000);
    await c.eval(`(()=>{const i=document.getElementById('terminal-search-input');i.focus();i.select();return true})()`);
    await c.send('Input.insertText', { text: '跨月导出' }); await sleep(1200);
    const found = await c.eval(`(()=>{const o=document.getElementById('msg-overlay').getBoundingClientRect();for(const r of CSS.highlights?.get('session-find-current')||[]){const b=r.getBoundingClientRect();return{text:r.toString(),visible:b.height>0&&b.top>=o.top&&b.bottom<=o.bottom}}return{count:document.getElementById('terminal-search-count')?.textContent}})()`);
    f = await fold(); await shot('3-搜索命中');
    check('搜索命中折起的内容：自动展开并停在那一处', f.open && found.text === '跨月导出' && found.visible, { ...found, open: f.open });
    await c.eval(`(()=>{document.getElementById('terminal-search-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return true})()`); await sleep(500);

    if (!(await fold()).open) await click('details.brief-detail > summary .brief-toggle');
    await click('.brief-always'); f = await fold();
    check('点「以后都展开」后变成「恢复折叠」', f.open && f.always === '恢复折叠', f);
    await gracefulQuit(hub); hub = null; await sleep(1500);
    await start(); await open(id);
    f = await fold(); await shot('4-重开后仍展开');
    check('关掉 Hub 重开同一会话：仍然直接展开', f.folded && f.open && f.detail && f.always === '恢复折叠', f);
    await click('.brief-always'); f = await fold();
    check('「恢复折叠」当场收起', f.folded && !f.open && !f.detail, f);
  } catch (e) { failures.push(e.message); console.log('FAIL ' + e.stack); if (c) await shot('出错').catch(() => {}); }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    fs.writeFileSync(path.join(out, `20261222-brief-fold-codeagent-${VIEW}-结果.json`), JSON.stringify({ failures, report }, null, 2));
    console.log(failures.length ? 'FAILURES ' + failures.length : 'ALL PASS');
    process.exit(failures.length ? 1 : 0);
  }
})();
