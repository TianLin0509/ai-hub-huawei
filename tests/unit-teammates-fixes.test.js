'use strict';
// MR 1 回归测试：v5.6.251 团队功能 6 项缺陷修复 + 超长回复截断提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');

const { createTeammatesService } = require('../core/teammates/service');
const { pickAvatar } = require('../core/teammates/picker');
const { createHubCliService } = require('../core/hub-cli/service');
const hubScript = require('../scripts/hub');
const { stateChip, configLine, stopPendingText, OUT_STATE } = require('../renderer/teammates-page');
const matePicker = require('../renderer/composer-mate-picker');
const vguard = require('../core/teammates/visitor-guard');

function mkDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

async function makePair(optsA = {}, optsB = {}) {
  const aEnv = mkDir('tm-fix-a-');
  const bEnv = mkDir('tm-fix-b-');
  const servers = [];
  async function startSide(env, nick, extra = {}) {
    let svc = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(chunks);
        try {
          const r = await svc.handle({ pathname: new URL(req.url, 'http://127.0.0.1').pathname, headers: req.headers, body, remoteIp: '127.0.0.1' });
          res.statusCode = r.status || 200;
          if (Buffer.isBuffer(r.body)) res.end(r.body);
          else if (r.body !== undefined) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(r.body)); }
          else res.end();
        } catch (e) { res.statusCode = 500; res.end(String(e && e.message)); }
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    servers.push(srv);
    const { bridge: bridgeExtra, ...restExtra } = extra;
    const bridge = {
      ready: async () => ({ listening: true, port }),
      listening: () => true,
      myIp: () => '127.0.0.1',
      myPort: () => port,
      crews: () => [],
      ...(bridgeExtra || {}),
    };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.251', profile: () => ({ nick }), bridge: () => bridge, ...restExtra });
    svc.start();
    return { svc, env, port, bridge };
  }
  const A = await startSide(aEnv, '队友甲', optsA);
  const B = await startSide(bEnv, '队友乙', optsB);
  const cleanup = async () => {
    try { A.svc.stop(); } catch {}
    try { B.svc.stop(); } catch {}
    await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
    aEnv.cleanup(); bEnv.cleanup();
  };
  try {
    const inv = await A.svc.handlers['invite-create']();
    await B.svc.handlers.join({ text: inv.line });
    await Promise.all([A.svc.helloAll(), B.svc.helloAll()]);
  } catch (e) { await cleanup(); throw e; }
  return { A, B, cleanup };
}

test('Bug 1: applyHello 保留全开分身权限档与模型，只读分身不广播被忽略的模型', async () => {
  const pair = await makePair();
  try {
    const dirFull = path.join(pair.B.env.root, 'full-dir');
    const dirRo = path.join(pair.B.env.root, 'ro-dir');
    fs.mkdirSync(dirFull, { recursive: true });
    fs.mkdirSync(dirRo, { recursive: true });
    pair.B.svc.handlers['avatar-save']({ name: '全开专家', desc: '可读写', cwd: dirFull, kind: 'claude', access: 'full', opts: { model: 'claude-sonnet-4' } });
    pair.B.svc.handlers['avatar-save']({ name: '只读专家', desc: '仅查询', cwd: dirRo, kind: 'codeagent', access: 'readonly', opts: { model: 'ignored-model' } });
    await pair.A.svc.helloAll();
    const bOnA = pair.A.svc.snapshot().mates[0];
    const fullAv = bOnA.avatars.find(a => a.name === '全开专家');
    const roAv = bOnA.avatars.find(a => a.name === '只读专家');
    assert.equal(fullAv.access, 'full');
    assert.equal(fullAv.model, 'claude-sonnet-4');
    assert.equal(roAv.access, 'readonly');
    assert.equal(roAv.model, '');
  } finally { await pair.cleanup(); }
});

test('Bug 2: avatarDelete 与 remove 同步撤销并硬停正在作答的来访会话', async () => {
  const stoppedB = [], closedB = [];
  let releaseRun = null, runningSid = '';
  const pair = await makePair({}, {
    stopSessionNow: sid => stoppedB.push(sid),
    closeSession: async sid => { closedB.push(sid); return true; },
    runVisitor: async req => {
      runningSid = 'vis-' + req.mid.slice(0, 6);
      req.onSession?.(runningSid);
      req.onSent?.('b0');
      await new Promise(resolve => { releaseRun = resolve; });
      return { sessionId: runningSid, text: '迟到的答复' };
    },
  });
  try {
    const dir2 = path.join(pair.B.env.root, 'av2-dir');
    fs.mkdirSync(dir2, { recursive: true });
    const av2 = pair.B.svc.handlers['avatar-save']({ name: '待删分身', desc: '测试删除硬停', cwd: dir2, access: 'readonly' }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av2.id, text: '测试删分身' });
    for (let i = 0; i < 40 && !runningSid; i++) await new Promise(r => setTimeout(r, 25));
    const sid1 = runningSid;
    pair.B.svc.handlers['avatar-delete']({ id: av2.id });
    assert.ok(stoppedB.includes(sid1));
    assert.ok(pair.B.svc._state().revoked[sid1]);
    releaseRun?.();
    await new Promise(r => setTimeout(r, 80));

    runningSid = ''; releaseRun = null;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, text: '测试移除队友' });
    for (let i = 0; i < 40 && !runningSid; i++) await new Promise(r => setTimeout(r, 25));
    const sid2 = runningSid;
    const aId = pair.B.svc.snapshot().mates[0].id;
    pair.B.svc.handlers.remove({ id: aId });
    assert.ok(stoppedB.includes(sid2));
    assert.ok(pair.B.svc._state().revoked[sid2]);
    releaseRun?.();
    await new Promise(r => setTimeout(r, 80));
    assert.ok(closedB.includes(sid1) && closedB.includes(sid2));
  } finally { await pair.cleanup(); }
});

