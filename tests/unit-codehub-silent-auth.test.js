'use strict';
// CodeHub 免无头浏览器静默鉴权、Issue 直连优先 + Edge 兜底、OpenX 极速换票、CodeHub-CLI 安装器全量单测（2026-12-08）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const silentMod = require('../core/codehub-silent-auth');
const cliInstall = require('../core/codehub-cli-install');
const { createOpenxIssueSubmitter } = require('../main/openx-issue-submitter');
const { createOpenxCredential } = require('../main/openx-credential');
const tokenCache = require('../main/openx-token-cache');

const ORIGIN = 'https://codehub.example.invalid';
const OPENX_ORIGIN = 'https://openx.example.invalid';
const CFG = {
  projectId: 2052251,
  origin: ORIGIN,
  repoUrl: `${ORIGIN}/g/r`,
  issuesUrl: `${ORIGIN}/g/r/issues`,
  newIssueUrl: `${ORIGIN}/g/r/issues/new`,
};

function makeFakeDpapiCipher(payloadText) {
  return Buffer.concat([silentMod.DPAPI_HEADER, Buffer.from(payloadText, 'utf8')]).toString('base64');
}

function makeFakeDecryptor() {
  return async ciphertext => {
    const raw = Buffer.from(ciphertext, 'base64');
    assert.ok(raw.subarray(0, silentMod.DPAPI_HEADER.length).equals(silentMod.DPAPI_HEADER));
    return raw.subarray(silentMod.DPAPI_HEADER.length).toString('utf8');
  };
}

function makeTempCredFile(t, obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-silent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.credentials.json');
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  return { dir, file };
}

function jsonResp(status, obj) {
  return {
    status,
    ok: status >= 200 && status < 300,
    type: 'basic',
    headers: { get: k => (String(k).toLowerCase() === 'content-type' ? 'application/json' : '') },
    text: async () => JSON.stringify(obj),
  };
}

function buildMinimalTgz(files) {
  const blocks = [];
  for (const [name, contentBuf] of Object.entries(files)) {
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(name, 'utf8').copy(hdr, 0, 0, Math.min(100, Buffer.byteLength(name)));
    Buffer.from('0000755\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(contentBuf.length.toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = 0x30; // '0' regular file
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(hdr, 148);
    blocks.push(hdr);
    blocks.push(contentBuf);
    const pad = (512 - (contentBuf.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test('多级免浏览器凭据链：CodeAgent DPAPI 解密 xAuthToken 直连创建 Issue，并缓存免重复 /user 校验', async t => {
  const nowMs = Date.parse('2026-12-08T16:00:00Z');
  const { file } = makeTempCredFile(t, {
    idaasOAuth: {
      xAuthToken: makeFakeDpapiCipher('tok_cac_idaas_valid'),
      xAuthExpires: nowMs + 2 * 24 * 3600 * 1000,
      mtoken: makeFakeDpapiCipher('should_never_be_touched'),
    },
  });
  const calls = [];
  let decryptCalls = 0;
  const auth = silentMod.createCodehubSilentAuth({
    env: {},
    now: () => nowMs,
    credentialFileResolver: () => file,
    decryptDpapi: async c => { decryptCalls++; return makeFakeDecryptor()(c); },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/api/v4/user')) {
        assert.equal(init.headers['x-auth-token'], 'tok_cac_idaas_valid');
        return jsonResp(200, { id: 1001, username: 'u_test' });
      }
      if (url.endsWith('/api/v4/projects/2052251/issues') && init.method === 'POST') {
        assert.equal(init.headers['x-auth-token'], 'tok_cac_idaas_valid');
        return jsonResp(201, { iid: 901, web_url: `${ORIGIN}/g/r/issues/901` });
      }
      return jsonResp(404, {});
    },
  });

  const cand = auth.probeCandidate({ origin: ORIGIN });
  assert.equal(cand.available, true);
  assert.equal(cand.source, 'codeagent-idaas');

  const r1 = await auth.createIssue({ origin: ORIGIN, projectId: 2052251, title: '标题1', description: '正文1', labels: ['Bug'] });
  assert.equal(r1.ok, true);
  assert.equal(r1.iid, 901);
  assert.equal(r1.via, 'direct-codeagent-idaas');
  assert.equal(decryptCalls, 1, '首次只解密 xAuthToken，绝不碰 mtoken');
  assert.equal(JSON.stringify(r1).includes('tok_cac_idaas_valid'), false, '返回值严禁包含明文令牌');

  // 第二次在校验缓存期内直接发 POST，不再重复解密也不再重复 GET /user
  const r2 = await auth.createIssue({ origin: ORIGIN, projectId: 2052251, title: '标题2', description: '正文2' });
  assert.equal(r2.ok, true);
  assert.equal(decryptCalls, 1);
  assert.equal(calls.filter(c => c.url.endsWith('/api/v4/user')).length, 1);
  assert.equal(calls.filter(c => c.method === 'POST').length, 2);
});

test('多级凭据降级：环境变量失效 401 后自动作废并无缝切到 CodeAgent 凭据，且带 labels 403 自动去 labels 重试', async t => {
  const nowMs = Date.parse('2026-12-08T16:00:00Z');
  const { file } = makeTempCredFile(t, {
    devUCOAuth: {
      accessToken: makeFakeDpapiCipher('tok_devuc_good'),
      expiresAt: Math.floor((nowMs + 3600 * 1000) / 1000), // 秒级时间戳自动归一化
    },
  });
  const posts = [];
  const auth = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_TOKEN: 'tok_env_stale' },
    now: () => nowMs,
    credentialFileResolver: () => file,
    decryptDpapi: makeFakeDecryptor(),
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/api/v4/user')) {
        if (init.headers['Private-Token'] === 'tok_env_stale') return jsonResp(401, { message: 'expired' });
        if (init.headers['x-auth-token'] === 'tok_devuc_good') return jsonResp(200, { id: 2002 });
        return jsonResp(401, {});
      }
      if (init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        if (body.labels) return jsonResp(403, { message: 'label forbidden' });
        return jsonResp(201, { iid: 902, web_url: `${ORIGIN}/g/r/issues/902` });
      }
      return jsonResp(404, {});
    },
  });

  const res = await auth.createIssue({ origin: ORIGIN, projectId: 2052251, title: '测试', description: '正文', labels: ['Feature'] });
  assert.equal(res.ok, true);
  assert.equal(res.iid, 902);
  assert.equal(res.via, 'direct-codeagent-devuc');
  assert.equal(posts.length, 2, '带 labels 403 后去 labels 重试一次');
  assert.equal(posts[0].labels, 'Feature');
  assert.equal(posts[1].labels, undefined);
});

