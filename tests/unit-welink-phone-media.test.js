'use strict';
// 手机 WeLink 1v1 私聊看图/附件安全拉取与体验闭环单测（2026-12-09）：
//   覆盖：本人私聊纯图片/图文混发/多格式/结构化内联载荷/CloudDrive 分享链（welink-cli）落盘并交给 ask、
//   连续两张无配文截图不被 twin 误合并、工具循环带附件自动切回多模态会话、
//   非本人/未登录零下载、群聊 receiveGroup 100% 纯文本零下载、
//   SSRF（动态公司域零硬编码、非白名单域/非 HTTPS/凭据 URL/非 443/IP 字面量/回环与元数据 IP/重定向拦截）、
//   超 15MB（元数据/Content-Length/流式分块/Base64）/不支持视频与二进制伪装/HTML 登录页/路径穿越与符号链接拦截、
//   以及 phone-media 24h + 100MB 自动缓存淘汰。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WM = require('../core/company-assistant/welink-media');
const B = require('../core/company-assistant/welink-bot');
const { PhoneChannel, NON_TEXT_HINT } = require('../core/company-assistant/phone');
const { CompanyAssistant } = require('../core/company-assistant/service');

// 真实魔数载荷夹具
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 '), Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
const EXE_BYTES = Buffer.from('MZ\x90\x00\x03\x00\x00\x00PE-FAKE-BINARY', 'binary');
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const HTML_BYTES = Buffer.from('<!DOCTYPE html><html><head><title>SSO Login</title></head><body>Please sign in</body></html>', 'utf8');

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: s => Buffer.from('enc:' + s),
  decryptString: b => String(b).slice(4),
};

class FakeWS {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    this.handlers = {};
    this.readyState = 1;
    FakeWS.last = this;
  }
  addEventListener(name, fn) { (this.handlers[name] ||= []).push(fn); }
  on(name, fn) { (this.handlers[name] ||= []).push(fn); }
  emit(name, ev = {}) { for (const fn of this.handlers[name] || []) fn(ev); }
  send(s) { this.sent.push(JSON.parse(s)); }
  ping() {}
  close() { this.readyState = 3; this.emit('close', { code: 1000, reason: '' }); }
  terminate() { this.readyState = 3; this.emit('close', { code: 1006, reason: '' }); }
  frame(o) { this.emit('message', { data: JSON.stringify(o) }); }
}

const settleIo = async (rounds = 25) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(r => setImmediate(r));
};

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''));
  let consumed = false;
  return {
    status,
    headers: { get: k => hdrs.get(String(k).toLowerCase()) ?? null },
    body: {
      getReader() {
        return {
          async read() {
            if (consumed) return { done: true, value: undefined };
            consumed = true;
            return { done: false, value: new Uint8Array(buf) };
          },
          async cancel() { consumed = true; },
          releaseLock() {},
        };
      },
      async cancel() { consumed = true; },
    },
    async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
  };
}

