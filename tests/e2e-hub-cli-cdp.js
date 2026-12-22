'use strict';
// 会话 A 在自己的进程环境里跑 hub 命令：列会话 → 建会话 B（点名号池账号与模型）→ 给 B 发话并 --watch → 收到 B 的回报 → 读 B 的进展；
// 负责人树从 A（第 1 级）起算，B 第 2 级，C 第 3 级。C 再建会话应被拒绝。不调用任何模型。
// 用法：node tests/e2e-hub-cli-cdp.js [--out <产物目录>]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const pool = require('../core/codeagent-pool');
const { writeProbed } = require('../core/codeagent-model-probe');

const REPO = path.resolve(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const CONTROL = path.join(ROOT, 'fixture-control'), LOG = path.join(ROOT, 'fixture.jsonl');
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'artifacts', `hub-cli-${Date.now()}`));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 90000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(250); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
const launches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
function seed(dir, accountId, models) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: models[0] }));
  writeProbed(path.join(dir, 'hub-models.json'), { models, defaultModel: models[0], source: 'test-fixture' });
}

async function run() {
  for (const dir of [DATA, WORK, ART, CONTROL]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  const glm = 'GLM-5.2-WX-Auto';
  seed(PERSONAL, 'p-fixture', [glm]);
  const a = pool.addAccount(DATA, { note: 'hub 命令夹具' });
  seed(pool.accountDir(DATA, a), 'a-fixture', [glm]);
  const checks = [];
  const ok = (label, condition = true) => { assert(condition, label); checks.push(label); console.log('PASS ' + label); };
  let hub, cdp, seq = 0;
  const invoke = (channel, args) => cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args)})`);
  const hubCmd = async (sid, args, { fail = false } = {}) => {
    await wait(() => fs.existsSync(path.join(CONTROL, `${sid}.ready`)), 'fixture ready ' + sid);
    const id = ++seq, file = path.join(CONTROL, `${sid}.request`), result = path.join(CONTROL, `${sid}.${id}.response`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ id, script: 'hub', args })); fs.renameSync(file + '.tmp', file);
    await wait(() => fs.existsSync(result), `hub ${args.join(' ')}`, 240000);
    const r = JSON.parse(fs.readFileSync(result, 'utf8'));
    if (fail) { assert.notEqual(r.code, 0, r.out); return r.err; }
    assert.equal(r.code, 0, r.err || r.error); return JSON.parse(r.out);
  };
  // 在会话 sid 的进程环境里跑一行 shell（Git Bash 或 PowerShell），同真 CLI 的工具调用。
  const BASH = [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe'), 'C:/Program Files/Git/bin/bash.exe'].find(p => fs.existsSync(p));
  const shellCmd = async (sid, command, { shell = 'bash', env = {} } = {}) => {
    const id = ++seq, file = path.join(CONTROL, `${sid}.request`), result = path.join(CONTROL, `${sid}.${id}.response`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ id, script: 'shell', shell, bash: BASH, command, env })); fs.renameSync(file + '.tmp', file);
    await wait(() => fs.existsSync(result), `${shell} ${command}`, 240000);
    return JSON.parse(fs.readFileSync(result, 'utf8'));
  };
  const received = (sid, needle) => launches().filter(v => v.hubSession === sid).some(v => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .some(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle));
  });
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', extraEnv: {
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: WORK,
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: CONTROL,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'),
    } });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('typeof selectSession === "function"'), 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const A = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '协调员A', codeagentAccount: 'pool', codeagentPoolPick: a } });
    ok('会话 A 已建', !!A?.id);
    ok('hub.cmd 装在数据目录 team 下', fs.existsSync(path.join(DATA, 'team', 'hub.cmd')));
    const help = await (async () => { await wait(() => fs.existsSync(path.join(CONTROL, `${A.id}.ready`)), 'A ready'); return true; })();
    ok('A 的进程环境里有会话身份（假 CLI 已就绪）', help);
    if (process.argv.includes('--jobs-only')) {
      const job = (...args) => hubCmd(A.id, ['job', ...args]);
      const good = await job('run', '--cmd', 'node -v', '--title', '核验运行环境');
      await wait(async () => (await job('show', '--id', good.id)).delivery === 'noted', '成功留言');
      ok('真实命令完成，成功只留言', /v\d+\./.test(fs.readFileSync(good.logPath, 'utf8')) && /执行成功/.test((await job('show', '--id', good.id)).note) && !received(A.id, '执行成功'));
      await cdp.eval(`selectSession(${JSON.stringify(A.id)})`);
      await wait(() => cdp.eval(`[...document.querySelectorAll('.composer-info-notes')].some(b => b.offsetWidth && b.title.includes('执行成功'))`), '重新打开显示成功留言');
      await cdp.eval(`[...document.querySelectorAll('.composer-info-notes')].find(b => b.offsetWidth && b.title.includes('执行成功')).click()`);
      ok('打开原会话的状态说明即可看到成功留言', await cdp.eval(`[...document.querySelectorAll('.composer-info-notes-detail')].some(d => d.offsetWidth && d.textContent.includes('核验运行环境'))`));
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(ART, '20261222-job-note-m3.png'), Buffer.from(shot.data, 'base64'));
      const bad = await job('run', '--cmd', 'exit 7', '--title', '失败回报验证');
      await wait(() => received(A.id, bad.id), '失败唤醒');
      ok('失败时原会话实际收到作业号', (await job('show', '--id', bad.id)).exitCode === 7);
      await job('ack', '--id', bad.id);
      await hubCmd(A.id, ['wake-me', '--after', '2s', '--message', '核对后台作业结果']);
      await wait(() => received(A.id, '核对后台作业结果'), '定时提醒');
      ok('原 CodeAgent 会话收到定时提醒');
      return;
    }
    const accounts = await hubCmd(A.id, ['accounts']);
    ok('hub accounts 列出号池账号与模型', accounts.rows.some(r => r.id === a && r.models.includes(glm)));
    const taskFile = path.join(ROOT, 'task-b.md');
    fs.writeFileSync(taskFile, '整理一份清单\n第二行也要送到', 'utf8');
    const B = await hubCmd(A.id, ['session', 'new', '--task-file', taskFile, '--account', a, '--model', glm, '--title', '执行者B', '--key', 'e2e-b']);
    ok('hub session new 建出 B，账号和模型与指定值一致，任务已送达', B.ok && B.account === a && B.model === glm && B.taskDelivered === true);
    ok('A 为顶层，B 在负责人树第 2 级', B.depth === 2);
    await wait(() => received(B.sessionId, '第二行也要送到'), 'B got the task');
    ok('B 收到任务，开头带发送方标记', received(B.sessionId, '【来自会话 协调员A'));
    const again = await hubCmd(A.id, ['session', 'new', '--task-file', taskFile, '--account', a, '--key', 'e2e-b']);
    ok('同一个 --key 重试不重复建', again.sessionId === B.sessionId && again.repeated === true);
    const listed = await hubCmd(A.id, ['sessions']);
    ok('hub sessions 列出 B 并标出由 A 建', listed.sessions.some(s => s.id === B.sessionId && s.createdBy === A.id.slice(0, 8)) && !listed.sessions.some(s => s.id === A.id));
    // 等 B 答完第一轮再发，避免判忙排队；排队另由单测覆盖。
    await wait(async () => (await hubCmd(A.id, ['sessions'])).sessions.find(s => s.id === B.sessionId)?.state !== 'running', 'B idle', 60000);
    const sent = await hubCmd(A.id, ['session', 'send', '--to', B.sessionId.slice(0, 8), '--message', '跨会话问候-e2e', '--watch']);
    ok('hub session send 送达 B（编号前 8 位定位；B 已自动挂到 A 名下，走组队通道）', ['sent', 'queued', 'routed-team'].includes(sent.status));
    await wait(() => received(B.sessionId, '跨会话问候-e2e'), 'B got the message');
    ok('B 收到 A 的消息', true);
    await wait(() => received(A.id, '【hub 回报】'), 'A got the watch report', 120000);
    ok('--watch：B 回复后 A 收到【hub 回报】摘要', received(A.id, '执行者B'));
    // 2026-12-04 移植验收：会话里直接敲 hub（PATH 最前的 team/bin），以及经 hub.cmd 发多行 --message 完整送达。
    if (process.platform === 'win32' && BASH) {
      ok('team/bin 写好了 hub（sh）与 hub.cmd', fs.existsSync(path.join(DATA, 'team', 'bin', 'hub')) && fs.existsSync(path.join(DATA, 'team', 'bin', 'hub.cmd')));
      const bare = await shellCmd(A.id, 'hub sessions');
      ok('Git Bash 里直接敲 hub sessions 能用（不再 127）', bare.code === 0 && JSON.parse(bare.out).sessions.some(s => s.id === B.sessionId));
      const ps = await shellCmd(A.id, 'hub sessions; exit $LASTEXITCODE', { shell: 'powershell' });
      ok('PowerShell 里直接敲 hub sessions 能用', ps.code === 0 && JSON.parse(ps.out).sessions.some(s => s.id === B.sessionId));
      const multi = ['多行第一行-e2e', '2. 第二行 100% 含 "引号" 与 & 符号', '多行第三行-e2e'].join('\n');
      const cmdSend = await shellCmd(A.id, '"$CLAUDE_HUB_CLI" session send --to ' + B.sessionId.slice(0, 8) + ' --message "$HUB_E2E_MSG"', { env: { HUB_E2E_MSG: multi } });
      const cmdReceipt = cmdSend.code === 0 ? JSON.parse(cmdSend.out) : null;
      ok('经 hub.cmd 发多行 --message：回执字数一致、无截断提示', cmdReceipt && cmdReceipt.receivedChars === multi.length && cmdReceipt.sentChars === multi.length && !cmdReceipt.charsWarning);
      await wait(() => received(B.sessionId, '多行第三行-e2e'), 'B got all lines');
      ok('B 收到多行消息的最后一行', true);
    }
    const read = await hubCmd(A.id, ['session', 'read', '--id', B.sessionId, '--tail', '2']);
    ok('hub session read 读到 B 的最近回复', read.id === B.sessionId && Array.isArray(read.replies) && read.replies.length >= 1);
    const C = await hubCmd(B.sessionId, ['session', 'new', '--task', '第三层任务', '--key', 'e2e-c']);
    ok('B 可以再建 C（负责人树第 3 级）', C.ok && C.depth === 3);
    const refused = await hubCmd(C.sessionId, ['session', 'new', '--task', '第四层', '--key', 'e2e-d'], { fail: true });
    ok('C 不能再建第 4 级会话', /负责人树的第 3 级（顶层是第 1 级），最多 3 级/.test(refused));
    const self = await hubCmd(A.id, ['session', 'send', '--to', A.id, '--message', 'x'], { fail: true });
    ok('不能发给自己（自己不在可发名单里）', /找不到会话|不能发给自己/.test(self));
    await cdp.eval(`selectSession(${JSON.stringify(B.sessionId)})`);
    await sleep(1000);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ART, '20261128-hub-cli-B-1440.png'), Buffer.from(shot.data, 'base64'));
    fs.writeFileSync(path.join(ART, '20261128-hub-cli-e2e.json'), JSON.stringify({ ok: true, checks, root: ROOT }, null, 2));
    console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    try { fs.writeFileSync(path.join(ART, '20261128-hub-cli-hub-log.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    throw error;
  } finally {
    try { cdp?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
run().catch(error => { console.error(error); fs.mkdirSync(ART, { recursive: true }); fs.writeFileSync(path.join(ART, '20261128-hub-cli-e2e.json'), JSON.stringify({ ok: false, error: String(error.stack || error), root: ROOT }, null, 2)); process.exit(1); });