test('L3 凭据链：读取 ~/.config/codehub-cli/config.yml 识别 idaas/private-token 并调用 cli auth token', async t => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-home-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const cfgDir = path.join(tmpHome, '.config', 'codehub-cli');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.yml'), [
    'profiles:',
    '  open:',
    `    host: ${ORIGIN}`,
    '    auth_type: private-token',
  ].join('\n'), 'utf8');

  const prof = silentMod.detectCodehubCliProfile(ORIGIN, { env: { USERPROFILE: tmpHome } });
  assert.equal(prof.configured, true);
  assert.equal(prof.headerName, 'Private-Token');

  const auth = silentMod.createCodehubSilentAuth({
    env: { USERPROFILE: tmpHome },
    credentialFileResolver: () => path.join(tmpHome, 'missing.json'),
    cliFinder: () => ({ command: 'C:\\tools\\codehub-cli.exe', argsPrefix: [], source: 'hub-managed' }),
    cliTokenRunner: async () => 'pat_from_cli_999',
    fetchImpl: async (url, init = {}) => {
      assert.equal(init.headers['Private-Token'], 'pat_from_cli_999');
      if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 3003 });
      return jsonResp(201, { iid: 903, web_url: `${ORIGIN}/g/r/issues/903` });
    },
  });
  const r = await auth.createIssue({ origin: ORIGIN, projectId: 2052251, title: 'CLI 凭据', description: '正文' });
  assert.equal(r.ok, true);
  assert.equal(r.iid, 903);
  assert.equal(r.via, 'direct-codehub-cli');
});

