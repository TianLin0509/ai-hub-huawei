'use strict';
// 中性 .mcp.json 回归（2026-12-11）：Claude、Codex 会话的工作目录里有 Hub 写的中性 .mcp.json（另一个会话留下的）时，
// 按 Hub 的挂法给它们本会话的 hub_sessions（Claude：--mcp-config，非 full 档加 --strict-mcp-config；Codex：-c mcp_servers.*），
//   node tests/e2e-neutral-mcp-claude-codex-regress.js --out <目录>
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { AssistantBridge } = require('../core/hub-assistant/bridge');
const neutral = require('../core/project-mcp-neutral');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), 'neutral-mcp-regress')));
fs.mkdirSync(outDir, { recursive: true });
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'neutral-regress-'));
const cwd = path.join(data, 'company-assistant', 'workspace');
fs.mkdirSync(cwd, { recursive: true });
const calls = [];
const bridge = new AssistantBridge(async r => { calls.push({ caller: r.callerSessionId, name: r.name }); return r.name === 'list_sessions' ? { sessions: [{ id: 'x', title: 'TITLE-' + String(r.callerSessionId || 'none').slice(-6), status: 'idle' }] } : { ok: true }; },
  { identityHeader: 'x-hub-company-assistant-session' });
const endpoint = path.join(data, 'tools-endpoint.json');
const entry = sid => ({ command: process.execPath, args: [path.join(__dirname, '..', 'core', 'company-assistant', 'mcp.js')],
  env: { ELECTRON_RUN_AS_NODE: '1', HUB_COMPANY_TOOLS_ENDPOINT: endpoint, HUB_COMPANY_ASSISTANT_SESSION_ID: sid, HUB_COMPANY_TOOLSET: 'desk' } });
const ASK = '请调用 hub_sessions 里的 list_sessions 工具，只回复返回的第一个会话的 title 原文。';
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^CLAUDE_HUB_|^HUB_|^CLAUDECODE$|^CLAUDE_CODE_/.test(k)) delete env[k];

function run(cmd, args, ms = 240000) {
  return new Promise(resolve => {
    let out = '';
    const c = spawn(cmd, args, { cwd, env, windowsHide: true, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const t = setTimeout(() => { out += '[TIMEOUT]'; c.kill(); }, ms);
    c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
    c.on('exit', code => { clearTimeout(t); resolve({ code, out: out.slice(-1500) }); });
  });
}
const q = s => `"${String(s).replace(/"/g, '\\"')}"`;

(async () => {
  await bridge.start();
  fs.writeFileSync(endpoint, JSON.stringify({ url: bridge.url, token: bridge.secret }));
  // 另一个 CodeAgent 会话写下的中性 .mcp.json
  const other = path.join(data, 'other.json');
  fs.writeFileSync(other, JSON.stringify({ mcpServers: { hub_sessions: entry('other-session-999') } }));
  neutral.syncProjectMcp(cwd, other, data);
  const result = {};
  for (const strict of [true, false]) {
    const sid = 'claude-' + (strict ? 'strict' : 'full');
    const cfg = path.join(data, sid + '.json');
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { hub_sessions: entry(sid) } }));
    const before = calls.length;
    const r = await run('claude', ['-p', q(ASK), '--model', 'haiku', '--mcp-config', q(cfg), ...(strict ? ['--strict-mcp-config'] : []),
      '--allowedTools', 'mcp__hub_sessions__list_sessions', '--permission-mode', 'bypassPermissions']);
    const got = calls.slice(before).filter(c => c.name !== '__hello');
    result[sid] = { exit: r.code, calls: got.length, callerIsSelf: got.length > 0 && got.every(c => c.caller === sid), answerOk: r.out.includes('TITLE-' + sid.slice(-6)), tail: got.length ? undefined : r.out.slice(-400) };
  }
  {
    const sid = 'codex-sess', e = entry(sid), before = calls.length;
    const toml = v => JSON.stringify(v);
    const envToml = '{' + Object.entries(e.env).map(([k, v]) => `${k}=${toml(v)}`).join(',') + '}';
    const r = await run('codex', ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
      '-c', q(`mcp_servers.hub_sessions.command=${toml(e.command)}`), '-c', q(`mcp_servers.hub_sessions.args=${toml(e.args)}`), '-c', q(`mcp_servers.hub_sessions.env=${envToml}`), q(ASK)]);
    const got = calls.slice(before).filter(c => c.name !== '__hello');
    result[sid] = { exit: r.code, calls: got.length, callerIsSelf: got.length > 0 && got.every(c => c.caller === sid), answerOk: r.out.includes('TITLE-' + sid.slice(-6)), tail: got.length ? undefined : r.out.slice(-400) };
  }
  result.oldIdentityCalls = calls.filter(c => c.caller === 'other-session-999').length;
  fs.writeFileSync(path.join(outDir, 'regress-result.json'), JSON.stringify(result, null, 2));
  console.log('REGRESS_RESULT ' + JSON.stringify(result));
})().catch(e => console.log('error', e.stack)).finally(() => { bridge.close(); try { fs.rmSync(data, { recursive: true, force: true }); } catch {} setTimeout(() => process.exit(0), 500); });
