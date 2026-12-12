'use strict';
// 文件库 + 统一搜索 · 安装包级无人值守冒烟（不注入 mock：真主进程、真会话搜索子进程、真文件）。
// 用法：node tests/smoke-filelib-pkg.js [--pkg-dir <解压后的安装包目录>]   （也认环境变量 AI_HUB_EXE=<exe 完整路径>）
//       都不给时用源码 + 开发版 Electron 跑（本地自检用）。
// 三步判据：①左栏「文件库」到「就绪」且文件数 > 0、全程不出现「就绪 · 0 个」；②Ctrl+K 打开统一搜索，搜「周报」文件组命中脚本生成的 pptx；
//           ③Ctrl+Shift+F 仍打开原会话搜索弹窗。末行输出一行 JSON：{"ok":true|false,...}；ok=false 时退出码 1。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { writeClaude } = require('./helpers/filelib-corpus');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const argValue = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };

function resolveExe() {
  if (process.env.AI_HUB_EXE) return path.resolve(process.env.AI_HUB_EXE);
  const dir = argValue('--pkg-dir');
  if (!dir) return null;
  const exes = fs.readdirSync(dir).filter(n => /\.exe$/i.test(n) && !/uninstall|elevate|crashpad/i.test(n));
  const pick = exes.find(n => /hub/i.test(n)) || exes[0];
  if (!pick) throw new Error(`安装包目录里没找到 exe：${dir}`);
  return path.join(dir, pick);
}

