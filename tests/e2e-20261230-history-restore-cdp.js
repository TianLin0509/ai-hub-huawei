'use strict';
// 真实启动隔离 Hub：60 个历史会话，第 21 个是用下架模型的 Codex 会话。
// 期望：60 个全部进界面；触发一次保存并正常关闭后，总表仍是 60 个。
// --recover：总表已被旧版删到只剩 20 个、备份里还有 60 个，升级后首次启动应全部找回。
// 用法：node tests/e2e-20261230-history-restore-cdp.js [--recover] [--shot <png>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const shotAt = process.argv.indexOf('--shot');
const N = 60, BAD = 20, DAY = 86400000;

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-restore-')), data = path.join(root, 'data'), work = path.join(root, 'ws', '20261230-demo');
  for (const d of [data, work]) fs.mkdirSync(d, { recursive: true });
  require('../core/company-proxy/model-catalog.cjs').writeCache(data, { schema: 1, accounts: { personal: { at: Date.now(),
    models: [{ id: 'deepseek-v4.1-flash-1214', label: 'deepseek-v4.1-flash-1214', menuId: 'deepseek-v4.1-flash-1214' }] } } });
  const now = Date.now();
  const sessions = Array.from({ length: N }, (_, i) => {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, at = now - (N - i) * DAY / 4;
    const base = { hubId: id, title: `历史会话 ${i + 1}`, cwd: work, lastMessageTime: at, updatedAt: at, schemaVersion: 1, agentRuntime: 'pty' };
    return i === BAD ? { ...base, kind: 'codex', currentModel: { id: 'GLM-5.2-WX', displayName: 'GLM-5.2-WX' }, companyRoute: 'proxy', companyProxyAccount: 'personal',
      codexSid: id, codexSessionsRoot: path.join(data, 'codex-company-proxy', 'sessions') }
      : { ...base, kind: 'codeagent', ccSessionId: id, currentModel: { id: 'deepseek-v4.1-flash-1214', displayName: 'deepseek-v4.1-flash-1214' } };
  });
  const stateFile = path.join(data, 'state.json');
  const table = rows => JSON.stringify({ version: 1, cleanShutdown: true, sessions: rows, meetings: [], immersiveByMeeting: {} });
  const recover = process.argv.includes('--recover');
  fs.writeFileSync(stateFile, table(recover ? sessions.slice(0, BAD) : sessions));
  if (recover) fs.writeFileSync(stateFile + '.bak', table(sessions));
  const count = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).sessions.filter(s => s.title?.startsWith('历史会话')).length;
  const R = { seeded: N, recover }; let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: path.join(__dirname, '..'), cwd: path.join(__dirname, '..'), dataDir: data, port: await freePort(), windowMode: 'background', label: 'hist-restore',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: path.dirname(work), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (let i = 0; i < 100 && !(await c.eval('typeof sessions!=="undefined"&&sessions.size>0').catch(() => false)); i++) await sleep(300);
    await sleep(4000);
    R.inUi = await c.eval(`[...sessions.values()].filter(s=>String(s.title).startsWith('历史会话')).length`);
    R.lastRowInUi = await c.eval(`sessions.has(${JSON.stringify(sessions[N - 1].hubId)})`);
    R.sidebar = await c.eval(`(document.getElementById('session-list')?.innerText||'').slice(0,400)`);
    if (shotAt > 0) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(process.argv[shotAt + 1], Buffer.from(s.data, 'base64')); }
    await c.eval(`(sessions.get(${JSON.stringify(sessions[0].hubId)}).pinned=true,schedulePersist(),true)`);
    await sleep(3000);
    try { c.close(); } catch { /* 随 Hub 关闭 */ }
    await gracefulQuit(hub); hub = null;
    R.inStateAfterQuit = count();
    R.pass = R.inUi === N && R.lastRowInUi === true && R.inStateAfterQuit === N;
  } catch (e) { R.error = e.message; R.pass = false; }
  finally { if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 系统稍后清 */ } }
  console.log('RESULT ' + JSON.stringify(R));
  process.exit(R.pass ? 0 : 1);
})();
