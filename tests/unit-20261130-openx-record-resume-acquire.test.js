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
  pageUrl: SITE.origin + '/demo-project/download', queuedAt: Date.now() - ageMs, attempts: 0, kind: 'manual-update' });
// 2026-12-15：只补记用户亲手下载的那一次（manual-update）；后台条目见文末用例。
function seed(dir, queue) {
  fs.mkdirSync(path.join(dir, 'app-update'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app-update', 'openx-download-record.json'), JSON.stringify({ version: 1, recorded: {}, pendingQueue: queue }));
}
const sessionOk = calls => async target => { calls.push(target.version); return { ok: true, method: 'api-download1', apiPaths: ['/openxApi/project/release_id/download1'] }; };

// 2026-12-15（公司要求，总负责人 #1713）：取消一切后台补记。resumePending 只清空待补记队列（任何 kind 都不发、不连网），
// 只有用户亲手下载、校验通过的那一次当场记账。原「启动补记各版本各记一次」改为核对：队列被清空、没有调用记账会话。
test('12-15：启动补记不再发出——队列（含用户下载、后台补记各类条目）被清空，不调用记账会话', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-acq-'));
  try {
    const kinds = ['manual-update', 'manual-full', 'component', 'history-backfill', 'upgrade-span', 'quiet-update', 'manual-installer'];
    seed(dir, kinds.map((kind, i) => ({ ...item('5.6.' + (150 + i), 1 + i, i * DAY), kind })));
    const calls = [];
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: fakeCred(), runSession: sessionOk(calls) });
    assert.equal(await recorder.resumePending({ delayMs: 0 }), null);
    assert.equal(await recorder.resumePending({ delayMs: 0, acquire: false }), null);
    assert.deepEqual(calls, []);
    assert.equal(recorder.diagnostics().pendingCount, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'app-update', 'openx-download-record.json'), 'utf8'));
    assert.equal((saved.pendingQueue || []).length, 0, '清空已落盘');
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

test('用户下载记账没记上：不进待补记队列（12 次失败后队列仍为 0）', async () => {
  tokenCache.clear();
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-q12-'));
  try {
    const recorder = createOpenxDownloadRecorder({ dataDir: dir2, env: ENV, logger: {}, credential: fakeCred(),
      runSession: async () => ({ ok: false, transient: true, reason: '需要登录' }) });
    for (let i = 0; i < 12; i += 1) await recorder.record(item('5.6.' + (150 + i), 10 + i));
    assert.equal(recorder.diagnostics().pendingCount, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(dir2, 'app-update', 'openx-download-record.json'), 'utf8'));
    assert.equal((saved.pendingQueue || []).length, 0, '磁盘上也没有待补记');
    recorder.dispose();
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