test('openx-issue-submitter 集成：免浏览器直连优先（无 Edge 也能提单）；uncertain 绝不回退 Edge；只读 401 安全回退 Edge', async () => {
  // 1) 无 Edge 但有静默凭据：state().canDirectSubmit=true 且直接免浏览器提交成功
  let edgeCalled = 0;
  const silentOk = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_X_AUTH_TOKEN: 'tok_direct_ok' },
    credentialFileResolver: () => '',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/api/v4/projects/2052251') && init.method === 'GET') return jsonResp(200, { id: 2052251 });
      if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 10 });
      if (init.method === 'POST') return jsonResp(201, { iid: 777, web_url: `${ORIGIN}/g/r/issues/777` });
      return jsonResp(404, {});
    },
  });
  const subNoEdge = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: CFG,
    findEdgeFn: () => '',
    runInEdge: async () => { edgeCalled++; return { ok: false, error: 'should not run' }; },
    fetchImpl: async () => jsonResp(200, { id: 2052251 }),
    silentAuth: silentOk,
  });
  const st = await subNoEdge.state();
  assert.equal(st.hasEdge, false);
  assert.equal(st.silentAuthReady, true);
  assert.equal(st.canDirectSubmit, true, '有静默凭据时无需 Edge 也能直提');
  const rOk = await subNoEdge.submit({ title: '直连成功', description: '正文', fingerprint: 'fp-direct-ok' });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.iid, 777);
  assert.equal(rOk.via, 'direct-env-x-auth');
  assert.equal(edgeCalled, 0, '静默直连成功时绝不启动无头 Edge');

  // 2) POST 遇到 503 / 302 / 超时 / 201 缺 iid：100% 判 uncertain，绝不回退 Edge 重发第二单！
  for (const mode of ['503', '302', 'timeout', 'missing-iid']) {
    let fallbackCalls = 0;
    const silentUnc = silentMod.createCodehubSilentAuth({
      env: { CODEHUB_X_AUTH_TOKEN: `tok_unc_${mode}` },
      credentialFileResolver: () => '',
      fetchImpl: async (url, init = {}) => {
        if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 10 });
        if (mode === '503') return jsonResp(503, { message: 'Service Unavailable' });
        if (mode === '302') return { status: 302, ok: false, type: 'opaqueredirect', text: async () => '' };
        if (mode === 'timeout') throw Object.assign(new Error('network down'), { name: 'AbortError' });
        return jsonResp(201, { status: 'accepted' });
      },
    });
    const subUnc = createOpenxIssueSubmitter({
      env: { AI_HUB_OPENX_ISSUE: '1' },
      config: CFG,
      findEdgeFn: () => 'C:\\Edge\\msedge.exe',
      runInEdge: async () => { fallbackCalls++; return { ok: true, value: { stage: 'done', ok: true, iid: 999 } }; },
      silentAuth: silentUnc,
    });
    const r = await subUnc.submit({ title: 'T', description: 'B', fingerprint: 'fp-unc-' + mode });
    assert.equal(r.ok, false);
    assert.equal(r.uncertain, true, `${mode} 必须判 uncertain`);
    assert.equal(r.code, 'uncertain');
    assert.equal(fallbackCalls, 0, `${mode} 绝不能回退 Edge 重发第二单`);
  }

  // 3) 只读 /api/v4/user 返回 401（零 POST 发出）：无缝安全回落原有无头 Edge 并提交成功！
  let edgeFallbackCount = 0;
  const silentExpired = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_X_AUTH_TOKEN: 'tok_expired_1' },
    credentialFileResolver: () => '',
    fetchImpl: async () => jsonResp(401, { message: 'Unauthorized' }),
  });
  const subFallback = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: CFG,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    runInEdge: async () => {
      edgeFallbackCount++;
      return { ok: true, value: { stage: 'done', ok: true, iid: 808, webUrl: `${ORIGIN}/g/r/issues/808` } };
    },
    silentAuth: silentExpired,
  });
  const rFb = await subFallback.submit({ title: '过期回退', description: '正文', fingerprint: 'fp-fb-1' });
  assert.equal(rFb.ok, true);
  assert.equal(rFb.iid, 808);
  assert.equal(edgeFallbackCount, 1, '只读校验 401（零 POST）后无缝回退无头 Edge');

  // 4) 去掉 labels 后仍 403（账号无提单权限）：直接返回 forbidden，不白起 Edge
  let edgeForbidCount = 0;
  const silentForbid = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_X_AUTH_TOKEN: 'tok_forbid_1' },
    credentialFileResolver: () => '',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 10 });
      return jsonResp(403, { message: 'permission denied' });
    },
  });
  const subForbid = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: CFG,
    findEdgeFn: () => 'C:\\Edge\\msedge.exe',
    runInEdge: async () => { edgeForbidCount++; return { ok: false }; },
    silentAuth: silentForbid,
  });
  const rForbid = await subForbid.submit({ title: '无权', description: '正文', fingerprint: 'fp-forbid' });
  assert.equal(rForbid.ok, false);
  assert.equal(rForbid.code, 'forbidden');
  assert.equal(edgeForbidCount, 0);
});

test('免浏览器只读查询「我的反馈」：兼容 CodeHub {opened,closed,issues} 列表与单条进度+维护者最新回复', async () => {
  const silent = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_X_AUTH_TOKEN: 'tok_read_1' },
    credentialFileResolver: () => '',
    fetchImpl: async url => {
      if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 10 });
      if (url.includes('/issues?scope=created_by_me')) {
        return jsonResp(200, {
          opened: 1, closed: 1, all: 2,
          issues: [
            { iid: 786, title: '反馈A', state: 'closed', labels: ['Bug'], user_notes_count: 2, web_url: `${ORIGIN}/g/r/issues/786` },
          ],
        });
      }
      if (url.endsWith('/issues/786')) {
        return jsonResp(200, { iid: 786, title: '反馈A', state: 'closed', labels: ['Bug'], user_notes_count: 2, updated_at: '2026-12-08T15:00:00Z', web_url: `${ORIGIN}/g/r/issues/786` });
      }
      if (url.includes('/issues/786/notes')) {
        return jsonResp(200, [
          { id: 11, system: true, body: 'closed', author: { name: 'bot' }, created_at: '2026-12-08T15:01:00Z' },
          { id: 10, system: false, body: '【数字分身】已修复于 v5.6.276，请检查更新复核。', author: { nick_name: '维护者' }, created_at: '2026-12-08T15:00:30Z' },
        ]);
      }
      return jsonResp(404, {});
    },
  });
  const submitter = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: CFG,
    findEdgeFn: () => '',
    silentAuth: silent,
  });
  const list = await submitter.listMyIssues({ limit: 10 });
  assert.equal(list.ok, true);
  assert.equal(list.counts.all, 2);
  assert.equal(list.items[0].iid, 786);

  const prog = await submitter.queryIssuesProgress({ iids: [786] });
  assert.equal(prog.ok, true);
  assert.equal(prog.items[786].state, 'closed');
  assert.equal(prog.items[786].latestNote.author, '维护者');
  assert.match(prog.items[786].latestNote.excerpt, /已修复于 v5\.6\.276/);
});

