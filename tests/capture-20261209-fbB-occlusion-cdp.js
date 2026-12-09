'use strict';
// 反馈 B（2026-12-09）界面遮挡与跳动复现 / 验收：隔离 Hub（隐藏窗口、临时数据、假 CodeAgent，不调用模型），1440 宽、浅色（codex）与深色（dark）。
//   ① 后台模式（终端视图）：假 CLI 在终端最底部画一个「一次问 3 个问题」的决策菜单，量终端可见区底边与 Hub 输入栏顶边，
//      看最下面几行是否被输入栏盖住（#686「最下面两个选项被挡住」）。
//   ② 卡片模式：同一菜单在卡片输入框上方的决策行是否完整可见。
//   ③ 模型菜单：点输入栏的模型 chip，菜单每一项的中心点是否真的点得到（elementFromPoint 命中菜单自己）、是否超出窗口。
//   ④ 功能导航取消固定后：鼠标停在左缘，3 秒内展开 / 收起来回切换的次数（#722 侧栏反复显隐）。
// 用法：node tests/capture-20261209-fbB-occlusion-cdp.js --out <目录> --tag before|after [--entry <仓库>] [--height 900]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };

const MODELS = ['GLM-5.2-WX-Auto', 'GLM-5.3', 'DeepSeek-V4.1', 'DeepSeek-V4.1-Flash', 'Qwen3.8-27B', 'Qwen3.8-235B', 'Kimi-K3', 'MiniMax-M3',
  'Pangu-Pro', 'Pangu-Ultra', 'GLM-5.2-Air', 'DeepSeek-R2'];

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: MODELS[0] }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: MODELS, defaultModel: MODELS[0], source: 'test-fixture' });
}

// 终端视图：终端可见区底边、输入栏顶边、终端最后一行在不在输入栏上方。
const TERMINAL_GEOMETRY = `(() => {
  const panel = document.querySelector('#terminal-panel');
  const bar = panel?.querySelector('.floating-input-bar.visible');
  const screen = [...document.querySelectorAll('#terminal-panel .xterm-screen')].find(e => e.getBoundingClientRect().height > 0);
  if (!screen) return null;
  const s = screen.getBoundingClientRect(), b = bar ? bar.getBoundingClientRect() : null;
  const rows = Number(screen.closest('.xterm')?.querySelector('.xterm-rows')?.children.length) || 0;
  const rowH = rows ? s.height / rows : 0;
  const covered = b && b.height ? Math.max(0, Math.ceil((s.bottom - b.top) / (rowH || 1))) : 0;
  return { screenTop: Math.round(s.top), screenBottom: Math.round(s.bottom), barTop: b ? Math.round(b.top) : null, barH: b ? Math.round(b.height) : 0,
    rowH: Math.round(rowH * 10) / 10, rowsCoveredByBar: covered, viewport: innerHeight };
})()`;

const MENU_GEOMETRY = `(() => {
  const m = document.querySelector('.model-picker-menu');
  if (!m) return null;
  const r = m.getBoundingClientRect();
  const items = [...m.querySelectorAll('.model-picker-item')];
  const hidden = items.filter(it => { const q = it.getBoundingClientRect(); const y = q.top + q.height / 2, x = q.left + Math.min(40, q.width / 2);
    if (y < 0 || y > innerHeight) return true; const hit = document.elementFromPoint(x, y); return !(hit && m.contains(hit)); }).map(it => it.innerText.trim().split('\\n')[0]);
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height), scrollH: m.scrollHeight, clientH: m.clientHeight, items: items.length, notClickable: hidden, viewport: innerHeight };
})()`;

