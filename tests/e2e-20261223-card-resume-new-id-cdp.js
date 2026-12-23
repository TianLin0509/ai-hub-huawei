'use strict';
// 卡片读不到后台（#3050/#2912，2026-12-23）：CodeAgent 卡片在 Hub 重启（更新后重开）后接回会话，后台把同一段对话续成了新编号。
// 旧代码：卡片守着旧号，新号的正文全被当成子任务丢掉，回答显示不出来（只有重启 Hub 才可能好）。
// 隔离实例 + 假 serve（tests/fixtures/codeagent-serve-fake + upgrade-replay：写 upgrade 标记后 GET /session/旧号 返回新号），
// 窗口隐藏，不放任何账号凭据，不调用模型。用法：node tests/e2e-20261223-card-resume-new-id-cdp.js [被测仓根]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const replay = require('./fixtures/upgrade-replay');
const REPO = path.resolve(__dirname, '..');
const ENTRY = path.resolve(process.argv[2] || REPO);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-card-newid-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), HOME = path.join(ROOT, 'home'), QA = path.join(ROOT, 'qa');
const CWD = path.join(WORK, 'CARD');
const MODEL = 'GLM-5.2-WX-Auto';
const j = JSON.stringify, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

function standIn() {
  const providers = path.join(QA, 'providers.json'), models = path.join(QA, 'model.txt'), js = path.join(QA, 'cli.js'), cmd = path.join(QA, 'codeagent.cmd');
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { [MODEL]: { id: MODEL, display_name: MODEL, max_context_tokens: 202752 } } }] }));
  fs.writeFileSync(models, MODEL);
  fs.writeFileSync(js, [
    'Object.assign(process.env,' + j({ UPGRADE_REPLAY_DIR: QA, SERVE_FAKE_SESSION: '1', SERVE_FAKE_PROVIDERS: providers,
      CODEAGENT_POOL_FAKE_ANSWER_DELAY_MS: '350', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: models }) + ');',
    'require(process.argv[2] === "serve" ? ' + j(path.join(REPO, 'tests/fixtures/codeagent-serve-fake/codeagent-serve-fake.js'))
      + ' : ' + j(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js')) + ');'].join('\n'));
  fs.writeFileSync(cmd, '@echo off\r\n"' + process.execPath + '" "' + js + '" %*\r\n');
  return cmd;
}
function hubEnv(cmd) {
  const system = path.join(process.env.SystemRoot, 'System32');
  const env = { USERPROFILE: HOME, HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: HOME, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_FAKE_CLIPBOARD: '1',
    CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: path.join(HOME, 'welink-state'),
    CLAUDE_HUB_ASSISTANT_TIMER: '0', ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: cmd, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(HOME, '.cac'),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty'), CODEX_HOME: path.join(HOME, '.codex'), CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
    [Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH']: [QA, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';') };
  for (const name of Object.keys(process.env)) if (/API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|WELINK_TOKEN/i.test(name)) env[name] = '';
  return env;
}
async function withHub(label, env, fn) {
  const hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: DATA, port: await freePort(), label, windowMode: 'hidden', extraEnv: env });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  let failure = null;
  try {
    for (let i = 0; i < 200 && !(await c.eval("typeof selectSession==='function' && typeof awaitDormantWakeForSend==='function'")); i += 1) await sleep(100);
    const ipc = (name, args) => c.eval('require(\'electron\').ipcRenderer.invoke(' + j(name) + (args === undefined ? '' : ',' + j(args)) + ').then(v=>v,e=>({thrown:e.message}))');
    await fn({ c, ipc });
  } catch (error) { failure = error; }
  await c.close().catch(() => {});
  try { await gracefulQuit(hub, { timeoutMs: 30000 }); } catch (error) { failure ||= error; }
  if (failure) throw failure;
}
async function until(fn, label, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
  throw new Error('timeout ' + label + ' last=' + j(last));
}
const cardText = (c, id) => c.eval('activeSessionId===' + j(id) + " ? [...document.querySelectorAll('#msg-overlay .turn-card.assistant')].filter(e=>e.getClientRects().length).map(e=>e.innerText).join('\\n') : ''");
const statusLine = (c, id) => c.eval("(()=>{const b=[...document.querySelectorAll('.floating-input-bar.visible')].find(b=>b.dataset.sessionId===" + j(id) + ");return b?b.innerText.replace(/\\s+/g,' ').slice(0,300):''})()");

(async () => {
  for (const d of [DATA, CWD, HOME, QA, path.join(ROOT, 'empty'), path.join(HOME, '.cac')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  const env = hubEnv(standIn());
  const qa = replay(QA);
  const out = { root: ROOT, entry: ENTRY };
  let sid;
  await withHub('a', env, async ({ c, ipc }) => {
    sid = (await ipc('create-session', { kind: 'codeagent', opts: { cwd: CWD, title: '卡片换号', codeagentRunMode: 'serve', model: MODEL } })).id;
    assert.ok(sid, 'created');
    await until(() => c.eval('sessions.has(' + j(sid) + ')'), 'registered');
    await c.eval('selectSession(' + j(sid) + ');true');
    await until(() => c.eval('activeSessionId===' + j(sid)), 'selected');
    await c.eval("applyViewMode('card');true");
    const sent = await ipc('session:send-prompt', { sessionId: sid, text: 'ASK_CARD_BEFORE', clientSubmissionId: randomUUID(), waitForCliReady: true });
    assert.notEqual(sent?.ok, false, 'before rejected ' + j(sent));
    await until(async () => (await cardText(c, sid)).includes('REPLY_CARD_BEFORE'), 'before reply', 30000);
    out.before = (await ipc('get-sessions')).find(s => s.id === sid)?.ccSessionId || null;
    await c.eval('(async()=>{await persistWorkscene(true);return true})()');
  });
  // 「升级」：此后后台接回旧号时给新号
  fs.writeFileSync(path.join(QA, 'upgrade'), '1');
  await withHub('b', env, async ({ c, ipc }) => {
    await until(() => c.eval('sessions.has(' + j(sid) + ')'), 'restored');
    await c.eval('selectSession(' + j(sid) + ');true');
    await until(() => c.eval('activeSessionId===' + j(sid)), 'reselected');
    // 旧代码在这里可能一直等不到（卡片没接上），记下哪一步卡住，不让整个用例崩掉。
    try { out.wake = await c.eval('awaitDormantWakeForSend(' + j(sid) + ')'); } catch (e) { out.wake = 'error: ' + e.message; }
    await c.eval("applyViewMode('card');true");
    try {
      const sent = await ipc('session:send-prompt', { sessionId: sid, text: 'ASK_CARD_AFTER', clientSubmissionId: randomUUID(), waitForCliReady: true });
      out.sendAfter = sent?.ok !== false ? 'ok' : j(sent).slice(0, 200);
    } catch (e) { out.sendAfter = 'error: ' + e.message; }
    try { await until(async () => (await cardText(c, sid)).includes('REPLY_CARD_AFTER'), 'after reply', 30000); out.afterShown = true; }
    catch { out.afterShown = false; }
    const text = await cardText(c, sid);
    out.afterCount = text.split('REPLY_CARD_AFTER').length - 1;
    out.status = await statusLine(c, sid);
    out.bound = (await ipc('get-sessions')).find(s => s.id === sid)?.ccSessionId || null;
  });
  const calls = qa.receipts().filter(r => r.lane === 'CARD');
  out.calls = calls.map(r => ({ phase: r.phase, id: r.id }));
  const after = calls.find(r => r.phase === 'AFTER');
  out.serverRenumbered = !!after && after.id !== out.before;
  out.boundToNew = !!after && out.bound === after.id;
  const evLog = path.join(DATA, 'logs', 'codeagent-serve-events.log');
  out.healRows = fs.existsSync(evLog) ? fs.readFileSync(evLog, 'utf8').trim().split('\n').filter(l => /identity-rebind/.test(l)) : [];
  out.pass = out.serverRenumbered && out.afterShown && out.afterCount === 1 && out.boundToNew && out.healRows.length >= 1;
  const file = path.join(process.env.CARD_NEWID_OUT || ROOT, '20261223-card-newid-result.json');
  fs.writeFileSync(file, j(out, null, 2));
  console.log(j({ pass: out.pass, serverRenumbered: out.serverRenumbered, afterShown: out.afterShown, afterCount: out.afterCount, boundToNew: out.boundToNew, healRows: out.healRows.length, file }));
  process.exit(out.pass ? 0 : 1);
})().catch(error => { console.error(error.stack); process.exit(2); });
