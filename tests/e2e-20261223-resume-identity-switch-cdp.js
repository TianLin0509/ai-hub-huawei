'use strict';
// 复现「后台有输出，卡片读不到，重启就好」（2026-12-23）：CodeAgent 会话恢复（休眠唤醒 / 重启 Hub 后续接）时 CLI 换了对话号，
// Hub 判 ignore（identity-switch-rejected）后卡片继续读旧记录。隔离实例 + 假 CodeAgent（CODEAGENT_FAKE_RESUME_NEW_ID=1 模拟恢复换号），
// 窗口隐藏，不调用任何模型。输出每一步的绑定号、日志里的 why，供定因。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const ENTRY = path.resolve(process.argv[2] || REPO);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-idsw-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), HOME = path.join(ROOT, 'home');
const PROJ = path.join(WORK, 'proj');
const LOG = path.join(ROOT, 'fake-launch.jsonl');
const OUT = process.env.IDSW_OUT || ROOT;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const launches = hubSession => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
  .filter(r => !r.probe && Array.isArray(r.args) && r.hubSession === hubSession);
const identityLog = () => { const f = path.join(DATA, 'logs', 'codeagent-resume.log'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } }) : []; };
const obs = {};

function hubEnv() {
  return { AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG, USERPROFILE: HOME, HOME, CODEAGENT_FAKE_RESUME_NEW_ID: '1', ...(process.env.IDSW_FAKE_SOURCE ? { CODEAGENT_FAKE_RESUME_SOURCE: process.env.IDSW_FAKE_SOURCE } : {}),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0' };
}
async function withHub(label, fn) {
  const hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: DATA, port: await freePort(), label, windowMode: 'hidden', extraEnv: hubEnv() });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  let failure = null;
  try {
    for (let i = 0; i < 150 && !(await c.eval("typeof selectSession==='function' && typeof resumeDormantSession==='function'")); i += 1) await sleep(100);
    const invoke = (channel, ...payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},...${JSON.stringify(payload)}).then(v=>v,e=>({thrown:e.message}))`);
    await fn({ c, invoke, hub });
  } catch (error) { failure = error; }
  obs[label + 'HubLogTail'] = hub.log().filter(l => /identity|codeagent hook|claude hook/.test(l)).slice(-15);
  await c.close().catch(() => {});
  try { await gracefulQuit(hub, { timeoutMs: 30000 }); } catch (error) { failure ||= error; }
  if (failure) throw failure;
}
async function waitFor(fn, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) { last = await fn(); if (last) return last; await sleep(250); }
  throw new Error('timeout: ' + label);
}

(async () => {
  for (const dir of [DATA, WORK, HOME, PROJ]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.mkdirSync(PERSONAL, { recursive: true });
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'idsw', accountId: 'idsw-personal', expiresAt: Date.now() + 72 * 3600e3 } }));
  let sid = null, first = null;
  await withHub('a', async ({ c, invoke }) => {
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: PROJ, codeagentAccount: 'personal', codeagentRunMode: 'pty', title: 'IDSW' } });
    assert.ok(created?.id, JSON.stringify(created));
    sid = created.id;
    first = (await waitFor(async () => (await invoke('get-sessions')).find(s => s.id === sid && s.ccSessionId), 'bound')).ccSessionId;
    obs.firstBound = first;
    // 休眠后唤醒：CLI 用 --resume 旧号起，换成新号
    await invoke('suspend-session', sid);
    await waitFor(async () => !(await invoke('get-sessions')).some(x => x.id === sid), 'suspended');
    await sleep(1500);
    const before = launches(sid).length;
    obs.wake = await c.eval(`resumeDormantSession(${JSON.stringify(sid)}).then(()=>true,e=>e.message)`);
    await waitFor(() => launches(sid).length > before, 'relaunch');
    await sleep(6000);
    const live = (await invoke('get-sessions')).find(x => x.id === sid);
    const launch = launches(sid).at(-1);
    obs.afterWake = { cliResumeArg: launch.args.includes('--resume') ? launch.args[launch.args.indexOf('--resume') + 1] : null, cliNewId: launch.sessionId, hubBound: live?.ccSessionId || null,
      hubTranscript: live?.transcriptPath || null };
    obs.identityAfterWake = identityLog().filter(r => r.session === sid.slice(0, 8));
    await invoke('suspend-session', sid);
    await sleep(3000);
  });
  // 重启 Hub（模拟更新后重开）再唤醒
  await withHub('b', async ({ c, invoke }) => {
    const before = launches(sid).length;
    try { await waitFor(() => launches(sid).length > before, 'auto resumed', 5000); }
    catch { obs.wake2 = await c.eval(`resumeDormantSession(${JSON.stringify(sid)}).then(()=>true,e=>e.message)`); await waitFor(() => launches(sid).length > before, 'relaunch 2'); }
    await sleep(6000);
    const live = (await invoke('get-sessions')).find(x => x.id === sid);
    const launch = launches(sid).at(-1);
    obs.afterRestart = { cliResumeArg: launch.args.includes('--resume') ? launch.args[launch.args.indexOf('--resume') + 1] : null, cliNewId: launch.sessionId, hubBound: live?.ccSessionId || null };
    obs.identityAll = identityLog().filter(r => r.session === sid.slice(0, 8));
  });
  const file = path.join(OUT, '20261223-idsw-observations.json');
  fs.writeFileSync(file, JSON.stringify({ root: ROOT, sid, obs }, null, 2));
  console.log('observations: ' + file);
  console.log(JSON.stringify({ followedAfterWake: obs.afterWake?.hubBound === obs.afterWake?.cliNewId, followedAfterRestart: obs.afterRestart?.hubBound === obs.afterRestart?.cliNewId }));
  process.exit(0);
})().catch(error => { console.error(error.stack); try { fs.writeFileSync(path.join(OUT, '20261223-idsw-observations.json'), JSON.stringify({ root: ROOT, obs, error: error.message }, null, 2)); } catch {} process.exit(2); });
