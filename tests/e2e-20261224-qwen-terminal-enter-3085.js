'use strict';
// #3085 真机：千问（Qwen Code）终端方式下，从输入框发的消息要真的提交（进千问自己的会话记录、输入框清空），不能停在输入框里等手按 Enter。
// 隔离 Hub（源码树、后台无头窗口、隔离数据目录与用户目录），终端里跑的是真的 Qwen Code（公司内源一键安装的组件包；本机已装的就直接用）。
// 不借号：模型线路是「自有接口」指向本机不通的地址、钥匙是假值——千问收到消息后去调模型会报连不上，这正好证明消息已提交；不调任何真实模型。
// 不碰真实 WeLink（替身）、不开助理定时、不走更新源、不读写真实用户目录。
// 用法：node tests/e2e-20261224-qwen-terminal-enter-3085.js [--keep] [--label new|old]
// 输出：output/playwright/qwen-enter-3085/20261224-qwen-enter-<label>.json；退出码 0=全过，1=有失败，2=环境不满足（没装上千问等）。
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const LABEL = String(arg('label', 'run')).replace(/[^\w-]/g, '');
const ROOT = path.resolve(__dirname, '..');
const TEMP_ROOT = path.join(os.tmpdir(), `hub-qwen-3085-${Date.now()}-${process.pid}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const CWD = path.join(WORK_DIR, '20261224-qwen-enter');
const OUT_DIR = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'output', 'playwright', 'qwen-enter-3085');

// 已装好的千问：Hub 找组件的几处目录里有 installed.json 且装了 qwen 的（只读使用，不改它）；没有就在测试目录里一键安装。
function installedToolsDir() {
  let roots = [];
  try { roots = require('../core/cli-tools/registry').toolsRoots({ ...process.env, AI_HUB_CLI_TOOLS_DIR: '' }); } catch { roots = []; }
  const read = dir => { try { return fs.readFileSync(path.join(dir, 'installed.json'), 'utf8'); } catch { return ''; } };
  return roots.find(dir => /"qwen"/.test(read(dir))) || null;
}
const PRESET_TOOLS = installedToolsDir();
const TOOLS_DIR = PRESET_TOOLS || path.join(TEMP_ROOT, 'tools');

// 负责人 #4821：单行、多行、长文各发一次。
const PROMPTS = [
  { name: '单行（会话刚就绪的第一条）', text: '单行消息：只回复 OK-3085-A' },
  { name: '多行', text: '多行消息第一行\n第二行：请看下面两点\n- 甲\n- 乙\n最后一行 OK-3085-B' },
  { name: '长文', text: '长文开始：' + Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 句，把 core/foo.js 第 ${i * 7} 行的空值判断补上，然后跑一遍单测并汇报结果。`).join('') + '长文结束 OK-3085-C' },
];

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.unref(); server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}
async function waitFor(label, fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs; let last = null;
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(500); }
  throw new Error(`等「${label}」超时${last ? '：' + last.message : ''}`);
}
const strip = s => String(s || '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
// 千问自己的会话记录里有没有这条用户消息（按首尾各一小段认，避开换行/空白差异）。
function chatFiles(dir) {
  const out = [];
  const walk = d => { let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/[\\/]chats[\\/][^\\/]+\.jsonl$/.test(p)) out.push(p); } };
  walk(path.join(DATA_DIR, 'qwen'));
  return out;
}
function userMessages() {
  const msgs = [];
  for (const file of chatFiles()) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let rec = null; try { rec = JSON.parse(line); } catch { continue; }
      if (rec && rec.type === 'user') {
        const parts = rec.message?.parts || rec.message?.content || [];
        const text = Array.isArray(parts) ? parts.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : String(parts || '');
        msgs.push(text);
      }
    }
  }
  return msgs;
}
const delivered = (msgs, text) => { const head = text.slice(0, 12), tail = text.slice(-12); return msgs.some(m => m.includes(head) && m.includes(tail)); };

