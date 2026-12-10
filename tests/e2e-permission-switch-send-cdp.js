'use strict';
// CodeAgent 终端会话换权限后「马上说下一句必须有回答、且新档真的生效」（绿区 r3 / r4 实测）。
// CodeAgent 终端续接旧会话时沿用开会话时的权限，所以换权限改为「用新权限新建会话」（同一工作目录、同一账号）。
// 隔离 Hub（后台窗口）+ 替身 CodeAgent（会回答、按 hook 报到）：
//   编辑前确认档建终端会话 → 发第一句、等回答 → 主进程拒绝在这个会话里换档（写明原因）→
//   输入框「权限」用完全放行新建会话 → 新会话以完全放行启动、切过去 → 像用户一样打字点发送 → 60 秒内必须出现回答。
//   --warning：替身照真机在配置目录第一次按 bypass 启动时弹「Bypass Permissions mode」确认框（默认高亮 No, exit）。
//   --busy：原会话正在回答时用新权限新建会话，原会话这一轮照常答完（不被打断）。
// 用法：node tests/e2e-permission-switch-send-cdp.js [--warning] [--busy] [--out <结果 json>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const REPO = path.join(__dirname, '..');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const arg = name => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : ''; };

function findMarker(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === '.fake-bypass-accepted') return true;
    if (entry.isDirectory() && entry.name !== 'data' && findMarker(full)) return true;
  }
  return false;
}