test('Bug 3: 会话未创建就失败（只读闸门等）的来访记录在本机团队页可见，对端只收通用文案', async () => {
  const pair = await makePair({}, {
    runVisitor: async () => {
      throw Object.assign(new Error('只读来访会话不起：分身目录里的设置文件含有不允许的设置（键名 hooks）：C:\\secret\\settings.json'), { code: 'VISITOR_READONLY_GATE' });
    },
  });
  try {
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, text: '触发只读闸门失败' });
    for (let i = 0; i < 60; i++) {
      await pair.B.svc.tick();
      const recA = pair.A.svc._state().records.find(r => r.dir === 'out');
      if (recA && recA.state === 'failed') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const aIdOnB = pair.B.svc.snapshot().mates[0].id;
    const rowsOnB = pair.B.svc.snapshot().threads[aIdOnB];
    assert.equal(rowsOnB.length, 1);
    assert.equal(rowsOnB[0].canOpen, false);
    assert.equal(rowsOnB[0].sessionId, '');
    assert.match(rowsOnB[0].reason, /键名 hooks/);
    const recOnA = pair.A.svc._state().records.find(r => r.dir === 'out');
    assert.equal(recOnA.reason, vguard.PEER_GATE_REASON);
  } finally { await pair.cleanup(); }
});

test('Bug 4: OUT_STATE 包含 reply-pending 且 configLine 对只读分身不误显模型/全权限', () => {
  assert.deepEqual(OUT_STATE['reply-pending'], ['回复待写入', 'b']);
  const chipHtml = stateChip({ dir: 'out', state: 'reply-pending' });
  assert.match(chipHtml, /回复待写入/);
  assert.doesNotMatch(chipHtml, /reply-pending/);
  assert.equal(configLine({ kind: 'codeagent', access: 'readonly', opts: { model: 'glm-5', permissionMode: 'bypassPermissions' } }), 'CodeAgent · 默认模型');
  assert.equal(configLine({ kind: 'claude', access: 'full', opts: { model: 'claude-sonnet-4', permissionMode: 'bypassPermissions' } }), 'Claude · claude-sonnet-4 · 全权限');
});

test('Bug 5: session-manager 对只读队友来访会话禁用 ~/.cac.json 宿主机 MCP 并加 --strict-mcp-config', () => {
  const env = mkDir('tm-fix-mcp-');
  const fakeHome = path.join(env.root, 'home');
  const avatarCwd = path.join(env.root, 'avatar-cwd');
  const configDir = path.join(env.root, 'ca-cfg');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(avatarCwd, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.cac.json'), JSON.stringify({
    mcpServers: { host_browser: { command: 'node' }, host_mail: { command: 'node' } },
    projects: { [avatarCwd]: { mcpServers: { proj_tool: { command: 'node' } } } },
  }));
  const fakeCmd = path.join(env.root, 'fake-ca.cmd');
  fs.writeFileSync(fakeCmd, '@echo --disabled-mcp-servers --strict-mcp-config --permission-mode --settings --disable-update --skip-safe-check\r\n');

  const origLoad = Module._load;
  const smPath = require.resolve('../core/session-manager');
  delete require.cache[smPath];
  Module._load = function (request, parent, isMain) {
    if (request === 'node-pty') return { spawn: () => ({ onData() {}, onExit() {}, write() {}, kill() {}, pid: 1 }) };
    if (request === 'uuid') return { v4: () => '11111111-2222-4333-8444-555555555555' };
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const sm = require('../core/session-manager');
    const roLaunch = sm._private.buildCodeAgentPtyLaunch(
      'vis-test-1', 'codeagent', { purpose: 'teammate-visitor', visitorAccess: 'readonly' }, avatarCwd,
      { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome, CLAUDE_HUB_DATA_DIR: env.dataDir },
      { command: fakeCmd, configDir }
    );
    assert.match(roLaunch.cmd, /--strict-mcp-config/);
    const m = /--disabled-mcp-servers\s+([^\s]+)/.exec(roLaunch.cmd);
    assert.ok(m);
    const disabledList = m[1].replace(/^['"]|['"]$/g, '').split(',');
    assert.ok(disabledList.includes('host_browser') && disabledList.includes('host_mail') && disabledList.includes('proj_tool'));
  } finally {
    Module._load = origLoad;
    delete require.cache[smPath];
    env.cleanup();
  }
});

