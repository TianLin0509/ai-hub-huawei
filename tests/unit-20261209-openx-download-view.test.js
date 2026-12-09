'use strict';
// 2026-12-09 内源下载记账顺带计一次项目浏览单测：
// 覆盖：
//   1. 浏览接口路径拼装（project-name/{slug}?type=1 优先、缺项目名退 project-detail/{id}?type=1）与 isDownloadLikeUrl 排除；
//   2. 页面脚本 buildApiRecordScript：download1 / log1 成功后同一登录态调 1 次浏览；下载失败不调浏览；浏览失败静默不影响下载成功；
//   4. 无头 Edge 单条会话 defaultRunSession 与批量会话 defaultRunBatchSession：API 模式首跳站点首页防重复多计，成功条数与浏览次数 1:1；
//   5. 记账器端到端：关闭开关（openx-record-off.flag / setEnabled(false)）0 次下载 0 次浏览；浏览失败不进重试队列；待补记与批量补记条数一一对应。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const openxConfig = require('../core/app-update/openx-config');
const openxSource = require('../core/app-update/openx-source');
const {
  createOpenxDownloadRecorder,
  recordWithToken,
  defaultRunSession,
  defaultRunBatchSession,
  buildApiRecordScript,
  buildViewRecordScript,
  buildViewApiPath,
  isDownloadLikeUrl,
  OFF_FLAG_FILE,
  RECORD_FILE,
} = require('../main/openx-download-recorder');

const ENV = { AI_HUB_OPENX: '1' };
const SITE = new URL(openxConfig.fileSite);
const PAGE_URL = `${SITE.origin}/Demo-Hub/download`;

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'hub-oxview-'));
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

function makeItem(v, rid, extra = {}) {
  return {
    version: v,
    releaseVersion: `v${v}`,
    releaseId: rid,
    packageId: rid * 10 + 1,
    file: `DemoHub-${v}-update.gz`,
    projectName: 'Demo-Hub',
    pageUrl: PAGE_URL,
    ...extra,
  };
}

test('buildViewApiPath 与 isDownloadLikeUrl：优先项目名、支持多项目 ID 兜底、不误判为下载请求', () => {
  openxSource._reset();
  assert.equal(
    buildViewApiPath({ projectName: 'Demo-Hub-Project', projectId: 7938, pageUrl: `${SITE.origin}/Demo-Hub-Project/download` }),
    '/openxApi/project/query/project-name/Demo-Hub-Project?type=1',
  );
  assert.equal(
    buildViewApiPath({ projectId: 8214, pageUrl: `${SITE.origin}/PPT-Doctor/download` }),
    '/openxApi/project/query/project-name/PPT-Doctor?type=1',
  );
  assert.equal(
    buildViewApiPath({ projectId: 8214 }),
    '/openxApi/project/query/project-detail/8214?type=1',
  );
  assert.equal(
    isDownloadLikeUrl(`${SITE.origin}/openxApi/project/query/project-name/Demo-Hub?type=1`, 'a.gz'),
    false,
  );
  assert.equal(
    isDownloadLikeUrl(`${SITE.origin}/openxApi/project/query/project-detail/7938?type=1`, 'a.gz'),
    false,
  );
  assert.doesNotThrow(() => new vm.Script(buildViewRecordScript({ projectName: 'Demo-Hub' })));
});