async function main() {
  const t0 = Date.now();
  const out = { ok: false, mode: 'source', exe: null, steps: {}, ms: 0 };
  // 放在 e2e 专用根（~/.hub-e2e-tmp）而不是系统临时目录：脚本生成的文件在临时目录里按设计不收录。
  // 假家目录的末级名与真实用户名相同：文件库不收「别的用户目录」里的脚本产物，按末级名判断。
  const e2eRoot = path.join(os.homedir(), '.hub-e2e-tmp');
  fs.mkdirSync(e2eRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(e2eRoot, 'fl-pkg-smoke-'));
  const home = path.join(root, path.basename(os.homedir()));
  const work = path.join(home, 'Documents', 'demo-ledger');
  const data = path.join(root, 'data');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(home, 'AppData', 'Local', 'Temp'), { recursive: true });
  // 造一个最小的「Agent 用过的」家目录：一个 Write 写的 md + 一个脚本生成的 pptx（文件真实存在）。
  const deck = path.join(work, '周报-第50周.pptx');
  fs.writeFileSync(deck, 'pptx-placeholder');
  const note = path.join(work, '部署说明.md');
  fs.writeFileSync(note, '# 部署说明\n');
  writeClaude(path.join(home, '.claude', 'projects'), {
    sid: '0f1e2d3c-4b5a-4968-8776-655443322110', cwd: work, prompt: '写部署说明，再生成本周周报 PPT',
    ops: [{ tool: 'Write', path: note }, { tool: 'Bash', command: `python make.py --out "${deck}"`, result: `saved ${deck}` }],
  });
  const exe = resolveExe();
  out.mode = exe ? 'package' : 'source';
  out.exe = exe;
  const extraEnv = {
    USERPROFILE: home, HOME: home, TEMP: path.join(home, 'AppData', 'Local', 'Temp'), TMP: path.join(home, 'AppData', 'Local', 'Temp'),
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(home, '.claude', 'projects'),
    HUB_SESSION_SEARCH_CODEX_ROOTS: path.join(home, '.codex', 'sessions'),
    HUB_SESSION_SEARCH_KIMI_ROOTS: path.join(home, '.kimi-code', 'sessions'),
    HUB_SESSION_SEARCH_GEMINI_ROOTS: path.join(home, '.gemini', 'tmp'),
    AI_HUB_WORKSPACE_ROOT: work, CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  let hub = null;
  try {
    const launch = { dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'fl-pkg-smoke', extraEnv };
    if (exe) Object.assign(launch, { executablePath: exe, entryPath: path.dirname(exe), cwd: path.dirname(exe) });
    hub = await launchIsolatedHub(launch);
    const c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    for (let i = 0; i < 300; i++) { try { if (await c.eval('typeof selectSession === "function" && document.readyState === "complete"')) break; } catch { /* 加载中 */ } await sleep(200); }
    await sleep(1500);
    const key = async (k, code, vk, modifiers) => {
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    };

    // ① 文件库到「就绪」
    const s1 = { rail: await c.eval(`!!document.getElementById('btn-file-library')`), seq: [], sawReadyZero: false, ready: false };
    if (s1.rail) {
      await c.eval(`document.getElementById('btn-file-library').click(); true`);
      const tOpen = Date.now();
      let last = null;
      while (Date.now() - tOpen < 120000) {
        const s = await c.eval(`(() => { const t = document.querySelector('.fl-index-t'); const idx = window.__fileLibrary?.state?.().index || null; return { text: t ? t.textContent.trim() : null, state: idx && idx.state, searchable: idx && idx.searchable }; })()`).catch(() => ({}));
        if (s.text !== last) { s1.seq.push({ t: Date.now() - tOpen, text: s.text }); last = s.text; }
        if (/就绪\s*·\s*0\s*个/.test(s.text || '')) s1.sawReadyZero = true;
        if (s.state === 'ready' && s.searchable > 0) { s1.ready = true; s1.searchable = s.searchable; s1.ms = Date.now() - tOpen; break; }
        await sleep(300);
      }
      await c.eval(`window.__fileLibrary?.close?.(); document.activeElement?.blur?.(); true`).catch(() => {});
    }
    s1.pass = s1.rail && s1.ready && !s1.sawReadyZero;
    out.steps.filelibReady = s1;

    // ② Ctrl+K 统一搜索
    await sleep(500);
    await key('k', 'KeyK', 75, 2);
    await sleep(600);
    const s2 = { open: await c.eval(`!!window.__unifiedSearch?.isDropOpen?.()`).catch(() => false), hit: false };
    if (s2.open) {
      await c.eval(`(() => { const i = document.getElementById('unisearch-input'); i.value = '周报'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const tq = Date.now();
      while (Date.now() - tq < 20000) {
        const g = await c.eval(`(() => { const s = window.__unifiedSearch.state(); const f = (s.dropdown.groups || []).find(x => x.source === 'files'); return f ? { status: f.status, total: f.total, top: (f.items || []).slice(0, 5).map(h => h.title || h.name || h.path || '') } : null; })()`).catch(() => null);
        s2.files = g;
        if (g && (g.top || []).some(t => /周报-第50周\.pptx/.test(t))) { s2.hit = true; s2.ms = Date.now() - tq; break; }
        await sleep(300);
      }
    }
    s2.pass = s2.open && s2.hit;
    out.steps.ctrlK = s2;
    await c.eval(`window.__unifiedSearch?.close?.(); document.activeElement?.blur?.(); true`).catch(() => {});
    await key('Escape', 'Escape', 27, 0);
    await sleep(500);

    // ③ Ctrl+Shift+F 原会话搜索
    await key('F', 'KeyF', 70, 2 | 8);
    let s3open = false;
    for (let i = 0; i < 20 && !s3open; i++) {
      await sleep(250);
      s3open = await c.eval(`(() => { const m = document.getElementById('search-modal'); return !!m && !m.hidden && getComputedStyle(m).display !== 'none'; })()`).catch(() => false);
    }
    const uniOpen = await c.eval(`!!window.__unifiedSearch?.isDropOpen?.()`).catch(() => false);
    out.steps.ctrlShiftF = { sessionSearchOpen: s3open, unifiedOpen: uniOpen, pass: s3open && !uniOpen };
    await key('Escape', 'Escape', 27, 0);

    out.ok = !!(s1.pass && s2.pass && out.steps.ctrlShiftF.pass);
  } catch (error) {
    out.error = String(error && (error.stack || error.message) || error).slice(0, 800);
  } finally {
    if (hub) { try { await gracefulQuit(hub, { allowAlreadyExited: true }); } catch (e) { out.quitError = String(e.message || e).slice(0, 300); } }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 退出慢时残留在临时目录，不影响判据 */ }
    out.ms = Date.now() - t0;
  }
  console.log(JSON.stringify(out));
  process.exitCode = out.ok ? 0 : 1;
}

main();