function makeStreamingResponse(chunks, { status = 200, headers = {} } = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  let idx = 0;
  let cancelled = false;
  return {
    status,
    headers: { get: k => hdrs.get(String(k).toLowerCase()) ?? null },
    get cancelled() { return cancelled; },
    body: {
      getReader() {
        return {
          async read() {
            if (cancelled || idx >= chunks.length) return { done: true, value: undefined };
            const c = chunks[idx++];
            return { done: false, value: new Uint8Array(c) };
          },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
      async cancel() { cancelled = true; },
    },
  };
}

function makeServiceFixture(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-media-svc-'));
  let now = opts.now ?? Date.parse('2026-12-09T13:30:00+08:00');
  const sessions = new Map();
  const prompts = [];
  const fetchCalls = [];
  const groupInterfaceCalls = [];
  const resolveDns = opts.resolveDns || (async () => [{ address: '10.20.30.40', family: 4 }]);
  const fetchImpl = opts.fetchImpl || (async url => {
    fetchCalls.push(String(url));
    return makeResponse(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG_BYTES.length) } });
  });

  const a = new CompanyAssistant({
    dataDir: root,
    noTools: true,
    noTimer: true,
    noPrewarm: true,
    now: () => now,
    safeStorage,
    resolveCli: () => opts.cliPath || null,
    createSession: async (kind, sOpts) => {
      sessions.set(sOpts.id, { id: sOpts.id, kind, ...sOpts, status: 'idle' });
      return { id: sOpts.id, cwd: sOpts.cwd };
    },
    getSession: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (id, text) => { prompts.push({ id, text }); return { ok: true }; },
    readFinals: () => [],
    isAgentTurnActive: () => false,
    welinkBot: {
      manual: true,
      WebSocket: FakeWS,
      domain: opts.domain || 'example.com',
      mac: 'aa:bb',
      appName: '测试助手',
      log: () => {},
      isOnline: () => true,
      ...(opts.groupAccess ? { groupAccess: opts.groupAccess } : {}),
    },
    welinkMedia: {
      fetchImpl,
      resolveDns,
      ...(opts.welinkMedia || {}),
    },
    ...(opts.featureRuntime ? { featureRuntime: opts.featureRuntime } : {
      featureRuntime: {
        resolveRuntime: feat => ({ feature: feat, mode: 'interface', source: 'company', model: 'mock-zero-tool' }),
        runInterface: async o => { groupInterfaceCalls.push(o); return { ok: true, text: '群聊纯文本答复' }; },
      },
    }),
  });

  t.after(() => {
    a.close();
    a.welinkGate.flush?.();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ownerUid = opts.ownerUid === undefined ? 'a00111111' : opts.ownerUid;
  if (ownerUid) {
    a.auth.status = () => ({ state: 'online', login: { ok: true, uid: ownerUid } });
  } else {
    a.auth.status = () => ({ state: 'offline', login: { ok: false, uid: '' } });
  }
  a.setSettings({ phone: { enabled: true, transport: 'bot', ...(opts.extraIds ? { extraIds: opts.extraIds } : {}), ...(opts.groupAccess ? { groupAccess: opts.groupAccess } : {}) } });
  a.bot.saveCred({ ak: 'AK', sk: 'SK' });
  a.bot.start();
  const ws = FakeWS.last;
  ws.emit('open');
  ws.frame({ type: 'register_ok' });

  return { a, ws, root, sessions, prompts, fetchCalls, groupInterfaceCalls, tick: ms => { now += ms; }, now: () => now };
}

test('本人 1v1 私聊纯图片与图文混发：成功落盘随机安全文件名、自动补默认提问、连发两张不去重并送达多模态助理会话', async t => {
  const f = makeServiceFixture(t);
  f.a.bot.save({ bindingId: 'bound-media', boundOwner: 'a00111111' });
  const imgTag1 = '/:um_begin{https://clouddrive.example.com/f/shot01|Img|33|报错截图 (1).png|0|1080;720;SECRET_CODE_1|isOriginalImg:0;md5:aaa111}/:um_end';
  const imgTag2 = '/:um_begin{https://clouddrive.example.com/f/shot02|Img|33|第二张.png|0|1080;720;SECRET_CODE_2|isOriginalImg:0;md5:bbb222}/:um_end';

  // 1) 纯图片无文字：自动补默认提问
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: { text: imgTag1, toolSessionId: 'TS-DM-1', sendUserAccount: 'a00111111', messageId: 'm-img-1', imGroupId: '' },
  });
  await settleIo();

  assert.equal(f.fetchCalls.length, 1);
  assert.equal(f.prompts.length, 1);
  const chats1 = f.a.chat();
  assert.equal(chats1.length, 1);
  assert.equal(chats1[0].q, WM.DEFAULT_IMAGE_PROMPT);
  assert.equal(chats1[0].attachments.length, 1);
  const saved1 = chats1[0].attachments[0];
  assert.equal(saved1.kind, 'image');
  assert.equal(saved1.ext, '.png');
  assert.equal(saved1.mime, 'image/png');
  assert.ok(fs.existsSync(saved1.path), '图片已落盘');
  assert.deepEqual(fs.readFileSync(saved1.path), PNG_BYTES);
  const mediaRoot = WM.mediaRootDir(f.a.dir);
  assert.ok(saved1.path.startsWith(path.join(mediaRoot, '20261209') + path.sep), '存于 phone-media/YYYYMMDD/');
  assert.match(path.basename(saved1.path), /^[0-9a-f]{24}\.png$/, '使用随机安全文件名，不信任原始文件名');
  assert.equal(f.prompts[0].text.includes(WM.DEFAULT_IMAGE_PROMPT), true);
  assert.equal(f.prompts[0].text.includes(saved1.path), true);
  assert.equal(f.prompts[0].text.includes('SECRET_CODE_1'), false, '绝不向模型暴露分享访问码');

  // 2) 1 秒内连发第二张无配文截图：因附件路径不同，绝不被 twin 合并！
  f.tick(1000);
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: { text: imgTag2, toolSessionId: 'TS-DM-1', sendUserAccount: 'a00111111', messageId: 'm-img-2', imGroupId: '' },
  });
  await settleIo();
  assert.equal(f.a.chat().length, 2, '连发两张无配文截图不得被 twin 误合并');
  assert.notEqual(f.a.chat()[0].attachments[0].path, f.a.chat()[1].attachments[0].path);

  // 3) 图文混发（保留多行提问，不覆写为默认提问）
  f.tick(5000);
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: {
      text: `帮我看下这个崩溃\n重点查第 2 行 ${imgTag1}`,
      toolSessionId: 'TS-DM-1',
      sendUserAccount: 'a00111111',
      messageId: 'm-img-3',
      imGroupId: '',
    },
  });
  await settleIo();
  const c3 = f.a.chat().at(-1);
  assert.equal(c3.q, '帮我看下这个崩溃\n重点查第 2 行');
  assert.equal(c3.attachments.length, 1);

  // 4) 答完回发原私聊
  f.ws.sent.length = 0;
  f.a.phone.settle({ id: chats1[0].id, state: 'done', a: '截图显示端口被占用，建议重启服务。' });
  await f.a.phone.outbox;
  assert.equal(f.ws.sent[0].toolSessionId, 'TS-DM-1');
  assert.match(f.ws.sent[0].event.properties.content, /端口被占用/);
});

