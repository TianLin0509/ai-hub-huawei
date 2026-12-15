'use strict';
// C30b（2026-12-13）：隔离 Electron 真界面看「卡片方式没起来、已改用终端」提示条。用号池替身当 CodeAgent（不连公司），
// 经真 IPC 建一个带回落原因的 CodeAgent 终端会话（原因里故意带用户目录和令牌，看主进程脱敏），切到它的卡片视图截图，点「知道了」看收起。
// 用法：node tests/e2e-20261213-c30b-fallback-notice-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/20261213-c30b-fallback-notice）
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

function writeStandIn(root) {
  const dir = path.join(root, 'standin'); fs.mkdirSync(dir, { recursive: true });
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js')}" %*\r\n`);
  return cmd;
}

async function main() {
  const tmpBase = process.env.HUB_E2E_ROOT || os.tmpdir(); fs.mkdirSync(tmpBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(tmpBase, 'c30b-notice-'));
  const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261213-c30b-fallback-notice'); fs.mkdirSync(out, { recursive: true });
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const d of [home, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(d, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = path.join(root, 'empty');
  const result = { ok: false, checks: [], shots: [], fixture: '真实 Electron 界面与主进程；CodeAgent 用号池替身（不连公司），经真 IPC 建带回落原因的终端会话' };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const p = path.join(out, name); fs.writeFileSync(p, Buffer.from(s.data, 'base64')); result.shots.push(p); };
  const until = async (expr, label, n = 150) => { let last; for (let i = 0; i < n; i++) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(200); } throw Error('GUI timeout: ' + label + '（最后：' + JSON.stringify(last) + '）'); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'c30b-notice', extraEnv: env });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`document.readyState === 'complete' && !!document.getElementById('terminal-panel')`, '主界面就绪');
    // 原因里带用户目录和令牌：主进程建会话时按 C30 的口径脱敏，界面上只该看到脱敏后的那份。
    const raw = 'CodeAgent serve 起不来：spawn EACCES C:\\Users\\alice\\.codeagent\\serve.exe --token sk' + 'abc123secret';
    const id = await c.eval(`(async () => { const { ipcRenderer } = require('electron');
      const r = await ipcRenderer.invoke('create-session', { kind: 'codeagent', opts: { cwd: ${JSON.stringify(work)}, codeagentRunMode: 'pty', codeagentServeFallbackReason: ${JSON.stringify(raw)} } });
      return (r && (r.id || r.session?.id)) || ''; })()`);
    assert.ok(id, '建出会话');
    await until(`!!document.querySelector('[data-session-id="${id}"]')`, '侧栏出现会话');
    await c.eval(`document.querySelector('[data-session-id="${id}"]').click()`);
    await until(`(() => { const el = document.getElementById('codeagent-fallback-notice'); return !!el && !el.hidden && document.getElementById('terminal-panel').classList.contains('card-view-active'); })()`, '卡片视图顶部出现提示条');
    const text = await c.eval(`document.getElementById('codeagent-fallback-notice').textContent`);
    assert.match(text, /卡片方式这次没起来，已自动改用终端继续，对话不受影响，一般不用处理。原因：/);
    assert.doesNotMatch(text, /alice|abc123secret/, '界面上是脱敏后的原因');
    assert.match(text, /知道了$/);
    const line = await c.eval(`(() => { const t = document.querySelector('#codeagent-fallback-notice .cfn-text'); const cs = getComputedStyle(t); return { h: Math.round(t.getBoundingClientRect().height), lh: parseFloat(cs.lineHeight) || 19, title: t.title, cut: t.scrollWidth > t.clientWidth }; })()`);
    assert.ok(line.h <= line.lh * 1.3, '原因只占一行：' + JSON.stringify(line));
    assert.match(line.title, /^卡片方式这次没起来.*原因：CodeAgent serve 起不来/, '悬停看全文');
    result.checks.push('提示只占一行（高 ' + line.h + 'px' + (line.cut ? '，已截断' : '') + '），悬停 title 是全文');
    await sleep(2000); // 顶部「卡片显示异常先点后台」提示条切会话后 1.2 秒才出现：等它挂上再量
    const geo = await c.eval(`(() => { const n = document.getElementById('codeagent-fallback-notice').getBoundingClientRect(), o = document.getElementById('msg-overlay').getBoundingClientRect(); const h = document.getElementById('codeagent-card-hint'); const hb = h && !h.hidden ? Math.round(h.getBoundingClientRect().bottom) : null; return { hintBottom: hb, noticeTop: Math.round(n.top), noticeBottom: Math.round(n.bottom), overlayTop: Math.round(o.top), height: Math.round(n.height) }; })()`);
    if (geo.hintBottom != null) assert.ok(geo.noticeTop >= geo.hintBottom - 1, '排在顶部提示条下面：' + JSON.stringify(geo));
    assert.ok(geo.overlayTop >= geo.noticeBottom - 1, '消息区让开提示条：' + JSON.stringify(geo));
    result.checks.push('卡片视图顶部出现提示条：「' + text + '」；用户目录与令牌已脱敏；消息区顶部让开（' + JSON.stringify(geo) + '）');
    await shot('20261213-c30b-1-notice.png');
    // 切到后台终端视图收起、切回卡片重新出现，消息区按真实高度让开（复审 215c2bff P1-1）。
    await c.eval(`document.getElementById('btn-backstage').click()`);
    await until(`!document.getElementById('terminal-panel').classList.contains('card-view-active')`, '切到后台终端视图');
    await sleep(300);
    assert.equal(await c.eval(`document.getElementById('codeagent-fallback-notice').hidden`), true, '后台终端视图里收起');
    await c.eval(`document.getElementById('btn-backstage').click()`);
    await until(`document.getElementById('terminal-panel').classList.contains('card-view-active') && !document.getElementById('codeagent-fallback-notice').hidden`, '切回卡片重新出现');
    await sleep(2000);
    const geo2 = await c.eval(`(() => { const n = document.getElementById('codeagent-fallback-notice').getBoundingClientRect(), o = document.getElementById('msg-overlay').getBoundingClientRect(); return { noticeBottom: Math.round(n.bottom), overlayTop: Math.round(o.top), cfn: getComputedStyle(document.getElementById('terminal-panel')).getPropertyValue('--cfn-h').trim() }; })()`);
    assert.ok(geo2.cfn !== '0px' && geo2.overlayTop >= geo2.noticeBottom - 1, '切回卡片后消息区按真实高度让开：' + JSON.stringify(geo2));
    result.checks.push('切到后台收起、切回卡片重新出现，消息区让位不锁 0（' + JSON.stringify(geo2) + '）');
    await shot('20261213-c30b-3-back-to-card.png');
    // 点「知道了」：立刻收起，消息区回到原位；切走再切回不再出现。
    await c.eval(`document.querySelector('#codeagent-fallback-notice .cfn-ack').click()`);
    assert.equal(await c.eval(`document.getElementById('codeagent-fallback-notice').hidden`), true, '点了立刻收起');
    assert.equal(await c.eval(`getComputedStyle(document.getElementById('terminal-panel')).getPropertyValue('--cfn-h').trim()`), '0px');
    result.checks.push('点「知道了」立刻收起，卡片层回到原位');
    await shot('20261213-c30b-2-dismissed.png');
    // 第二个会话起初是普通终端会话（没有回落原因），不显示；推一条 session-updated 说它卡片改回终端了 → 当场出现（P1-2）；再推「改回卡片」→ 当场收起（P1-3）。
    // 注：这里的推送是渲染进程本地模拟，主进程里这个会话并没有原因；主进程随后的真实更新会以它为准把模拟的原因清掉，所以只看「当场」。
    const id2 = await c.eval(`(async () => { const { ipcRenderer } = require('electron');
      const r = await ipcRenderer.invoke('create-session', { kind: 'codeagent', opts: { cwd: ${JSON.stringify(work)}, codeagentRunMode: 'pty' } });
      return (r && (r.id || r.session?.id)) || ''; })()`);
    await until(`!!document.querySelector('[data-session-id="${id2}"]')`, '第二个会话出现');
    await c.eval(`document.querySelector('[data-session-id="${id2}"]').click()`);
    await sleep(1500);
    assert.equal(await c.eval(`!!document.getElementById('codeagent-fallback-notice') && !document.getElementById('codeagent-fallback-notice').hidden`), false, '普通终端会话不显示');
    const push = mode => c.eval(`(() => { const { ipcRenderer } = require('electron');
      ipcRenderer.emit('session-updated', {}, { session: { id: ${JSON.stringify(id2)}, kind: 'codeagent', codeagentRunMode: '${mode}', ${mode === 'pty' ? "codeagentServeFallbackReason: '助理镜像没建成：serve 进程 3 秒内退出'" : ''} } }); return true; })()`);
    await push('pty');
    await until(`(() => { const el = document.getElementById('codeagent-fallback-notice'); return !!el && !el.hidden && el.textContent.includes('serve 进程 3 秒内退出'); })()`, '运行中回落：当场出现', 25);
    result.checks.push('运行中回落（session-updated 推运行方式与原因）：提示条当场出现');
    await push('serve');
    await until(`document.getElementById('codeagent-fallback-notice').hidden`, '改回卡片：收起', 25);
    result.checks.push('主进程推「改回卡片」：提示条当场收起');
    await c.eval(`document.querySelector('[data-session-id="${id}"]').click()`);
    await sleep(1500);
    assert.equal(await c.eval(`(() => { const el = document.getElementById('codeagent-fallback-notice'); return !el || el.hidden; })()`), true, '切回第一个会话：点过「知道了」的不再出现');
    result.checks.push('切回第一个会话：点过「知道了」的不再出现');
    result.ok = true; console.log('GUI PASS: ' + result.checks.join('；'));
  } catch (error) {
    result.error = error.stack;
    if (c) { try { await shot('20261213-c30b-failure.png'); } catch {} }
    throw error;
  } finally {
    if (c) await c.close(); if (hub) result.teardown = await gracefulQuit(hub);
    fs.writeFileSync(path.join(out, '20261213-c30b-result.json'), JSON.stringify(result, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