test('OpenX JWT 免浏览器极速换票：30 分钟内有效 SSO Cookie 直接换出 JWT 免起 Edge；过期 Cookie 0ms 跳过回退 Edge', async t => {
  tokenCache.clear();
  tokenCache._resetRejected();
  const nowMs = Date.parse('2026-12-08T16:00:00Z');
  const expSec = Math.floor((nowMs + 12 * 3600 * 1000) / 1000);
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url') + '.sig';

  // 1) 有效 SSO Cookie -> 302 Location 换出 JWT，不启动 Edge
  const { file: freshFile } = makeTempCredFile(t, {
    idaasOAuth: {
      cookies: makeFakeDpapiCipher(JSON.stringify({ hwsso_login: 'v1', hwssot: 'v2' })),
      cookieExpires: nowMs + 15 * 60 * 1000,
    },
  });
  let edgeRuns = 0;
  let capturedCookie = '';
  const silentFresh = silentMod.createCodehubSilentAuth({
    env: {},
    now: () => nowMs,
    credentialFileResolver: () => freshFile,
    decryptDpapi: makeFakeDecryptor(),
    fetchImpl: async (url, init = {}) => {
      capturedCookie = init.headers.Cookie;
      assert.match(url, /\/openxApi\/index\/admin\/login\?redirectUrl=/);
      return {
        status: 302,
        ok: false,
        headers: { get: k => (String(k).toLowerCase() === 'location' ? `${OPENX_ORIGIN}/callback.html?token=${fakeJwt}` : '') },
      };
    },
  });
  const cred = createOpenxCredential({
    env: { AI_HUB_OPENX: '1', AI_HUB_OPENX_LOGIN_LIST: '1' },
    pageUrl: () => `${OPENX_ORIGIN}/demo-project/download`,
    findEdgeFn: () => '',
    runInEdge: async () => { edgeRuns++; return { ok: false }; },
    now: () => nowMs,
    silentAuth: silentFresh,
  });
  const got = await cred.getToken({ reason: 'test-fast' });
  assert.equal(got, fakeJwt);
  assert.equal(edgeRuns, 0, 'SSO Cookie 有效时零无头 Edge 换出 OpenX JWT');
  assert.equal(capturedCookie, 'hwssot=v2; hwsso_login=v1', 'Cookie 按标准顺序拼装');
  assert.equal(cred.diagnostics().last.via, 'codeagent-sso');

  // 2) 跨站重定向 Location（安全防钓鱼）必须拒绝提取
  const evilJwt = await silentMod.createCodehubSilentAuth({
    env: {},
    now: () => nowMs,
    credentialFileResolver: () => freshFile,
    decryptDpapi: makeFakeDecryptor(),
    fetchImpl: async () => ({
      status: 302,
      ok: false,
      headers: { get: () => `https://evil.example.invalid/callback.html?token=${fakeJwt}` },
    }),
  }).tryExchangeOpenxJwt({ openxOrigin: OPENX_ORIGIN });
  assert.equal(evilJwt, '', '跨站 Location 绝不提取 token');

  // 3) 过期 Cookie -> 零网络、零解密，直接回退 Edge
  tokenCache.clear();
  const { file: expiredFile } = makeTempCredFile(t, {
    idaasOAuth: {
      cookies: makeFakeDpapiCipher(JSON.stringify({ hwsso_login: 'old' })),
      cookieExpires: nowMs - 60 * 1000,
    },
  });
  let netCalled = 0;
  let decCalled = 0;
  const silentExp = silentMod.createCodehubSilentAuth({
    env: {},
    now: () => nowMs,
    credentialFileResolver: () => expiredFile,
    decryptDpapi: async () => { decCalled++; return ''; },
    fetchImpl: async () => { netCalled++; return jsonResp(200, {}); },
  });
  const tokExp = await silentExp.tryExchangeOpenxJwt({ openxOrigin: OPENX_ORIGIN });
  assert.equal(tokExp, '');
  assert.equal(netCalled, 0, '过期 Cookie 不发任何网络请求');
  assert.equal(decCalled, 0, '过期 Cookie 不起任何解密子进程');
});

