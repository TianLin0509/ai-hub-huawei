'use strict';
// 结构化 CodeAgent 会话（共享 serve）当负责人组队（2026-12-06）：命令子进程没有本会话身份变量，
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const ident = require('../scripts/hub-identity');
const serve = require('../core/codeagent-serve');
const claim = require('../main/team/serve-claim');
const { handleTeamRequest } = require('../main/team/route');

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-team-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, data: path.join(root, 'data') };
}
const full = (data, sid) => ({ CLAUDE_HUB_DATA_DIR: data, CLAUDE_HUB_SESSION_ID: sid, CLAUDE_HUB_PORT: '4321', CLAUDE_HUB_TOKEN: 'hook', CLAUDE_HUB_TEAM_TOKEN: 'team-' + sid });

test('shared serve env drops every per-session Hub identity, including the first session team token', () => {
  const env = serve.serveEnv({ PATH: 'x', CLAUDE_HUB_CLI: 'hub.cmd', ...full('D:/d', 's1'), CLAUDE_HUB_HOOK_AUTH: 'a', CLAUDE_HUB_TEAM_AUTH: 'b' }, { configDirEnv: 'CODEAGENT_HOME', configDir: 'D:/cfg' });
  for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_TEAM_TOKEN', 'CLAUDE_HUB_HOOK_AUTH', 'CLAUDE_HUB_TEAM_AUTH']) assert.equal(env[k], undefined, k);
  assert.equal(env.CLAUDE_HUB_CLI, 'hub.cmd', '共享的 hub 命令入口保留');
});

test('client: claim mode carries only port + optional session id, never a token; endpoint file has no secrets', t => {
  const { data } = sandbox(t);
  const bare = { CLAUDE_HUB_DATA_DIR: data };
  assert.equal(ident.resolveEnv(['status'], bare).env.CLAUDE_HUB_SERVE_CLAIM, undefined, 'Hub 没登记端口时不进认领模式');
  ident.writeEndpoint(bare, 5555);
  assert.doesNotMatch(fs.readFileSync(ident.endpointFile(bare), 'utf8'), /token/i);
  const r = ident.resolveEnv(['status', '--hub-session', 'sess-a1'], bare);
  assert.deepEqual(r.argv, ['status']);
  assert.deepEqual([r.env.CLAUDE_HUB_SERVE_CLAIM, r.env.CLAUDE_HUB_PORT, r.env.CLAUDE_HUB_SESSION_ID, r.env.CLAUDE_HUB_TEAM_TOKEN], ['1', '5555', 'sess-a1', undefined]);
  assert.equal(ident.resolveEnv(['status'], bare).env.CLAUDE_HUB_SESSION_ID, undefined, '不带会话号也能认领（Hub 判定）');
  assert.throws(() => ident.resolveEnv(['status', '--hub-session'], bare), /缺少会话号/);
  assert.throws(() => ident.resolveEnv(['status', '--hub-session='], bare), /缺少会话号/);
  assert.throws(() => ident.resolveEnv(['status', '--hub-session', 'sess-a1'], full(data, 'other-1')), /不是本会话/);
  const own = full(data, 'pty-1');
  assert.equal(ident.resolveEnv(['status'], own).env, own, '终端会话照旧用自己的环境');
  assert.match(ident.promptSection('sess-a1'), /--hub-session sess-a1/);
  const old = { CLAUDE_HUB_DATA_DIR: data, CLAUDE_HUB_SESSION_ID: 'pty-2', CLAUDE_HUB_PORT: '4321', CLAUDE_HUB_TOKEN: 'hook' };
  assert.equal(ident.resolveEnv(['status'], old).env, old, '旧终端只缺组队令牌：不进认领模式，保留重开提示');
  assert.deepEqual(ident.resolveEnv(['send', '--to', 'm1', '--message', '--hub-session=fake'], bare).argv, ['send', '--to', 'm1', '--message', '--hub-session=fake'], '正文里的字样不剥');
});

// 进程表：999 = 共享 serve(A、B 两个会话)，998 = 另一账号的 serve(C)，tool 进程 1003 是 999 的孙子；500 是组队成员的终端。
const table = new Map([[999, { ppid: 1, born: 10 }], [1001, { ppid: 999, born: 20 }], [1003, { ppid: 1001, born: 30 }], [998, { ppid: 1, born: 11 }], [500, { ppid: 1, born: 12 }], [700, { ppid: 999, born: 5 }]]);
const cands = [{ id: 'sess-A', hostPid: 999 }, { id: 'sess-B', hostPid: 999 }, { id: 'sess-C', hostPid: 998 }];
const run = (owner, claimedSid, candidates = cands, listeners = new Map()) => claim.resolveServeClaim({ claimedSid, clientPort: 1, hubPort: 2, candidates, net: async () => ({ owner, listeners }), table: async () => table, platform: 'win32' });