test('非本人账号（陌生人 / 跨前缀冒充 / 未登录）发图片与结构化附件：100% 零下载、零落盘、零提问', async t => {
  const f = makeServiceFixture(t);
  const imgTag = '/:um_begin{https://clouddrive.example.com/f/stranger1|Img|33|s.png|0|100;100;CODE|}/:um_end';

  // 陌生人发 /:um_begin 与结构化 imageUrl 与内联 dataBase64
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: {
      text: imgTag,
      imageUrl: 'https://media.example.com/stranger.png',
      attachments: [{ type: 'image', name: 'inline.png', dataBase64: PNG_BYTES.toString('base64') }],
      toolSessionId: 'TS-EVIL',
      sendUserAccount: 'x99999999',
      messageId: 'm-evil-1',
    },
  });
  // 外包前缀跨号冒充
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: {
      text: imgTag,
      toolSessionId: 'TS-EVIL-2',
      sendUserAccount: 'wx00111111',
      messageId: 'm-evil-2',
    },
  });
  await settleIo();
  assert.equal(f.fetchCalls.length, 0, '非本人账号严禁发起任何网络下载');
  assert.equal(f.a.chat().length, 0);
  assert.equal(fs.existsSync(WM.mediaRootDir(f.a.dir)), false, '不得创建 phone-media 目录');

  // 未登录状态：即使发送者与缓存 owner 同号也不下载
  const offline = makeServiceFixture(t, { ownerUid: '' });
  offline.a.bot.save({ owner: 'a00111111' });
  offline.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: { text: imgTag, toolSessionId: 'TS-OFF', sendUserAccount: 'a00111111', messageId: 'm-off-1' },
  });
  await settleIo();
  assert.equal(offline.fetchCalls.length, 0, '未确认登录在线时严禁下载');
  assert.equal(offline.a.chat().length, 0);

  // welink-media 自身双重锁
  const directBlock = await WM.fetchPhoneAttachments(
    [{ link: 'https://clouddrive.example.com/f/x', kind: 'image', filename: 'a.png' }],
    { kind: 'direct', isOwner: false, assistantDir: f.a.dir, domain: 'example.com', fetchImpl: () => { throw new Error('must not fetch'); } },
  );
  assert.equal(directBlock.blocked, true);
  assert.equal(directBlock.items.length, 0);
});

test('群聊 receiveGroup 100% 纯文本零下载：即便管理员在白名单群 @助手 发图或结构化附件也绝不下载', async t => {
  const f = makeServiceFixture(t, {
    groupAccess: { enabled: true, enabledGroups: ['900001'], admins: ['a00111111'] },
  });
  const imgTag = '/:um_begin{https://clouddrive.example.com/f/grpimg|Img|4096|chart.png|0|640;480;GRP_SECRET|md5:001122}/:um_end';

  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: {
      text: `@测试助手\u2005看下这个 ${imgTag}`,
      imageUrl: 'https://media.example.com/grp-direct.png',
      attachments: [{ type: 'image', name: 'grp.png', dataBase64: PNG_BYTES.toString('base64') }],
      toolSessionId: 'TS-GRP-1',
      sendUserAccount: 'a00111111',
      imGroupId: '900001#dig_a00111111_rand',
      assistantAccount: 'dig_a00111111_rand',
      messageId: 'm-grp-1',
      extParameters: {
        businessExtParam: { imGroupId: '900001', businessMessageId: 'BIZ-G1' },
        platformExtParam: { businessSessionType: 'group', businessSessionId: '900001#dig_a00111111_rand' },
      },
    },
  });
  await settleIo();

  assert.equal(f.fetchCalls.length, 0, '群聊严禁下载任何媒体');
  assert.equal(fs.existsSync(WM.mediaRootDir(f.a.dir)), false, '群聊不得在磁盘写入任何媒体文件');
  assert.equal(f.groupInterfaceCalls.length, 1, '群聊仍正常走零工具纯文本问答');
  const sentPrompt = f.groupInterfaceCalls[0].messages.map(m => m.content).join('\n');
  assert.match(sentPrompt, /\[图片附件: chart\.png \(4\.0 KB\)\]/);
  assert.equal(sentPrompt.includes('GRP_SECRET'), false);

  // welink-media 自身双重锁拦截 kind=group
  const grpBlock = await WM.fetchPhoneAttachments(
    [{ link: 'https://clouddrive.example.com/f/x', kind: 'image', filename: 'a.png', dataBase64: PNG_BYTES.toString('base64') }],
    { kind: 'group', isOwner: true, assistantDir: f.a.dir, domain: 'example.com', fetchImpl: () => { throw new Error('must not fetch'); } },
  );
  assert.equal(grpBlock.blocked, true);
  assert.equal(grpBlock.items.length, 0);
});