test('codehub-cli-install：元数据与 sha512 校验、内存解 tar 提取 exe、定位与损坏包清理', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-inst-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeExe = Buffer.concat([Buffer.from('MZ'), Buffer.from('fake-codehub-cli-binary-1.5.0')]);
  const tgz = buildMinimalTgz({
    'package/package.json': Buffer.from(JSON.stringify({ name: cliInstall.PACKAGE_NAME, version: '1.5.0' }), 'utf8'),
    'package/codehub-cli.exe': fakeExe,
  });
  const sha512 = crypto.createHash('sha512').update(tgz).digest('base64');
  const reg = 'https://pkg.example.invalid/npm/';
  const metaJson = JSON.stringify({
    name: cliInstall.PACKAGE_NAME,
    'dist-tags': { latest: '1.5.0' },
    versions: { '1.5.0': { dist: { integrity: `sha512-${sha512}`, tarball: `${reg}codehub-cli-1.5.0.tgz` } } },
  });

  // 1) 正常安装 + 版本试跑 + 定位器识别
  const phases = [];
  const installer = cliInstall.createCodehubCliInstaller({
    dir: path.join(root, 'tools', 'codehub-cli'),
    registry: reg,
    onState: s => phases.push(s.phase),
    verify: async file => { assert.ok(fs.existsSync(file)); return 'codehub-cli version 1.5.0'; },
    fetchImpl: async url => {
      if (String(url).endsWith(cliInstall.PACKAGE_PATH)) {
        return { ok: true, status: 200, headers: { get: () => String(metaJson.length) }, arrayBuffer: async () => Buffer.from(metaJson) };
      }
      return { ok: true, status: 200, headers: { get: () => String(tgz.length) }, arrayBuffer: async () => tgz };
    },
  });
  const done = await installer.install();
  assert.equal(done.phase, 'done');
  assert.equal(done.version, '1.5.0');
  assert.ok(fs.existsSync(done.path));
  assert.ok(phases.includes('downloading') && phases.includes('verifying'));

  const found = cliInstall.findInstalledCodehubCli({ env: { PATH: '' }, installDir: path.join(root, 'tools', 'codehub-cli') });
  assert.equal(found.source, 'hub-managed');
  assert.equal(found.version, '1.5.0');
  assert.equal(found.command, done.path);

  // 2) sha512 不一致立即拒绝且不留残留
  const badDir = path.join(root, 'bad-install');
  const badInst = cliInstall.createCodehubCliInstaller({
    dir: badDir,
    registry: reg,
    fetchImpl: async url => {
      if (String(url).endsWith(cliInstall.PACKAGE_PATH)) {
        return { ok: true, status: 200, headers: { get: () => String(metaJson.length) }, arrayBuffer: async () => Buffer.from(metaJson) };
      }
      return { ok: true, status: 200, headers: { get: () => '10' }, arrayBuffer: async () => Buffer.from('corrupted!') };
    },
  });
  const badRes = await badInst.install();
  assert.equal(badRes.phase, 'error');
  assert.equal(badRes.code, 'CODEHUB_INSTALL_HASH');
  assert.equal(fs.existsSync(path.join(badDir, '1.5.0')), false);

  // 3) 跨站 tarball 地址必须拒绝
  assert.throws(() => cliInstall.parseMetadata(JSON.stringify({
    'dist-tags': { latest: '1.5.0' },
    versions: { '1.5.0': { dist: { integrity: `sha512-${sha512}`, tarball: 'https://evil.example.invalid/a.tgz' } } },
  }), reg), /不在内部软件源/);
});

