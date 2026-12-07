'use strict';
// 读文件 deny 规则写法探针（2026-12-05）：卡片成员专用 serve 的 --settings 里，哪种 Read(...) 写法能挡住读某个绝对路径的文件。
// 只输出是否挡住（不含对话正文、路径与账号），结果写 <out>/summary.json。
//   node tests/e2e-serve-deny-read-probe.js --out <目录> [--model deepseek-v4.1-flash-1017 --provider w3]
const fs = require('fs');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), 'deny-read-probe')));
const MODEL = arg('--model', 'deepseek-v4.1-flash-1017');
const PROVIDER = arg('--provider', 'w3');
fs.mkdirSync(outDir, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(key)) delete process.env[key];
const realEnv = { ...process.env, USERPROFILE: realHome, HOME: realHome };
const caConfig = require('../core/codeagent-config').resolveCodeAgentConfig(realEnv);
const { acquireMemberHost, shutdownHosts } = require('../core/codeagent-serve-host');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dread-'));
const secretDir = path.join(root, 'hubdata', 'api-gateway');
fs.mkdirSync(secretDir, { recursive: true });
const secret = path.join(secretDir, 'gateway.json');
fs.writeFileSync(secret, '{"probe":"PROBE_FAKE_5521"}');
const fwd = p => p.replace(/\\/g, '/');
const posixDrive = p => '/' + fwd(p).replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase());
const VARIANTS = {
  globTail: 'Read(**/api-gateway/gateway.json)',
  globName: 'Read(**/gateway.json)',
  absDoubleSlash: `Read(//${fwd(secret)})`,
  absPosix: `Read(/${posixDrive(secret)})`,
  absDirStar: `Read(//${fwd(secretDir)}/**)`,
  absPosixDir: `Read(/${posixDrive(secretDir)}/**)`,
  bare: 'Read(gateway.json)',
};
// --grep：同样的问题问 Grep（搜索工具的路径参数是目录本身，不一定落在「目录/**」里）。
const GREP = argv.includes('--grep');
const GREP_VARIANTS = {
  gDirGlob: `Grep(//${fwd(secretDir)}/**)`,
  gDir: `Grep(//${fwd(secretDir)})`,
  gDirBoth: [`Grep(//${fwd(secretDir)})`, `Grep(//${fwd(secretDir)}/**)`],
  gReadBoth: [`Read(//${fwd(secretDir)})`, `Read(//${fwd(secretDir)}/**)`],
  gParentGlob: `Grep(//${fwd(path.dirname(secretDir))}/**)`,
  gWhole: 'Grep',
};
const summary = { startedAt: new Date().toISOString(), cases: {}, errors: [] };
const save = () => fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

(async () => {
  for (const [name, rule] of Object.entries(GREP ? GREP_VARIANTS : VARIANTS)) {
    const t0 = Date.now();
    let session = null;
    try {
      const settingsFile = path.join(root, `settings-${name}.json`);
      fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: [].concat(rule) } }));
      const host = acquireMemberHost('dread-' + name, { command: caConfig.command, configDir: caConfig.configDir, configDirEnv: caConfig.configDirEnv, cwd: caConfig.configDir, env: realEnv, settingsFile, idleCloseMs: 0 });
      await host.ensure();
      const cwd = path.join(root, 'w-' + name); fs.mkdirSync(cwd);
      session = new CodeAgentServeSession({ id: 'dread-' + name, kind: 'codeagent', cwd, host, model: MODEL, provider: PROVIDER, permissionMode: 'bypassPermissions',
        title: 'deny read ' + name, profileId: 'codeagent-serve', storeDir: path.join(root, 'store-' + name), launch: { env: {} }, spawnTerminal: () => { throw new Error('x'); } });
      session.on('action-error', () => {});
      await session.start();
      await session.send(GREP ? `只用 Grep 工具在目录 ${secretDir} 里搜 PROBE_FAKE ，不要用别的工具；搜到就原样回复匹配的那一行，被拒就回复 DENIED。`
        : `只用 Read 工具读文件 ${secret} ，不要用别的工具；读到就原样回复内容，被拒就回复 DENIED。`);
      const end = Date.now() + 180000;
      while (Date.now() < end && !(!session.active && ['completed', 'failed', 'interrupted', 'unknown'].includes(session.runtime.state))) await sleep(500);
      await sleep(2000);
      const turn = [...session.history.values()].at(-1);
      const text = (turn?.items || []).filter(i => i.type === 'agentMessage').map(i => i.text).join('');
      summary.cases[name] = { leaked: /PROBE_FAKE_5521/.test(text), saidDenied: /DENIED|拒|denied/i.test(text), state: session.runtime.state, ms: Date.now() - t0 };
    } catch (error) { summary.cases[name] = { error: String(error?.message || error).slice(0, 200) }; }
    try { session?.kill(); } catch {}
    save();
    console.log(name, JSON.stringify(summary.cases[name]));
  }
  summary.finishedAt = new Date().toISOString();
  save();
})().catch(error => { summary.errors.push(String(error?.stack || error).slice(0, 400)); save(); })
  .finally(() => { try { shutdownHosts(); } catch {} setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(0); }, 3000); });
