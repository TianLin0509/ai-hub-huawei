'use strict';
// 2026-11-30 修：黄区 Hub 下载记账 187 次只成 15 次。两层原因（黄区实测）：
//   ② 更新后重启的新进程启动补记不开 Edge，积压的记账一条都补不上，24 小时后丢弃。
// 现在：新的下载和启动补记（启动 3 分钟后）都在无头 Edge 的内源下载页里记；每个真实下载过的版本各记一次；
// 队列放宽到 12 个、30 天；启动补记一条没记上就停，其余下次启动再补。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CONFIG = require('../core/app-update/openx-config');
const tokenCache = require('../main/openx-token-cache');
const { createOpenxDownloadRecorder } = require('../main/openx-download-recorder');

const ENV = { AI_HUB_OPENX: '1' };
const SITE = new URL(CONFIG.fileSite);
const DAY = 24 * 60 * 60 * 1000;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const UNAUTH = () => json({ code: '401', message: '未认证的请求', data: null });
const fakeCred = () => ({ getToken: async () => { throw new Error('记账不该再向凭证要口令'); }, failure: () => ({ reason: '' }), onToken: () => () => {} });
const item = (v, rid, ageMs = 0) => ({ version: v, releaseVersion: 'v' + v, releaseId: rid, packageId: rid + 1000,
  pageUrl: SITE.origin + '/demo-project/download', queuedAt: Date.now() - ageMs, attempts: 0, kind: 'quiet-update' });
function seed(dir, queue) {
  fs.mkdirSync(path.join(dir, 'app-update'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app-update', 'openx-download-record.json'), JSON.stringify({ version: 1, recorded: {}, pendingQueue: queue }));
}
const sessionOk = calls => async target => { calls.push(target.version); return { ok: true, method: 'api-download1', apiPaths: ['/openxApi/project/release_id/download1'] }; };

test('启动补记：新进程没有口令 → 在 Edge 下载页里补，积压的每个版本各记一次（157/158/161/164 → 4 次）', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-acq-'));
  try {
    seed(dir, [item('5.6.157', 1, 2 * DAY), item('5.6.158', 2, 2 * DAY), item('5.6.161', 3, DAY), item('5.6.164', 4)]);
    const calls = [];
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(), runSession: sessionOk(calls) });
    await recorder.resumePending({ delayMs: 0 });
    assert.deepEqual(calls, ['5.6.157', '5.6.158', '5.6.161', '5.6.164']);
    for (const v of calls) assert.equal(recorder.statusFor(v).status, 'recorded');
    assert.equal(recorder.diagnostics().pendingCount, 0);
    // 已记过的版本再记不重复
    await recorder.record(item('5.6.164', 4));
    await recorder.resumePending({ delayMs: 0 });
    assert.equal(calls.length, 4);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('主进程带口令被内源拒（401）→ 作废口令，当次改在 Edge 下载页里记上', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-401-'));
  let cleared = 0;
  try {
    const calls = [];
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(), getToken: () => 'TKN', clearToken: () => { cleared += 1; },
      tokenFetchImpl: async () => UNAUTH(), runSession: sessionOk(calls) });
    const r = await recorder.record(item('5.6.166', 9));
    assert.equal(r.status, 'recorded');
    assert.equal(cleared, 1);
    assert.deepEqual(calls, ['5.6.166']);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); tokenCache.clear(); }
});