test('SSRF 与重定向与 IP 护栏：动态公司域名零硬编码、拦截外域/非HTTPS/裸IP/元数据IP/恶跳转，放行公司域内合法重定向', async t => {
  // 静态断言：welink-media.js 绝不硬编码公司域名
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'welink-media.js'), 'utf8');
  const { DEFAULT_DOMAIN } = require('../core/company-domain');
  if (DEFAULT_DOMAIN) {
    assert.equal(src.toLowerCase().includes(DEFAULT_DOMAIN.toLowerCase()), false, 'welink-media.js 不得硬编码公司域名');
  }

  // 动态通过 company-domain 解析域名
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-dom-'));
  t.after(() => fs.rmSync(tmpDataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmpDataDir, 'company-domain.json'), JSON.stringify({ domain: 'corp.example.test', from: 'cache' }));
  assert.equal(WM.resolveCompanyDomain({ dataDir: tmpDataDir }), 'corp.example.test');

  // 危险 URL 拦截矩阵
  const badUrls = [
    ['http://clouddrive.example.com/f/a', 'NON_HTTPS'],
    ['file:///C:/Windows/win.ini', 'NON_HTTPS'],
    ['javascript:alert(1)', 'INVALID_URL'],
    ['https://evil.com/shot.png', 'DISALLOWED_HOST'],
    ['https://example.com.evil.com/shot.png', 'DISALLOWED_HOST'],
    ['https://badexample.com/shot.png', 'DISALLOWED_HOST'],
    ['https://example.com/shot.png', 'DISALLOWED_HOST'],
    ['https://127.0.0.1/shot.png', 'DISALLOWED_HOST'],
    ['https://169.254.169.254/latest/meta-data', 'DISALLOWED_HOST'],
    ['https://10.0.0.1/shot.png', 'DISALLOWED_HOST'],
    ['https://[::1]/shot.png', 'DISALLOWED_HOST'],
    ['https://localhost/shot.png', 'DISALLOWED_HOST'],
    ['https://user:pass@media.example.test/shot.png', 'UNSAFE_URL'],
    ['https://evil.com\\@media.example.test/shot.png', 'UNSAFE_URL'],
    ['https://media.example.com:8443/shot.png', 'UNSAFE_PORT'],
    ['https://media.example.com./shot.png', 'DISALLOWED_HOST'],
  ];
  for (const [u, expected] of badUrls) {
    const r = WM.validateMediaUrl(u, 'example.com');
    assert.equal(r.ok, false, `应拦截 ${u}`);
    assert.equal(r.code, expected, `${u} 期望 ${expected}，实得 ${r.code}`);
  }
  assert.equal(WM.validateMediaUrl('https://clouddrive.example.com/f/abc123', '').ok, false, '未知公司域 fail-closed');
  assert.equal(WM.validateMediaUrl('https://clouddrive.example.com/f/abc123', 'example.com').ok, true);

  // 危险 IP 检测（回环、未指定、链路本地、云元数据、IPv4 映射 IPv6、NAT64）
  for (const ip of ['127.0.0.1', '127.255.0.1', '0.0.0.0', '169.254.169.254', '169.254.0.1', '100.100.100.200', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::169.254.169.254', 'fd00:ec2::254']) {
    assert.equal(WM.isBlockedIp(ip), true, `应拦截危险 IP ${ip}`);
  }
  // 公司内网合法域解析到企业内网段允许（裸 IP 已被 validateMediaUrl 拦死）
  assert.equal(WM.isBlockedIp('10.20.30.40'), false);
  assert.equal(WM.isBlockedIp('172.16.1.10'), false);
  assert.equal(WM.isBlockedIp('192.168.1.10'), false);

  // DNS 重绑定到回环 / 元数据 IP：绝不发出 HTTP 请求
  let fetched = 0;
  const rebind = await WM.fetchSafeHttpsMedia('https://media.example.com/a.png', {
    companyDomain: 'example.com',
    resolveDns: async () => [{ address: '169.254.169.254', family: 4 }],
    fetchImpl: async () => { fetched += 1; return makeResponse(PNG_BYTES); },
  });
  assert.equal(rebind.ok, false);
  assert.equal(rebind.code, 'BLOCKED_IP');
  assert.equal(fetched, 0);

  // 重定向到非公司域：第二跳被拦，不请求 evil.com
  const visited = [];
  const badRedir = await WM.fetchSafeHttpsMedia('https://media.example.com/start.png', {
    companyDomain: 'example.com',
    resolveDns: async () => [{ address: '10.1.2.3', family: 4 }],
    fetchImpl: async url => {
      visited.push(url);
      return makeResponse('', { status: 302, headers: { location: 'https://evil.com/steal.png' } });
    },
  });
  assert.equal(badRedir.ok, false);
  assert.equal(badRedir.code, 'REDIRECT_BLOCKED');
  assert.deepEqual(visited, ['https://media.example.com/start.png']);

  // 重定向到解析为 127.0.0.1 的子域：拦截
  const badIpRedir = await WM.fetchSafeHttpsMedia('https://media.example.com/start.png', {
    companyDomain: 'example.com',
    resolveDns: async host => (host === 'loop.example.com' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.1.2.3', family: 4 }]),
    fetchImpl: async () => makeResponse('', { status: 302, headers: { location: 'https://loop.example.com/secret' } }),
  });
  assert.equal(badIpRedir.ok, false);
  assert.equal(badIpRedir.code, 'REDIRECT_BLOCKED_IP');

  // 重定向超过 3 跳：拦截
  const tooMany = await WM.fetchSafeHttpsMedia('https://media.example.com/h0', {
    companyDomain: 'example.com',
    resolveDns: async () => [{ address: '10.1.2.3', family: 4 }],
    fetchImpl: async url => makeResponse('', { status: 302, headers: { location: `${url}x` } }),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'TOO_MANY_REDIRECTS');

  // 合法公司域内 302 重定向（media.example.com -> cdn.example.com）：成功
  const okRedir = await WM.fetchSafeHttpsMedia('https://media.example.com/start.png', {
    companyDomain: 'example.com',
    resolveDns: async () => [{ address: '10.1.2.3', family: 4 }],
    fetchImpl: async url => (url.includes('start.png')
      ? makeResponse('', { status: 302, headers: { location: 'https://cdn.example.com/real.png' } })
      : makeResponse(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })),
  });
  assert.equal(okRedir.ok, true);
  assert.deepEqual(okRedir.buffer, PNG_BYTES);
});

