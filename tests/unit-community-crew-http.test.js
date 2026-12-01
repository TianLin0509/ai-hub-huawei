'use strict';
// 使用真实本机回环端口（127.0.0.1:0），验证零 SMB 共享端到端组队、即时通知、鉴权边界、SSRF 防护、
// 限流、流式加密分享与撤回、离线关停、以及旧版 AIHubCommunity 共享只读检测与一键安全移除。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const seal = require('../core/community-crew/seal');
const lanHttp = require('../core/community-crew/lan-http');
const lanShare = require('../core/community-crew/lan-share');
const { createCrewService } = require('../core/community-crew/service');

const noopTimers = { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('等待条件超时');
}

function fakeSpawn(stdout, calls) {
  return (_cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    calls.push(Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le'));
    setImmediate(() => { child.stdout.end(stdout); child.stderr.end(); setImmediate(() => child.emit('close', 0)); });
    return child;
  };
}

function rawHttp({ port, reqPath, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

function makeNode(t, name, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `crew-http-${name}-`));
  let enabled = opts.enabled !== false;
  let offset = 0;
  const events = [];
  const svc = createCrewService({
    dataDir: root,
    transport: 'http',
    httpHost: '127.0.0.1',
    httpPort: opts.httpPort ?? 0,
    isEnabled: () => enabled,
    now: () => Date.now() + offset,
    timers: noopTimers,
    profile: () => ({ nick: name, pet: '01-cat', petName: name + '宠' }),
    ipCandidates: () => ['127.0.0.1'],
    runModel: opts.runModel || (async () => '依据资料：端口直连已开启。'),
    legacyShareTools: opts.legacyShareTools || { detectLegacyShare: async () => ({ exists: false }), removeLegacyShare: async () => ({ ok: true }) },
    portFirewall: opts.portFirewall || (async p => ({ ok: true, port: p })),
    emit: (type, data) => events.push({ type, data }),
    logger: { warn() {} },
  });
  t.after(async () => {
    await svc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, svc, h: svc.handlers, events,
    setOn: async v => { enabled = v; await svc.setEnabled(v); },
    advance: ms => { offset += ms; },
    port: () => svc.snapshot().endpoint.port,
    id: () => svc._state().me.id,
  };
}

test('HTTP 三方全流程：零共享建队、邀请入队即时发现、广播、问答、流式加密分享与撤回、退出再重入', async t => {
  const A = makeNode(t, '甲');
  const B = makeNode(t, '乙');
  const C = makeNode(t, '丙');
  await Promise.all([A.svc.ready(), B.svc.ready(), C.svc.ready()]);

  assert.equal(A.svc.snapshot().transport, 'http');
  assert.equal(A.svc.snapshot().endpoint.listening, true);
  assert.ok(A.port() >= 1024 && B.port() >= 1024 && C.port() >= 1024);

  // 1) 甲建队并生成 HTTP 邀请（无需建 SMB 共享，不含 \\UNC）
  const { crew } = await A.h['new-crew']({ name: '协议组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  assert.equal(inv.ok, true);
  assert.match(inv.address, new RegExp(`^http://127\\.0\\.0\\.1:${A.port()}$`));
  assert.doesNotMatch(inv.message, /\\\\/);

  // 2) 乙用整段邀请加入 → 自动发 POST /hello → 甲 1 秒内发现乙（无需手动 pollOnce）
  const joinedB = await B.h.join({ text: inv.message });
  assert.equal(joinedB.ok, true);
  assert.equal(joinedB.crewId, crew.id);
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B.id() && m.online));

  // 3) 丙加入（使用同一有效邀请）→ 甲与乙都看到丙
  const joinedC = await C.h.join({ text: inv.message });
  assert.equal(joinedC.ok, true);
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === C.id() && m.online));
  await B.svc.pollOnce();
  await until(() => B.svc.snapshot().crews[0].members.some(m => m.id === C.id()));

  // 4) 广播：甲发言 → 乙通过 hello 通知立刻收到
  await A.h.say({ crewId: crew.id, text: '全员切换到高位加密端口啦' });
  await until(() => B.svc.snapshot().crews[0].items.some(i => i.type === 'say' && i.text === '全员切换到高位加密端口啦'));

  // 5) 提问与自动回信：乙配资料，甲问乙 → 乙自动答并通知甲
  const matDir = path.join(B.root, 'mat');
  fs.mkdirSync(matDir, { recursive: true });
  fs.writeFileSync(path.join(matDir, 'faq.md'), '端口直连已开启，无需共享文件夹。');
  await B.h['set-settings']({ answerDir: matDir });
  await A.h.ask({ crewId: crew.id, to: B.id(), text: '现在还要开共享吗？' });
  await until(() => A.svc.snapshot().crews[0].items.some(i => i.type === 'ask' && i.answer && /端口直连/.test(i.answer.text)));

  // 6) 流式加密文件夹分享、取回与撤回
  const srcDir = path.join(A.root, 'pack');
  fs.mkdirSync(path.join(srcDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'readme.txt'), 'hello-crew-http');
  fs.writeFileSync(path.join(srcDir, 'sub', 'data.bin'), Buffer.alloc(64 * 1024, 0x5a));
  const shared = await A.h['share-send']({ crewId: crew.id, dir: srcDir, to: B.id(), use: '直接读 readme.txt' });
  assert.equal(shared.ok, true);
  await until(() => {
    const it = B.svc.snapshot().crews[0].items.find(i => i.type === 'share' && i.share.id === shared.share.id);
    return it && it.local && it.local.state === 'done';
  });
  const gotShare = B.svc.snapshot().crews[0].items.find(i => i.type === 'share' && i.share.id === shared.share.id);
  assert.equal(fs.readFileSync(path.join(gotShare.local.path, 'readme.txt'), 'utf8'), 'hello-crew-http');
  assert.equal(fs.readFileSync(path.join(gotShare.local.path, 'sub', 'data.bin')).length, 64 * 1024);

  // 撤回后 blob 立即 404，乙标记 revoked
  await A.h['share-revoke']({ crewId: crew.id, id: shared.id });
  await until(() => B.svc.snapshot().crews[0].items.find(i => i.type === 'share' && i.share.id === shared.share.id)?.revoked === true);
  const crewKey = A.svc._state().crews[0].key;
  const blobRes = await rawHttp({
    port: A.port(),
    reqPath: `/crew/v1/crews/${crew.id}/blobs/${shared.share.id}/0`,
    headers: { authorization: `Bearer ${seal.crewAuthToken(crewKey)}` },
  });
  assert.equal(blobRes.status, 404);

  await C.h.leave({ crewId: crew.id });
  await until(() => !A.svc.snapshot().crews[0].members.some(m => m.id === C.id()));

  C.advance(5000);
  const inv2 = await A.h.invite({ crewId: crew.id, forName: '丙' });
  await C.h.join({ text: inv2.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === C.id() && m.online));
});

