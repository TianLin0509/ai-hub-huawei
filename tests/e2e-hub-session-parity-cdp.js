'use strict';
// 在自己的进程环境里跑 hub 命令：hub session new --kind claude（真实 Claude Code CLI，走公司模型线路：本机反代 + 模拟公司上游，不访问真实模型）
// 另验：Codex 走公司模型时 --effort 被拒、--to front 报错。
// 用法：node tests/e2e-hub-session-parity-cdp.js [--out <产物目录>]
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-parity-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), HOME = path.join(ROOT, 'home'), CLAUDE_DIR = path.join(ROOT, 'home', '.claude'); // 与正式环境一致：Claude Code 配置目录就是用户目录下的 .claude，Hub 的 hook 部署在这里
const CONTROL = path.join(ROOT, 'fixture-control'), LOG = path.join(ROOT, 'fixture.jsonl');
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'artifacts', `hub-session-parity-${Date.now()}`));
const GLM = 'GLM-5.2-WX';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 90000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(300); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) for (const ext of ['.exe', '.cmd', '']) if (dir && fs.existsSync(path.join(dir, name + ext))) return dir;
  return null;
}
function seed(dir, accountId) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: GLM }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: [GLM], defaultModel: GLM, source: 'test-fixture' });
}

async function run() {
  for (const dir of [DATA, WORK, ART, CONTROL, HOME, CLAUDE_DIR, path.join(HOME, 'AppData/Roaming'), path.join(HOME, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(CLAUDE_DIR, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
  seed(PERSONAL, 'p-fixture');
  // 与设置页「公司模型」入口落盘的同一份设置：Claude Code、Codex 走本机反代（公司模型）。
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'proxy' }, codex: { backend: 'proxy' } } }));
  const a = pool.addAccount(DATA, { note: 'hub 对齐夹具' });
  seed(pool.accountDir(DATA, a), 'a-fixture');
  const cliDirs = ['claude', 'node'].map(whichDir);
  assert.ok(cliDirs.every(Boolean), '本机要装有 claude 与 node');
  const codexDir = whichDir('codex'); // 装了 Codex 才能验「走公司模型时 --effort 被拒」这一条
  if (codexDir) cliDirs.push(codexDir);
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const checks = [], shots = [];
  const ok = (label, condition = true, detail) => { assert(condition, label + (detail !== undefined ? ' ' + JSON.stringify(detail).slice(0, 800) : '')); checks.push(label); console.log('PASS ' + label); };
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
  // 假 CodeAgent 的会话记录里有没有收到某段文字（负责人 A 收 --watch 回报用）。
  const launches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
  const received = (sid, needle) => launches().filter(v => v.hubSession === sid).some(v => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .some(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle));
  });
  let lastB = null;
  const hubCmdLast = async () => lastB ? (await Promise.race([hubCmd(lastB.lead, ['session', 'read', '--id', lastB.id, '--tail', '5']), sleep(20000)])) : null;
  const shot = async name => {
    await sleep(600);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(ART, `20261206-hub-parity-${name}-1440x900.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64')); shots.push(file);
  };
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', label: 'hub-parity', extraEnv: {
      HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData/Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData/Local'), CLAUDE_HUB_HOME_DIR: HOME, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: WORK,
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_SERVE: '0',
      AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: CONTROL,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: CLAUDE_DIR, CODEX_HOME: path.join(ROOT, 'codex'),
      // Claude Code 走公司模型：本机反代 + 模拟公司上游（不访问真实模型）。
      AI_HUB_COMPANY_PROXY_MOCK: '1',
      [pathKey]: [...new Set(cliDirs), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', HUB_CLAUDE_API_KEY: '', HUB_CODEX_API_KEY: '',
      HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    } });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('typeof selectSession === "function"'), 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const A = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '负责人A', codeagentAccount: 'pool', codeagentPoolPick: a } });
    ok('负责人 A（CodeAgent）已建', !!A?.id);
    const accounts = await hubCmd(A.id, ['accounts']);
    const claude = accounts.backends.find(b => b.kind === 'claude');
    ok('hub accounts 列出 Claude Code 后端：公司模型线路、已就绪', claude?.ready === true && /公司模型/.test(claude.route) && claude.models.includes(GLM), accounts.backends);
    const codexRefused = await hubCmd(A.id, ['session', 'new', '--kind', 'codex', '--effort', 'xhigh', '--task', 'x'], { fail: true });
    if (codexDir) ok('Codex 走公司模型时 --effort 只收 low/medium/high（与输入框推理档选择同口径）', /Codex 走公司模型时的 --effort 只能是 low \/ medium \/ high/.test(codexRefused), codexRefused);
    else ok('本机没装 Codex：--kind codex 如实报没就绪', /Codex 在这台电脑上还不能用/.test(codexRefused), codexRefused);
    const effortRefused = await hubCmd(A.id, ['session', 'new', '--kind', 'claude', '--effort', 'max', '--task', 'x'], { fail: true });
    ok('Claude Code 走公司模型时 --effort 只收 low/medium/high', /只能是 low \/ medium \/ high/.test(effortRefused), effortRefused);
    const front = await hubCmd(A.id, ['session', 'send', '--to', 'front', '--wake', '--message', 'x'], { fail: true });
    ok('--to front 明确报错（HUB-H 没有前台助理），带错误码', /HUB-H 没有前台助理/.test(front) && /no-front/.test(front), front);

    const taskFile = path.join(ROOT, 'task-claude.md');
    fs.writeFileSync(taskFile, '请只回复一句话：PARITY_TASK_OK', 'utf8');
    const B = await hubCmd(A.id, ['session', 'new', '--kind', 'claude', '--model', GLM, '--effort', 'high', '--task-file', taskFile, '--title', 'Claude核对员', '--key', 'parity-b']);
    ok('hub session new --kind claude 建出 Claude Code 会话，回执 actual 写后端、模型、推理档与线路', B.ok && B.kind === 'claude' && B.actual.kind === 'claude' && B.actual.model === GLM && B.actual.effort === 'high' && /公司模型/.test(B.actual.route) && B.taskDelivered === true, B);
    lastB = { lead: A.id, id: B.sessionId };
    ok('新会话自动挂到负责人 A 名下（hub 席位，回执 team）', B.team?.leadSid === A.id && /^m\d+$/.test(B.team.memberId), B.team);
    const live = await cdp.eval(`(()=>{const s=sessions.get(${JSON.stringify(B.sessionId)});return s?{kind:s.kind,companyRoute:s.companyRoute||null,effort:s.effort||null}:null})()`);
    ok('侧栏里的新会话是 Claude Code、走公司模型反代', live?.kind === 'claude' && live.companyRoute === 'proxy', live);
    const teams = await invoke('team:list', {}).catch(() => null);
    const myTeam = Array.isArray(teams) ? teams.find(t => t.leadSid === A.id) : null;
    if (myTeam) ok('组队记录里它是 A 的成员（via hub、手动席位）', myTeam.members.some(m => m.sid === B.sessionId && m.manual));
    // 先不点开它（负责人在后台建、用户没看）：只靠 hub session read 读到回复，证明后台会话照常干活、回复读得到。
    const read1 = await wait(async () => { const r = await hubCmd(A.id, ['session', 'read', '--id', B.sessionId, '--tail', '3']); return r.replies.some(x => /MOCK_OK/.test(x.text)) ? r : null; }, 'hub session read 读到 Claude Code 的回复（会话没被点开过）', 180000);
    ok('hub session read 读到后台 Claude Code 的回复原文（真实 Claude Code CLI，会话没被点开过）', read1.replies.at(-1).text.includes('MOCK_OK'), read1.replies);
    await cdp.eval(`selectSession(${JSON.stringify(B.sessionId)})`);
    const mockCount = () => cdp.eval(`(document.body.innerText.match(/MOCK_OK/g)||[]).length`).catch(() => 0);
    await wait(async () => await mockCount() >= 1, '界面出现模拟上游的 MOCK_OK', 30000);
    ok('点开后回答也出现在界面上', true);
    await shot('claude-member-created');

    const wake = await hubCmd(A.id, ['session', 'send', '--to', B.sessionId.slice(0, 8), '--wake', '--watch', '--message', '再确认一次：PARITY_WAKE_2', '--key', 'parity-wake']);
    ok('hub session send --wake 给名下成员：同队自动转走组队通道（routedVia team）', wake.ok && wake.routedVia === 'team' && wake.teamTo === B.team.memberId, wake);
    const before = await mockCount();
    await wait(() => cdp.eval(`document.body.innerText.includes('PARITY_WAKE_2')`), '叫醒消息出现在 Claude Code 会话里', 120000);
    await wait(async () => await mockCount() > before, 'Claude Code 被叫醒后再答一轮', 180000);
    ok('Claude Code 被叫醒（消息带组队通道标记送进会话）、又答了一轮', true);
    const read2 = await hubCmd(A.id, ['session', 'read', '--id', B.sessionId, '--tail', '5']);
    ok('hub session read 读到两轮回复（两轮答的同一句话、上游同一个消息编号，也各算一条）', read2.replies.filter(x => /MOCK_OK/.test(x.text)).length >= 2, read2.replies);
    await wait(() => received(A.id, '【hub 回报】'), '--watch：A 收到 Claude Code 回复的回报', 60000);
    ok('--watch：Claude Code 回复后，负责人 A 收到【hub 回报】摘要（含回复原文）', received(A.id, 'MOCK_OK') && received(A.id, 'Claude核对员'));
    await shot('claude-member-woken');

    const preview = await hubCmd(A.id, ['session', 'close', '--id', B.sessionId, '--dry-run']);
    ok('session close --dry-run 只预览，不关', preview.preview === true && preview.targets[0].willClose === true, preview);
    const refusedSelf = await hubCmd(A.id, ['session', 'close', '--id', A.id]);
    ok('不能关自己', /不能关自己|找不到会话/.test(refusedSelf.results[0].refused || ''), refusedSelf);
    await wait(async () => (await hubCmd(A.id, ['sessions'])).sessions.find(s => s.id === B.sessionId)?.state !== 'running', 'B idle before close', 120000);
    const closed = await hubCmd(A.id, ['session', 'close', '--id', B.sessionId, '--reason', '端到端收尾']);
    ok('hub session close 关掉名下的 Claude Code 会话（先离队，再可恢复休眠）', closed.ok && ['closed', 'closing-after-turn'].includes(closed.results[0].result), closed);
    await wait(async () => { const st = await cdp.eval(`(()=>{const s=sessions.get(${JSON.stringify(B.sessionId)});return s?s.status:'gone'})()`); return ['dormant', 'gone', 'closed', 'exited'].includes(st) ? st : null; }, 'B closed in sidebar', 60000);
    ok('侧栏里它已休眠（卡片和历史保留，可再叫醒）', true);
    const log = await hubCmd(A.id, ['session', 'close-log', '--tail', '5']);
    ok('close-log 有这次关闭的审计记录（谁关、关谁、原因、结果）', log.total >= 1 && log.rows.at(-1).target === B.sessionId.slice(0, 8) && log.rows.at(-1).reason === '端到端收尾', log);
    await cdp.eval(`selectSession(${JSON.stringify(A.id)})`);
    await shot('after-close');
    fs.writeFileSync(path.join(ART, '20261206-hub-parity-e2e.json'), JSON.stringify({ ok: true, checks, shots, root: ROOT, model: 'mock company upstream (MOCK_OK), real Claude Code CLI' }, null, 2));
    console.log(JSON.stringify({ ok: true, checks: checks.length, shots, artifacts: ART }));
  } catch (error) {
    try { await shot('failure'); } catch {}
    try { fs.copyFileSync(path.join(DATA, 'hub-cli', 'state.json'), path.join(ART, '20261206-hub-parity-hubcli-state.json')); } catch {}
    try { fs.writeFileSync(path.join(ART, '20261206-hub-parity-debug.json'), JSON.stringify({ sessions: await cdp.eval(`[...sessions.values()].map(s=>({id:s.id,kind:s.kind,status:s.status,runtimeBackend:s.runtimeBackend,agentRuntime:s.agentRuntime,transcriptPath:s.transcriptPath}))`), read: await hubCmdLast() }, null, 2)); } catch (e) { console.error('debug failed', e.message); }
    try { fs.writeFileSync(path.join(ART, '20261206-hub-parity-hub-log.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    throw error;
  } finally {
    try { cdp?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
run().catch(error => { console.error(error); fs.mkdirSync(ART, { recursive: true }); fs.writeFileSync(path.join(ART, '20261206-hub-parity-e2e.json'), JSON.stringify({ ok: false, error: String(error.stack || error), root: ROOT }, null, 2)); process.exit(1); });