test('超 15MB（元数据/Content-Length/流式分块/Base64）、不支持类型/视频、魔数伪装、HTML 登录页与路径穿越拦截', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dnsOk = async () => [{ address: '10.1.2.3', family: 4 }];

  // 1) 元数据超 15MB 预检即拦（零网络请求）
  let netCalls = 0;
  const rMetaBig = await WM.fetchPhoneAttachments(
    [{ link: 'https://media.example.com/huge.png', kind: 'image', filename: 'huge.png', size: WM.MAX_FILE_BYTES + 1 }],
    { kind: 'direct', isOwner: true, assistantDir: dir, domain: 'example.com', resolveDns: dnsOk, fetchImpl: async () => { netCalls += 1; return makeResponse(PNG_BYTES); } },
  );
  assert.equal(rMetaBig.items.length, 0);
  assert.equal(rMetaBig.errors[0].code, 'TOO_LARGE');
  assert.match(rMetaBig.errors[0].reason, /15MB/);
  assert.equal(netCalls, 0);

  // 2) Content-Length 超 15MB 拦截
  const rClBig = await WM.fetchSafeHttpsMedia('https://media.example.com/big.png', {
    companyDomain: 'example.com',
    resolveDns: dnsOk,
    fetchImpl: async () => makeResponse(PNG_BYTES, { status: 200, headers: { 'content-length': String(WM.MAX_FILE_BYTES + 100) } }),
  });
  assert.equal(rClBig.ok, false);
  assert.equal(rClBig.code, 'TOO_LARGE');

  // 3) 流式分块响应谎报长度、实际超上限立即中止且不落盘
  const streamResp = makeStreamingResponse([Buffer.alloc(600), Buffer.alloc(600), Buffer.alloc(600)], { status: 200 });
  const rStreamBig = await WM.fetchSafeHttpsMedia('https://media.example.com/stream.log', {
    companyDomain: 'example.com',
    resolveDns: dnsOk,
    maxBytes: 1000,
    fetchImpl: async () => streamResp,
  });
  assert.equal(rStreamBig.ok, false);
  assert.equal(rStreamBig.code, 'TOO_LARGE');
  assert.equal(streamResp.cancelled, true, '流超限时应立即取消读取');

  // 4) 内联 Base64 超限拦截
  const rB64Big = await WM.fetchPhoneAttachments(
    [{ kind: 'file', filename: 'big.txt', dataBase64: Buffer.alloc(2000, 0x41).toString('base64') }],
    { kind: 'direct', isOwner: true, assistantDir: dir, domain: 'example.com', maxBytes: 1000 },
  );
  assert.equal(rB64Big.items.length, 0);
  assert.equal(rB64Big.errors[0].code, 'TOO_LARGE');

  // 5) 视频 / 非白名单扩展名 / 伪装二进制 / HTML 登录页
  const badPayloads = [
    [{ link: 'https://media.example.com/v.mp4', mediaType: 'Video', filename: 'v.mp4' }, PNG_BYTES, 'image/png', 'UNSUPPORTED_MEDIA'],
    [{ link: 'https://media.example.com/a.exe', kind: 'file', filename: 'a.exe' }, EXE_BYTES, 'application/octet-stream', 'UNSUPPORTED_EXT'],
    [{ link: 'https://media.example.com/x.svg', kind: 'file', filename: 'x.svg' }, Buffer.from('<svg/>'), 'image/svg+xml', 'UNSUPPORTED_EXT'],
    [{ link: 'https://media.example.com/fake.log', kind: 'file', filename: 'fake.log' }, EXE_BYTES, 'text/plain', 'UNSUPPORTED_BINARY'],
    [{ link: 'https://media.example.com/fake.png', kind: 'image', filename: 'fake.png' }, MP4_BYTES, 'image/png', 'UNSUPPORTED_BINARY'],
    [{ link: 'https://media.example.com/login.png', kind: 'image', filename: 'login.png' }, HTML_BYTES, 'text/html', 'HTML_RESPONSE'],
  ];
  for (const [att, buf, ct, code] of badPayloads) {
    const res = await WM.fetchPhoneAttachments([att], {
      kind: 'direct',
      isOwner: true,
      assistantDir: dir,
      domain: 'example.com',
      resolveDns: dnsOk,
      fetchImpl: async () => makeResponse(buf, { status: 200, headers: { 'content-type': ct } }),
    });
    assert.equal(res.items.length, 0, `${att.filename} 应被拒绝`);
    assert.equal(res.errors[0].code, code, `${att.filename} 期望 ${code}，实得 ${res.errors[0].code}`);
  }

  // 6) 文件名路径穿越拦截（零落盘）
  for (const badName of ['../../evil.png', '..\\..\\secret.txt', 'C:\\Windows\\a.log', 'dir/sub.png', 'a\0b.png', '..']) {
    const res = await WM.fetchPhoneAttachments(
      [{ kind: 'image', filename: badName, dataBase64: PNG_BYTES.toString('base64') }],
      { kind: 'direct', isOwner: true, assistantDir: dir, domain: 'example.com' },
    );
    assert.equal(res.items.length, 0, `路径穿越文件名 ${JSON.stringify(badName)} 应被拦截`);
    assert.equal(res.errors[0].code, 'PATH_TRAVERSAL');
  }

  // 7) service.ask() 越界路径 / 符号链接 / 非白名单扩展名二次校验拦截
  const svc = makeServiceFixture(t);
  const outsideFile = path.join(svc.root, 'outside.txt');
  fs.writeFileSync(outsideFile, 'secret', 'utf8');
  assert.throws(() => svc.a.ask('看图', { via: 'phone', attachments: [{ path: outsideFile }] }), /phone-media|不存在/);
  const dayDir = path.join(WM.mediaRootDir(svc.a.dir), '20261209');
  fs.mkdirSync(dayDir, { recursive: true });
  const badExtFile = path.join(dayDir, 'bad.exe');
  fs.writeFileSync(badExtFile, 'not allowed', 'utf8');
  assert.throws(() => svc.a.ask('看图', { via: 'phone', attachments: [{ path: badExtFile }] }), /扩展名/);
  assert.throws(() => svc.a.ask('看图', { via: 'phone', attachments: [{ path: path.join(dayDir, '..', '..', 'settings.json') }] }), /越出|不存在/);
});

