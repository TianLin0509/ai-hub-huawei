'use strict';
// 真 CodeAgent 后台：带守卫的卡片成员答完、空闲时断流，能不能自己改回终端（398 第 4 项）。只在绿区跑，用那台电脑原来登录着的公司账号，只发一句短问，只输出状态与次数。
//   node tests/e2e-20261224-guard-idle-cut-real.js --codeagent-config <用户目录>\.cac --on-test-machine
const login = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session'), H = require('../core/codeagent-serve-host'), S = require('../core/codeagent-serve');
const SAFE = { CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0' };
Object.assign(process.env, SAFE);
const sleep = ms => new Promise(r => setTimeout(r, ms)), root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardcut-')), ids = new Set();
const out = (name, d) => console.log(`INFO ${name} ｜ ${JSON.stringify(d)}`);
function proxyFor(host) {
  const real = host.port, p = { streams: new Set() };
  const srv = http.createServer((req, res) => {
    if (/\/api\/v2\/event(\?|$)/.test(req.url)) { p.streams.add(req.socket); req.socket.on('close', () => p.streams.delete(req.socket)); }
    const up = http.request({ host: '127.0.0.1', port: real, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + real } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up);
  });
  p.cut = () => { const n = p.streams.size; for (const s of p.streams) s.destroy(); return n; };
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => { host.port = srv.address().port; p.close = () => { host.port = real; srv.closeAllConnections?.(); srv.close(); }; ok(p); }));
}
(async () => {
  let host, p, s, bad = 0;
  try {
    for (const k of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(k) && !(k in SAFE)) delete process.env[k];
    const c = require('../core/codeagent-config').resolveCodeAgentConfig(process.env);
    host = H.acquireHost({ command: c.command, configDir: c.configDir, configDirEnv: c.configDirEnv, cwd: c.configDir, env: process.env });
    await host.ensure(); p = await proxyFor(host);
    const cwd = path.join(root, 'w'); fs.mkdirSync(cwd);
    s = new CodeAgentServeSession({ id: 'guard', kind: 'codeagent', cwd, host, acquireSharedHost: () => host, model: 'deepseek-v4.1-flash-1017', provider: 'w3', permissionMode: 'default',
      permissionGate: async () => ({ decision: 'allow' }), profileId: 'codeagent-serve', storeDir: path.join(root, 'store'), launch: { env: {} }, spawnTerminal: () => { throw Error('不开终端'); } });
    s.on('action-error', () => {}); s.on('error', () => {});
    let from = 0; const seen = [];
    for (const name of ['guard-switch-start', 'guard-switch-blocked', 'guard-switch-settled', 'serve-fallback']) s.on(name, d => seen.push([Date.now() - from, name, d?.guardReason || d?.fellBack || '']));
    await s.start(); await s.send('只回复三个字：收到一');
    for (const e = Date.now() + 120000; Date.now() < e && (s.active || s.runtime.state === 'running');) await sleep(200);
    ids.add(s.threadId); out('答完', { state: s.runtime.state }); await sleep(3000);
    const cl = s.client, sid = encodeURIComponent(cl.sessionId), q = cl.query;
    // 能不能直接问后台：这个会话现在忙不忙
    for (const u of ['/api/v2/session/status' + q, `/api/v2/session/${sid}/status` + q, `/api/v2/session/${sid}` + q, '/api/v1/session/status' + q]) {
      const r = await S.request(cl.host.port, cl.host.token, u, { timeoutMs: 3000 }).catch(e => ({ status: 0, error: e.message }));
      let body = r.json ?? r.body ?? r.data; try { if (typeof body === 'string') body = JSON.parse(body); } catch { /* 不是 JSON */ }
      const data = body?.data ?? body, own = data && typeof data === 'object' ? data[cl.sessionId] : undefined;
      out('查状态 ' + u.split('?')[0].replace(sid, '<id>'), { http: r.status, keys: data && typeof data === 'object' ? Object.keys(data).filter(k => k !== cl.sessionId).slice(0, 20) : typeof data, 本会话: own ?? null, status: data?.status ?? null });
    }
    // 事件流没断时，停止一个空闲会话会不会报新状态
    const seq = cl.statusSeq || 0, ab = await cl.call('POST', `/api/v2/session/${sid}/abort${q}`, {}, 5000).catch(e => ({ status: e.message })); await sleep(3000);
    out('空闲时停止（流没断）', { http: ab.status, 新状态数: (cl.statusSeq || 0) - seq });
    from = Date.now(); const cut = p.cut(); await sleep(16000);
    out('空闲断流后', { 掐断: cut, 经过: seen, 停在待切换: !!s.guardPendingSwitch, 已改回终端: s.fellBack === true });
  } catch (e) { bad = 1; console.log('FAIL 脚本出错 ' + String(e.stack || e).slice(0, 600)); }
  finally {
    if (s?.threadId) ids.add(s.threadId); try { s?.kill(); } catch { /* 已关 */ }
    await sleep(1500); try { p?.close(); } catch { /* 已关 */ } try { H.shutdownHosts(); } catch { /* 已停 */ } await sleep(4000);
    out('原登录目录核对', login.finish({ sessionIds: [...ids] }));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  console.log(bad ? 'ALL FAIL' : 'ALL PASS'); process.exit(bad);
})();