test('启动补记：Edge 没登上 → 这一轮停下（只开一次），全部留在队列，下次启动再补', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-acq-fail-'));
  try {
    seed(dir, [item('5.6.161', 3), item('5.6.164', 4)]);
    let sessions = 0;
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(),
      runSession: async () => { sessions += 1; return { ok: false, transient: true, reason: '需要登录（停在 login）' }; } });
    const r = await recorder.resumePending({ delayMs: 0 });
    assert.equal(r.status, 'failed');
    assert.equal(sessions, 1);
    assert.equal(recorder.diagnostics().pendingCount, 2);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('「别处拿到口令」触发的补记不开 Edge', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-noacq-'));
  try {
    seed(dir, [item('5.6.164', 4)]);
    let sessions = 0;
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(), runSession: async () => { sessions += 1; return { ok: true }; } });
    await recorder.resumePending({ delayMs: 0, acquire: false });
    assert.equal(sessions, 0);
    assert.equal(recorder.statusFor('5.6.164').status, 'pending');
    assert.equal(recorder.diagnostics().pending.attempts, 0);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('队列保留：10 天前的待补记照补，超过 30 天的才丢；默认启动 3 分钟后才补；最多 12 个版本', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-age-'));
  try {
    seed(dir, [item('5.6.150', 1, 31 * DAY), item('5.6.157', 2, 10 * DAY)]);
    const calls = [];
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(), runSession: sessionOk(calls) });
    await recorder.resumePending({ delayMs: 0 });
    assert.deepEqual(calls, ['5.6.157']);
    assert.equal(recorder.statusFor('5.6.150'), null);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-q12-'));
  try {
    const recorder = createOpenxDownloadRecorder({ dataDir: dir2, env: ENV, logger: {}, credential: fakeCred(),
      runSession: async () => ({ ok: false, transient: true, reason: '需要登录' }) });
    for (let i = 0; i < 12; i += 1) await recorder.record(item('5.6.' + (150 + i), 10 + i));
    assert.equal(recorder.diagnostics().pendingCount, 12);
    recorder.dispose();
  } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'openx-download-recorder.js'), 'utf8');
  assert.match(src, /DEFAULT_RESUME_DELAY_MS = 3 \* 60 \* 1000/);
});

test('评审 Anti #2/#3：Edge 下载页没记上 → 6 小时内启动补记不再开 Edge（跨重启）；缺附件编号的待补记计失败次数、3 次出队', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-backoff-'));
  let t = Date.now();
  try {
    seed(dir, [item('5.6.164', 4)]);
    let sessions = 0;
    const mk = ok => createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(), now: () => t,
      runSession: async () => { sessions += 1; return ok ? { ok: true, method: 'api-download1' } : { ok: false, transient: true, reason: '需要登录' }; } });
    const r1 = mk(false); await r1.resumePending({ delayMs: 0 }); r1.dispose();
    assert.equal(sessions, 1);
    t += 60 * 60 * 1000;                                   // 1 小时后重启：不开 Edge
    const r2 = mk(true); await r2.resumePending({ delayMs: 0 }); r2.dispose();
    assert.equal(sessions, 1);
    t += 6 * 60 * 60 * 1000;                               // 再过 6 小时：开 Edge，记上
    const r3 = mk(true); await r3.resumePending({ delayMs: 0 });
    assert.equal(sessions, 2);
    assert.equal(r3.statusFor('5.6.164').status, 'recorded');
    r3.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-noid2-'));
  try {
    seed(dir2, [{ version: '5.6.150', releaseVersion: 'v5.6.150', pageUrl: SITE.origin + '/x/download', queuedAt: Date.now(), attempts: 0 }]);
    for (let i = 0; i < 3; i += 1) {
      const r = createOpenxDownloadRecorder({ dataDir: dir2, env: ENV, logger: {}, credential: fakeCred(), runSession: async () => { throw new Error('不该开 Edge'); } });
      await r.resumePending({ delayMs: 0 }); r.dispose();
    }
    const r = createOpenxDownloadRecorder({ dataDir: dir2, env: ENV, logger: {}, credential: fakeCred(), runSession: async () => ({ ok: true }) });
    r.resumePending({ delayMs: 0 });
    assert.equal(r.diagnostics().pendingCount, 0);
    r.dispose();
  } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
});

test('评审 Anti r2：页面里记账请求已发出但失败（5xx / 异常）→ 结果带 sent，会话不再点下载按钮重记', async () => {
  const vm = require('node:vm');
  const { buildApiRecordScript } = require('../main/openx-download-recorder');
  for (const mode of ['500', 'throw']) {
    const ctx = {
      localStorage: { getItem: () => 'PAGE-TKN' }, sessionStorage: { getItem: () => null }, AbortController,
      fetch: async url => {
        if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
        if (mode === 'throw') throw new Error('net');
        return { ok: false, status: 500, type: 'basic', headers: { get: () => '' } };
      },
    };
    const v = await vm.runInNewContext(buildApiRecordScript({ releaseId: 1, packageId: 2 }), ctx);
    assert.equal(v.ok, false);
    assert.equal(v.sent, true);
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'openx-download-recorder.js'), 'utf8');
  assert.match(src, /if \(!apiRes \|\| \(apiRes\.sent && !apiRes\.ok\)\) \{\s*\n?\s*return \{ ok: false, transient: false, sent: true/);
});