test('多格式白名单（JPG/WebP/GIF/TXT/LOG/MD/JSON/CSV/PDF）+ 单条 4 附件上限 + 部分失败友好提示 + 无附件非文字保留原提示', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-formats-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 白名单全格式内联校验落盘
  const samples = [
    ['a.jpg', 'image', JPEG_BYTES, '.jpg'],
    ['b.webp', 'image', WEBP_BYTES, '.webp'],
    ['c.gif', 'image', GIF_BYTES, '.gif'],
    ['d.pdf', 'file', PDF_BYTES, '.pdf'],
    ['e.txt', 'file', Buffer.from('hello log\n', 'utf8'), '.txt'],
    ['f.log', 'file', Buffer.from('[ERROR] ECONNREFUSED\n', 'utf8'), '.log'],
    ['g.md', 'file', Buffer.from('# Title\nbody\n', 'utf8'), '.md'],
    ['h.json', 'file', Buffer.from('{"ok":false,"err":500}', 'utf8'), '.json'],
    ['i.csv', 'file', Buffer.from('k,v\na,1\n', 'utf8'), '.csv'],
  ];
  for (const [name, kind, buf, expectedExt] of samples) {
    const r = await WM.fetchPhoneAttachments(
      [{ filename: name, kind, dataBase64: buf.toString('base64') }],
      { kind: 'direct', isOwner: true, assistantDir: dir, domain: 'example.com' },
    );
    assert.equal(r.items.length, 1, `${name} 应通过校验`);
    assert.equal(r.items[0].ext, expectedExt);
  }

  // 单条 6 张图：只收前 4 张并回发友好提示
  const f = makeServiceFixture(t);
  const six = Array.from({ length: 6 }, (_, i) => `/:um_begin{https://clouddrive.example.com/f/p${i}|Img|33|p${i}.png|0|10;10;C${i}|}/:um_end`).join(' ');
  f.ws.frame({ type: 'invoke', action: 'chat', payload: { text: six, toolSessionId: 'TS-SIX', sendUserAccount: 'a00111111', messageId: 'm-six' } });
  await settleIo();
  await f.a.phone.outbox;
  assert.equal(f.a.chat().length, 1);
  assert.equal(f.a.chat()[0].attachments.length, 4, '单条消息硬上限 4 个附件');
  assert.ok(f.ws.sent.some(fr => /最多处理 4 个附件.*忽略其余 2 个/.test(fr.event?.properties?.content || '')));

  // 纯视频失败：给出具体友好提示（不再一刀切 NON_TEXT_HINT）
  f.ws.sent.length = 0;
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: {
      text: '/:um_begin{https://clouddrive.example.com/f/vid1|Video|5000|demo.mp4|0|;;VC|}/:um_end',
      toolSessionId: 'TS-VID',
      sendUserAccount: 'a00111111',
      messageId: 'm-vid',
    },
  });
  await settleIo();
  await f.a.phone.outbox;
  assert.match(f.ws.sent[0].event.properties.content, /暂不支持.*视频/);
  assert.notEqual(f.ws.sent[0].event.properties.content, NON_TEXT_HINT);

  // 无附件的纯未知非文字消息：保持与旧测试兼容的 NON_TEXT_HINT
  f.ws.sent.length = 0;
  await f.a.phone.receive({ text: '', nonText: true, sender: 'a00111111', entry: 'direct:a00111111' });
  await f.a.phone.outbox;
  assert.equal(f.ws.sent[0].event.properties.content, NON_TEXT_HINT);
});

test('CloudDrive 分享链接通过本机 welink-cli 安全拉取：验证参数、隔离暂存清理与防注入', async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-cli-dl-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const argLog = path.join(work, 'args.json');
  const fakeCli = path.join(work, 'welink-cli-fake.js');
  fs.writeFileSync(fakeCli, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argLog)}, JSON.stringify(args), 'utf8');