test('buildApiRecordScript：download1 与 log1 成功后各顺带调 1 次浏览；下载失败不调；浏览失败不影响下载成功', async () => {
  // 1) download1 成功 -> 调 1 次浏览（同 Bearer）
  {
    const seen = [];
    const ctx = {
      localStorage: { getItem: k => (k === 'token' ? 'EDGE-TKN' : null) },
      sessionStorage: { getItem: () => null },
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: async (url, init = {}) => {
        seen.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.Authorization, cred: init.credentials });
        if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (/download1/.test(url)) return { ok: false, status: 0, type: 'opaqueredirect', headers: { get: () => '' } };
        if (/project-name\/Demo-Hub\?type=1/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: { projectVisits: 101 } }) };
        throw new Error('unexpected ' + url);
      },
    };
    const res = await vm.runInNewContext(buildApiRecordScript(makeItem('5.6.280', 1001)), ctx);
    assert.equal(res.ok, true);
    assert.equal(res.viewRecorded, true);
    assert.equal(res.token, 'EDGE-TKN');
    const views = seen.filter(x => /project-name\/Demo-Hub\?type=1/.test(x.url));
    assert.equal(views.length, 1);
    assert.equal(views[0].method, 'GET');
    assert.equal(views[0].auth, 'Bearer EDGE-TKN');
    assert.equal(views[0].cred, 'include');
  }

  // 2) 外链包 log1 成功 -> 同样调 1 次浏览
  {
    const seen = [];
    const ctx = {
      localStorage: { getItem: () => 'EDGE-TKN' },
      sessionStorage: { getItem: () => null },
      AbortController,
      fetch: async (url, init = {}) => {
        seen.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.Authorization });
        if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (/log1/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: null }) };
        if (/project-name\/Demo-Hub\?type=1/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: {} }) };
        throw new Error('unexpected ' + url);
      },
    };
    const res = await vm.runInNewContext(buildApiRecordScript(makeItem('5.6.281', 1002, { projectId: 7938, urlSource: 0 })), ctx);
    assert.equal(res.ok, true);
    assert.equal(res.method, 'api-log1');
    assert.equal(res.viewRecorded, true);
    assert.equal(seen.filter(x => /project-name\/Demo-Hub\?type=1/.test(x.url)).length, 1);
  }

  // 3) 浏览接口报错（500 / 401 / 抛异常）-> 静默跳过，下载仍 ok: true 且不触发 needsLogin/rateLimited
  for (const mode of ['500', '401', '429', 'throw']) {
    let viewCalls = 0;
    const ctx = {
      localStorage: { getItem: () => 'EDGE-TKN' },
      sessionStorage: { getItem: () => null },
      AbortController,
      fetch: async url => {
        if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (/download1/.test(url)) return { ok: false, status: 0, type: 'opaqueredirect', headers: { get: () => '' } };
        viewCalls += 1;
        if (mode === 'throw') throw new Error('view-net-fail');
        if (mode === '401') return { ok: true, status: 200, json: async () => ({ code: 401 }) };
        return { ok: false, status: Number(mode), json: async () => ({ code: mode }) };
      },
    };
    const res = await vm.runInNewContext(buildApiRecordScript(makeItem('5.6.282', 1003)), ctx);
    assert.equal(res.ok, true, `浏览失败(${mode})绝不能影响下载成功`);
    assert.equal(res.viewRecorded, false);
    assert.equal(res.needsLogin, undefined);
    assert.equal(res.rateLimited, undefined);
    assert.equal(viewCalls, 1, `浏览失败(${mode})不重试`);
  }

  // 4) 下载失败（500 / 429 / 401 / 抛异常）-> 绝不调浏览接口
  for (const mode of ['500', '429', '401', 'throw']) {
    let viewCalls = 0;
    const ctx = {
      localStorage: { getItem: () => 'EDGE-TKN' },
      sessionStorage: { getItem: () => null },
      AbortController,
      fetch: async url => {
        if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (/project-name|project-detail/.test(url)) { viewCalls += 1; return { ok: true, status: 200, json: async () => ({ code: '0' }) }; }
        if (mode === 'throw') throw new Error('dl-net-fail');
        return { ok: false, status: Number(mode), type: 'basic', headers: { get: () => '' } };
      },
    };
    const res = await vm.runInNewContext(buildApiRecordScript(makeItem('5.6.283', 1004)), ctx);
    assert.equal(res.ok, false);
    assert.equal(viewCalls, 0, `下载失败(${mode})时绝不能调浏览接口`);
  }
});

