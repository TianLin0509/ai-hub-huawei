'use strict';
// 多开真机用例（2026-12-05 终审）：两个 Hub 进程共用一个数据目录（HUB-H 多开就是这样），各自起一名卡片成员。
// 后起的那个进程在建第一名成员时会清「上次留下的」镜像用户目录——不能把先起那个进程里正在跑的成员的镜像清掉。
//
//   node tests/e2e-member-card-multiopen.js --out <目录> [--model deepseek-v4.1-flash-1017 --provider w3]
//
// 步骤：进程 A 起成员 win-a 跑一轮（读 npm 源、用户目录）→ 进程 B 起成员 win-b 跑一轮 → A 的成员再跑一轮。
// 判定：B 起来之后 A 的镜像目录还在、链接数不变；A 第二轮读到的 npm 源与真实一致、用户目录仍是镜像。
// 两个进程走的是 Hub 建卡片成员的同一段代码（core/member-card-serve.js acquireMemberCardHost）与真实 CodeAgent serve。
// 只输出数字与是否，结果写 <out>/summary.json。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const MODEL = arg('--model', 'deepseek-v4.1-flash-1017');
const PROVIDER = arg('--provider', 'w3');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) {
  if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(key) || ['CODEAGENT3_LAUNCHER_PID', 'CODEAGENT3_X_AUTH_TOKEN'].includes(key)) delete process.env[key];
}
const realEnv = { ...process.env, USERPROFILE: realHome, HOME: realHome,
  APPDATA: path.join(realHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(realHome, 'AppData', 'Local') };
const waitFile = async (file, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fs.existsSync(file)) return true; await sleep(300); } return false; };

async function child(role, dataDir, sync) {
  const { acquireMemberCardHost, homePath } = require('../core/member-card-serve');
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const { shutdownHosts } = require('../core/codeagent-serve-host');
  const caConfig = require('../core/codeagent-config').resolveCodeAgentConfig(realEnv);
  const sid = 'win-' + role;
  const out = {};
  const put = () => fs.writeFileSync(path.join(sync, role + '.json'), JSON.stringify(out));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-multi-' + role + '-'));
  if (role === 'b' && !(await waitFile(path.join(sync, 'a-ready'), 300000))) { out.error = '等不到 A'; put(); return; }
  const host = acquireMemberCardHost({ sid, config: caConfig, env: { ...realEnv, CLAUDE_HUB_SESSION_ID: sid }, dataDir, cwd });
  out.homeIssue = host.memberHomeIssue || '';
  await host.ensure();
  const session = new CodeAgentServeSession({ id: sid, kind: 'codeagent', cwd, host, model: MODEL, provider: PROVIDER, permissionMode: 'bypassPermissions',
    title: 'multi ' + sid, profileId: 'codeagent-serve', storeDir: path.join(cwd, '.store'), launch: { env: {} }, spawnTerminal: () => { throw new Error('不开终端'); } });
  session.on('action-error', () => {});
  await session.start();
  const turn = async () => {
    const t0 = Date.now();
    await session.send('用 Bash 依次执行：1) npm config get registry 2) node -e "console.log(require(\'os\').homedir())" 。最后两行分别写 N=<第1步输出> H=<第2步输出>。');
    while (Date.now() - t0 < 180000 && !(!session.active && ['completed', 'failed', 'interrupted', 'unknown'].includes(session.runtime.state))) await sleep(500);
    const last = [...session.history.values()].at(-1);
    const text = (last?.items || []).filter(i => i.type === 'agentMessage').map(i => i.text).join('');
    const pick = k => (String(text).match(new RegExp('^\\s*' + k + '=(.*)$', 'm')) || [])[1]?.trim() || null;
    return { state: session.runtime.state, npm: pick('N'), homeIsMirror: (pick('H') || '').toLowerCase() === homePath(dataDir, sid).toLowerCase() };
  };
  out.turn1 = await turn();
  put();
  if (role === 'a') {
    fs.writeFileSync(path.join(sync, 'a-ready'), '1');
    if (!(await waitFile(path.join(sync, 'b-done'), 600000))) out.error = '等不到 B';
    out.turn2 = await turn();
  } else {
    fs.writeFileSync(path.join(sync, 'b-done'), '1');
  }
  put();
  try { session.kill(); } catch {}
  shutdownHosts();
  try { require('../core/member-card-serve').removeMemberSettings(dataDir, sid); } catch {}
}

