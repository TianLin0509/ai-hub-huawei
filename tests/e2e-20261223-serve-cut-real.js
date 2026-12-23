'use strict';
// 真 CodeAgent 后台上的真实断流（2026-12-23，397 断线重连）：卡片会话与真后台之间放一个本机转发口，由它掐断事件流、拒绝重连、吞掉回执。
// 只在绿区跑，用那台电脑原来登录着的公司账号（不复制凭据、不开 Hub、不碰 WeLink）。只输出次数与状态，不输出正文。
//   node tests/e2e-20261223-serve-cut-real.js --codeagent-config <用户目录>\.cac --on-test-machine [--rounds 2]
const standin = process.env.SERVE_CUT_STANDIN ? require(process.env.SERVE_CUT_STANDIN) : null; // 本机自测脚本用的假后台
const login = standin ? null : require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session'), H = require('../core/codeagent-serve-host');
// 保留真实用户目录：不开 Hub 也照规定带 WeLink 替身、关助理定时器，跑完核自己目录里没有登录副本。
const SAFE = { CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0' };
Object.assign(process.env, SAFE);
const sleep = ms => new Promise(r => setTimeout(r, ms)), at = process.argv.indexOf('--rounds'), ROUNDS = at > 0 ? Number(process.argv[at + 1]) : 2;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'servecut-')), ids = new Set(); let bad = 0;
const check = (name, ok, d) => { if (!ok) bad += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ｜ ${JSON.stringify(d)}`); };
// 转发口：event 流可掐断或拒绝；发消息请求如实转给真后台，可在真后台收下之后把回执丢掉
function proxyFor(host) {
  const real = host.port, p = { refuse: false, dropReceipt: false, prompts: 0, accepted: 0, refused: 0, streams: new Set() };
  const srv = http.createServer((req, res) => {
    const event = /\/api\/v2\/event(\?|$)/.test(req.url), prompt = /\/prompt_async(\?|$)/.test(req.url);
    if (event && p.refuse) { p.refused += 1; req.socket.destroy(); return; }
    if (prompt) p.prompts += 1; if (event) { p.streams.add(req.socket); req.socket.on('close', () => p.streams.delete(req.socket)); }
    const up = http.request({ host: '127.0.0.1', port: real, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + real } }, r => {
      if (prompt) { if (r.statusCode < 300) p.accepted += 1; if (p.dropReceipt) { p.dropReceipt = false; r.resume(); req.socket.destroy(); return; } }
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up);
  });
  p.cut = () => { const n = p.streams.size; for (const s of p.streams) s.destroy(); return n; };
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => { host.port = srv.address().port; p.close = () => { host.port = real; srv.closeAllConnections?.(); srv.close(); }; ok(p); }));
}
(async () => {
  let host, p; const sessions = [];
  try {
    if (standin) host = await standin.host();
    else {
      for (const k of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(k) && !(k in SAFE)) delete process.env[k];
      const c = require('../core/codeagent-config').resolveCodeAgentConfig(process.env);
      host = H.acquireHost({ command: c.command, configDir: c.configDir, configDirEnv: c.configDirEnv, cwd: c.configDir, env: process.env });
    }
    await host.ensure(); p = await proxyFor(host);
    const open = async name => {
      const cwd = path.join(root, name); fs.mkdirSync(cwd, { recursive: true });
      const s = new CodeAgentServeSession({ id: name, kind: 'codeagent', cwd, host, acquireSharedHost: () => host, model: 'deepseek-v4.1-flash-1017', provider: 'w3', permissionMode: 'default',
        profileId: 'codeagent-serve', storeDir: path.join(root, 'store-' + name), launch: { env: {} }, spawnTerminal: () => { throw Error('不开终端'); } });
      s.on('action-error', () => {}); s.on('error', () => {}); sessions.push(s); await s.start(); return s;
    };
    const done = async (s, ms = 180000) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(200)) if (!s.active && s.runtime.state !== 'running') break; if (s.threadId) ids.add(s.threadId);
      const t = [...s.history.values()].at(-1); return { state: s.runtime.state, sub: s.runtime.submission?.status, chars: (t?.items || []).filter(i => i.type === 'agentMessage').map(i => i.text).join('').length }; };
    const ask = n => `只回复三个字：收到${n}`, send = (s, t) => s.send(t).then(() => null, e => ({ notSent: !!e.notSent, unsent: /未发出/.test(e.message), msg: e.message.slice(0, 80) }));
    for (let r = 1; r <= ROUNDS; r += 1) {
      const base = await open(`r${r}`); console.log(`INFO 第${r}轮 共享卡片=${!!base.client?.retirement}`);
      p.prompts = 0; let err = await send(base, ask('一')), o = await done(base); check(`第${r}轮 正常一问一答`, !err && o.state === 'completed' && o.chars > 0 && p.prompts === 1, { err, ...o, 发出: p.prompts });
      // ① 空闲断流、重连被拒，这时发消息；1 秒内恢复
      p.prompts = p.refused = 0; p.refuse = true; const cut = p.cut(); await sleep(200); setTimeout(() => { p.refuse = false; }, 450);
      err = await send(base, ask('二')); o = await done(base); await sleep(3000);
      check(`第${r}轮 断流后发、重连先失败再接上：只发一次并答完`, !err && o.state === 'completed' && o.chars > 0 && p.prompts === 1 && p.refused > 0, { err, ...o, 掐断: cut, 被拒重连: p.refused, 发出: p.prompts });
      // ② 一直连不上
      const down = await open(`r${r}-down`); await send(down, ask('三')); await done(down);
      p.prompts = p.refused = 0; p.refuse = true; p.cut(); await sleep(200); err = await send(down, ask('四')); const n = p.prompts; p.refuse = false;
      check(`第${r}轮 一直连不上：写明未发出，后台确实没收到`, !!err?.notSent && err.unsent && n === 0, { err, 发出: n, 被拒重连: p.refused, sub: down.runtime.submission?.status });
      await sleep(8000); err = await send(down, ask('五')); o = await done(down); check(`第${r}轮 恢复后再发：照常答完，只这一次`, !err && o.state === 'completed' && p.prompts === 1, { err, ...o, 发出: p.prompts });
      // ③ 真后台已收下，回执丢了
      const lost = await open(`r${r}-lost`); await send(lost, ask('六')); await done(lost);
      p.prompts = p.accepted = 0; p.dropReceipt = true; err = await send(lost, ask('七')); await sleep(20000);
      check(`第${r}轮 后台已收下、回执断了：不说未发出、不自动再发`, !err?.notSent && !err?.unsent && p.accepted === 1 && p.prompts === 1, { err, 发出: p.prompts, 后台收下: p.accepted, sub: lost.runtime.submission?.status, state: lost.runtime.state });
      // ④ 答到一半断流
      p.prompts = 0; const mid = await open(`r${r}-mid`); setTimeout(() => p.cut(), 1500); err = await send(mid, '从 1 数到 60，每个数字一行，不用工具'); o = await done(mid);
      check(`第${r}轮 答到一半断流：自己接上并答完，只发一次`, !err && o.state === 'completed' && o.chars > 100 && p.prompts === 1, { err, ...o, 发出: p.prompts });
    }
  } catch (e) { check('脚本出错', false, String(e.stack || e).slice(0, 500)); }
  finally {
    for (const s of sessions) { if (s.threadId) ids.add(s.threadId); try { s.kill(); } catch { /* 已关 */ } }
    await sleep(2000); try { p?.close(); } catch { /* 已关 */ } if (standin) await standin.close(); else { try { H.shutdownHosts(); } catch { /* 已停 */ } await sleep(4000); const f = login.finish({ sessionIds: [...ids] }); check('原登录目录没被改', f.settingsUnchanged, { removed: f.removed.length, fatal: f.fatal.length }); }
    let copies; try { copies = fs.readdirSync(root, { recursive: true }).map(String).filter(f => /\.welink-cli[\\/]credentials\.json$/i.test(f)).length; } catch (e) { copies = '扫描失败 ' + e.message; }
    check('自己目录里没有 WeLink 登录副本', copies === 0, { copies, 替身: process.env.CLAUDE_HUB_WELINK_CLI === SAFE.CLAUDE_HUB_WELINK_CLI && fs.existsSync(SAFE.CLAUDE_HUB_WELINK_CLI), 定时器: process.env.CLAUDE_HUB_ASSISTANT_TIMER });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  console.log(`ALL ${bad ? 'FAIL ' + bad : 'PASS'}`); process.exit(bad ? 1 : 0);
})();
