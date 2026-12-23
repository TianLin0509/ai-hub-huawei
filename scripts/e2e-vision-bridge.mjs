#!/usr/bin/env node
import { createRequire as __nrc } from 'node:module';
__nrc(import.meta.url)('../tests/helpers/no-real-credentials.js').refuseRealCredentialRun(null, '复用 probe-vision-models.mjs 的复制号池凭据做法，且调用真实 Claude Code，已停用。');
// 读图转述端到端实测（维护者在公司网络的机器上手动跑；真实公司账号、真实模型、真实 Claude Code 命令行）。
// 1. 用本仓库的反代（临时数据目录、临时端口）连公司上游；
// 2. 对照组：把「问题 + 图片路径」原样交给 Claude Code（公司文本模型），看它能不能说出图里的数字；
// 打印两组回答前 120 字、是否答出 7342 和红色、耗时与所用看图模型。不写日志文件，临时目录用完即删。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startProbeProxy } from './probe-vision-models.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback = '') => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const port = Number(arg('--port', '18798'));
const hubData = () => arg('--hub-data', '') || path.join(os.homedir(), '.ai-hub-community');
const QUESTION = '图片里写的四位数字是多少？圆形是什么颜色？只用一行回答：数字,颜色。看不到图就直接说看不到。';

function findClaude() {
  const given = arg('--claude', '');
  if (given) return given;
  const r = spawnSync('where.exe', ['claude'], { encoding: 'utf8', windowsHide: true });
  const hits = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const found = hits.find(h => /\.(exe|cmd)$/i.test(h)) || hits[0];
  if (found) return found;
  // 官方安装器放在 ~/.local/bin，npm 全局装在 APPDATA 下的 npm 目录（与 core/account-adapters.js 同顺序）。
  for (const f of [path.join(os.homedir(), '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')]) if (fs.existsSync(f)) return f;
  // Hub 自己装的组件（数据目录 tools/installed.json 里的 claude 项）。
  try {
    const tools = path.join(hubData(), 'tools');
    const entry = JSON.parse(fs.readFileSync(path.join(tools, 'installed.json'), 'utf8')).tools?.claude;
    const f = entry?.dir && entry?.bin ? path.join(tools, entry.dir, entry.bin) : '';
    if (f && fs.existsSync(f)) return f;
  } catch { /* 没装 */ }
  return '';
}
function runClaude(claude, prompt, { key, model, cwd }) {
  return new Promise(resolve => {
    const started = Date.now();
    const env = { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: `${key}.e2e-claude`, ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model,
      // Claude Code 的配置与会话记录放临时目录，不碰这台机器上本人的 ~/.claude。
      CLAUDE_CONFIG_DIR: path.join(cwd, '.claude-config'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    const cmd = /\.cmd$/i.test(claude);
    const args = ['-p', '--output-format', 'text', '--max-turns', '4', '--allowedTools', 'Read'];
    const child = cmd ? spawn('cmd.exe', ['/d', '/s', '/c', `"${claude}" ${args.join(' ')}`], { env, cwd, windowsHide: true, windowsVerbatimArguments: true })
      : spawn(claude, args, { env, cwd, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', b => { out += b; }); child.stderr.on('data', b => { err += b; });
    child.stdin.end(prompt);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 300000);
    child.on('close', code => { clearTimeout(timer); const answer = out.trim();
      resolve({ code, ms: Date.now() - started, sawDigits: answer.includes('7342'), sawRed: /红|red/i.test(answer), answer: answer.replace(/\s+/g, ' ').slice(0, 120), err: err.trim().replace(/\s+/g, ' ').slice(0, 160) }); });
  });
}

async function main() {
  const out = { at: new Date().toISOString() };
  const proxy = await startProbeProxy({ port, hubDataDir: hubData() });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-e2e-'));
  out.copy = proxy.copy;
  try {
    if (!proxy.status?.ready) { out.proxy = { ready: false, code: proxy.status?.code, message: proxy.status?.message, log: proxy.tail() }; return; }
    const model = arg('--model', '') || proxy.status.models.find(m => /glm/i.test(m)) || proxy.status.models[0];
    const claude = findClaude();
    out.claude = claude ? path.basename(claude) : 'NOT FOUND';
    out.model = model;
    const image = path.join(work, '20261210120000-abcdef.png');
    fs.copyFileSync(path.join(root, 'tests', 'fixtures', 'vision-probe.png'), image);
    const text = `${QUESTION} ${image}`;
    const client = require(path.join(root, 'core', 'feature-runtime', 'client.js'));
    client.configure({ ensureProxy: async () => {}, route: () => ({ baseURL: `http://127.0.0.1:${port}/v1`, key: `${proxy.key}.feature-vision`, model: '' }) });
    const bridge = require(path.join(root, 'core', 'vision-bridge.js'));
    bridge.configure({ dataDir: () => proxy.dataDir });
    const session = { id: 'e2e', kind: 'claude', companyRoute: 'proxy', currentModel: model };
    const t0 = Date.now();
    const prepared = await bridge.prepare({ text }, session, { notify: p => { out.progress = p; } });
    out.bridge = prepared?.failure ? { ok: false, ms: Date.now() - t0, failure: prepared.failure } : { ok: !!prepared, ms: Date.now() - t0, model: prepared?.model, note: prepared?.note,
      described7342: /7342/.test(prepared?.text || ''), addedChars: (prepared?.text || '').length - text.length };
    if (!claude) return;
    out.control = await runClaude(claude, text, { key: proxy.key, model, cwd: work });
    if (prepared && !prepared.failure) out.bridged = await runClaude(claude, prepared.text, { key: proxy.key, model, cwd: work });
  } finally {
    await proxy.stop();
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
    process.stdout.write(JSON.stringify(out) + '\n');
  }
}
main().catch(e => { process.stdout.write(JSON.stringify({ fatal: String(e?.stack || e).slice(0, 400) }) + '\n'); process.exitCode = 1; });