async function run() {
  const outDir = path.resolve(arg('out', path.join(REPO, 'artifacts', 'fbB')));
  const tag = arg('tag', 'now'), entry = path.resolve(arg('entry', REPO)), height = Number(arg('height', 900));
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fbB-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  seed(personal);
  const result = { tag, entry, height, themes: {}, rendererErrors: [], shots: [] };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-permission-standin/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_CONFIG_ENV: 'FAKE_CA_CONFIG_DIR', AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), AI_HUB_CODEAGENT_SERVE: '0',
    FAKE_MENU_STYLE: 'ask3', FAKE_MENU_DELAY_MS: '4000', FAKE_MENU_COUNT: '1',
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: entry, cwd: entry, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'fbB-occlusion', extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') result.rendererErrors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)); } catch {} });
    await c.send('Runtime.enable');
    const wait = async (expr, what, timeout = 40000) => { let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); } throw Error('Timeout ' + what + (last ? ': ' + last : '')); };
    const capture = async () => { for (let i = 0; ; i++) { try { return await c.send('Page.captureScreenshot', { format: 'png' }); } catch (e) { if (i >= 4) throw e; await sleep(500); } } };
    const shot = async name => { await sleep(300); const f = path.join(outDir, `20261209-fbB-${name}-${tag}.png`); fs.writeFileSync(f, Buffer.from((await capture()).data, 'base64')); result.shots.push(f); };
    const mouse = async (x, y, type = 'mouseMoved') => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function" && typeof applyViewMode === "function"', 'renderer ready');
    await sleep(1500);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: '示例：遮挡复现', mcpProfile: 'none', permissionMode: 'default' } })})`);
    if (!created?.id) throw Error('create-session failed: ' + j(created));
    const sid = j(created.id);
    await c.eval(`selectSession(${sid})`);
    // 在卡片视图里等菜单画出来：假 CLI 不报「等你操作」状态，卡片决策行靠卡片视图下的终端输出触发
    await c.eval(`applyViewMode('card'), true`);
    // 终端缓冲区最后几行（判断菜单画没画出来、PTY 行数是多少）
    const BUFFER = `(() => { const t = terminalCache.get(${sid})?.terminal; if (!t) return null; const b = t.buffer.active; const lines = [];
      for (let i = Math.max(0, b.baseY); i < b.baseY + t.rows; i++) lines.push(b.getLine(i)?.translateToString(true) || '');
      return { rows: t.rows, cols: t.cols, tail: lines.slice(-14) }; })()`;
    try { await wait(`(${BUFFER})?.tail.some(l => l.includes('Enter to select'))`, 'ask3 menu drawn', 90000); } catch (e) { result.menuWaitError = e.message; }
    result.bufferAtMenu = await c.eval(BUFFER);
    await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
    for (const theme of ['codex', 'dark']) {
      const t = result.themes[theme] = {};
      await c.eval(`themeController.setTheme(${j(theme)})`);
      await sleep(600);
      // ① 终端视图
      await c.eval(`applyViewMode('terminal'), true`);
      await sleep(1200);
      await mouse(1300, 120);
      t.terminal = await c.eval(TERMINAL_GEOMETRY);
      t.terminal.ptyRows = (await c.eval(BUFFER))?.rows;
      t.terminal.lastVisibleLine = (await c.eval(BUFFER))?.tail.at(-1);
      await shot(`terminal-ask3-${theme}`);
      // ② 卡片视图
      await c.eval(`applyViewMode('card'), true`);
      try { await wait(`!!document.querySelector('.card-view-active .pty-choice-inline[data-mode="menu"]:not([hidden]) .pty-choice-option')`, 'card choice row', 15000); } catch {}
      await sleep(600);
      // 每个选项是否完整落在面板内、点得到（中心点 elementFromPoint 命中它自己）
      t.card = await c.eval(`(() => { const row = document.querySelector('.card-view-active .pty-choice-inline:not([hidden])'); const bar = document.querySelector('#terminal-panel .floating-input-bar.visible');
        const panel = document.querySelector('#terminal-panel').getBoundingClientRect();
        const r = row?.getBoundingClientRect(), b = bar?.getBoundingClientRect();
        const opts = row ? [...row.querySelectorAll('.pty-choice-option')].map(o => { const q = o.getBoundingClientRect(); const hit = document.elementFromPoint(Math.min(q.right - 4, panel.right - 2), q.top + q.height / 2);
          return { label: o.textContent.slice(0, 18), right: Math.round(q.right), fullyInside: q.right <= panel.right - 1 && q.left >= panel.left, clickable: !!(hit && o.contains(hit)) }; }) : [];
        return { row: r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height), mode: row.dataset.mode } : null, panelRight: Math.round(panel.right),
          options: opts, hiddenOptions: opts.filter(o => !o.fullyInside || !o.clickable).map(o => o.label), rowAboveBar: r && b ? r.bottom <= b.top + 1 : null, viewport: innerHeight }; })()`);
      await shot(`card-ask3-${theme}`);
      // ③ 模型菜单
      const chip = await c.eval(`(() => { const e = document.querySelector('#terminal-panel .composer-model:not([hidden])'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (chip) {
        await mouse(chip.x, chip.y); await mouse(chip.x, chip.y, 'mousePressed'); await mouse(chip.x, chip.y, 'mouseReleased');
        await sleep(2500);
        t.modelMenu = await c.eval(MENU_GEOMETRY);
        // ③b 菜单打开后内容又变多（目录读回、用量补上、提示行插入）：模拟追加 12 个模型项，看底部几项是否伸出窗口 / 点不到
        await c.eval(`(() => { const m = document.querySelector('.model-picker-menu'); if (!m) return false;
          for (const id of ${j(MODELS)}) { const d = document.createElement('div'); d.className = 'model-picker-item'; d.innerHTML = '<span class="model-picker-check"></span><span class="model-picker-label">' + id + '</span>'; m.append(d); }
          return true; })()`);
        await sleep(1500); // 隐藏窗口里渲染帧会被节流，多等一会儿再量
        t.modelMenuGrown = await c.eval(MENU_GEOMETRY);
        t.modelMenuDebug = await c.eval(`(() => { const ms = [...document.querySelectorAll('.model-picker-menu')]; return ms.map(m => ({ obs: !!m._placeObserver, badge: !!m._placeBadge, connected: m.isConnected, top: m.style.top, mh: m.style.maxHeight })); })()`);
        await shot(`model-menu-${theme}`);
        await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await sleep(400);
      } else t.modelMenu = 'no model chip';
    }
    // ④ 取消固定后停在左缘
    await c.eval(`themeController.setTheme('codex')`);
    const pinned = await c.eval(`document.getElementById('app-container').classList.contains('rail-pinned')`);
    if (pinned) { await c.eval(`document.getElementById('rail-pin').click()`); await sleep(500); }
    await c.eval(`document.querySelectorAll('.rail-hide-hint').forEach(e => e.remove())`);
    await mouse(700, 400); await sleep(600);
    const sample = async (x, y, ms) => {
      await mouse(x, y);
      const states = [];
      for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) states.push(await c.eval(`document.getElementById('app-container').classList.contains('rail-hidden') ? 0 : 1`));
      let flips = 0; for (let i = 1; i < states.length; i++) if (states[i] !== states[i - 1]) flips++;
      return { x, y, samples: states.length, flips, last: states.at(-1) };
    };
    result.nav = [];
    for (const x of [0, 1, 3, 6]) { result.nav.push(await sample(x, 420, 2500)); await mouse(700, 400); await sleep(700); }
    // 从左缘慢慢移进导航再移出
    result.nav.push(await sample(2, 420, 600));
    // 展开态留影：隐藏窗口截图时会丢掉悬停（截出来总是收起的），这里用键盘焦点保持弹出（和真实 Tab 到左缘的效果一样）再截
    { const f = path.join(outDir, `20261209-fbB-nav-hover-expanded-${tag}.png`); await mouse(2, 420);
      await c.eval(`(() => { const t = document.getElementById('rail-edge-trigger'); t.focus({ focusVisible: true }); return true; })()`); await sleep(400);
      result.navExpandedShotOpen = await c.eval(`!document.getElementById('app-container').classList.contains('rail-hidden')`);
      fs.writeFileSync(f, Buffer.from((await capture()).data, 'base64')); result.shots.push(f);
      await c.eval(`document.activeElement?.blur?.(), true`); }
    for (const x of [10, 20, 30, 40, 50, 60]) { await mouse(x, 420); await sleep(60); }
    result.nav.push(await sample(60, 420, 1500));
    await shot('nav-unpinned-edge');
    // 展开态留影 + 鼠标停在左缘时脚下是谁（导航本体 / 感应条），窄栏与宽栏（设置里「导航显示文字」）各一遍
    const under = x => c.eval(`(() => { const e = document.elementFromPoint(${x}, 420); return e ? (e.closest('#scene-rail') ? 'rail' : e.closest('#rail-edge-trigger') ? 'trigger' : (e.id || e.className || e.tagName)) : null; })()`);
    result.navExpanded = {};
    for (const rail of ['narrow', 'wide']) {
      await c.eval(`document.documentElement.dataset.hwRail = ${j(rail)}, true`);
      await mouse(700, 400); await sleep(800);
      // 先停左缘弹出，再移到 x=10（宽栏从 12px 起：以前 8..11px 是空白缝，停在这里会收起）
      await mouse(2, 420); await sleep(800);
      const s = await sample(10, 420, 2500);
      result.navExpanded[rail] = { ...s, underX2: await under(2), underX6: await under(6), underX10: await under(10), underX20: await under(20) };
    }
    await c.eval(`document.documentElement.dataset.hwRail = 'narrow', true`);
  } finally {
    if (c) try { c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  const file = path.join(outDir, `20261209-fbB-occlusion-${tag}.json`);
  fs.writeFileSync(file, j(result, null, 2));
  console.log(j(result, null, 1));
}

run().catch(e => { console.error(e.stack || e); process.exit(1); });
