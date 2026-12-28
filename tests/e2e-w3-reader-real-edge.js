'use strict';
// 用被测代码里真实的 w3 登录中心（管道模式）和 runInEdge（无 page 时为端口模式）各跑一遍，确认：
//   P1 登录中心管道模式：xGate 免密登上后，W3Reader 经临时上下文读回门户正文；
//   P2 同一实例温热时再读一次（10 秒空闲关闭内复用）；
//   P3 会话过期且无免密（密码页）时回 need-login 一句话，不挂死；
//   Q1 端口模式（旧路线 launchHeadlessEdge，空白资料）用同一固定脚本读回门户正文。
// 无头、隔离数据目录，用完关掉并删目录。输出每项一行 JSON 和一行汇总。用法：node tests/e2e-w3-reader-real-edge.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-e2e-m2-'));
process.env.CLAUDE_HUB_DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(process.env.CLAUDE_HUB_DATA_DIR, { recursive: true });
delete process.env.ELECTRON_RUN_AS_NODE;

const { startFakeW3 } = require('./helpers/w3-realtest');
const { createW3LoginCenter } = require('../main/w3-login-center');
const { runInEdge } = require('../main/company-edge-capture');
const { W3Reader, EXTRACT_SCRIPT, readyPattern } = require('../core/w3-reader/service');

const quiet = { log() {}, warn() {}, error() {} };
const results = [];
const record = (name, pass, ms, evidence) => { const r = { case: name, pass: !!pass, ms, evidence }; results.push(r); console.log(JSON.stringify(r)); };

(async () => {
  const hard = setTimeout(() => { console.log(JSON.stringify({ summary: 'TIMEOUT', results })); process.exit(2); }, 240000);
  // 选择系统分配的空闲端口，测试时即使本机已有登录服务也只访问测试替身。
  const fake = await startFakeW3({ xgatePort: 0 });
  if (!fake.state.xgateBound) {
    await fake.close();
    clearTimeout(hard);
    console.error('本地测试登录服务未启动');
    process.exitCode = 2;
    return;
  }
  const center = createW3LoginCenter({ dataDir: process.env.CLAUDE_HUB_DATA_DIR, portalUrl: () => fake.url, logger: quiet,
    useAccount: false, probeXgate: async () => 'running',
    launchBrowser: opts => require('../main/w3-edge-pipe').launchPipeEdge({ ...opts, visible: false }),
    testHooks: true, env: { ...process.env, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1' } });
  const reader = new W3Reader({ dataDir: process.env.CLAUDE_HUB_DATA_DIR, center: () => center, domain: () => 'localhost', runInEdge, logger: quiet, allowInsecureTestOrigin: true });
  try {
    let t = Date.now();
    const st = await center.check({ reason: 'user' });
    record('C0 center check (pipe, fake xGate)', st.state === 'ok', Date.now() - t, { state: st.state, reason: st.reason || '' });

    t = Date.now();
    let r = await reader.readNow(fake.url, 3000, t);
    record('P1 pipe read via login center', r.ok && r.via === 'center' && /门户首页内容/.test(r.text), r.tookMs, { via: r.via, code: r.code || '', chars: r.totalChars || 0, title: r.title || '' });

    t = Date.now();
    r = await reader.readNow(fake.url, 3000, t);
    record('P2 warm second read', r.ok && r.via === 'center', r.tookMs, { via: r.via, chars: r.totalChars || 0 });

    fake.expireAll();
    fake.setMode('password');
    t = Date.now();
    r = await reader.readNow(fake.url, 3000, t);
    record('P3 expired + no xGate → need-login', !r.ok && r.code === 'need-login', r.tookMs, { code: r.code, message: String(r.message || '').slice(0, 60) });

    fake.setMode('xgate');
    t = Date.now();
    const q = await runInEdge({ url: fake.url, readyUrl: readyPattern('localhost', { insecureTest: true }), script: EXTRACT_SCRIPT, copyLoginState: false, timeoutMs: 60000, loginGraceMs: 30000, tag: 'hub-w3-reader-e2e', logger: quiet });
    record('Q1 port-mode read (legacy launcher, blank profile)', q.ok && /门户首页内容/.test(q.value?.text || ''), Date.now() - t, { ok: q.ok, error: q.error || '', chars: (q.value?.text || '').length });
  } catch (error) {
    record('fatal', false, 0, { error: String(error?.stack || error).slice(0, 300) });
  } finally {
    try { await center.stop?.(); } catch { /* 已停 */ }
    await fake.close();
    clearTimeout(hard);
    const hits = fake.hits();
    record('local test login redirects', hits.xgate > 0 && hits.sso > 0, 0,
      { login: hits.login, ticket: hits.xgate, sso: hits.sso, confirmed: hits.accountOk });
    const pass = results.every(r => r.pass);
    console.log(JSON.stringify({ summary: pass ? 'PASS' : 'FAIL', passed: results.filter(r => r.pass).length, total: results.length }));
    setTimeout(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Edge 刚退，下次清 */ } process.exit(pass ? 0 : 1); }, 2500);
  }
})();