async function main() {
  const warning = process.argv.includes('--warning');
  const busy = process.argv.includes('--busy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-send-e2e-'));
  const data = path.join(root, 'data'), work = path.join(root, 'ws', '20261207-perm'), personal = path.join(root, 'codeagent-personal');
  for (const d of [data, work, personal]) fs.mkdirSync(d, { recursive: true });
  const modelFile = path.join(root, 'model.txt'); fs.writeFileSync(modelFile, 'fixture-model');
  const result = { warning, busy, checks: [], ok: false };
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); if (!ok) throw Error(name); };
  let hub = null, c = null, id = null;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'perm-send', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.dirname(work), AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'), CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: modelFile,
      CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', ...(warning ? { CODEAGENT_POOL_FAKE_BYPASS_WARNING: '1' } : {}), ...(busy ? { CODEAGENT_POOL_FAKE_ANSWER_DELAY_MS: '15000' } : {}),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(250); } throw Error('timeout ' + what + (last ? ': ' + last : '')); };
    await until('typeof sessions!=="undefined" && typeof selectSession==="function"', 'renderer', 90000);
    await sleep(1500);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: '终端会话：切档后说话', codeagentRunMode: 'pty', permissionMode: 'default', codeagentAccount: 'personal' } })})`);
    check('建出编辑前确认档的终端会话', created?.id && created.permissionMode === 'default', { id: created?.id, permissionMode: created?.permissionMode });
    id = created.id;
    await c.eval(`(selectSession(${j(id)}),applyViewMode('card'),true)`);
    await until(`document.querySelector('#terminal-panel .floating-input-bar')?.dataset.sessionId===${j(id)}`, 'composer', 30000);
    await sleep(2500);
    const first = 'FIRST' + Math.random().toString(36).slice(2, 7);
    await c.eval(`(ipcRenderer.invoke('session:send-prompt',{sessionId:${j(id)},text:${j(first)},clientSubmissionId:'ps-1'}),true)`);
    await until(`(document.getElementById('msg-overlay')?.textContent||'').includes(${j('夹具已收到：' + first)})`, 'first answer', 60000);
    check('切档前第一句有回答', true);
    await until(`(()=>{const s=sessions.get(${j(id)});return s&&s.ccSessionId&&s.status!=='running'})()`, 'idle with native id', 30000);
    // 主进程不在 CodeAgent 终端会话里换档：说明原因，不重启。
    const refused = await c.eval(`ipcRenderer.invoke('session:set-permission-mode',{sessionId:${j(id)},mode:'bypassPermissions'})`);
    check('CodeAgent 终端会话里不换档，写明「续接后仍按开会话时的权限执行」', refused && refused.ok === false && /续接后仍按开会话时的权限执行/.test(refused.message || ''), refused);
    let long = '';
    if (busy) {
      long = 'LONG' + Math.random().toString(36).slice(2, 7);
      await c.eval(`(ipcRenderer.invoke('session:send-prompt',{sessionId:${j(id)},text:${j(long)},clientSubmissionId:'ps-long'}),true)`);
      await sleep(4000);
    }
    // 输入框「权限」选择框：用完全放行新建会话（与点「用新权限新建会话」同一条路）。
    const before = await c.eval('[...sessions.keys()]');
    const created2 = await c.eval(`document.querySelector('#terminal-panel .floating-input-bar')._permissionChip.createWith('bypassPermissions')`);
    check('用新权限新建会话成功', created2 && created2.ok === true && created2.id && !before.includes(created2.id), created2);
    const fresh = created2.id;
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-bar');const s=sessions.get(${j(fresh)});return b&&b.dataset.sessionId===${j(fresh)}&&s&&s.status!=='dormant'})()`, 'new composer', 40000);
    result.newSession = await c.eval(`(()=>{const n=sessions.get(${j(fresh)});const o=sessions.get(${j(id)});return {newMode:n.permissionMode,newCwd:n.cwd,oldMode:o?.permissionMode,oldCwd:o?.cwd,oldStatus:o?.status}})()`);
    check('新会话以完全放行启动、同一工作目录，原会话保留编辑前确认', result.newSession.newMode === 'bypassPermissions' && result.newSession.newCwd === result.newSession.oldCwd
      && result.newSession.oldMode === 'default' && result.newSession.oldStatus !== 'dormant', result.newSession);
    if (busy) {
      await until(`(()=>{const s=sessions.get(${j(id)});return (s?.lastOutputPreview||'').includes(${j('夹具已收到：' + long)}) || s?.status!=='running'})()`, 'old answer done', 60000);
      const transcriptHasIt = await c.eval(`(()=>{const s=sessions.get(${j(id)});try{return require('fs').readFileSync(s.transcriptPath,'utf8').includes(${j('夹具已收到：' + long)})}catch{return false}})()`);
      check('原会话正在回答的那一轮照常答完（没被新建会话打断）', transcriptHasIt);
    }
    id = fresh;
    await sleep(8000);
    result.beforeSecond = await c.eval(`(()=>{const s=sessions.get(${j(id)});return {status:s.status,permissionMode:s.permissionMode,chip:document.querySelector('#terminal-panel .composer-permission')?.textContent}})()`);
    // 像用户一样：在输入框里打字、点发送。
    const second = 'SECOND' + Math.random().toString(36).slice(2, 7);
    await c.eval(`(()=>{const i=document.querySelector('#terminal-panel .floating-input-box');i.focus();document.execCommand('insertText',false,${j(second)});return true})()`);
    await sleep(300);
    const xy = await c.eval(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-send');const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    let answered = false;
    try { await until(`(document.getElementById('msg-overlay')?.textContent||'').includes(${j('夹具已收到：' + second)})`, 'second answer', 60000); answered = true; } catch { answered = false; }
    if (!answered) {
      result.terminalTail = String(await c.eval(`ipcRenderer.invoke('debug:get-session-buffer',${j(id)})`).catch(() => '') || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-1500);
      result.afterSecond = await c.eval(`(()=>{const s=sessions.get(${j(id)});return {status:s?.status,notices:[...document.querySelectorAll('.sticky-notice, .composer-resend-strip')].map(e=>e.innerText).join(' | ').slice(0,400)}})()`);
    }
    check('新会话里马上说下一句，必须有回答', answered);
    // --warning：确认框确实弹过并被选了「Yes, I accept」（替身在配置目录记下）。
    if (warning) check('bypass 确认框弹过并已自动确认', fs.readdirSync(path.join(root)).length >= 0 && findMarker(root));
    result.ok = true;
  } catch (e) { result.error = e.message; }
  finally {
    try { c?.close?.(); c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
  const out = arg('out');
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 1));
  console.log(JSON.stringify(result, null, 1));
  process.exitCode = result.ok ? 0 : 1;
}
main();