const outIdx = args.indexOf('--output');
const outDir = outIdx >= 0 ? args[outIdx + 1] : '.';
const png = Buffer.from(${JSON.stringify([...PNG_BYTES])});
fs.writeFileSync(path.join(outDir, 'remote_shot.png'), png);
process.stdout.write('Download succeeded\\n');
`, 'utf8');

  const f = makeServiceFixture(t, { cliPath: fakeCli, fetchImpl: async () => { throw new Error('应优先走 welink-cli，不走 HTTPS 直连'); } });
  const shareTag = '/:um_begin{https://clouddrive.example.com/f/abc987|Img|33|bug.png|0|800;600;ACC_9988|md5:1234}/:um_end';
  f.ws.frame({ type: 'invoke', action: 'chat', payload: { text: shareTag, toolSessionId: 'TS-CLI', sendUserAccount: 'a00111111', messageId: 'm-cli-1' } });
  await settleIo(60);
  // 等待子进程结束
  for (let i = 0; i < 40 && f.a.chat().length === 0; i += 1) await new Promise(r => setTimeout(r, 50));

  assert.equal(f.a.chat().length, 1);
  const cliArgs = JSON.parse(fs.readFileSync(argLog, 'utf8'));
  assert.equal(cliArgs[0], 'onebox');
  assert.equal(cliArgs[1], 'file-share-link-download');
  assert.equal(cliArgs[2], '--link');
  assert.equal(cliArgs[3], 'https://clouddrive.example.com/f/abc987');
  assert.equal(cliArgs[4], '--plain-access-code');
  assert.equal(cliArgs[5], 'ACC_9988');
  assert.equal(cliArgs.includes('--force'), true);

  const saved = f.a.chat()[0].attachments[0];
  assert.equal(saved.source, 'welink-cli');
  assert.deepEqual(fs.readFileSync(saved.path), PNG_BYTES);

  // 隔离暂存目录 .staging-* 必须已清理
  const topEntries = fs.readdirSync(WM.mediaRootDir(f.a.dir));
  assert.equal(topEntries.some(n => n.startsWith('.staging-')), false, '临时暂存目录应已删除');

  // 禁止 - 开头的 accessCode 参数注入
  const inj = await WM.downloadViaWelinkCli('https://clouddrive.example.com/f/abc987', '--evil-flag', {
    mediaRoot: WM.mediaRootDir(f.a.dir),
    companyDomain: 'example.com',
    cliPath: fakeCli,
    resolveDns: async () => [{ address: '10.1.2.3', family: 4 }],
  });
  assert.equal(inj.ok, false);
  assert.equal(inj.code, 'INVALID_ACCESS_CODE');
});

test('phone-media 缓存自动淘汰：24 小时过期清理 + 总大小超上限淘汰最旧文件 + 清理空日期目录', async t => {
  assert.equal(WM.CACHE_MAX_AGE_MS, 24 * 60 * 60 * 1000);
  assert.equal(WM.CACHE_MAX_BYTES, 100 * 1024 * 1024);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = WM.mediaRootDir(dir);
  const baseNow = Date.parse('2026-12-09T14:00:00+08:00');

  // 1) 制造 25 小时前的旧目录与旧文件
  const oldDay = path.join(root, '20261208');
  fs.mkdirSync(oldDay, { recursive: true });
  const expiredFile = path.join(oldDay, 'expired.png');
  fs.writeFileSync(expiredFile, PNG_BYTES);
  const oldTime = (baseNow - 25 * 3600 * 1000) / 1000;
  fs.utimesSync(expiredFile, oldTime, oldTime);

  // 2) 制造当天 3 个较新文件（各 400 字节），按时间递增
  const curDay = path.join(root, '20261209');
  fs.mkdirSync(curDay, { recursive: true });
  const recentFiles = [];
  for (let i = 0; i < 3; i += 1) {
    const p = path.join(curDay, `f${i}.txt`);
    fs.writeFileSync(p, Buffer.alloc(400, 0x41 + i));
    const ts = (baseNow - (3 - i) * 3600 * 1000) / 1000;
    fs.utimesSync(p, ts, ts);
    recentFiles.push(p);
  }

  // 3) 通过写入新附件触发自动淘汰（设 cacheMaxBytes=900：3*400 + ~33 = 1233 > 900 -> 应清理过期文件 + 最旧的 f0）
  const res = await WM.fetchPhoneAttachments(
    [{ kind: 'image', filename: 'fresh.png', dataBase64: PNG_BYTES.toString('base64') }],
    {
      kind: 'direct',
      isOwner: true,
      assistantDir: dir,
      domain: 'example.com',
      now: () => baseNow,
      cacheMaxBytes: 900,
    },
  );
  assert.equal(res.items.length, 1);
  assert.equal(fs.existsSync(expiredFile), false, '超过 24 小时的文件应被淘汰');
  assert.equal(fs.existsSync(oldDay), false, '空旧日期目录应被清理');
  assert.equal(fs.existsSync(recentFiles[0]), false, '超总大小上限时最旧文件 f0 应被淘汰');
  assert.equal(fs.existsSync(recentFiles[1]), true, '较新文件 f1 应保留');
  assert.equal(fs.existsSync(recentFiles[2]), true, '较新文件 f2 应保留');
  assert.equal(fs.existsSync(res.items[0].path), true, '刚写入的新附件应保留');
  assert.ok(res.cacheStats.removedByAge >= 1);
  assert.ok(res.cacheStats.removedBySize >= 1);
  assert.ok(res.cacheStats.remainingBytes <= 900);
});

test('工具循环手动开启时：带附件的手机提问自动改用支持看图的助理会话（legacy），文字提问照常', async t => {
  const toolLoopCalls = [];
  const f = makeServiceFixture(t, {
    featureRuntime: {
      MODE_LABELS: { pty: '终端', card: '卡片' },
      resolveRuntime: feat => ({ feature: feat, mode: 'toolloop', chain: ['pty'], manual: true, source: 'company', model: '' }),
      runToolLoop: async opts => { toolLoopCalls.push(opts); return { ok: true, text: '纯文字走工具循环', steps: [], actions: [] }; },
    },
  });
  // 给 service 挂最小 tools 使其具备进入 tryToolLoop 的条件
  f.a.tools = { start: async () => ({}), listening: () => true, close: () => {}, invoke: async () => ({}), rows: () => [], manageable: () => true };

  // 带图片附件：自动降级到多模态助理会话（createSession + sendPrompt）
  const imgTag = '/:um_begin{https://clouddrive.example.com/f/tl1|Img|33|tl.png|0|10;10;C1|}/:um_end';
  f.ws.frame({ type: 'invoke', action: 'chat', payload: { text: `看图 ${imgTag}`, toolSessionId: 'TS-TL', sendUserAccount: 'a00111111', messageId: 'm-tl-1' } });
  await settleIo(60);
  assert.equal(toolLoopCalls.length, 0, '带附件提问不应走纯文本 toolloop');
  assert.equal(f.prompts.length, 1, '带附件提问应进入支持看图的助理会话');
  assert.match(f.a.chat()[0].runtimeNotice || '', /支持看图/);

  // 对比：纯文字提问照常走工具循环
  f.a.lanes.chat.job = null;
  f.tick(5000);
  f.ws.frame({ type: 'invoke', action: 'chat', payload: { text: '你好', toolSessionId: 'TS-TL', sendUserAccount: 'a00111111', messageId: 'm-tl-2' } });
  await settleIo(60);
  assert.equal(toolLoopCalls.length, 1, '纯文字提问仍按用户设置走工具循环');
});

test('结构化入站帧附件提取（dataUrl / payload.attachments / 旧式 ;w:120;h:120; /:um_begin）全覆盖', async t => {
  const legacyUm = B.extractAndFormatRichMedia('/:um_begin{https://img.example.com/x/0a1b;w:120;h:120;}/:um_end');
  assert.equal(legacyUm.attachments.length, 1);
  assert.equal(legacyUm.attachments[0].link, 'https://img.example.com/x/0a1b');
  assert.equal(legacyUm.attachments[0].kind, 'image');
  assert.equal(legacyUm.plainText, '');

  const withCdn = B.extractAndFormatRichMedia('报错 /:um_begin{https://clouddrive.example.com/f/c1|Img|33|e.png|0|1;1;AC|md5:abc;cdnUrl:https://cdn.example.com/e.png}/:um_end');
  assert.equal(withCdn.attachments[0].cdnUrl, 'https://cdn.example.com/e.png');
  assert.equal(withCdn.plainText.trim(), '报错');

  const f = makeServiceFixture(t, { fetchImpl: async () => { throw new Error('内联载荷不应触发网络'); } });
  const dataUrl = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: {
      text: '',
      attachments: [{ type: 'image', name: 'inline_err.png', dataUrl }],
      toolSessionId: 'TS-INL',
      sendUserAccount: 'a00111111',
      messageId: 'm-inl-1',
    },
  });
  await settleIo();
  assert.equal(f.a.chat().length, 1);
  assert.equal(f.a.chat()[0].q, WM.DEFAULT_IMAGE_PROMPT);
  assert.equal(f.a.chat()[0].attachments[0].source, 'inline');
  assert.deepEqual(fs.readFileSync(f.a.chat()[0].attachments[0].path), PNG_BYTES);
});

test('授权 extraIds 发图放行 + 部分失败通知 + 纯文件/混合默认提问 + 目录联接防越界与防误删', async t => {
  // 1) extraIds 授权工号发图
  const f = makeServiceFixture(t, { extraIds: ['00222222'] });
  const imgTag = '/:um_begin{https://clouddrive.example.com/f/ex1|Img|33|ex.png|0|10;10;EX_SECRET|}/:um_end';
  const bigTag = `/:um_begin{https://clouddrive.example.com/f/ex2|File|${WM.MAX_FILE_BYTES + 10}|huge.log|0|;;BIG_SEC|}/:um_end`;
  f.a.bot.save({ owner: 'a00111111' });
  f.ws.frame({
    type: 'invoke',
    action: 'chat',
    payload: { text: `${imgTag} ${bigTag}`, toolSessionId: 'TS-EX', sendUserAccount: 'b00222222', messageId: 'm-ex-1' },
  });
  await settleIo();
  await f.a.phone.outbox;
  assert.equal(f.a.chat().length, 1, '已授权 extraIds 应放行拉取有效附件');
  assert.equal(f.a.chat()[0].attachments.length, 1);
  assert.ok(f.ws.sent.some(fr => /已收到 1 个附件.*15MB/.test(fr.event?.properties?.content || '')), '部分失败应友好告知用户');
  const phoneLogJson = JSON.stringify(f.a.phone.state().log);
  assert.equal(phoneLogJson.includes('EX_SECRET') || phoneLogJson.includes('BIG_SEC'), false, '往来日志不得泄露访问码');

  // 2) 默认提问区分纯图片 / 纯文件 / 图文混合
  assert.equal(WM.defaultPromptForAttachments([{ kind: 'image' }]), WM.DEFAULT_IMAGE_PROMPT);
  assert.equal(WM.defaultPromptForAttachments([{ kind: 'file' }]), WM.DEFAULT_FILE_PROMPT);
  assert.equal(WM.defaultPromptForAttachments([{ kind: 'image' }, { kind: 'file' }]), WM.DEFAULT_MIXED_PROMPT);

  // 3) 目录联接（junction）指到外部目录：validateLocalAttachment 必须拦截，pruneMediaCache 绝不删除外部金丝雀文件
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-junc-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const outsideDir = path.join(sandbox, 'outside');
  const assistantDir = path.join(sandbox, 'assistant');
  const mediaRoot = WM.mediaRootDir(assistantDir);
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(mediaRoot, { recursive: true });
  const canary = path.join(outsideDir, 'canary.txt');
  fs.writeFileSync(canary, 'do-not-delete', 'utf8');
  const veryOld = (Date.now() - 48 * 3600 * 1000) / 1000;
  fs.utimesSync(canary, veryOld, veryOld);
  const linkDir = path.join(mediaRoot, '20261201');
  fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = path.join(linkDir, 'canary.txt');
  assert.equal(WM.validateLocalAttachment({ path: escaped }, assistantDir).ok, false, '经 junction 逃逸出 phone-media 必须拦截');
  WM.pruneMediaCache(assistantDir, { now: Date.now() });
  assert.equal(fs.existsSync(canary), true, '缓存淘汰绝不能跟随 symlink/junction 删除外部文件');
});
