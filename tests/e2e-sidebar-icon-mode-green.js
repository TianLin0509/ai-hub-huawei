'use strict';
// 会话栏图标显示方式（2026-12-21）真机验收：已安装的 Hub 程序 + 本分支代码（经 tests/e2e-isolated-hub.js 当驱动用），无头，CDP 操作。
// 会话是 __hubE2E 假会话（只在界面层，不连模型、不借账号）：CodeAgent（GLM / DeepSeek 模型）、Claude、Codex、Antigravity、PowerShell。
// 流程：默认「按模型」→「⋯」菜单 → 切「按 Agent」→ 刷新页面仍记住 → 启动中心看新 CodeAgent 图标 → 切回「按模型」。
// 截图 1440×900，另存一份到 %USERPROFILE%\green-work\shots-20261221-sidebar-icon-mode（隔离目录收尾会删）。
//   node tests/e2e-sidebar-icon-mode-green.js --exe <AI Hub Community.exe> --entry <app dir> --port 19700 --root-file <f>
const fs = require('fs'), path = require('path'), os = require('os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19700'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-iconmode-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
const keep = process.env.ICON_MODE_SHOTS_DIR || path.join(os.homedir(), 'green-work', 'shots-20261221-sidebar-icon-mode');
for (const d of [out, dataDir, home, path.join(root, 'codeagent'), path.join(root, 'work'), keep]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'sidebar-icon-mode-green', startedAt: new Date().toISOString(), checks: [], screenshots: [], kept: [], logos: {}, pids: [], passed: false };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };
const now = Date.now();
const FAKE = [
  { id: 'ia-caglm', kind: 'codeagent', title: 'CodeAgent · GLM 模型', currentModel: { id: 'GLM-5.2-WX' } },
  { id: 'ia-cads', kind: 'codeagent', title: 'CodeAgent · DeepSeek 模型', currentModel: { id: 'deepseek-v4.1-flash' } },
  { id: 'ia-cl', kind: 'claude', title: 'Claude Code', currentModel: { id: 'claude-sonnet-5-5' } },
  { id: 'ia-cx', kind: 'codex', title: 'Codex CLI' },
  { id: 'ia-gm', kind: 'gemini', title: 'Antigravity CLI' },
  { id: 'ia-ps', kind: 'powershell', title: 'PowerShell' },
].map((s, i) => ({ status: 'idle', lastMessageTime: now - i * 60000, createdAt: now - 3600000, ...s }));
let hub = null, c = null;