async function main() {
  const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), 'member-card-multiopen')));
  fs.mkdirSync(outDir, { recursive: true });
  // 镜像用户目录要求 Hub 数据目录和用户目录同盘、且不在 AppData 这类关键项里（core/member-card-serve.js），
  // 系统临时目录两条都可能不满足（成员会直接走终端），所以放在用户目录下的 .hub-e2e-tmp。
  const root = fs.mkdtempSync((d => (fs.mkdirSync(d, { recursive: true }), path.join(d, 'mcard-multi-')))(process.env.MCARD_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp')));
  const dataDir = path.join(root, 'hub-data'), sync = path.join(root, 'sync');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(sync);
  const { homePath } = require('../core/member-card-serve');
  const realNpm = (() => { try { return execFileSync('cmd.exe', ['/d', '/c', 'npm config get registry'], { encoding: 'utf8', windowsHide: true, env: realEnv }).trim(); } catch { return ''; } })();
  const run = role => new Promise(resolve => {
    const p = spawn(process.execPath, [__filename, '--child', role, '--data', dataDir, '--sync', sync, '--model', MODEL, '--provider', PROVIDER], { windowsHide: true, stdio: 'ignore' });
    p.on('exit', code => resolve(code));
  });
  const a = run('a');
  const aHome = homePath(dataDir, 'win-a');
  await waitFile(path.join(sync, 'a-ready'), 300000);
  const aEntriesBefore = fs.existsSync(aHome) ? fs.readdirSync(aHome).length : -1;
  const codeB = await run('b');
  const aEntriesAfterB = fs.existsSync(aHome) ? fs.readdirSync(aHome).length : -1;
  const codeA = await a;
  const read = role => { try { return JSON.parse(fs.readFileSync(path.join(sync, role + '.json'), 'utf8')); } catch { return null; } };
  const A = read('a'), B = read('b');
  const summary = {
    model: MODEL, codeA, codeB, realNpmSet: !!realNpm,
    aEntriesBefore, aEntriesAfterB, aMirrorKept: aEntriesBefore > 0 && aEntriesAfterB === aEntriesBefore,
    a1: A?.turn1 ? { ...A.turn1, npmSame: A.turn1.npm === (realNpm || null), npm: undefined } : null,
    b1: B?.turn1 ? { ...B.turn1, npmSame: B.turn1.npm === (realNpm || null), npm: undefined } : null,
    a2: A?.turn2 ? { ...A.turn2, npmSame: A.turn2.npm === (realNpm || null), npm: undefined } : null,
    homeIssues: [A?.homeIssue || '', B?.homeIssue || ''], errors: [A?.error, B?.error].filter(Boolean),
    leftovers: fs.existsSync(path.join(dataDir, 'member-card-settings')) ? fs.readdirSync(path.join(dataDir, 'member-card-settings')).filter(n => /^home-/.test(n)) : [],
  };
  summary.ok = summary.aMirrorKept && !!summary.a2?.homeIsMirror && !!summary.a2?.npmSame && summary.a2?.state === 'completed' && summary.b1?.state === 'completed';
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('SUMMARY ' + JSON.stringify(summary));
  // 删临时目录前先把镜像都摘干净（里面是指向真实用户目录的联接）；摘不干净就整个留着，不做递归删除。
  const { clearMirror } = require('../core/member-card-serve');
  const settingsDir = path.join(dataDir, 'member-card-settings');
  const mirrors = fs.existsSync(settingsDir) ? fs.readdirSync(settingsDir).filter(n => /^home-/.test(n) && !n.endsWith('.owner')) : [];
  const allClear = mirrors.every(n => clearMirror(path.join(settingsDir, n)));
  if (allClear) setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 1000);
  else console.warn('镜像没摘干净，临时目录留着：', root);
  process.exitCode = summary.ok ? 0 : 1;
}

if (argv.includes('--child')) child(arg('--child'), arg('--data'), arg('--sync')).catch(error => { console.error(error); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 2000));
else main().catch(error => { console.error(error); process.exitCode = 1; });
