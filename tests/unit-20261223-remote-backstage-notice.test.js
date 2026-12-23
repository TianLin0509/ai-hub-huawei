'use strict';
// 反馈 #3078：远程服务器上的会话点「后台」，本机 CodeAgent 找不到对话记录，黑屏报 No conversation found。
// 本机确实没有这段记录时不启动终端、给一句说明；有记录、查不准、本机普通会话都照旧打开。serve 为替身，不联网。
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events'), http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { hasLocalTranscript } = require('../core/codeagent-transcript-dirs');
const SID = '3078af01-c06d-4619-988b-ea0f99968c2f', model = { providerID: 'w3', id: 'm' };
async function setup(t, { remote, record = '' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-3078-')), streams = new Set(), terminals = [], shown = [];
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname, json = v => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
    req.resume();
    if (p === '/api/v2/event') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"server.connected","properties":{}}\n\n'); streams.add(res); return; }
    if (p === '/api/v2/config/providers') return json({ providers: [{ id: 'w3', name: 'W3', models: { m: { id: 'm', name: 'm' } } }] });
    if (p === '/api/v2/session/status') return json({ [SID]: { type: 'idle' } });
    if (p.endsWith('/message')) return json([]);
    return json({ id: SID, model, ok: true });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const host = Object.assign(new EventEmitter(), { url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, pid: 1, token: 'fake', proc: { pid: 1 }, async ensure() { return this; }, start: async () => {}, release() {}, ...(remote ? { remote: { target: 'me@h', dir: '~/p' } } : {}) });
  const configDir = path.join(dir, 'moved-config'); // 用户改过的 CodeAgent 目录
  if (record) { const d = path.join(dir, record, 'projects', 'any-folder'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, SID + '.jsonl'), '{}\n'); }
  const session = new CodeAgentServeSession({ id: 'hub-3078', cwd: dir, localCwd: dir, host, model: 'm', provider: 'w3', dataDir: dir, liteParity: { tuiDisposeGuard: false },
    terminalConfigDir: configDir, localTranscriptRoots: [path.join(dir, 'default-config', 'projects')],
    spawnTerminal: o => { const term = { o, onData() {}, onExit() {}, resize() {}, write() {}, kill() {} }; terminals.push(term); return term; } });
  session.on('data', d => shown.push(d));
  t.after(async () => { session.kill(); for (const s of streams) s.destroy(); server.closeAllConnections(); await new Promise(r => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });
  await session.start();
  return { session, terminals, shown };
}
test('远程会话、本机没有记录：不启动终端，给说明，会话照常连着，可以再点', async t => {
  const { session, terminals, shown } = await setup(t, { remote: true });
  for (let i = 0; i < 2; i++) {
    const r = await session.attachTerminal({ cols: 80, rows: 24 });
    assert.equal(r.ok, false); assert.equal(r.notice, true); assert.match(r.message, /远程服务器.*请在卡片里继续/);
  }
  assert.equal(terminals.length, 0); assert.equal(shown.length, 0); assert.equal(session.runtime.connection, 'connected');
});
for (const record of ['moved-config', 'default-config']) test(`远程会话、本机有记录（${record}）：照旧打开`, async t => {
  const { session, terminals } = await setup(t, { remote: true, record });
  assert.equal((await session.attachTerminal({})).ok, true); assert.equal(terminals.length, 1);
});
test('本机普通会话：没有记录文件也照旧打开', async t => {
  const { session, terminals } = await setup(t, { remote: false });
  assert.equal((await session.attachTerminal({})).ok, true); assert.equal(terminals.length, 1);
});
test('目录读不了时说不准，不当成没有', async () => {
  const denied = { readdir: async () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } };
  assert.equal(await hasLocalTranscript(SID, ['D:/x'], denied), null);
  assert.equal(await hasLocalTranscript(SID, [path.join(os.tmpdir(), 'no-such-3078')]), false);
});