(async () => {
  try {
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'icon-mode-green', executablePath: exe,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
        CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), AI_HUB_LEGACY_WORKSPACE_ROOTS: '',
        AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        DEEPSEEK_API_KEY: '', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    report.pids.push(hub.pid); save();
    for (let i = 0; !c; i++) {
      try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr).catch(() => false)) return true; await sleep(250); } throw Error('等待超时：' + expr.slice(0, 120)); };
    const shot = async name => {
      const file = path.join(out, '20261221-sidebar-icon-mode-' + name + '.png');
      const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file);
      const k = path.join(keep, path.basename(file)); fs.copyFileSync(file, k); report.kept.push(k);
      const jp = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 }); const kj = k.replace(/\.png$/, '.jpg'); fs.writeFileSync(kj, Buffer.from(jp.data, 'base64')); report.kept.push(kj);
      save();
    };
    const center = sel => c.eval(`(()=>{const e=document.querySelector(${j(sel)});if(!e)throw new Error('missing '+${j(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const click = async sel => { const p = await center(sel); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p }); };
    const logos = () => c.eval(`(()=>{const o={};for(const el of document.querySelectorAll('#session-list .session-item[data-session-id^="ia-"]')){const m=/\\blogo-([\\w-]+)/.exec(el.querySelector('.sl-kind')?.className||'');o[el.dataset.sessionId]=m?m[1]:''}return o})()`);
    // 图标真的画出来了（图片能解码、不是空白），不只是类名对
    const drawn = sel => c.eval(`(async()=>{const e=document.querySelector(${j(sel)});if(!e)return 'missing';const u=/url\\("?([^")]+)"?\\)/.exec(getComputedStyle(e).backgroundImage)?.[1];if(!u)return 'no-image';const im=new Image();im.src=u;try{await im.decode()}catch{return 'decode-failed '+u}return im.naturalWidth>0?'ok '+u.split('/').pop():'empty'})()`);
    const ready = async () => {
      await until('!!window.__hubE2E && !!window.__hubE2E.addFakeSessions && !!document.getElementById("session-list")', 60000);
      await c.eval('window.__hubE2E.clearSessions()');
      await c.eval(`window.__hubE2E.addFakeSessions(${j(FAKE)})`);
      await until(`document.querySelectorAll('#session-list .session-item[data-session-id^="ia-"]').length===${FAKE.length}`);
      await sleep(400);
    };
    // 聊天头像（12-21 负责人定：跟着图标显示走）：用真实的卡片渲染代码和样式画两张回答卡（CodeAgent+GLM、Claude），放在主区，截图里和会话栏同框。
    // 卡片 HTML 在驱动这边用本分支真实的卡片渲染代码生成（和单测同样的最小配置），再放进页面；样式、图片和「就地换图」都是页面自己的。
    // 生成时按页面当前的图标显示偏好取头像（驱动进程没有 localStorage，借一个只读的）。
    const cards = async () => {
      const mode = await c.eval(`localStorage.getItem('hubSidebarIconMode')`);
      const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => (k === 'hubSidebarIconMode' ? mode : null), setItem() {} } });
      let html;
      try {
        const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        const r = require('../renderer/turn-card-renderer.js').createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
          marked: { parse: v => '<p>' + esc(v) + '</p>' }, DOMPurify: { sanitize: v => v }, formatAbsoluteTime: () => '21:30', normalizeMarkdownPathBreaks: v => v });
        const now = Date.now();
        html = [{ id: 'e2', role: 'assistant', text: 'CodeAgent（GLM 模型）的回答：接口文档已经整理好。', kind: 'codeagent', model: 'GLM-5.2-WX', ts: now - 50000 },
          { id: 'e3', role: 'assistant', text: 'Claude Code 的回答：头像不受图标显示影响。', kind: 'claude', model: 'claude-sonnet-5-5', ts: now - 40000 }].map(t => r.renderTurnCard(t)).join('');
      } finally { if (saved) Object.defineProperty(globalThis, 'localStorage', saved); else delete globalThis.localStorage; }
      report.cardHtmlHasAvatar = /data-av-kind/.test(html);
      return c.eval(`(()=>{let host=document.getElementById('e2e-chat-avatars');if(!host){host=document.createElement('div');host.id='e2e-chat-avatars';host.className='msg-overlay';host.style.cssText='position:fixed;left:390px;top:80px;width:1000px;height:420px;overflow:auto;z-index:50;background:var(--bg-primary);border:1px solid var(--border-color);border-radius:12px;padding:16px';document.body.appendChild(host)}
        host.innerHTML=${j(html)};return host.querySelectorAll('img[data-av-kind]').length})()`);
    };
    const avatars = () => c.eval(`[...document.querySelectorAll('#e2e-chat-avatars .turn-avatar img[data-av-kind]')].map(i=>i.dataset.avKind+'='+i.getAttribute('src').split('/').pop())`);
    const openMore = async () => { await click('[data-s2-tool="more"]'); await until('!!document.getElementById("sidebar-s2-menu")'); };
    const menuClick = async control => { await click(`#sidebar-s2-menu [data-sidebar-control="${control}"]`); await until('!document.getElementById("sidebar-s2-menu")'); await sleep(300); };

    await ready();
    report.hubVersion = await c.eval('document.title').catch(() => null);
    check('默认没有存过图标显示偏好', await c.eval("localStorage.getItem('hubSidebarIconMode')===null"));
    let L = report.logos.model = await logos();
    check('按模型（默认）：CodeAgent+GLM 仍是原 GLM 图标、CodeAgent+DeepSeek 显示 DeepSeek、其余各显各家', L['ia-caglm'] === 'codeagent-glm' && L['ia-cads'] === 'deepseek' && L['ia-cx'] === 'codex' && L['ia-gm'] === 'gemini' && L['ia-ps'] === 'powershell', L);
    check('按模型：原 GLM 图标真的画出来', /^ok /.test(await drawn('#session-list [data-session-id="ia-caglm"] .sl-kind')));
    await cards();
    report.avatars = { model: await avatars() };
    check('按模型：CodeAgent 聊天头像是 GLM 画像，Claude 是 Claude 画像', j(report.avatars.model) === j(['codeagent=glm.png', 'claude=claude.png']), report.avatars.model);
    await shot('1-by-model');

    await openMore();
    const items = await c.eval(`[...document.querySelectorAll('#sidebar-s2-menu [data-sidebar-control^="icon-mode:"]')].map(e=>({c:e.dataset.sidebarControl,t:e.textContent.trim(),on:e.getAttribute('aria-checked')==='true'||e.classList.contains('checked')||/✓/.test(e.textContent)}))`);
    report.menu = items;
    check('「⋯」菜单有「图标显示」两项：按模型 / 按 Agent', items.length === 2 && /按模型/.test(items[0].t) && /按 Agent/.test(items[1].t), items);
    check('「⋯」菜单里按模型是当前选中项', items[0]?.on === true && items[1]?.on === false, items);
    check('「⋯」菜单有「图标显示」分组标题', await c.eval(`/图标显示/.test(document.getElementById('sidebar-s2-menu').textContent)`));
    await shot('2-more-menu');

    const t0 = Date.now();
    await menuClick('icon-mode:agent');
    await until(`document.querySelector('#session-list [data-session-id="ia-caglm"] .sl-kind')?.classList.contains('logo-codeagent')`, 5000);
    report.switchMs = Date.now() - t0;
    L = report.logos.agent = await logos();
    check('按 Agent：两个 CodeAgent 会话都换成新图标，Claude 显示 Claude，其余不变', L['ia-caglm'] === 'codeagent' && L['ia-cads'] === 'codeagent' && L['ia-cl'] === 'claude' && L['ia-cx'] === 'codex' && L['ia-gm'] === 'gemini' && L['ia-ps'] === 'powershell', L);
    check('切换即时生效（不用刷新，2 秒内）', report.switchMs < 2000, report.switchMs);
    check('新 CodeAgent 图标（彩色 A）真的画出来', /^ok codeagent\.svg/.test(await drawn('#session-list [data-session-id="ia-caglm"] .sl-kind')));
    check('选择已保存', await c.eval("localStorage.getItem('hubSidebarIconMode')") === 'agent');
    report.avatars.agent = await avatars();
    check('按 Agent：已画好的 CodeAgent 聊天头像就地换成新图标，Claude 不变', j(report.avatars.agent) === j(['codeagent=codeagent.svg', 'claude=claude.png']), report.avatars.agent);
    const avDrawn = await c.eval(`(async()=>{const i=document.querySelector('#e2e-chat-avatars img[data-av-kind="codeagent"]');if(!i)return 'missing';await i.decode().catch(()=>{});return i.naturalWidth>0?'ok '+i.naturalWidth+'px':'empty'})()`);
    check('聊天头像里的新图标真的画出来', /^ok /.test(avDrawn), avDrawn);
    await shot('3-by-agent');

    await c.send('Page.reload', {});
    await sleep(2000);
    await ready();
    L = report.logos.afterReload = await logos();
    check('刷新页面后仍是按 Agent', L['ia-caglm'] === 'codeagent' && L['ia-cl'] === 'claude', L);
    await cards();
    report.avatars.afterReload = await avatars();
    check('刷新后新画的 CodeAgent 聊天头像也是新图标', j(report.avatars.afterReload) === j(['codeagent=codeagent.svg', 'claude=claude.png']), report.avatars.afterReload);
    await shot('4-by-agent-after-reload');

    await click('#btn-new-more');
    await until(`getComputedStyle(document.getElementById('new-session-menu')).display!=='none'`);
    await sleep(500);
    check('启动中心的 CodeAgent 选项显示新图标', /^ok codeagent\.svg/.test(await drawn('#new-session-menu .new-session-option[data-kind="codeagent"] .ai-logo')));
    await shot('5-launch-center');
    await c.eval(`document.getElementById('new-session-close')?.click()`); await sleep(400);

    await openMore(); await menuClick('icon-mode:model');
    L = report.logos.back = await logos();
    check('切回按模型：和默认一样', j(L) === j(report.logos.model), L);
    check('切回后保存为 model', await c.eval("localStorage.getItem('hubSidebarIconMode')") === 'model');
    report.avatars.back = await avatars();
    check('切回按模型：聊天头像恢复画像', j(report.avatars.back) === j(report.avatars.model), report.avatars.back);
    await shot('6-back-to-model');
    report.passed = report.checks.every(x => x.ok);
  } catch (e) {
    report.error = String(e && e.stack || e).slice(0, 1500); if (e && e.logTail) report.logTail = String(e.logTail).slice(-2000);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, '20261221-sidebar-icon-mode-failure.png'); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.screenshots.push(f); } } catch {}
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => {});
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
