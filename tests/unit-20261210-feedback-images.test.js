'use strict';
// 一键反馈附图（2026-12-10，Issue #927）：校验与打包、四条发送路径怎么带图、内源上传失败时私下送维护人。
// 收件机收图的用例在 unit-20261210-feedback-images-receiver.test.js（收件机只在成员版里有）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const IMG = require('../core/hub-feedback-images');
const { createHubFeedbackService } = require('../main/hub-feedback-service');
const silentMod = require('../core/codehub-silent-auth');
const { buildPostIssueScript, createOpenxIssueSubmitter } = require('../main/openx-issue-submitter');

const JPEG = n => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7)]);
const PNG = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(n, 3)]);
const shot = buf => ({ name: 'x', data: buf.toString('base64') });
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-img-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const jsonResp = (status, obj) => ({ status, ok: status >= 200 && status < 300, type: 'basic', headers: { get: () => 'application/json' }, text: async () => JSON.stringify(obj), json: async () => obj });

test('normalizeImages：只认 JPEG/PNG 文件头，单张 ≤200 KB，最多 3 张，按顺序改名', () => {
  const list = IMG.normalizeImages([
    shot(Buffer.from('GIF89a-not-allowed')),
    { data: 'data:image/jpeg;base64,' + JPEG(100).toString('base64') },
    shot(PNG(50)),
    shot(JPEG(IMG.MAX_IMAGE_BYTES + 10)),
    { data: '!!!not-base64!!!' },
    shot(JPEG(10)), shot(JPEG(20)),
  ]);
  assert.equal(list.length, 3);
  assert.deepEqual(list.map(x => x.type), ['image/jpeg', 'image/png', 'image/jpeg']);
  assert.deepEqual(list.map(x => x.name), ['截图1.jpg', '截图2.png', '截图3.jpg']);
  assert.equal(IMG.normalizeImages('nope').length, 0);
  assert.match(list[0].sha, /^[a-f0-9]{16}$/);
});

test('上传回执转 Markdown 只认站内路径或 https；multipart 与正文附图段落格式', () => {
  assert.equal(IMG.uploadMarkdown({ markdown: '![a](/uploads/abc/a.jpg)' }, 'a'), '![a](/uploads/abc/a.jpg)');
  assert.equal(IMG.uploadMarkdown({ url: '/uploads/x/b.png' }, '截图1.png'), '![截图1.png](/uploads/x/b.png)');
  assert.equal(IMG.uploadMarkdown({ markdown: '![a](javascript:alert(1))' }, 'a'), '');
  assert.equal(IMG.uploadMarkdown({ url: 'http://evil/x.png' }, 'a'), '');
  assert.equal(IMG.uploadMarkdown(null, 'a'), '');
  const mp = IMG.buildMultipart(IMG.normalizeImages([shot(JPEG(5))])[0], 'BOUND');
  assert.equal(mp.contentType, 'multipart/form-data; boundary=BOUND');
  assert.match(mp.body.toString('latin1'), /name="file"; filename=".*"\r\nContent-Type: image\/jpeg\r\n\r\n/);
  assert.match(IMG.issueImagesSection(['![a](/u/a)'], 1), /### 截图\n\n!\[a\]\(\/u\/a\)\n\n（另有 1 张截图没能上传到内源，已私下送给维护人，不公开）/);
  assert.equal(IMG.issueImagesSection([], 0), '');
});

function svcFixture(t, { intranet, issueSubmit } = {}) {
  const root = tmp(t);
  const calls = { intranet: [], welink: [], issue: [] };
  const svc = createHubFeedbackService({
    edition: 'member', info: () => ({ version: '5.6.305', edition: '测试版', platform: 'test' }),
    logsDir: path.join(root, 'logs'), downloadsDir: () => path.join(root, 'downloads'), logger: { warn() {}, info() {} },
    receiverAddress: { resolve: async () => ({ urls: ['http://10.20.30.40:18767'], openxReachable: true }) },
    intranetFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.intranet.push(body);
      if (intranet) return intranet(body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, id: '20261210T000000Z-0000abcd' }) };
    },
    welink: {
      to: 'maint', hasCli: () => true, parseJson: s => { try { return JSON.parse(s); } catch { return null; } },
      run: async args => { if (args[0] === 'auth') return { code: 0, stdout: 'UID: someone' }; calls.welink.push(args); return { code: 0, stdout: '{"code":0}' }; },
      writeClipboard: async () => ({ ok: true }), openDesktop: async () => ({ ok: true }),
    },
    openxIssue: issueSubmit ? {
      issuesUrl: 'https://codehub.example.invalid/g/r/issues',
      state: async () => ({ enabled: true, canDirectSubmit: true }),
      submit: async opts => { calls.issue.push(opts); return issueSubmit(opts); },
      buildNewIssueUrl: () => 'https://codehub.example.invalid/g/r/issues/new',
      writeClipboard: async () => ({ ok: true }), openExternal: async () => ({ ok: true }),
    } : null,
  });
  return { svc, calls, root };
}

