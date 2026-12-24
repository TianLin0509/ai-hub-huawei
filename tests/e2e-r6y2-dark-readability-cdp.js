'use strict';
// 深色 / 冷杉看不清（RSI r6 排 7）：重命名框、启动中心下拉与会话模型列表（#576）、会话右键菜单悬停（#199），在三套主题下真实点开测对比度并截图。
// 隔离数据、后台离屏窗口、假 CodeAgent。用法：node tests/e2e-r6y2-dark-readability-cdp.js [输出目录] [--entry <检出>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const audit = require('./capture-theme-audit-cdp');
const REPO = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const entryAt = args.indexOf('--entry');
const ENTRY = entryAt >= 0 ? path.resolve(args.splice(entryAt, 2)[1]) : REPO;
const OUT = path.resolve(args[0] || path.join(REPO, 'artifacts', 'r6y2-dark-readability'));
const THEMES = ['dark', 'frost', 'codex'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

// 页面内：元素文字色与其实际底色（逐级往上找第一层不透明底）的 WCAG 对比度。
function contrastOf(selector) {
  const parse = s => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 }; };
  const lum = ([r, g, b]) => { const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const el = document.querySelector(selector);
  if (!el) return null;
  let bg = null;
  for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a > 0.5) { bg = c.rgb; break; } }
  bg = bg || [255, 255, 255];
  const fg = parse(getComputedStyle(el).color).rgb;
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return { ratio: Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100, fg: getComputedStyle(el).color, bg: 'rgb(' + bg.join(',') + ')' };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-r6y2-'));
  const { data, claudeDir, work, personal, sessions } = audit.__seed(root, ENTRY);
  const result = { entry: ENTRY, themes: {}, failures: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'background', label: 'r6y2-dark', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: path.join(root, 'unused-codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    const wait = async (expr, label, timeout = 20000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* reload */ } await sleep(150); } throw Error('Timeout ' + label); };
    const shot = async name => fs.writeFileSync(path.join(OUT, name), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    const esc = async () => { for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(250); };
    const mouse = async (type, x, y, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
    const center = sel => c.eval('(()=>{const e=document.querySelector(' + JSON.stringify(sel) + ');if(!e)return null;e.scrollIntoView({block:"nearest"});const r=e.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()');
    const ratio = sel => c.eval('(' + contrastOf.toString() + ')(' + JSON.stringify(sel) + ')');
    const need = (theme, name, value, min) => { const ok = !!value && value.ratio >= min; if (!ok) result.failures.push({ theme, name, value, min }); return { ...value, min, ok }; };
    await wait('typeof selectSession === "function"', 'renderer ready');
    for (const theme of THEMES) {
      const r = result.themes[theme] = {};
      await c.eval('localStorage.setItem("hub.theme",' + JSON.stringify(theme) + ');require("electron").ipcRenderer.sendSync("ui-theme:set",' + JSON.stringify(theme) + ')');
      await c.send('Page.reload', {}); await sleep(1200);
      await wait('typeof selectSession === "function" && document.documentElement.dataset.theme===' + JSON.stringify(theme), 'theme ' + theme);
      await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(1500);

      // ① 重命名框
      await c.eval('void requestSessionRename(' + JSON.stringify(sessions[0].hubId) + ')');
      await wait('!!document.querySelector(".hub-name-dialog input")', 'rename dialog');
      await sleep(300);
      r.renameTitle = need(theme, 'rename-title', await ratio('.hub-name-dialog label'), 4.5);
      r.renameInput = need(theme, 'rename-input', await ratio('.hub-name-dialog input'), 4.5);
      r.renameCancel = need(theme, 'rename-cancel', await ratio('.hub-name-actions button:not(.primary)'), 4.5);
      await shot(`20261207-r6y2-rename-${theme}.png`);
      await esc();
      await c.eval('document.querySelector(".hub-name-overlay")?.remove()');

      // ② 会话右键菜单悬停
      const row = await center('.session-item[data-session-id]');
      if (row) {
        await mouse('mouseMoved', row[0], row[1]);
        await mouse('mousePressed', row[0], row[1], { button: 'right', clickCount: 1 });
        await mouse('mouseReleased', row[0], row[1], { button: 'right', clickCount: 1 });
        await sleep(400);
        const item = await center('.context-menu-item:not(:disabled):not(.danger)');
        if (item) {
          const before = await c.eval('getComputedStyle(document.querySelector(".context-menu-item:not(:disabled):not(.danger)")).backgroundColor');
          await mouse('mouseMoved', item[0], item[1]); await sleep(250);
          const after = await c.eval('getComputedStyle(document.querySelector(".context-menu-item:not(:disabled):not(.danger)")).backgroundColor');
          r.menuHover = { before, after, changed: before !== after };
          if (!r.menuHover.changed) result.failures.push({ theme, name: 'menu-hover', value: r.menuHover });
          r.menuItem = need(theme, 'menu-item', await ratio('.context-menu-item:not(:disabled):not(.danger)'), 4.5);
          await shot(`20261207-r6y2-menu-hover-${theme}.png`);
        } else result.failures.push({ theme, name: 'menu-open', value: 'no context menu' });
        await esc();
      }

      // ③ 启动中心的模型下拉（#576）：关着时控件文字 + 点开后的选项列表
      await c.eval('document.querySelector("#btn-new-more")?.click()');
      await sleep(1500);
      const selects = await c.eval('[...document.querySelectorAll("#new-session-menu select")].filter(s=>s.offsetParent).map((s,i)=>{s.dataset.r6y2=i;return {i,id:s.id,name:s.name,text:s.selectedOptions[0]?.textContent?.trim()}})');
      r.selects = [];
      for (const s of selects || []) r.selects.push({ ...s, closed: need(theme, 'select-closed-' + (s.id || s.i), await ratio('[data-r6y2="' + s.i + '"]'), 4.5) });
      await shot(`20261207-r6y2-launch-${theme}.png`);
      const model = (selects || []).find(s => /model/i.test(s.id + s.name)) || (selects || [])[0];
      if (model) {
        const pt = await center('[data-r6y2="' + model.i + '"]');
        await mouse('mousePressed', pt[0], pt[1], { button: 'left', clickCount: 1 }); await mouse('mouseReleased', pt[0], pt[1], { button: 'left', clickCount: 1 });
        await sleep(500);
        r.popoverOption = need(theme, 'select-option', await ratio('.launch-select-popover .launch-select-option'), 4.5);
        await shot(`20261207-r6y2-launch-model-open-${theme}.png`);
        await esc();
      }
      await esc();

      // ④ 会话里点模型标签弹出的模型选择列表（#576「选择模型时下拉框字被遮盖」）：列表底色必须不透明，否则后面的卡片文字透上来压住选项
      await c.eval('selectSession(' + JSON.stringify(sessions[0].hubId) + ')');
      await sleep(1800);
      const badge = await center('.composer-model.clickable:not([hidden]), .terminal-model-badge.clickable');
      if (badge) {
        await mouse('mousePressed', badge[0], badge[1], { button: 'left', clickCount: 1 }); await mouse('mouseReleased', badge[0], badge[1], { button: 'left', clickCount: 1 });
        await wait('!!document.querySelector(".model-picker-menu")', 'model menu', 8000).catch(() => {});
        const bg = await c.eval('(()=>{const m=document.querySelector(".model-picker-menu");return m?getComputedStyle(m).backgroundColor:null})()');
        const alpha = bg ? (bg.match(/rgba\([^)]*,\s*([\d.]+)\)/) ? Number(RegExp.$1) : 1) : null;
        r.modelMenu = { bg, alpha, opaque: alpha === 1 };
        if (alpha !== 1) result.failures.push({ theme, name: 'model-menu-opaque', value: r.modelMenu });
        r.modelItem = need(theme, 'model-item', await ratio('.model-picker-menu .model-picker-item'), 4.5);
        await shot(`20261207-r6y2-model-menu-${theme}.png`);
        await esc();
      } else result.failures.push({ theme, name: 'model-badge', value: 'no clickable model badge' });
      await c.eval('document.querySelector("#btn-home")?.click()');
    }
  } catch (e) { result.error = e.stack || String(e); }
  finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub);
    fs.writeFileSync(path.join(OUT, '20261207-r6y2-readability.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ failures: result.failures, error: result.error && result.error.split('\n')[0], out: OUT }));
    process.exit(result.error || result.failures.length ? 1 : 0);
  }
})();