async function main() {
  fs.mkdirSync(CWD, { recursive: true }); fs.mkdirSync(DATA_DIR, { recursive: true }); fs.mkdirSync(TOOLS_DIR, { recursive: true }); fs.mkdirSync(OUT_DIR, { recursive: true });
  // 自有接口线路指向不通的本机端口，钥匙是假值；千问用终端方式（结构化开关关掉）。
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    // 自有接口线路记在 acp.companyApi（core/company-api-config.js connection('deepseek-acp')），Kimi / 千问 / opencode 共用。
    acp: { companyApi: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-fake-3085-not-a-key', model: 'qwen3-coder' } },
    runtime: { structuredPrimaryByKind: { qwen: false, defaultsRev: 2 } },
  }, null, 2));
  const stub = path.join(TEMP_ROOT, 'welink-cli-stub.js');
  fs.writeFileSync(stub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  const R = { label: LABEL, at: new Date().toISOString(), toolsPreset: !!PRESET_TOOLS, checks: [], sends: [] };
  const ok = (pass, name, detail) => { R.checks.push({ pass: !!pass, name, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + JSON.stringify(detail).slice(0, 400) : ''}`); };
  let hub = null, c = null, envProblem = '';
  try {
    hub = await launchIsolatedHub({ dataDir: DATA_DIR, port: await reservePort(), label: 'qwen-3085', windowMode: 'background',
      extraEnv: { HUB_SESSION_SEARCH_PREWARM: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_HOME_DIR: path.join(TEMP_ROOT, 'home'),
        AI_HUB_WORKSPACE_ROOT: WORK_DIR, AI_HUB_CLI_TOOLS_DIR: TOOLS_DIR, DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: stub, AI_HUB_QWEN_API_KEY: '',
        ...(PRESET_TOOLS ? { AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]) } : {}) } });
    const isMain = t => t.type === 'page' && /index\.html/i.test(t.url || '');
    const until = Date.now() + 120000;
    while (!c && Date.now() < until) { try { c = await connectFirstPage(hub, isMain, { waitMainMs: 5000 }); } catch { await _waitMs(1000); } }
    if (!c) throw new Error('Hub 主窗口 120 秒内没出来');
    await waitFor('界面加载', () => c.eval(`typeof sessions !== 'undefined'`), 120000);
    // 没装千问：走报错卡片同一个「一键补装」（公司内源组件包）。
    let status = await c.eval(`require('electron').ipcRenderer.invoke('qwen:status').then(s => s && (s.diagnosis ? s.diagnosis.state : s.state) || null)`).catch(() => null);
    R.qwenStatusBefore = status;
    if (!PRESET_TOOLS) {
      await c.eval(`(() => { const b = document.createElement('button'); b.id = 'q3085-install'; document.body.appendChild(b);
        const card = require('../renderer/hub-error-card.js');
        window.__q3085 = card.runKnownAction('known:cli-install:qwen', b, { doc: document, win: window, ipcRenderer: require('electron').ipcRenderer, closeOverlays: () => {} }); return true; })()`).catch(e => { R.installKick = String(e.message || e); });
      await waitFor('千问装好', async () => /^ready$/.test(String(await c.eval(`require('electron').ipcRenderer.invoke('qwen:status').then(s => s && (s.diagnosis ? s.diagnosis.state : s.state) || '')`).catch(() => ''))), 600000).catch(e => { envProblem = '千问没装上：' + e.message; });
      status = await c.eval(`require('electron').ipcRenderer.invoke('qwen:status').then(s => s && (s.diagnosis ? s.diagnosis.state : s.state) || null)`).catch(() => null);
      R.qwenStatusAfter = status;
    }
    if (envProblem) throw Object.assign(new Error(envProblem), { env: true });
    const created = await c.eval(`require('electron').ipcRenderer.invoke('create-session', ${JSON.stringify({ kind: 'qwen', opts: { cwd: CWD, model: 'hub-own/qwen3-coder' } })})`, { timeoutMs: 120000 });
    const sid = created && created.id;
    R.session = { sid, kind: created && created.kind, runtimeBackend: created && created.runtimeBackend || null, channel: created && created.channel || null, error: created && created.error || null };
    if (!sid) throw Object.assign(new Error('建千问会话失败：' + JSON.stringify(created).slice(0, 300)), { env: true });
    await c.eval(`selectSession(${JSON.stringify(sid)})`).catch(() => {});
    const screen = async () => strip(await c.eval(`require('electron').ipcRenderer.invoke('debug:get-session-buffer', ${JSON.stringify(sid)})`).catch(() => ''));
    // 千问终端就绪：画出输入框底栏（与产品就绪检测同一套标记）。
    await waitFor('千问终端就绪', async () => /输入您的消息|Type your message|➜\s+[^\n·]+·\s*\S/.test((await screen()).slice(-4000)), 120000)
      .catch(async e => { R.screenTail = (await screen()).slice(-1200); throw Object.assign(new Error(e.message), { env: true }); });
    const native = await c.eval(`(() => { const s = sessions.get(${JSON.stringify(sid)}); return s ? { runtimeBackend: s.runtimeBackend || null, channel: s.channel || null, channelPrimary: s.channelPrimary || null } : null; })()`).catch(() => null);
    R.session.after = native;
    for (let i = 0; i < PROMPTS.length; i += 1) {
      const p = PROMPTS[i];
      const t0 = Date.now();
      const sent = await c.eval(`require('electron').ipcRenderer.invoke('session:send-prompt', ${JSON.stringify({ sessionId: sid, text: p.text, clientSubmissionId: 'q3085-' + i + '-' + Date.now(), fromComposer: true })})`, { timeoutMs: 120000 }).catch(e => ({ ok: false, error: String(e.message || e) }));
      let got = false;
      const until2 = Date.now() + 30000;
      while (!got && Date.now() < until2) { got = delivered(userMessages(), p.text); if (!got) await _waitMs(1000); }
      const tail = (await screen()).slice(-1500);
      const rec = { name: p.name, chars: p.text.length, lines: p.text.split('\n').length, mode: sent && sent.mode || null, sendStatus: sent && sent.sendStatus || null,
        ok: sent && sent.ok, error: sent && (sent.error || sent.message) || null, inChatLog: got, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
      R.sends.push(rec);
      ok(got, `${p.name}：消息进了千问自己的会话记录（已提交）`, rec);
      ok(rec.mode !== 'plain-shell', `${p.name}：没有走宿主 shell 直写`, { mode: rec.mode });
      if (!got) R['screenAfter' + i] = tail;
      // 等千问报完「连不上模型」、回到输入框再发下一条。
      await _waitMs(8000);
    }
    const buf = path.join(OUT_DIR, `20261224-qwen-enter-${LABEL}-screen.txt`);
    fs.writeFileSync(buf, (await screen()).slice(-6000));
    R.screenFile = buf;
  } catch (error) {
    R.error = String(error && error.message || error).slice(0, 500);
    if (error && error.env) R.envProblem = R.error;
    else ok(false, '跑通', R.error);
  } finally {
    if (hub) { try { await gracefulQuit(hub); } catch { R.quitProblem = true; } }
    const file = path.join(OUT_DIR, `20261224-qwen-enter-${LABEL}.json`);
    fs.writeFileSync(file, JSON.stringify(R, null, 2));
    console.log('report', file);
    if (!process.argv.includes('--keep') && !R.quitProblem) { try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {} }
  }
  const failed = R.checks.filter(x => !x.pass).length;
  console.log(`[summary] checks=${R.checks.length} failed=${failed}${R.envProblem ? ' env=' + R.envProblem : ''}`);
  process.exit(R.envProblem ? 2 : failed ? 1 : 0);
}
if (require.main === module) main();