test('安全边界：无口令/错口令/未知团队统一 403、拒绝浏览器 Origin/Sec-Fetch-Site、防 SSRF、旧 SMB 邀请拦截、邀请限流 429', async t => {
  const A = makeNode(t, '甲');
  const B = makeNode(t, '乙');
  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '安全组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await A.svc.publishAll();

  const crewKey = A.svc._state().crews[0].key;
  const validCrewTok = seal.crewAuthToken(crewKey);
  const code = seal.normCode(inv.code);
  const invId = seal.inviteId(code);
  const validInvTok = seal.inviteAuthToken(code);

  const rNoAuth = await rawHttp({ port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card` });
  const rWrongTok = await rawHttp({ port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card`, headers: { authorization: `Bearer ${'0'.repeat(64)}` } });
  const rUnknownCrew = await rawHttp({ port: A.port(), reqPath: `/crew/v1/crews/${'a'.repeat(16)}/card`, headers: { authorization: `Bearer ${validCrewTok}` } });
  const rUnknownInv = await rawHttp({ port: A.port(), reqPath: `/crew/v1/invites/${'b'.repeat(24)}`, headers: { authorization: `Bearer ${validInvTok}` } });
  for (const r of [rNoAuth, rWrongTok, rUnknownCrew, rUnknownInv]) {
    assert.equal(r.status, 403);
    assert.equal(r.buf.toString('utf8'), '{"error":"forbidden"}');
  }

  const rOrigin = await rawHttp({
    port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card`,
    headers: { authorization: `Bearer ${validCrewTok}`, origin: 'http://evil.example' },
  });
  assert.equal(rOrigin.status, 403);
  const rFetchSite = await rawHttp({
    port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card`,
    headers: { authorization: `Bearer ${validCrewTok}`, 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(rFetchSite.status, 403);

  // 3) 正常拉取支持 ETag 304，修改名片后 ETag 变化返回 200
  const rOk1 = await rawHttp({
    port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card`,
    headers: { authorization: `Bearer ${validCrewTok}` },
  });
  assert.equal(rOk1.status, 200);
  assert.ok(rOk1.headers.etag);
  const r304 = await rawHttp({
    port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card`,
    headers: { authorization: `Bearer ${validCrewTok}`, 'if-none-match': rOk1.headers.etag },
  });
  assert.equal(r304.status, 304);
  assert.equal(r304.buf.length, 0);
  await A.h['set-me']({ doing: '更新名片状态' });
  await A.svc.publishAll();
  const rOk2 = await rawHttp({
    port: A.port(), reqPath: `/crew/v1/crews/${crew.id}/card`,
    headers: { authorization: `Bearer ${validCrewTok}`, 'if-none-match': rOk1.headers.etag },
  });
  assert.equal(rOk2.status, 200);

  // 4) 客户端 SSRF 拦截与旧版 SMB 邀请拦截
  await assert.rejects(() => B.h.join({ text: `地址 http://8.8.8.8:18768  邀请码 ${inv.code}` }), /非内网 IP/);
  await assert.rejects(() => B.h.join({ text: `地址 \\\\10.0.0.1\\AIHubCommunity  邀请码 ${inv.code}` }), /旧版共享文件夹邀请/);
  assert.throws(() => lanHttp.httpRequest({ ip: '8.8.8.8', port: 18768, reqPath: '/crew/v1/crews/deadbeef/card' }), /非公司内网/);
  assert.throws(() => B.h['set-me']({ ipOverride: '8.8.8.8' }), /公司内网 IP/);

  // 5) set-member 支持 IP:端口 且拒绝非内网与非法端口
  await B.h.join({ text: inv.message });
  assert.equal(B.h['set-member']({ crewId: crew.id, memberId: A.id(), ip: `127.0.0.1:${A.port()}` }).ok, true);
  assert.throws(() => B.h['set-member']({ crewId: crew.id, memberId: A.id(), ip: '8.8.8.8:18768' }), /公司内网 IP/);
  assert.throws(() => B.h['set-member']({ crewId: crew.id, memberId: A.id(), ip: '127.0.0.1:80' }), /地址格式不对/);

  // 6) 邀请接口每分钟限流（超过 20 次返回 429）
  let saw429 = false;
  for (let i = 0; i < 25; i++) {
    const r = await rawHttp({
      port: A.port(), reqPath: `/crew/v1/invites/${invId}`,
      headers: { authorization: `Bearer ${validInvTok}` },
    });
    if (r.status === 429) { saw429 = true; break; }
  }
  assert.equal(saw429, true, '高频拉取邀请应触发 429 限流');
});

test('流式下载超限保护：超过 maxBytes 立刻中止并清理临时文件', async t => {
  const A = makeNode(t, '甲');
  await A.svc.ready();
  const { crew } = await A.h['new-crew']({ name: '大文件组' });
  const srcFile = path.join(A.root, 'big.bin');
  fs.writeFileSync(srcFile, Buffer.alloc(128 * 1024, 0x33));
  const shared = await A.h['share-send']({ crewId: crew.id, dir: srcFile, to: '*' });
  const dst = path.join(A.root, 'out.bin');
  const crewKey = A.svc._state().crews[0].key;

  await assert.rejects(() => lanHttp.fetchEncryptedBlob({
    ip: '127.0.0.1', port: A.port(), crewId: crew.id, shareId: shared.share.id, index: 0,
    token: seal.crewAuthToken(crewKey), key: crewKey, dst, maxBytes: 1024,
  }), /超过接收上限/);
  assert.equal(fs.existsSync(dst), false);
  assert.equal(fs.existsSync(dst + '.enc.part'), false);
});

test('纯离线模式切换：关闭社区立即停监听端口，重新打开恢复监听', async t => {
  const A = makeNode(t, '甲');
  await A.svc.ready();
  const p1 = A.port();
  assert.ok(p1 >= 1024);
  assert.equal(A.svc.snapshot().endpoint.listening, true);

  await A.setOn(false);
  assert.equal(A.svc.snapshot().enabled, false);
  assert.equal(A.svc.snapshot().endpoint.listening, false);
  await assert.rejects(() => rawHttp({ port: p1, reqPath: '/crew/v1/crews/deadbeef/card' }), /ECONNREFUSED|ECONNRESET/);

  await A.setOn(true);
  await until(() => A.svc.snapshot().endpoint.listening === true);
  assert.ok(A.port() >= 1024);
});

test('旧共享检测、安全移除与窄范围端口放行：绝不删本地文件、绝不开公共网络或 445', async t => {
  // 1) detectLegacyShare 只查 AIHubCommunity
  const detectCalls = [];
  const rawLegacy = JSON.stringify({ name: 'AIHubCommunity', path: 'D:\\AIHubCommunity' });
  const rawAccess = JSON.stringify([{ sid: 'S-1-1-0', account: 'Everyone', allow: true, right: 2 }]);
  let callIdx = 0;
  const legacy = await lanShare.detectLegacyShare({
    spawnImpl: (cmd, args) => {
      const out = callIdx++ === 0 ? rawLegacy : rawAccess;
      return fakeSpawn(out, detectCalls)(cmd, args);
    },
  });
  assert.equal(legacy.exists, true);
  assert.equal(legacy.name, 'AIHubCommunity');
  assert.equal(legacy.scope.level, 'everyone');
  assert.match(detectCalls[0], /Get-SmbShare -Name 'AIHubCommunity'/);
  assert.doesNotMatch(detectCalls[0], /Remove-SmbShare|Remove-Item|New-SmbShare/);

  // 2) removeLegacyShare 只调用 Remove-SmbShare -Name 'AIHubCommunity' -Force，绝不删除磁盘目录
  const rmCalls = [];
  const rmRes = await lanShare.removeLegacyShare({ spawnImpl: fakeSpawn('0', rmCalls) });
  assert.equal(rmRes.ok, true);
  const rmInner = Buffer.from(rmCalls[0].match(/'-EncodedCommand','([^']+)'/)[1], 'base64').toString('utf16le');
  assert.match(rmInner, /Remove-SmbShare -Name 'AIHubCommunity' -Force/);
  assert.doesNotMatch(rmInner, /Remove-Item|rmdir|del\s|Format-/i);

  // 3) openPortFirewall 只放行本程序（-Program）监听的单个高位 TCP 端口（Domain,Private），清理旧规则，绝不碰 Public 或 445
  const fwCalls = [];
  const fwRes = await lanHttp.openPortFirewall(18768, { spawnImpl: fakeSpawn('0', fwCalls), programPath: 'D:\\AIHub\\AIHub.exe' });
  assert.equal(fwRes.ok, true);
  assert.equal(fwRes.port, 18768);
  const fwInner = Buffer.from(fwCalls[0].match(/'-EncodedCommand','([^']+)'/)[1], 'base64').toString('utf16le');
  assert.match(fwInner, /-Protocol TCP -LocalPort 18768 -Program 'D:\\AIHub\\AIHub\.exe' -Profile Domain,Private -Action Allow/);
  assert.match(fwInner, /Where-Object \{ \$_\.DisplayName -ne \$name \} \| Remove-NetFirewallRule/);
  assert.ok(fwInner.indexOf('New-NetFirewallRule') < fwInner.indexOf('AI Hub Crew Port *'), '应先建新规则验证成功后再清理其他旧端口规则');
  assert.doesNotMatch(fwInner, /Public|445|FPS-SMB/i);

  // 4) 服务快照露出 legacyShare 并在 remove-legacy-share 后清零
  let removed = false;
  const A = makeNode(t, '甲', {
    legacyShareTools: {
      detectLegacyShare: async () => ({ exists: true, name: 'AIHubCommunity', path: 'D:\\AIHubCommunity' }),
      removeLegacyShare: async () => { removed = true; return { ok: true }; },
    },
  });
  A.svc.snapshot();
  await until(() => A.svc.snapshot().legacyShare?.exists === true);
  const done = await A.h['remove-legacy-share']();
  assert.equal(done.ok, true);
  assert.equal(removed, true);
  assert.equal(A.svc.snapshot().legacyShare.exists, false);
});

test('启动中途切离线（竞态保护）：start 尚未监听完成即 stop/切离线，严守零监听不泄漏端口', async t => {
  let enabled = true;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-http-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const srv = lanHttp.createCrewHttpServer({
    mailboxRoot: path.join(root, 'mailbox'),
    isEnabled: () => enabled,
    host: '127.0.0.1',
    port: 0,
    authLookup: () => null,
    inviteLookup: () => null,
    logger: { warn() {} },
  });
  // 并发发起 start() 后在同一 tick 立即切离线并 stop()
  const pStart = srv.start();
  enabled = false;
  const pStop = srv.stop();
  const [st] = await Promise.all([pStart, pStop]);
  assert.equal(st.listening, false);
  assert.equal(srv.status().listening, false);
  assert.equal(srv.status().port, 0);
});

test('快速「关→开」竞态恢复与 pollOnce 自愈：启动中关闭再立即打开，端口可靠恢复监听', async t => {
  const A = makeNode(t, '甲');
  // 启动进行中立刻「关→开」：旧 start 被作废，新打开的 bootHttp 必须重新监听成功
  const p1 = A.svc.ready().catch(() => null);
  const pOff = A.setOn(false);
  const pOn = A.setOn(true);
  await Promise.all([p1, pOff, pOn]);
  await until(() => A.svc.snapshot().endpoint.listening === true && A.port() >= 1024);

  // 确认端口真实可用且响应 HTTP
  const r = await rawHttp({ port: A.port(), reqPath: '/crew/v1/crews/deadbeef/card' });
  assert.equal(r.status, 403);

  // 模拟端口意外停止后，定时 pollOnce 能自动自愈重拉
  await A.svc.stop();
  assert.equal(A.svc.snapshot().endpoint.listening, false);
  await A.svc.pollOnce();
  assert.equal(A.svc.snapshot().endpoint.listening, true);
  assert.ok(A.port() >= 1024);
});

test('端口变更重启自动恢复：节点 B 重启换到新端口后，start 自动通知队友无缝切到新端口', async t => {
  const A = makeNode(t, '甲');
  const B1 = makeNode(t, '乙');
  await Promise.all([A.svc.ready(), B1.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '重连组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await B1.h.join({ text: inv.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B1.id() && m.online));
  const oldPort = B1.port();

  // 模拟 B 关闭并以同一份 dataDir 在全新端口重启
  await B1.svc.stop();
  const B2 = createCrewService({
    dataDir: B1.root,
    transport: 'http',
    httpHost: '127.0.0.1',
    httpPort: 0,
    isEnabled: () => true,
    timers: noopTimers,
    profile: () => ({ nick: '乙', pet: '01-cat', petName: '乙宠' }),
    ipCandidates: () => ['127.0.0.1'],
    legacyShareTools: { detectLegacyShare: async () => ({ exists: false }) },
    logger: { warn() {} },
  });
  t.after(() => B2.stop());
  B2.start();
  await until(() => B2.snapshot().endpoint.listening === true);
  const newPort = B2.snapshot().endpoint.port;
  assert.notEqual(newPort, oldPort);

  // 无需乙主动发消息，甲收到启动 hello 后自动验证并切到新端口
  await until(() => {
    const bm = A.svc.snapshot().crews[0].members.find(m => m.id === B1.id());
    return bm && bm.online && bm.port === newPort;
  });
});

test('403 指数退避与跨团队限流隔离：坏团队持续 403 不影响同 IP 的正常团队', async t => {
  const A = makeNode(t, '甲');
  const B = makeNode(t, '乙');
  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew: good } = await A.h['new-crew']({ name: '正常组' });
  const { crew: bad } = await A.h['new-crew']({ name: '失效组' });
  const invGood = await A.h.invite({ crewId: good.id, forName: '乙' });
  const invBad = await A.h.invite({ crewId: bad.id, forName: '乙' });
  await B.h.join({ text: invGood.message });
  await B.h.join({ text: invBad.message });
  await until(() => A.svc.snapshot().crews.every(c => c.members.some(m => m.id === B.id() && m.online)));
  await until(() => B.svc.snapshot().crews.every(c => c.members.some(m => m.id === A.id() && m.online)));

  // 故意破坏甲侧「失效组」的本地密钥，使其对乙返回 403
  const badOnA = A.svc._state().crews.find(c => c.id === bad.id);
  badOnA.key = seal.newKey();

  // 等乙完成下一轮轮询后，「失效组」因 403 标为离线并进入退避，而「正常组」照常在线
  await until(async () => {
    await B.svc.pollOnce();
    const sBad = B.svc.snapshot().crews.find(c => c.id === bad.id);
    return sBad.members.find(m => m.id === A.id()).online === false;
  });
  const snapGood = B.svc.snapshot().crews.find(c => c.id === good.id);
  assert.equal(snapGood.members.find(m => m.id === A.id()).online, true);

  for (let i = 0; i < 35; i++) {
    await rawHttp({
      port: A.port(),
      reqPath: `/crew/v1/crews/${bad.id}/card`,
      headers: { authorization: `Bearer ${'f'.repeat(64)}` },
    });
  }
  const rBad = await rawHttp({
    port: A.port(),
    reqPath: `/crew/v1/crews/${bad.id}/card`,
    headers: { authorization: `Bearer ${'f'.repeat(64)}` },
  });
  assert.equal(rBad.status, 429, '同一 IP + 失效团队应独立限流');

  const goodKey = A.svc._state().crews.find(c => c.id === good.id).key;
  const rGood = await rawHttp({
    port: A.port(),
    reqPath: `/crew/v1/crews/${good.id}/card`,
    headers: { authorization: `Bearer ${seal.crewAuthToken(goodKey)}` },
  });
  assert.equal(rGood.status, 200, '同 IP 的正常团队不得被其他团队的 403 连坐封禁');
});

test('hello 安全加固：忽略伪造的 h.ip（以 TCP remoteIp 为准），且已退出成员发 hello 不会先消费 feed', async t => {
  let modelCalls = 0;
  const A = makeNode(t, '甲', { runModel: async () => { modelCalls++; return '不该回复'; } });
  const B = makeNode(t, '乙');
  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '校验组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await B.h.join({ text: inv.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B.id() && m.online));

  // 乙退出，甲记录 crew.left[B]
  await B.h.leave({ crewId: crew.id });
  await until(() => !A.svc.snapshot().crews[0].members.some(m => m.id === B.id()));

  // 构造恶意 hello：伪造内网 h.ip = 10.99.99.99，用旧的 joinedAt，携带团队密钥发给甲
  const crewKey = A.svc._state().crews[0].key;
  const forged = seal.sealJson(crewKey, {
    v: 1, id: B.id(), ip: '10.99.99.99', port: B.port(), nick: '伪造乙', joinedAt: 1, at: Date.now(),
  });
  const res = await rawHttp({
    port: A.port(),
    reqPath: `/crew/v1/crews/${crew.id}/hello`,
    method: 'POST',
    headers: { authorization: `Bearer ${seal.crewAuthToken(crewKey)}`, 'content-type': 'application/octet-stream' },
    body: forged,
  });
  assert.equal(res.status, 200);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(A.svc.snapshot().crews[0].members.some(m => m.id === B.id()), false);
  assert.equal(modelCalls, 0);
});