test('安全边界：DPAPI 密文头校验、拒绝 UNC 路径、w3 退出暂停态阻止静默通道', async t => {
  assert.equal(silentMod.validDpapiCiphertext('not-base64!'), false);
  assert.equal(silentMod.validDpapiCiphertext(Buffer.from('hello world 12345678901234567890').toString('base64')), false);
  assert.equal(silentMod.validDpapiCiphertext(makeFakeDpapiCipher('ok')), true);

  const statPaths = [];
  const uncAuth = silentMod.createCodehubSilentAuth({
    env: { USERPROFILE: '\\\\fileserver\\share' },
    platform: 'win32',
    credentialFileResolver: () => '\\\\fileserver\\share\\.credentials.json',
    fsModule: { statSync: p => { statPaths.push(String(p)); throw new Error('should not touch UNC'); } },
  });
  assert.equal(uncAuth.probeCandidate({ origin: ORIGIN }).available, false);
  assert.deepEqual(statPaths, [], 'UNC 网络路径在 stat 之前被全部拒绝');

  const route = require('../main/w3-login-route');
  const prevCenter = route.getCenter();
  route.setCenter({ enabled: () => true, isPaused: () => true, status: () => ({ paused: true }) });
  t.after(() => route.setCenter(prevCenter));

  let silentCreateCalls = 0;
  const subPaused = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE: '1' },
    config: CFG,
    findEdgeFn: () => '',
    silentAuth: {
      probeCandidate: () => ({ available: true, source: 'codeagent-idaas', cached: false }),
      createIssue: async () => { silentCreateCalls++; return { ok: true, iid: 1 }; },
      listMyIssues: async () => ({ ok: true, items: [] }),
      queryIssuesProgress: async () => ({ ok: true, items: {} }),
    },
  });
  const st = await subPaused.state();
  assert.equal(st.silentAuthReady, false);
  const subRes = await subPaused.submit({ title: '暂停测试', description: '正文', fingerprint: 'fp-paused' });
  assert.equal(subRes.ok, false);
  assert.equal(silentCreateCalls, 0, '退出 w3 登录暂停期间严禁静默提单');
  const myRes = await subPaused.listMyIssues();
  assert.equal(myRes.ok, false);
  assert.equal(myRes.noAuth, true);
});

test('Electron net.request 单跳重定向兼容：302 同源取票、跨站中止防泄漏、Redirect was cancelled 正确拉黑旧令牌并轮换', async t => {
  const { EventEmitter } = require('node:events');
  const nowMs = Date.parse('2026-12-08T16:30:00Z');
  const expSec = Math.floor((nowMs + 12 * 3600 * 1000) / 1000);
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url') + '.sig';

  function makeMockElectronNet(handler) {
    const calls = [];
    return {
      calls,
      request(opts) {
        const req = new EventEmitter();
        const headers = {};
        let body = '';
        let aborted = false;
        const rec = { opts, headers, aborted: false, followed: false };
        calls.push(rec);
        req.setHeader = (k, v) => { headers[String(k).toLowerCase()] = String(v); };
        req.write = chunk => { body += String(chunk || ''); };
        req.abort = () => { aborted = true; rec.aborted = true; };
        req.followRedirect = () => { rec.followed = true; };
        req.end = () => {
          queueMicrotask(() => {
            if (aborted) return;
            handler({ opts, headers, body, req, rec });
          });
        };
        return req;
      },
    };
  }

  // 1) tryExchangeOpenxJwt 通过 createElectronManualFetch 捕获同源 302 并立即 abort
  const { file: freshFile } = makeTempCredFile(t, {
    idaasOAuth: {
      cookies: makeFakeDpapiCipher(JSON.stringify({ hwssot: 'cookie_v1' })),
      cookieExpires: nowMs + 20 * 60 * 1000,
    },
  });
  const netSame = makeMockElectronNet(({ req }) => {
    req.emit('redirect', 302, 'GET', `${OPENX_ORIGIN}/callback.html?token=${fakeJwt}`, { location: `${OPENX_ORIGIN}/callback.html?token=${fakeJwt}` });
  });
  const gotJwt = await silentMod.createCodehubSilentAuth({
    env: {},
    now: () => nowMs,
    credentialFileResolver: () => freshFile,
    decryptDpapi: makeFakeDecryptor(),
    fetchImpl: silentMod.createElectronManualFetch(netSame),
  }).tryExchangeOpenxJwt({ openxOrigin: OPENX_ORIGIN });
  assert.equal(gotJwt, fakeJwt);
  assert.equal(netSame.calls.length, 1);
  assert.equal(netSame.calls[0].opts.redirect, 'manual');
  assert.equal(netSame.calls[0].opts.useSessionCookies, false);
  assert.equal(netSame.calls[0].aborted, true, '收到 redirect 事件后必须立刻 abort 禁止跟随');
  assert.equal(netSame.calls[0].followed, false);
  assert.equal(netSame.calls[0].headers.cookie, 'hwssot=cookie_v1');

  // 2) 跨站 302 同样立刻 abort 且拒绝提取 token
  const netCross = makeMockElectronNet(({ req }) => {
    req.emit('redirect', 302, 'GET', `https://evil.example.invalid/callback.html?token=${fakeJwt}`, {});
  });
  const crossJwt = await silentMod.createCodehubSilentAuth({
    env: {},
    now: () => nowMs,
    credentialFileResolver: () => freshFile,
    decryptDpapi: makeFakeDecryptor(),
    fetchImpl: silentMod.createElectronManualFetch(netCross),
  }).tryExchangeOpenxJwt({ openxOrigin: OPENX_ORIGIN });
  assert.equal(crossJwt, '');
  assert.equal(netCross.calls[0].aborted, true);
  assert.equal(netCross.calls[0].followed, false);

  // 3) 校验阶段 L1 旧令牌遇到 302（无论是 net.request 还是 net.fetch 抛 Redirect was cancelled）都必须判重定向并拉黑，继续轮换到 L2！
  const { file: l2File } = makeTempCredFile(t, {
    idaasOAuth: {
      xAuthToken: makeFakeDpapiCipher('tok_l2_good'),
      expiresAt: nowMs + 3600 * 1000,
    },
  });
  let seenTokens = [];
  const authCancelled = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_X_AUTH_TOKEN: 'tok_l1_stale' },
    now: () => nowMs,
    credentialFileResolver: () => l2File,
    decryptDpapi: makeFakeDecryptor(),
    fetchImpl: async (url, init = {}) => {
      const tok = init.headers['x-auth-token'];
      seenTokens.push(tok);
      if (tok === 'tok_l1_stale') throw new Error('Redirect was cancelled');
      return jsonResp(200, { id: 88, username: 'tester' });
    },
  });
  const resRot = await authCancelled.resolveVerifiedCredential({ origin: ORIGIN });
  assert.equal(resRot.ok, true, 'L1 遇 Redirect was cancelled 应拉黑并自动切到 L2');
  assert.equal(resRot.cred.source, 'codeagent-idaas');
  assert.deepEqual(seenTokens, ['tok_l1_stale', 'tok_l2_good']);

  // 4) POST 写阶段遇 Redirect was cancelled 必须判 uncertain（status 302，禁回退 Edge）
  const authPostRedir = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_X_AUTH_TOKEN: 'tok_post_redir' },
    now: () => nowMs,
    credentialFileResolver: () => '',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 1 });
      throw new Error('Redirect was cancelled');
    },
  });
  const postRes = await authPostRedir.createIssue({ origin: ORIGIN, projectId: 2052251, title: 'T', description: 'B' });
  assert.equal(postRes.ok, false);
  assert.equal(postRes.uncertain, true);
  assert.equal(postRes.status, 302);
  assert.equal(postRes.fallbackToEdge, false);
});