test('内网收件机路径：图随正文同一条发出；旧版收件机 413 拒收时去掉图片重发，正文照样送达', async t => {
  const f = svcFixture(t);
  const r = await f.svc.send({ description: '截图里能看到报错', imagesConfirmed: true, images: [shot(JPEG(1000)), shot(PNG(500))] });
  assert.equal(r.ok, true);
  assert.equal(r.images, 2);
  assert.equal(f.calls.intranet[0].images.length, 2);

  let n = 0;
  const g = svcFixture(t, { intranet: body => (++n === 1 && body.images
    ? { ok: false, status: 413, text: async () => JSON.stringify({ ok: false, error: '单条反馈不能超过 96 KB' }) }
    : { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, id: '20261210T000000Z-0000abce' }) }) });
  const r2 = await g.svc.send({ description: '旧收件机', imagesConfirmed: true, images: [shot(JPEG(1000))] });
  assert.equal(r2.ok, true);
  assert.equal(r2.imagesDropped, true);
  assert.equal(g.calls.intranet.length, 2);
  assert.equal(g.calls.intranet[1].images, undefined);
  assert.match(g.calls.intranet[1].text, /旧版收件机拒收/);
});

test('内网收件机不在线：图随正文一起进待发队列', async t => {
  const f = svcFixture(t, { intranet: () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; } });
  const r = await f.svc.send({ description: '离线', imagesConfirmed: true, images: [shot(JPEG(100))] });
  assert.equal(r.queued, true);
  assert.equal(r.images, 1);
  const dir = path.join(f.root, 'hub-feedback-outbox');
  const item = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  assert.equal(item.body.images.length, 1);
});

test('WeLink 路径：文字里注明另附截图，文字发出去后截图经内网另送一条；没图不多发', async t => {
  const f = svcFixture(t);
  const r = await f.svc.sendWelink({ description: '会议页白屏', imagesConfirmed: true, images: [shot(JPEG(100)), shot(JPEG(200))] });
  assert.equal(r.ok, true);
  assert.equal(r.images, 2);
  assert.equal(r.imagesSide.ok, true);
  const sent = f.calls.welink.map(a => a[a.indexOf('--text') + 1]).join('\n');
  assert.match(sent, /另附 2 张截图，经公司内网另外送给维护人，送不到会自动补发/);
  assert.equal(f.calls.intranet.length, 1);
  assert.equal(f.calls.intranet[0].images.length, 2);
  assert.match(f.calls.intranet[0].text, /一键反馈附图 2 张/);
  assert.match(f.calls.intranet[0].text, /会议页白屏/);
  const g = svcFixture(t);
  await g.svc.sendWelink({ description: '无图' });
  assert.equal(g.calls.intranet.length, 0);
});