test('Bug 6 + 截断提示: @队友限定 CodeAgent、picker 同分优先默认、hub mate ask 字数核对、超长回复截断提示', async () => {
  assert.equal(matePicker.canMountForSession({ kind: 'codeagent' }), true);
  assert.equal(matePicker.canMountForSession({ kind: 'codeagent-resume' }), true);
  assert.equal(matePicker.canMountForSession({ kind: 'claude' }), false);
  assert.equal(matePicker.canMountForSession({ kind: 'codex' }), false);
  assert.equal(matePicker.canMountForSession({ kind: 'powershell' }), false);
  assert.equal(matePicker.canMountForSession({ kind: 'codeagent', purpose: 'teammate-visitor' }), false);
  assert.equal(matePicker.canMountForSession({ kind: 'codeagent', meetingId: 'm1' }), false);

  const picked = pickAvatar([
    { id: 'av-1', name: '网络配置', desc: '网络排查', isDefault: false },
    { id: 'av-2', name: '网络配置', desc: '网络排查', isDefault: true },
  ], '查一下网络配置');
  assert.equal(picked.id, 'av-2');

  const env = mkDir('tm-fix-cli-');
  try {
    const svc = createHubCliService({
      dataDir: env.dataDir,
      deps: {
        getSession: id => (id === 'ca-1' ? { id: 'ca-1', kind: 'codeagent', title: '测试会话' } : null),
        teammates: () => ({ send: async ({ text }) => ({ ok: true, mid: 'm1', state: 'delivered', text }) }),
      },
    });
    const res = await svc.invoke('ca-1', 'mate-ask', { to: 'm-1', text: '第一行\n第二行' });
    assert.equal(res.receivedChars, '第一行\n第二行'.length);
    let outBuf = '', errBuf = '';
    await hubScript.main(['mate', 'ask', '--to', 'm-1', '--text', '第一行\n第二行'], {
      env: { CLAUDE_HUB_SESSION_ID: 'ca-1', CLAUDE_HUB_SESSION_TOKEN: 't', CLAUDE_HUB_PORT: '12345' },
      out: s => { outBuf += s; }, err: s => { errBuf += s; },
      post: async () => ({ ok: true, mid: 'm1', state: 'delivered', receivedChars: 3 }),
    });
    assert.match(outBuf, /"receivedChars": 3/);
    assert.match(errBuf, /截断|对不上|字数/);
  } finally { env.cleanup(); }

  const big = '甲'.repeat(25000);
  const pair = await makePair({}, {
    runVisitor: async req => { req.onSession?.('vis-big'); req.onSent?.('b0'); return { sessionId: 'vis-big', text: big }; },
  });
  try {
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, text: '给我长文档' });
    for (let i = 0; i < 60; i++) {
      await pair.B.svc.tick();
      const rec = pair.A.svc._state().records.find(r => r.dir === 'out');
      if (rec && rec.replyText) break;
      await new Promise(r => setTimeout(r, 30));
    }
    const rec = pair.A.svc._state().records.find(r => r.dir === 'out');
    assert.ok(rec.replyText.length <= 20000);
    assert.match(rec.replyText, /超过 20000 字，后半段已截断/);
  } finally { await pair.cleanup(); }
});

// P2 小修（2026-12-08）：删分身、移除队友与保存分身一样，旧来访会话还没停下（stopPending）时要提示，不能把返回值丢掉。
test('stopPendingText：有 stopPending 时在成功文字后补「旧来访会话还在停止」，没有就原样', () => {
  const NOTE = '旧来访会话还在停止，它的答复不会再发给队友';
  assert.equal(stopPendingText({ ok: true }, '已删除分身'), '已删除分身');
  assert.equal(stopPendingText(undefined, '已删除分身'), '已删除分身');
  assert.equal(stopPendingText({ ok: true, stopPending: 0 }, ''), '');
  assert.equal(stopPendingText({ ok: true, stopPending: 1 }, '已删除分身'), '已删除分身；' + NOTE);
  assert.equal(stopPendingText({ ok: true, stopPending: 2 }, '已移除队友'), '已移除队友；' + NOTE);
  assert.equal(stopPendingText({ ok: true, stopPending: 1 }, '已保存'), '已保存；' + NOTE);
  assert.equal(stopPendingText({ ok: true, stopPending: 1 }), NOTE);
});
test('团队页：删分身、移除队友、保存分身三处都把返回结果交给 stopPendingText（不丢 stopPending）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/teammates-page.js'), 'utf8');
  assert.match(src, /call\('avatar-delete', \{ id \}\), '', r => stopPendingText\(r, '已删除分身'\)/);
  assert.match(src, /call\('remove', \{ id \}\), '', r => \(r && r\.stopPending \? stopPendingText\(r, '已移除队友'\) : ''\)/);
  assert.match(src, /showMessage\(stopPendingText\(r, '已保存'\)\)/);
  // act() 要把 fn 的返回值交给 okText 回调
  assert.match(src, /res = await fn\(\)/);
  assert.match(src, /typeof okText === 'function' \? okText\(res\) : okText/);
});
