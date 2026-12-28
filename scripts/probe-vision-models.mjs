#!/usr/bin/env node
import { createRequire as __nrc } from 'node:module';
__nrc(import.meta.url)('../tests/helpers/no-real-credentials.js').refuseRealCredentialRun(null, '会把 ~/.ai-hub-community 里号池账号（codeagent-pool/accounts）的凭据与反代目录复制到临时目录，已停用；改成指向原目录或替身前不要跑。');
// 读图能力探针（维护者在公司网络的机器上手动跑）：哪些公司侧模型真能看图。
// 做法：把本机 Hub 数据目录里反代需要的子目录复制到临时目录，用本仓库的反代（core/company-proxy/server.mjs）在临时端口起一份，
// 以探针会话标识（feature-vision-probe）给每个候选模型发同一张测试图（tests/fixtures/vision-probe.png，画着 7342 和一个红色圆），
// 看回答里有没有「7342」和「红」。另读部门 API 网关公开目录（不需要 key），列出声明了看图能力的模型。
// 只打印模型名、状态码、耗时、回答前 80 字（测试图的内容，不含个人信息）；不写日志文件；临时目录用完即删。
// 用法：node scripts/probe-vision-models.mjs [--hub-data <dir>] [--models a,b] [--gateway-url http://...] [--port 18799]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback = '') => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const hubData = arg('--hub-data', path.join(os.homedir(), '.ai-hub-community'));
const port = Number(arg('--port', '18799'));
const gatewayUrl = arg('--gateway-url', '') || require(path.join(root, 'core', 'api-gateway.js')).DEFAULT_BASE_URL;
const extra = arg('--models', '').split(',').map(s => s.trim()).filter(Boolean);
const KNOWN_VL = ['Qwen3.6-27B-CodeAgent-VL'];
const QUESTION = '图片里写的四位数字是多少？圆形是什么颜色？只用一行回答：数字,颜色';
const image = 'data:image/png;base64,' + fs.readFileSync(path.join(root, 'tests', 'fixtures', 'vision-probe.png')).toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gatewayCatalog() {
  try {
    const res = await fetch(gatewayUrl.replace(/\/+$/, '').replace(/\/v1$/, '') + '/api/pricing', { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { ok: false, status: res.status };
    const j = await res.json();
    const list = Array.isArray(j?.data) ? j.data : [];
    const VISION = /vision|视觉|图像|图片|看图|多模态|multimodal|image|(^|[^a-z])vl([^a-z]|$)/i;
    const rows = list.map(m => ({ id: String(m.model_name || m.id || ''), groups: m.enable_groups || [], tags: String(m.tags || ''), endpoints: m.supported_endpoint_types || [],
      vision: VISION.test(String(m.model_name || '')) || VISION.test(String(m.tags || '')) || VISION.test(String(m.description || '')) }));
    return { ok: true, total: rows.length, vision: rows.filter(r => r.vision).map(r => ({ id: r.id, groups: r.groups, tags: r.tags.slice(0, 60), endpoints: r.endpoints })) };
  } catch (e) { return { ok: false, error: String(e?.message || e).slice(0, 120) }; }
}

async function ask(key, model) {
  const started = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(120000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}.feature-vision-probe` },
      body: JSON.stringify({ model, stream: true, max_tokens: 400, temperature: 0,
        messages: [{ role: 'user', content: [{ type: 'text', text: QUESTION }, { type: 'image_url', image_url: { url: image } }] }] }),
    });
    const text = await res.text();
    if (!res.ok) return { model, status: res.status, ms: Date.now() - started, error: text.replace(/\s+/g, ' ').slice(0, 160) };
    let answer = '', actual = res.headers.get('x-company-proxy-model') || '';
    for (const line of text.split('\n')) {
      const d = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!d || d === '[DONE]') continue;
      try { const j = JSON.parse(d); if (j.error) return { model, status: 'stream-error', error: String(j.error.message || '').slice(0, 160) }; answer += j.choices?.[0]?.delta?.content || ''; if (!actual && j.model) actual = j.model; } catch { /* skip */ }
    }
    answer = answer.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    return { model, actual, status: res.status, ms: Date.now() - started, sawDigits: answer.includes('7342'), sawRed: /红|red/i.test(answer), answer: answer.slice(0, 80) };
  } catch (e) { return { model, status: 'fail', ms: Date.now() - started, error: String(e?.message || e).slice(0, 120) }; }
}

// 在临时数据目录、临时端口起一份本仓库的反代（复制本机 Hub 的反代与号池子目录，不碰正在运行的 Hub）。
// 返回 { key, dataDir, port, status, tail(), stop() }；stop 会结束进程并删掉临时目录。
export async function startProbeProxy({ port: listenPort = port, hubDataDir = hubData } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-probe-'));
  // 只拷起反代必需的最小文件（各目录顶层的 json/凭证、每个号目录顶层文件、签名运行时缓存），
  // 不拷号目录里的会话原文、缓存等子目录；跳过的只限时统计大小，便于说明复制耗时。
  const copy = { copied: { files: 0, mb: 0 }, skipped: {} };
  const t0 = Date.now(); let bytes = 0;
  const copyFile = (from, to) => { try { const st = fs.statSync(from); if (!st.isFile() || /\.log$/i.test(from)) return; fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); copy.copied.files++; bytes += st.size; } catch { /* ignore */ } };
  const topFiles = (from, to) => { let names = []; try { names = fs.readdirSync(from, { withFileTypes: true }); } catch { return []; } for (const d of names) if (d.isFile()) copyFile(path.join(from, d.name), path.join(to, d.name)); return names.filter(d => d.isDirectory()).map(d => d.name); };
  const copyTree = (from, to) => { try { fs.cpSync(from, to, { recursive: true, filter: f => !/\.log$/i.test(f) }); } catch { /* ignore */ } };
  const skipDeadline = Date.now() + 20000;
  const measure = dir => { let files = 0, b = 0, partial = false; const stack = [dir]; while (stack.length) { if (Date.now() > skipDeadline) { partial = true; break; } const d = stack.pop(); let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; } for (const e of ents) { const f = path.join(d, e.name); if (e.isDirectory()) stack.push(f); else { files++; try { b += fs.statSync(f).size; } catch { /* ignore */ } } } } return { files, mb: Math.round(b / 1048576), ...(partial ? { partial } : {}) }; };
  const skip = rel => { copy.skipped[rel] = measure(path.join(hubDataDir, rel)); };
  const proxySrc = path.join(hubDataDir, 'company-model-proxy');
  for (const sub of topFiles(proxySrc, path.join(tmp, 'company-model-proxy'))) {
    if (sub === 'native-runtime' || sub === 'signer-cache') copyTree(path.join(proxySrc, sub), path.join(tmp, 'company-model-proxy', sub));
    else skip(path.join('company-model-proxy', sub));
  }
  const poolSrc = path.join(hubDataDir, 'codeagent-pool');
  for (const sub of topFiles(poolSrc, path.join(tmp, 'codeagent-pool'))) {
    if (sub !== 'accounts') { skip(path.join('codeagent-pool', sub)); continue; }
    let ids = []; try { ids = fs.readdirSync(path.join(poolSrc, 'accounts'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { /* none */ }
    for (const id of ids) for (const inner of topFiles(path.join(poolSrc, 'accounts', id), path.join(tmp, 'codeagent-pool', 'accounts', id))) skip(path.join('codeagent-pool', 'accounts', id, inner));
  }
  copy.copied.mb = Math.round(bytes / 1048576 * 10) / 10; copy.copied.ms = Date.now() - t0;
  const big = Object.entries(copy.skipped).filter(([, v]) => v.mb >= 1 || v.files >= 200);
  const agg = {};
  for (const [k, v] of big) { const key = k.split(path.sep).join('/').replace(/accounts\/[a-z0-9]+/, 'accounts/<号>'); const a = agg[key] || (agg[key] = { dirs: 0, files: 0, mb: 0 }); a.dirs++; a.files += v.files; a.mb += v.mb; if (v.partial) a.partial = true; }
  copy.skipped = Object.fromEntries(Object.entries(agg).sort((x, y) => y[1].mb - x[1].mb).slice(0, 12));
  copy.skippedDirs = Object.keys(Object.fromEntries(big)).length;
  try { fs.rmSync(path.join(tmp, 'company-model-proxy', 'proxy-state.json'), { force: true }); } catch { /* ignore */ }
  const key = crypto.randomBytes(24).toString('hex');
  const env = { ...process.env, AI_HUB_COMPANY_PROXY_KEY: key };
  const cfg = require(path.join(root, 'core', 'codeagent-config.js'));
  try { const dir = cfg.resolveCodeAgentConfig(process.env).configDir; if (dir) env.CODEAGENT3_CONFIG_DIR = dir; } catch { /* ignore */ }
  try { const dir = cfg.codeagentInstallDir(process.env); if (dir) env.AI_HUB_CODEAGENT_INSTALL_DIR = dir; } catch { /* ignore */ }
  const svc = require(path.join(root, 'main', 'company-proxy-service.js'));
  svc.stripProxyEnv(env);
  require(path.join(root, 'core', 'company-model-proxy.js')).applyNoProxy(env);
  for (const k of Object.keys(env)) if (k.startsWith('AI_HUB_API_GATEWAY')) delete env[k];
  const child = spawn(process.execPath, [...svc.systemCaArgs(), path.join(root, 'core', 'company-proxy', 'server.mjs'), '--data-dir', tmp, '--port', String(listenPort)],
    { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', b => { log += b; }); child.stderr.on('data', b => { log += b; });
  let status = null;
  for (let i = 0; i < 90; i++) {
    await sleep(2000);
    try { status = await (await fetch(`http://127.0.0.1:${listenPort}/admin/status`, { headers: { authorization: `Bearer ${key}` } })).json(); } catch { status = null; }
    if (status?.ready || (status && status.code && status.code !== 'INITIALIZING')) break;
  }
  return { key, dataDir: tmp, port: listenPort, status, copy,
    tail: () => log.split('\n').slice(-8).join(' | ').slice(0, 600),
    stop: async () => { try { child.kill(); } catch { /* ignore */ } await sleep(500); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

async function main() {
  const out = { at: new Date().toISOString(), hubData: fs.existsSync(hubData), company: null, gateway: null };
  const proxy = await startProbeProxy();
  out.copy = proxy.copy;
  try {
    const status = proxy.status;
    if (!status?.ready) out.company = { ready: false, code: status?.code || 'NO_STATUS', message: status?.message || '', log: proxy.tail() };
    else {
      let cache = null; try { cache = JSON.parse(fs.readFileSync(path.join(proxy.dataDir, 'company-model-proxy', 'model-catalog.json'), 'utf8')); } catch { /* none */ }
      const catalog = [];
      for (const [acct, v] of Object.entries(cache?.accounts || {})) for (const m of v.models || []) catalog.push({ account: acct === 'personal' ? 'personal' : 'pool', id: m.id, textOnly: m.textOnly });
      const candidates = [...new Set([...status.models, ...catalog.filter(m => m.textOnly === false).map(m => m.id), ...KNOWN_VL, ...extra])];
      const results = [];
      for (const model of candidates) results.push(await ask(proxy.key, model));
      out.company = { ready: true, catalog, results };
    }
    out.gateway = await gatewayCatalog();
  } finally { await proxy.stop(); }
  process.stdout.write(JSON.stringify(out) + '\n');
}
if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  main().catch(e => { process.stdout.write(JSON.stringify({ fatal: String(e?.stack || e).slice(0, 400) }) + '\n'); process.exitCode = 1; });
}
