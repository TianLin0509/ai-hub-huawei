'use strict';
// 「Hub 工作文件根目录」扩到会话搜索索引与聊天记录 md（2026-12-01，降 C 盘占用）。
//   设了根目录的隔离 Hub 启动后：搜索索引、首建标记、聊天记录 md 都写到根目录下，数据目录里不再新写这些；
//   用户自己打开昨日之我搜索照样搜得到；设置页说明写清哪些会移、哪些不移。
// 隔离 Hub、隐藏窗口、合成的 Codex 记录；不调模型、不碰生产数据、不写系统剪贴板。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function until(label, read, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await read(); if (v) return v; await wait(200); } throw Error('Timeout: ' + label); }
async function click(c, selector) { const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(!r.width||!r.height||!e.contains(document.elementFromPoint(x,y)))throw Error('Control not clickable');return {x,y}})()`); for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }); }
const out = path.resolve(process.argv[2] || 'artifacts/storage-root-relocated-cdp');

function fixture(root) {
  const home = path.join(root, 'home');
  const codexRoot = path.join(home, 'codex', 'sessions');
  const dir = path.join(codexRoot, '2026', '12', '01');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 3; i++) {
    const sid = `019d4444-4444-7444-8444-44444444444${i}`;
    const rows = [
      { type: 'session_meta', timestamp: new Date().toISOString(), payload: { id: sid, cwd: root, source: 'cli' } },
      { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'user_message', message: `RELOCATE_MARK 第 ${i} 个问题` } },
      { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'task_complete', last_agent_message: `RELOCATE_MARK 第 ${i} 个回答` } },
    ];
    fs.writeFileSync(path.join(dir, `rollout-${sid}.jsonl`), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  return { home, codexRoot };
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const result = { passed: false, checks: [] };
  const ok = (cond, label, detail) => { assert.ok(cond, label + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); result.checks.push(label); console.log('  ✓ ' + label); };
  let hub = null, c = null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-storage-root-'));
  try {
    const data = path.join(root, 'data'), chosen = path.join(root, 'D盘存储', 'HubFiles');
    fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(chosen, { recursive: true });
    // 用户已在设置里选好根目录并重启（保存流程由 e2e-work-file-root-cdp.js 覆盖）。
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ work_files: { root: chosen, history: [] } }, null, 2));
    fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
    const { home, codexRoot } = fixture(root);
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'storage-root-relocated', windowMode: 'hidden', extraEnv: {
      CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: home, HOME: home, USERPROFILE: home,
      AI_HUB_WORKSPACE_ROOT: '', AI_HUB_LEGACY_WORKSPACE_ROOTS: '',
      HUB_SESSION_SEARCH_PREWARM: '1', HUB_SESSION_SEARCH_PREWARM_DELAY_MS: '250', HUB_SESSION_SEARCH_IDLE_GAP_MS: '0',
      HUB_SESSION_SEARCH_FIRST_BUILD_IDLE_SEC: '1',
      HUB_SESSION_SEARCH_CODEX_ROOTS: codexRoot, HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(home, 'claude'),
      HUB_SESSION_SEARCH_KIMI_ROOTS: path.join(home, 'kimi'), HUB_SESSION_SEARCH_GEMINI_ROOTS: path.join(home, 'gemini'),
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline fixture' }, foreign: { ok: false, error: 'offline fixture' } }),
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('renderer ready', () => c.eval('typeof openConfigModal === "function"').catch(() => false));

    const form = await c.eval("require('electron').ipcRenderer.invoke('get-hub-config-raw')");
    ok(form.workFileRootActive === chosen, '启动时根目录生效', { active: form.workFileRootActive });

    const newMarker = path.join(chosen, 'cache', 'session-search-first-build.json');
    const newIndex = path.join(chosen, 'cache', 'session-search-v3.sqlite');
    await until('index built at new root', () => fs.existsSync(newMarker) && fs.existsSync(newIndex), 120000);
    ok(true, '搜索索引与首建标记写在根目录 cache 下');
    ok(!fs.existsSync(path.join(data, 'cache', 'session-search-v3.sqlite')) && !fs.existsSync(path.join(data, 'cache', 'session-search-first-build.json')),
      '数据目录不再新写搜索索引');
    const st = await c.eval("require('electron').ipcRenderer.invoke('get-session-search-status')");
    ok(st.index && st.index.sessions === 3, '索引照常建好 3 个会话', st.index);

    const transcripts = await until('transcripts written', () => { try { const f = fs.readdirSync(path.join(chosen, 'transcripts')).filter(n => n.endsWith('.md')); return f.length ? f : null; } catch { return null; } }, 60000);
    ok(transcripts.length >= 1, '聊天记录 md 写在根目录 transcripts 下', transcripts.length);
    const oldTranscripts = path.join(data, 'transcripts');
    ok(!fs.existsSync(oldTranscripts) || fs.readdirSync(oldTranscripts).filter(n => n.endsWith('.md')).length === 0, '数据目录不再新写聊天记录 md');

    // 粘贴图片：E2E 模式下剪贴板是进程内假剪贴板（core/e2e-desktop-sandbox.js），不碰系统剪贴板。
    const saved = await c.eval(`(async()=>{const cv=document.createElement('canvas');cv.width=cv.height=8;const g=cv.getContext('2d');g.fillStyle='#3478f6';g.fillRect(0,0,8,8);
      const {ipcRenderer}=require('electron');const w=ipcRenderer.sendSync('e2e:fake-clipboard','writeImageDataURL',[cv.toDataURL('image/png')]);if(w&&w.error)throw Error(w.error);
      return await ipcRenderer.invoke('save-clipboard-image');})()`);
    const savedPath = typeof saved === 'string' ? saved : saved && saved.path;
    ok(savedPath && savedPath.toLowerCase().startsWith(path.join(chosen, 'images').toLowerCase() + path.sep) && fs.existsSync(savedPath), '新粘贴的图片存到根目录 images 下', saved);
    ok(!fs.existsSync(path.join(data, 'images')), '数据目录不再新写粘贴图片');

    await c.eval('openConfigModal()');
    await click(c, '#cfg-tab-advanced');
    await until('field visible', () => c.eval('document.querySelector("#cfg-work-file-root").getBoundingClientRect().width > 0'));
    // 长说明收在标签旁的 ⓘ 悬停里（config-settings-tabs.js），看得见的是标签提示。
    const label = await c.eval('document.querySelector("label[for=cfg-work-file-root]").innerText');
    ok(/可选 D 盘/.test(label), '设置页标签上直接看得到「可选 D 盘」', label);
    const note = await c.eval('document.querySelector("#cfg-work-file-root-field p.config-reading-note:not([role=status])").textContent');
    ok(/搜索索引/.test(note) && /命令行工具/.test(note) && /自动回到原位置/.test(note) && /已有内容留在原处/.test(note), 'ⓘ 说明写清会移什么、不移什么', note);
    await wait(200);
    const png = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, '20261201-storage-root-settings-1440.png'), Buffer.from(png.data, 'base64'));
    result.passed = true;
  } catch (e) {
    result.error = e.stack; result.logTail = hub?.log?.().slice(-35).join('\n');
    process.exitCode = 1;
  } finally {
    try { c && c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, 'storage-root-relocated-cdp.json'), JSON.stringify(result, null, 2));
    if (result.passed) { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } else console.log('kept for diagnosis: ' + root);
  }
  console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error, out }));
})();