test('WeLink 另送截图时收件机不在线：截图进待发队列，结果标 queued', async t => {
  const f = svcFixture(t, { intranet: () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ETIMEDOUT' }; throw e; } });
  const r = await f.svc.sendWelink({ description: '离线另送', imagesConfirmed: true, images: [shot(JPEG(100))] });
  assert.equal(r.ok, true, 'WeLink 文字照常发出');
  assert.equal(r.imagesSide.ok, false);
  assert.equal(r.imagesSide.queued, true);
  assert.ok(r.imagesSide.reason);
});

test('复制并打开 WeLink：复制成功后另送截图', async t => {
  const f = svcFixture(t);
  const r = await f.svc.copyOpenWelink({ description: '复制路径', imagesConfirmed: true, images: [shot(JPEG(100))] });
  assert.equal(r.copied, true);
  assert.match(r.text, /另附 1 张截图/);
  assert.equal(r.imagesSide.ok, true);
});

test('内源 Issue：图交给提交器；没传上去的那张私下送维护人，结果说清公开几张、私下几张', async t => {
  const f = svcFixture(t, { issueSubmit: async () => ({ ok: true, iid: 77, webUrl: 'https://codehub.example.invalid/g/r/issues/77', imagesUploaded: 1, imagesFailed: [1] }) });
  const r = await f.svc.submitIssue({ description: '黑板页二维码一直在生成中', category: 'bug', imagesConfirmed: true, images: [shot(JPEG(100)), shot(PNG(100))] });
  assert.equal(r.ok, true);
  assert.equal(f.calls.issue[0].images.length, 2);
  assert.match(f.calls.issue[0].fingerprint, /:/, '指纹带上图片，换了图不会被去重吞掉');
  assert.equal(r.images, 2);
  assert.equal(r.imagesUploaded, 1);
  assert.equal(r.imagesSide.ok, true);
  assert.equal(f.calls.intranet.length, 1);
  assert.equal(f.calls.intranet[0].images.length, 1);
  assert.equal(f.calls.intranet[0].images[0].type, 'image/png', '私下送的是没传上去的那张');
  assert.match(f.calls.intranet[0].text, /内源 Issue #77/);

  const g = svcFixture(t, { issueSubmit: async () => ({ ok: true, iid: 78, imagesUploaded: 1, imagesFailed: [] }) });
  const r2 = await g.svc.submitIssue({ description: '全部上传成功', category: 'bug', imagesConfirmed: true, images: [shot(JPEG(100))] });
  assert.equal(r2.imagesUploaded, 1);
  assert.equal(r2.imagesSide, undefined);
  assert.equal(g.calls.intranet.length, 0);
});

test('内源确定失败、自动改发 WeLink 时，截图跟着 WeLink 另送', async t => {
  const f = svcFixture(t, { issueSubmit: async () => ({ ok: false, code: 'forbidden', reason: '无权提单' }) });
  const r = await f.svc.submitIssue({ description: '无权提单时', category: 'bug', imagesConfirmed: true, images: [shot(JPEG(100))] });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'welink-fallback');
  assert.equal(r.imagesSide.ok, true);
  assert.equal(f.calls.intranet[0].images.length, 1);
});

test('免浏览器直连：建单前逐张上传，Markdown 嵌进正文；某张上传失败不影响建单，正文注明私下送', async () => {
  const ORIGIN = 'https://codehub.example.invalid';
  const posts = [];
  let uploads = 0;
  const auth = silentMod.createCodehubSilentAuth({
    env: { CODEHUB_TOKEN: 'tok_env_valid_123456' },
    now: () => Date.parse('2026-12-10T10:00:00Z'),
    credentialFileResolver: () => path.join(os.tmpdir(), 'no-such-cred-20261210.json'),
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/api/v4/user')) return jsonResp(200, { id: 1, username: 'u' });
      if (url.endsWith('/uploads')) {
        uploads++;
        assert.match(init.headers['Content-Type'], /^multipart\/form-data; boundary=/);
        assert.ok(Buffer.isBuffer(init.body));
        return uploads === 1 ? jsonResp(201, { markdown: '![截图1.jpg](/uploads/aa/1.jpg)' }) : jsonResp(500, {});
      }
      if (url.endsWith('/issues') && init.method === 'POST') { posts.push(JSON.parse(init.body)); return jsonResp(201, { iid: 5 }); }
      return jsonResp(404, {});
    },
  });
  assert.equal(auth.probeCandidate({ origin: ORIGIN }).available, true);
  const imgs = IMG.wireImages(IMG.normalizeImages([shot(JPEG(100)), shot(JPEG(100))]));
  const r = await auth.createIssue({ origin: ORIGIN, projectId: 1, title: 'T', description: '正文', images: imgs });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.imagesUploaded, 1);
  assert.deepEqual(r.imagesFailed, [1]);
  assert.equal(posts.length, 1, '只建一次单');
  assert.match(posts[0].description, /^正文\n\n### 截图\n\n!\[截图1\.jpg\]\(\/uploads\/aa\/1\.jpg\)/);
  assert.match(posts[0].description, /另有 1 张截图没能上传到内源/);
});

test('无头 Edge 兜底脚本：页内先传图再建单，Markdown 进正文；上传接口不通时照常建单', async () => {
  const run = async uploadOk => {
    const fetched = [];
    const ctx = {
      window: {}, sessionStorage: { getItem: () => '', setItem() {} }, location: { origin: 'https://codehub.example.invalid' },
      document: { cookie: '', querySelector: () => null }, FormData, Blob, atob, AbortSignal,
      fetch: async (url, init) => {
        fetched.push({ url, init });
        if (url.endsWith('/uploads')) {
          assert.ok(init.body instanceof FormData);
          return uploadOk ? jsonResp(201, { markdown: '![截图1.jpg](/uploads/x/1.jpg)' }) : jsonResp(404, {});
        }
        return jsonResp(201, { iid: 9 });
      },
    };
    const src = buildPostIssueScript({ projectId: 1, title: 'T', description: '正文', expectedOrigin: 'https://codehub.example.invalid',
      images: [{ name: '截图1.jpg', type: 'image/jpeg', data: JPEG(10).toString('base64') }] });
    const out = await vm.runInNewContext(src, ctx);
    const issuePost = fetched.find(f => f.url.endsWith('/issues'));
    return { out, desc: JSON.parse(issuePost.init.body).description };
  };
  const ok = await run(true);
  assert.equal(ok.out.ok, true);
  assert.equal(ok.out.imagesUploaded, 1);
  assert.match(ok.desc, /^正文\n\n### 截图\n\n!\[截图1\.jpg\]\(\/uploads\/x\/1\.jpg\)$/);
  const bad = await run(false);
  assert.equal(bad.out.ok, true);
  assert.deepEqual([...bad.out.imagesFailed], [0]);
  assert.match(bad.desc, /^正文\n\n（另有 1 张截图没能上传到内源/);
});

test('提交器模拟内源（隔离 E2E 用）：附图走 /uploads，正文带回 Markdown', async () => {
  const seen = [];
  const sub = createOpenxIssueSubmitter({
    env: { AI_HUB_OPENX_ISSUE_MOCK_URL: 'http://127.0.0.1:18999', AI_HUB_OPENX_ISSUE: '1' },
    silentAuth: null, runInEdge: async () => { throw new Error('不应走到真实 Edge'); },
    logger: { info() {}, warn() {} },
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith('/uploads')) return jsonResp(201, { url: '/uploads/m/1.jpg' });
      return jsonResp(201, { iid: 3 });
    },
  });
  const r = await sub.submit({ title: 'T', description: 'D', images: IMG.wireImages(IMG.normalizeImages([shot(JPEG(10))])), fingerprint: 'fp' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.imagesUploaded, 1);
  const issue = seen.find(s => s.url.endsWith('/issues'));
  assert.match(JSON.parse(issue.init.body).description, /!\[截图1\.jpg\]\(\/uploads\/m\/1\.jpg\)/);
});

test('审查 P1-1 纵深防御：带图但界面没传「已确认」时，四个发送入口都不发', async t => {
  const f = svcFixture(t, { issueSubmit: async () => ({ ok: true, iid: 9 }) });
  const img = [shot(JPEG(100))];
  for (const [name, call] of [
    ['send', () => f.svc.send({ description: 'x', images: img })],
    ['sendWelink', () => f.svc.sendWelink({ description: 'x', images: img })],
    ['copyOpenWelink', () => f.svc.copyOpenWelink({ description: 'x', images: img, imagesConfirmed: 'yes' })],
    ['submitIssue', () => f.svc.submitIssue({ description: 'x', category: 'bug', images: img })],
    ['copyOpenIssue', () => f.svc.copyOpenIssue({ description: 'x', category: 'bug', images: img })],
  ]) {
    const r = await call();
    assert.equal(r.ok, false, name);
    assert.equal(r.code, 'images-unconfirmed', name);
  }
  assert.equal(f.calls.intranet.length + f.calls.welink.length + f.calls.issue.length, 0, '一条都没发出去');
  const r = await f.svc.send({ description: '无图不受影响' });
  assert.equal(r.ok, true);
});

test('审查 P1-4：normalizeImages 只看前 12 项，超长字符串不做正则直接丢', () => {
  const big = 'A'.repeat(Math.ceil(IMG.MAX_IMAGE_BYTES * 4 / 3) + 200);
  const list = [...Array(12).fill({ data: big }), shot(JPEG(10))];
  assert.equal(IMG.normalizeImages(list).length, 0, '第 13 项不再看');
  assert.equal(IMG.normalizeImages([{ data: big }, shot(JPEG(10))]).length, 1);
});

test('审查 P1-5：无头 Edge 脚本剩余时间不够时不传图，直接建单并把图记为失败（改走私下通道），不吃建单窗口', async () => {
  const fetched = [];
  const ctx = {
    window: {}, sessionStorage: { getItem: () => '', setItem() {} }, location: { origin: 'https://codehub.example.invalid' },
    document: { cookie: '', querySelector: () => null }, FormData, Blob, atob, AbortSignal, Date,
    fetch: async (url, init) => { fetched.push(url); return jsonResp(201, url.endsWith('/uploads') ? { markdown: '![a](/u/a)' } : { iid: 11 }); },
  };
  // 只剩 15 秒：减去建单窗口 14 秒和 2 秒余量后不足 3 秒
  const src = buildPostIssueScript({ projectId: 1, title: 'T', description: '正文', expectedOrigin: 'https://codehub.example.invalid', deadlineAt: Date.now() + 15000,
    images: [{ name: '截图1.jpg', type: 'image/jpeg', data: JPEG(10).toString('base64') }] });
  const out = await vm.runInNewContext(src, ctx);
  assert.equal(out.ok, true);
  assert.deepEqual([...out.imagesFailed], [0]);
  assert.equal(fetched.filter(u => u.endsWith('/uploads')).length, 0, '没发上传');
  assert.equal(fetched.filter(u => u.endsWith('/issues')).length, 1, '照常建单');
});