test('codehub-cli-install 安全加固：版本号路径逃逸与不一致拦截、.npmrc 外网域名拦截、PATH 跳过相对与 UNC 路径、UTF-8 PowerShell 写 PATH', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-harden-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeExe = Buffer.concat([Buffer.from('MZ'), Buffer.from('fake-codehub-cli')]);
  const reg = 'https://pkg.corp.example/npm/';

  // 1) 包内 package.json 含目录穿越版本号 ..\..\evil 必须拒绝且不在目标外落盘
  const evilTgz = buildMinimalTgz({
    'package/package.json': Buffer.from(JSON.stringify({ name: cliInstall.PACKAGE_NAME, version: '..\\..\\evil' }), 'utf8'),
    'package/codehub-cli.exe': fakeExe,
  });
  assert.throws(() => cliInstall.readPackage(evilTgz), /版本号格式无效/);

  const evilSha = crypto.createHash('sha512').update(evilTgz).digest('base64');
  const evilMeta = JSON.stringify({
    name: cliInstall.PACKAGE_NAME,
    'dist-tags': { latest: '1.5.0' },
    versions: { '1.5.0': { dist: { integrity: `sha512-${evilSha}`, tarball: `${reg}evil.tgz` } } },
  });
  const evilInst = cliInstall.createCodehubCliInstaller({
    dir: path.join(root, 'inst-evil'),
    registry: reg,
    fetchImpl: async url => String(url).endsWith(cliInstall.PACKAGE_PATH)
      ? { ok: true, status: 200, headers: { get: () => String(evilMeta.length) }, arrayBuffer: async () => Buffer.from(evilMeta) }
      : { ok: true, status: 200, headers: { get: () => String(evilTgz.length) }, arrayBuffer: async () => evilTgz },
  });
  const evilRes = await evilInst.install();
  assert.equal(evilRes.phase, 'error');
  assert.equal(evilRes.code, 'CODEHUB_INSTALL_PACKAGE');

  // 2) 包内版本号与元数据不一致（9.9.9 vs 1.5.0）必须拒绝
  const mismatchTgz = buildMinimalTgz({
    'package/package.json': Buffer.from(JSON.stringify({ name: cliInstall.PACKAGE_NAME, version: '9.9.9' }), 'utf8'),
    'package/codehub-cli.exe': fakeExe,
  });
  const mismatchSha = crypto.createHash('sha512').update(mismatchTgz).digest('base64');
  const mismatchMeta = JSON.stringify({
    name: cliInstall.PACKAGE_NAME,
    'dist-tags': { latest: '1.5.0' },
    versions: { '1.5.0': { dist: { integrity: `sha512-${mismatchSha}`, tarball: `${reg}m.tgz` } } },
  });
  const mismatchInst = cliInstall.createCodehubCliInstaller({
    dir: path.join(root, 'inst-mismatch'),
    registry: reg,
    fetchImpl: async url => String(url).endsWith(cliInstall.PACKAGE_PATH)
      ? { ok: true, status: 200, headers: { get: () => String(mismatchMeta.length) }, arrayBuffer: async () => Buffer.from(mismatchMeta) }
      : { ok: true, status: 200, headers: { get: () => String(mismatchTgz.length) }, arrayBuffer: async () => mismatchTgz },
  });
  const mismatchRes = await mismatchInst.install();
  assert.equal(mismatchRes.phase, 'error');
  assert.equal(mismatchRes.code, 'CODEHUB_INSTALL_PACKAGE');

  // 3) .npmrc 域名后缀校验：拒绝外部公网源与仿冒后缀，仅允许已批准内网域后缀
  const npmrcBad = path.join(root, '.npmrc-bad');
  fs.writeFileSync(npmrcBad, '@codehub:registry=https://registry.npmjs.org/\n', 'utf8');
  assert.equal(cliInstall.readNpmrcCodehubRegistry(npmrcBad, { allowedDomains: ['corp.example'] }), '');

  const npmrcSpoof = path.join(root, '.npmrc-spoof');
  fs.writeFileSync(npmrcSpoof, '@codehub:registry=https://fake-corp.example.attacker.invalid/npm/\n', 'utf8');
  assert.equal(cliInstall.readNpmrcCodehubRegistry(npmrcSpoof, { allowedDomains: ['corp.example'] }), '');

  const npmrcGood = path.join(root, '.npmrc-good');
  fs.writeFileSync(npmrcGood, '@codehub:registry=https://mirror.tools.corp.example/npm\n', 'utf8');
  assert.equal(cliInstall.readNpmrcCodehubRegistry(npmrcGood, { allowedDomains: ['corp.example'] }), 'https://mirror.tools.corp.example/npm/');

  const resolvedFallback = cliInstall.resolveRegistry({
    readNpmrc: () => 'https://registry.npmjs.org/',
    fallbackRegistry: () => 'https://pkg.corp.example/npm/',
  });
  assert.equal(resolvedFallback, 'https://pkg.corp.example/npm/', '外部 .npmrc 源必须被拒并回退内部源');

  const resolvedApproved = cliInstall.resolveRegistry({
    readNpmrc: () => 'https://mirror.corp.example/npm',
    fallbackRegistry: () => 'https://pkg.corp.example/npm/',
  });
  assert.equal(resolvedApproved, 'https://mirror.corp.example/npm/', '同根域内网镜像源允许使用');

  // 4) 扫描 PATH 跳过相对路径（. / rel\bin）与 UNC 网络路径，仅认绝对本地路径
  const checkedPaths = [];
  const safeDir = path.join(root, 'safe-bin');
  const expectedExe = path.join(safeDir, 'codehub-cli.exe');
  const fakeFs = {
    statSync(p) {
      checkedPaths.push(String(p));
      if (String(p) === expectedExe) return { isFile: () => true };
      throw new Error('ENOENT');
    },
    existsSync: () => false,
  };
  const foundSafe = cliInstall.findInstalledCodehubCli({
    env: { Path: `.;.\\sub;rel\\bin;\\drive-rel;\\\\evil-host\\share;${safeDir}` },
    installDir: path.join(root, 'none'),
    fsModule: fakeFs,
    platform: 'win32',
  });
  assert.equal(foundSafe.source, 'path');
  assert.equal(foundSafe.command, expectedExe);
  assert.deepEqual(checkedPaths, [expectedExe], '相对路径与 UNC 路径在 stat 之前被全部跳过');

  // 5) addUserPath 使用隐藏 PowerShell + UTF-8 stdin 保留中文目录并拒非法路径
  const cnDir = 'C:\\Users\\测试用户\\工具目录\\1.5.0';
  const calls = [];
  const fakeEnv = { Path: 'C:\\Windows\\System32;C:\\Users\\测试用户\\现有工具' };
  const addRes = await cliInstall.addUserPath(cnDir, {
    env: fakeEnv,
    platform: 'win32',
    run: async (file, args, opts) => {
      calls.push({ file, args, opts });
      return 'added';
    },
  });
  assert.equal(addRes.added, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].file, /powershell\.exe$/i);
  assert.ok(calls[0].args.includes('-WindowStyle') && calls[0].args.includes('Hidden'));
  assert.equal(calls[0].opts.input, cnDir, '目标中文路径通过 UTF-8 stdin 传入，不拼接到命令文本');
  assert.ok(fakeEnv.Path.includes(cnDir) && fakeEnv.Path.includes('测试用户\\现有工具'));

  const badPathRes = await cliInstall.addUserPath('.\\relative\\dir', {
    env: fakeEnv,
    platform: 'win32',
    run: async () => { throw new Error('should not spawn'); },
  });
  assert.equal(badPathRes.added, false);
  assert.equal(badPathRes.reason, 'invalid-dir');
});