test('server: only descendants of the session\'s serve may claim it', async () => {
  assert.deepEqual(await run(1003, 'sess-A'), { sid: 'sess-A' });
  assert.match((await run(1003, 'sess-C')).error, /不是发出这条命令/, '另一账号的结构化会话认领不了');
  assert.match((await run(500, 'sess-A')).error, /不是从结构化会话里发出/, '组队成员/终端会话冒充不了结构化负责人');
  assert.match((await run(1003, '')).error, /多个结构化会话/, '同一 serve 两个会话时必须带会话号');
  assert.deepEqual(await run(1003, '', [cands[0], cands[2]]), { sid: 'sess-A' }, '只有一个时可省会话号');
  assert.match((await run(700, 'sess-A')).error, /不是从结构化会话里发出/, '比 serve 早出生的「子进程」说明进程号复用，不认');
  assert.match((await run(1003, 'sess-A', [])).error, /没有开着的结构化/);
  assert.match((await run(null, 'sess-A')).error, /认不出发起命令的进程/);
  // 外层 cmd 已断链（bun 脱离父进程）：工具进程 2003 → 2001（监听 serve 端口 7001 的进程），2001 的父进程已不在表里。
  table.set(2001, { ppid: 4242, born: 40 }); table.set(2003, { ppid: 2001, born: 50 });
  const lost = [{ id: 'sess-L', hostPid: 999, port: 7001 }];
  assert.match((await run(2003, 'sess-L', lost)).error, /不是从结构化会话里发出/);
  assert.deepEqual(await run(2003, 'sess-L', lost, new Map([[7001, 2001]])), { sid: 'sess-L' }, '认实际监听 serve 端口的进程');
  assert.match((await claim.resolveServeClaim({ claimedSid: 'sess-A', clientPort: 1, hubPort: 2, remoteAddress: '10.0.0.5', candidates: cands, platform: 'win32' })).error, /校验失败/, '非本机回环地址直接拒');
  assert.match((await claim.resolveServeClaim({ claimedSid: 'sess-A', clientPort: 1, hubPort: 2, candidates: cands, net: async () => ({ owner: 1003, listeners: new Map() }), table: async () => new Map(), platform: 'win32' })).error, /读不到本机进程列表/);
});

test('route: claim requests bypass tokens only through the verifier; token path unchanged', async () => {
  const calls = [];
  const service = { invoke: async (sid, action) => { calls.push([sid, action]); return { ok: true }; } };
  const base = { hookToken: 'h', teamTokenFor: () => 'f'.repeat(64), service };
  assert.equal((await handleTeamRequest({ ...base, parsed: { serveClaim: true, action: 'status' } })).statusCode, 403, '没有核对器就拒绝');
  assert.equal((await handleTeamRequest({ ...base, parsed: { serveClaim: true, action: 'status' }, serveClaim: async () => ({ error: 'no' }) })).statusCode, 403);
  const ok = await handleTeamRequest({ ...base, parsed: { serveClaim: true, sessionId: 'sess-A', action: 'status' }, serveClaim: async sid => ({ sid: sid || 'x' }) });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calls.pop(), ['sess-A', 'status']);
  assert.equal((await handleTeamRequest({ ...base, parsed: { sessionId: 'sess-A', token: 'h', teamToken: 'f'.repeat(64), action: 'status' } })).statusCode, 200);
  assert.equal((await handleTeamRequest({ ...base, parsed: { sessionId: 'sess-A', token: 'bad', teamToken: 'f'.repeat(64), action: 'status' } })).statusCode, 403);
});

test('end to end on this machine: hub-team claim from a real child process is traced back to its "serve" ancestor', { skip: process.platform !== 'win32' }, async t => {
  const { data } = sandbox(t);
  let verdict = null;
  const server = http.createServer((req, res) => {
    const c = []; req.on('data', d => c.push(d));
    req.on('end', async () => {
      const parsed = JSON.parse(Buffer.concat(c).toString('utf8'));
      // 本测试进程扮演 serve：hub-team 子进程是它的后代。
      const r = await handleTeamRequest({ parsed, hookToken: 'h', teamTokenFor: () => 'f'.repeat(64), service: { invoke: async sid => ({ sid }) },
        serveClaim: sid => claim.resolveServeClaim({ claimedSid: sid, clientPort: req.socket.remotePort, hubPort: req.socket.localPort, candidates: [{ id: 'sess-E2E1', hostPid: process.pid }] }) });
      verdict = r; res.writeHead(r.statusCode); res.end(JSON.stringify(r.body));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  ident.writeEndpoint({ CLAUDE_HUB_DATA_DIR: data }, server.address().port);
  const env = { ...process.env, CLAUDE_HUB_DATA_DIR: data };
  for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_TEAM_TOKEN', 'CLAUDE_HUB_HOOK_AUTH', 'CLAUDE_HUB_TEAM_AUTH']) delete env[k];
  const { execFile } = require('node:child_process');
  const out = await new Promise(resolve => execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'hub-team.js'), 'status', '--hub-session', 'sess-E2E1'], { env, windowsHide: true, timeout: 60000 }, (e, so, se) => resolve({ e, so, se })));
  assert.equal(verdict?.statusCode, 200, out.se);
  assert.match(out.so, /sess-E2E1/);
});