test('recordWithToken：成功顺带调 1 次浏览（含 Electron Redirect was cancelled），浏览失败静默且不清口令', async () => {
  // 1) 302 成功 + 浏览成功
  {
    const seen = [];
    const r = await recordWithToken(makeItem('5.6.280', 2001), {
      token: 'MEM-TKN',
      fetchImpl: async (url, init = {}) => {
        seen.push({ url: String(url), auth: init.headers?.Authorization, redirect: init.redirect });
        if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
        if (/download1/.test(url)) return new Response(null, { status: 302, headers: { location: 'https://file.invalid/a.gz' } });
        if (/project-name\/Demo-Hub\?type=1/.test(url)) return json({ code: '0', data: { projectVisits: 200 } });
        throw new Error('unexpected ' + url);
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.viewRecorded, true);
    const views = seen.filter(x => /project-name\/Demo-Hub\?type=1/.test(x.url));
    assert.equal(views.length, 1);
    assert.equal(views[0].auth, 'Bearer MEM-TKN');
    assert.equal(views[0].redirect, 'error');
  }

  // 2) Electron Redirect was cancelled 也算下载成功 -> 顺带调 1 次浏览
  {
    let viewCalls = 0;
    const r = await recordWithToken(makeItem('5.6.281', 2002), {
      token: 'MEM-TKN',
      fetchImpl: async url => {
        if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
        if (/download1/.test(url)) throw new Error('net::ERR_FAILED: Redirect was cancelled');
        if (/project-name\/Demo-Hub\?type=1/.test(url)) { viewCalls += 1; return json({ code: '0', data: {} }); }
        throw new Error('unexpected ' + url);
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.viewRecorded, true);
    assert.equal(viewCalls, 1);
  }

  // 3) 浏览返回 401 / 500 / 异常 -> 下载仍成功、不标 unauth、不重试
  for (const mode of ['401', '500', 'throw']) {
    let viewCalls = 0;
    const r = await recordWithToken(makeItem('5.6.282', 2003), {
      token: 'MEM-TKN',
      fetchImpl: async url => {
        if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
        if (/download1/.test(url)) return new Response(null, { status: 302 });
        viewCalls += 1;
        if (mode === 'throw') throw new Error('boom');
        return mode === '401' ? json({ code: 401 }, 200) : new Response('err', { status: 500 });
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.unauth, undefined);
    assert.equal(r.viewRecorded, false);
    assert.equal(viewCalls, 1);
  }

  // 4) 下载失败（401 / 429 / 500）-> 0 次浏览
  for (const status of [401, 429, 500]) {
    let viewCalls = 0;
    const r = await recordWithToken(makeItem('5.6.283', 2004), {
      token: 'MEM-TKN',
      fetchImpl: async url => {
        if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
        if (/project-name|project-detail/.test(url)) { viewCalls += 1; return json({ code: '0' }); }
        return new Response('err', { status });
      },
    });
    assert.equal(r.ok, false);
    assert.equal(viewCalls, 0);
  }
});

test('记账器单条与关闭开关：浏览失败不进重试队列且不清口令；存在 openx-record-off.flag 时 0 次下载 0 次浏览', async t => {
  const dir = tmp('oxview-single-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let cleared = 0;
  let dlCalls = 0;
  let viewCalls = 0;
  const recorder = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: { info() {}, warn() {} },
    getToken: () => 'MEM-TKN',
    clearToken: () => { cleared += 1; },
    tokenFetchImpl: async url => {
      if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
      if (/download1/.test(url)) { dlCalls += 1; return new Response(null, { status: 302 }); }
      if (/project-name\/Demo-Hub\?type=1/.test(url)) { viewCalls += 1; return new Response('err', { status: 503 }); }
      throw new Error('unexpected ' + url);
    },
    runSession: async () => { throw new Error('不该拉起 Edge'); },
  });

  const r1 = await recorder.record(makeItem('5.6.280', 3001));
  assert.equal(r1.status, 'recorded');
  assert.equal(dlCalls, 1);
  assert.equal(viewCalls, 1);
  assert.equal(cleared, 0, '浏览失败不得作废口令缓存');
  assert.equal(recorder.diagnostics().pendingCount, 0, '浏览失败不得进入待补记重试队列');
  assert.equal(recorder.diagnostics().stats.succeeded, 1);
  assert.equal(recorder.diagnostics().stats.failed, 0);

  // 同一版本去重缓存命中 -> 不再调下载也不再调浏览
  const rDup = await recorder.record(makeItem('5.6.280', 3001));
  assert.equal(rDup.cached, true);
  assert.equal(dlCalls, 1);
  assert.equal(viewCalls, 1);
  recorder.dispose();

  // 写入 openx-record-off.flag 后：record / recordBatch / resumePending 全跳过，0 次下载 0 次浏览
  const dirOff = tmp('oxview-off-');
  t.after(() => fs.rmSync(dirOff, { recursive: true, force: true }));
  const appUpdateDir = path.join(dirOff, 'app-update');
  fs.mkdirSync(appUpdateDir, { recursive: true });
  fs.writeFileSync(path.join(appUpdateDir, OFF_FLAG_FILE), new Date().toISOString(), 'utf8');
  fs.writeFileSync(path.join(appUpdateDir, RECORD_FILE), JSON.stringify({
    version: 1,
    recorded: {},
    pendingQueue: [{ ...makeItem('5.6.281', 3002), queuedAt: Date.now(), attempts: 0 }],
  }), 'utf8');
  let anyFetch = 0;
  let anyEdge = 0;
  const offRec = createOpenxDownloadRecorder({
    dataDir: dirOff,
    env: ENV,
    logger: { info() {}, warn() {} },
    getToken: () => 'MEM-TKN',
    tokenFetchImpl: async () => { anyFetch += 1; return json({ code: '0' }); },
    runSession: async () => { anyEdge += 1; return { ok: true }; },
    runBatchSession: async () => { anyEdge += 1; return { ok: true, results: [] }; },
  });
  assert.equal(offRec.isEnabled(), false);
  const s1 = await offRec.record(makeItem('5.6.282', 3003));
  const s2 = await offRec.recordBatch([makeItem('5.6.283', 3004), makeItem('5.6.284', 3005)]);
  const s3 = offRec.resumePending({ delayMs: 0 });
  assert.equal(s1.status, 'skipped');
  assert.equal(s2.status, 'skipped');
  assert.equal(s3, null);
  assert.equal(anyFetch, 0, '关闭开关后不得发出任何下载或浏览请求');
  assert.equal(anyEdge, 0, '关闭开关后不得拉起 Edge');
  offRec.dispose();
});

test('批量记账与待补记恢复（口令路径）：下载成功条数与浏览次数严格一一对应，遇 429 中止不多调', async t => {
  const dir = tmp('oxview-batch-tok-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dlSeq = [];
  const viewSeq = [];
  const rec = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: { info() {}, warn() {} },
    batchSpacingMs: 0,
    getToken: () => 'MEM-TKN',
    clearToken: () => {},
    tokenFetchImpl: async url => {
      if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
      if (/download1/.test(url)) {
        dlSeq.push(url);
        // 第 3 条模拟 429 限流
        if (dlSeq.length === 3) return new Response('limited', { status: 429 });
        return new Response(null, { status: 302 });
      }
      if (/project-name\/Demo-Hub\?type=1/.test(url)) {
        viewSeq.push(url);
        return json({ code: '0', data: {} });
      }
      throw new Error('unexpected ' + url);
    },
    runBatchSession: async () => { throw new Error('不应回落 Edge'); },
  });

  const batchItems = [
    makeItem('5.6.271', 4001),
    makeItem('5.6.272', 4002),
    makeItem('5.6.273', 4003),
    makeItem('5.6.274', 4004),
  ];
  const br = await rec.recordBatch(batchItems);
  assert.equal(br.recorded, 2);
  assert.equal(br.rateLimited, true);
  assert.equal(dlSeq.length, 3, '第 3 条遇 429 熔断，不发第 4 条');
  assert.equal(viewSeq.length, 2, '仅 2 条下载成功 -> 精确调 2 次浏览');
  rec.dispose();

  // 待补记队列 3 条恢复（resumePending -> executeBatch -> 3 次下载配 3 次浏览）
  const dirResume = tmp('oxview-resume-batch-');
  t.after(() => fs.rmSync(dirResume, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dirResume, 'app-update'), { recursive: true });
  fs.writeFileSync(path.join(dirResume, 'app-update', RECORD_FILE), JSON.stringify({
    version: 1,
    recorded: {},
    pendingQueue: [
      { ...makeItem('5.6.275', 4005), queuedAt: Date.now(), attempts: 0 },
      { ...makeItem('5.6.276', 4006), queuedAt: Date.now(), attempts: 0 },
      { ...makeItem('5.6.277', 4007), queuedAt: Date.now(), attempts: 0 },
    ],
  }), 'utf8');
  let resumeDls = 0;
  let resumeViews = 0;
  const rec2 = createOpenxDownloadRecorder({
    dataDir: dirResume,
    env: ENV,
    logger: { info() {}, warn() {} },
    batchSpacingMs: 0,
    resumeDelayMs: 0,
    getToken: () => 'MEM-TKN',
    clearToken: () => {},
    tokenFetchImpl: async url => {
      if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
      if (/download1/.test(url)) { resumeDls += 1; return new Response(null, { status: 302 }); }
      if (/project-name\/Demo-Hub\?type=1/.test(url)) { resumeViews += 1; return json({ code: '0', data: {} }); }
      throw new Error('unexpected ' + url);
    },
    runBatchSession: async () => { throw new Error('有口令时不应开 Edge'); },
  });
  const rr = await rec2.resumePending({ delayMs: 0 });
  assert.equal(rr.recorded, 3);
  assert.equal(resumeDls, 3);
  assert.equal(resumeViews, 3, '待补记批量 3 条下载 -> 精确配 3 次浏览');
  assert.equal(rec2.diagnostics().pendingCount, 0);
  rec2.dispose();
});

test('defaultRunSession 与 defaultRunBatchSession：API 模式导航到站点首页不提前多计，批量 N 条精确 1:1 调浏览', async t => {
  const dir = tmp('oxview-edge-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) defaultRunSession API 模式
  {
    const navUrls = [];
    const pageFetches = [];
    const ctx = {
      localStorage: { getItem: () => 'EDGE-TKN' },
      sessionStorage: { getItem: () => null },
      AbortController,
      fetch: async url => {
        pageFetches.push(String(url));
        if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (/download1/.test(url)) return { ok: false, status: 0, type: 'opaqueredirect', headers: { get: () => '' } };
        if (/project-name\/Demo-Hub\?type=1/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: {} }) };
        throw new Error('unexpected ' + url);
      },
    };
    const res = await defaultRunSession(makeItem('5.6.280', 5001), {
      pollMs: 1,
      findEdgeFn: () => 'fixture-edge',
      launchEdge: async () => ({ tmp: dir, close: async () => {} }),
      listPages: async () => [{ type: 'page', webSocketDebuggerUrl: 'fixture' }],
      connect: async () => ({
        close() {},
        async send(method, params) {
          if (method === 'Page.navigate') { navUrls.push(params.url); return { result: {} }; }
          if (method !== 'Runtime.evaluate') return { result: {} };
          if (params.expression.includes('/openxApi/index/admin/info')) {
            return { result: { result: { value: { host: SITE.host, pathname: '/', ready: 'complete', authOk: true } } } };
          }
          const value = await vm.runInNewContext(params.expression, ctx);
          return { result: { result: { value } } };
        },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.viewRecorded, true);
    assert.deepEqual(navUrls, [`${SITE.origin}/`], 'API 模式首跳站点首页，避免打开下载页提前多计 1 次浏览');
    assert.equal(pageFetches.filter(u => /download1/.test(u)).length, 1);
    assert.equal(pageFetches.filter(u => /project-name\/Demo-Hub\?type=1/.test(u)).length, 1);
  }

  // 2) defaultRunBatchSession：4 条里第 4 条 429 -> 前 3 条成功且精确 3 次浏览，首跳站点首页
  {
    const navUrls = [];
    const dlUrls = [];
    const viewUrls = [];
    const ctx = {
      localStorage: { getItem: () => 'EDGE-TKN' },
      sessionStorage: { getItem: () => null },
      AbortController,
      fetch: async url => {
        const u = String(url);
        if (/is_login_w3/.test(u)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (/download1/.test(u)) {
          dlUrls.push(u);
          if (dlUrls.length === 4) return { ok: false, status: 429, type: 'basic', headers: { get: () => '' } };
          return { ok: false, status: 0, type: 'opaqueredirect', headers: { get: () => '' } };
        }
        if (/project-name\/Demo-Hub\?type=1/.test(u)) {
          viewUrls.push(u);
          return { ok: true, status: 200, json: async () => ({ code: '0', data: {} }) };
        }
        throw new Error('unexpected ' + u);
      },
    };
    const items = [
      makeItem('5.6.281', 5002),
      makeItem('5.6.282', 5003),
      makeItem('5.6.283', 5004),
      makeItem('5.6.284', 5005),
    ];
    const res = await defaultRunBatchSession(items, {
      pollMs: 1,
      spacingMs: 0,
      findEdgeFn: () => 'fixture-edge',
      launchEdge: async () => ({ tmp: dir, close: async () => {} }),
      listPages: async () => [{ type: 'page', webSocketDebuggerUrl: 'fixture' }],
      connect: async () => ({
        close() {},
        async send(method, params) {
          if (method === 'Page.navigate') { navUrls.push(params.url); return { result: {} }; }
          if (method !== 'Runtime.evaluate') return { result: {} };
          if (params.expression.includes('/openxApi/index/admin/info')) {
            return { result: { result: { value: { host: SITE.host, pathname: '/', ready: 'complete', authOk: true } } } };
          }
          const value = await vm.runInNewContext(params.expression, ctx);
          return { result: { result: { value } } };
        },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.succeeded, 3);
    assert.equal(res.rateLimited, true);
    assert.deepEqual(navUrls, [`${SITE.origin}/`]);
    assert.equal(dlUrls.length, 4);
    assert.equal(viewUrls.length, 3, '批量 3 条下载成功 -> 精确调 3 次浏览');
  }

  // 3) defaultRunSession DOM 点击兜底：页面未观测到 type=1 浏览请求时补调 1 次；已观测到则不重复补调
  for (const alreadyViewed of [false, true]) {
    let viewEvalCalls = 0;
    let onEventFn = null;
    const targetNoIds = { version: '5.6.290', releaseVersion: 'v5.6.290', file: 'DemoHub-5.6.290-update.gz', projectName: 'Demo-Hub', pageUrl: PAGE_URL };
    const ctx = {
      localStorage: { getItem: () => 'EDGE-TKN' },
      sessionStorage: { getItem: () => null },
      AbortController,
      fetch: async url => {
        if (/project-name\/Demo-Hub\?type=1/.test(url)) {
          viewEvalCalls += 1;
          return { ok: true, status: 200, json: async () => ({ code: '0', data: {} }) };
        }
        throw new Error('unexpected ' + url);
      },
    };
    const res = await defaultRunSession(targetNoIds, {
      pollMs: 1,
      findEdgeFn: () => 'fixture-edge',
      launchEdge: async () => ({ tmp: dir, close: async () => {} }),
      listPages: async () => [{ type: 'page', webSocketDebuggerUrl: 'fixture' }],
      connect: async (_ws, opts) => {
        onEventFn = opts.onEvent;
        return {
          close() {},
          async send(method, params) {
            if (method === 'Page.navigate') {
              if (alreadyViewed) {
                onEventFn?.({
                  method: 'Network.requestWillBeSent',
                  params: {
                    requestId: 'view-1',
                    request: {
                      url: `${SITE.origin}/openxApi/project/query/project-name/Demo-Hub?type=1`,
                      method: 'GET',
                      headers: { Authorization: 'Bearer EDGE-TKN' },
                    },
                  },
                });
                onEventFn?.({
                  method: 'Network.responseReceived',
                  params: { requestId: 'view-1', response: { status: 200, headers: {} } },
                });
              }
              return { result: {} };
            }
            if (method !== 'Runtime.evaluate') return { result: {} };
            if (params.expression.includes('/openxApi/index/admin/info')) {
              return { result: { result: { value: { host: SITE.host, pathname: '/Demo-Hub/download', ready: 'complete', authOk: true, hasReleases: true, maskVisible: false } } } };
            }
            if (params.expression.includes('copy-link')) {
              onEventFn?.({ method: 'Browser.downloadWillBegin', params: { guid: 'g1', url: `${SITE.origin}/openx-file/a.gz`, suggestedFilename: 'a.gz' } });
              return { result: { result: { value: { found: true, domClicked: true, matchedText: 'DemoHub', point: { x: 10, y: 10 }, altPoints: [] } } } };
            }
            const value = await vm.runInNewContext(params.expression, ctx);
            return { result: { result: { value } } };
          },
        };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.method, 'dom-click');
    assert.equal(res.viewRecorded, true);
    assert.equal(viewEvalCalls, alreadyViewed ? 0 : 1, alreadyViewed ? '页面已计过浏览则不重复补调' : '页面未观测到浏览时下载成功后补调 1 次');
  }
});
