'use strict';
// Issue #20（2026-12-01）：安装 PPT Doctor 时内源下载到一半报 net::ERR_HTTP2_PROTOCOL_ERROR，整包作废，
// 提示还说成「请确认电脑连着公司网络」。修复：下载器在同一个内源地址上带 Range 断点续传；提示改说「中途断流、网络是通的」。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');

const openxConfig = require('../core/app-update/openx-config');
const openxSource = require('../core/app-update/openx-source');
const { downloadWithFallback } = require('../core/app-update/downloader');

const API = openxSource.DEFAULT_API;
const FILE_HOST = new URL('files/', openxConfig.fileSite).href;
const ENV = { AI_HUB_OPENX: '1' };
const FILE = 'PPT-Doctor-2.1.0.zip';
const json = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });

test.beforeEach(() => openxSource._reset());

const body = crypto.randomBytes(300 * 1024);
const expect = { file: FILE, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
const tmpDest = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'resume-')), FILE);

// 先吐出 cut 字节，然后像 Chromium 一样报 net::ERR_HTTP2_PROTOCOL_ERROR。
function brokenStream(buf, cut) {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent) { sent = true; controller.enqueue(new Uint8Array(buf.subarray(0, cut))); return; }
      controller.error(new Error('net::ERR_HTTP2_PROTOCOL_ERROR'));
    },
  });
}

// plan：依次对应每次请求附件——数字 = 先吐出这么多字节再报 ERR_HTTP2_PROTOCOL_ERROR；'fail' = 这次连都连不上；
// 省略（undefined）= 正常给完。rangeOk：服务器是否认 Range。
function openxNet({ plan = [], rangeOk = true, external = [] } = {}) {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    if (/github|aliyun|example\.invalid/i.test(url)) { external.push(url); throw new Error('不应访问外网源'); }
    if (url.startsWith(API + 'by_project_id')) return json({ code: '0', data: { records: [{ id: 7, version: 'ppt-doctor-2.1.0', releaseTime: '2026-12-01 09:00:00' }] } });
    if (url.startsWith(API + 'by_id')) return json({ code: '0', data: { binaryPackages: [{ originalFileName: FILE, url: FILE_HOST + FILE }] } });
    if (url === FILE_HOST + FILE) {
      const range = init.headers && init.headers.Range;
      calls.push(range || 'full');
      const step = plan[n++];
      if (step === 'fail') throw new Error('net::ERR_CONNECTION_RESET');
      const start = range && rangeOk ? Number(/bytes=(\d+)-/.exec(range)[1]) : 0;
      const slice = body.subarray(start);
      const stream = step != null ? brokenStream(slice, step) : new Response(slice).body;
      const headers = { 'content-length': String(slice.length) };
      if (start) headers['content-range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
      return new Response(stream, { status: start ? 206 : 200, headers });
    }
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, calls };
}
const run = (net, extra = {}) => downloadWithFallback({ sources: [], version: '2.1.0', expect, dest: tmpDest(), fetchImpl: net.fetchImpl,
  openx: { env: ENV, release: 'ppt-doctor-2.1.0' }, resumeDelayMs: 0, ...extra });
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('#20 内源下到一半报 ERR_HTTP2_PROTOCOL_ERROR：在内源上从断点续传，文件完整、校验通过、不碰外网', async () => {
  const external = [];
  const net = openxNet({ plan: [100 * 1024, 50 * 1024], external });
  const dest = tmpDest();
  const r = await downloadWithFallback({ sources: [{ id: 'doctor', name: 'x', url: 'https://dl.example.invalid/' + FILE }], version: '2.1.0',
    expect, dest, fetchImpl: net.fetchImpl, openx: { env: ENV, release: 'ppt-doctor-2.1.0' } });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.equal(r.source.id, 'openx');
  assert.deepEqual(net.calls, ['full', `bytes=${100 * 1024}-`, `bytes=${150 * 1024}-`], '第二、三次请求从断点续传');
  assert.equal(r.attempts[0].resumes, 2);
  assert.equal(sha(dest), expect.sha256);
  assert.deepEqual(external, [], '续传不换通道');
});

test('#20 服务器不认 Range（回 200 整个文件）：从头读并丢掉已收到的部分，结果仍正确', async () => {
  const net = openxNet({ plan: [120 * 1024], rangeOk: false });
  const dest = tmpDest();
  const r = await run(net, { dest });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.equal(sha(dest), expect.sha256);
});

test('#20 返工 r1：断了 8 次但每次都有进展，连续次数清零，能下完（原来第 5 次就整包作废）', async () => {
  const net = openxNet({ plan: Array(8).fill(30 * 1024) });
  const dest = tmpDest();
  const r = await run(net, { dest });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.equal(r.attempts[0].resumes, 8);
  assert.equal(net.calls.length, 9);
  assert.equal(sha(dest), expect.sha256);
});

test('#20 返工 r1：续传时重连失败一次，接着再连，能下完', async () => {
  const net = openxNet({ plan: [100 * 1024, 'fail'] });
  const dest = tmpDest();
  const r = await run(net, { dest });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.deepEqual(net.calls, ['full', `bytes=${100 * 1024}-`, `bytes=${100 * 1024}-`], '重连失败后在同一断点再连');
  assert.equal(sha(dest), expect.sha256);
});

test('#20 连续断且没有进展：连续 4 次后放弃，提示照实说「内源连接中途被断开，已重试 N 次」，不说没连公司网络', async () => {
  const net = openxNet({ plan: [10, 0, 'fail', 0, 'fail', 0, 0, 0] });
  const dest = tmpDest();
  const r = await run(net, { dest });
  assert.equal(r.ok, false);
  assert.equal(net.calls.length, 5, '首次 + 连续 4 次续传（含重连失败）');
  const reason = r.attempts[0].reason;
  assert.match(reason, /内源连接中途被断开，已自动重试 4 次仍没下完/);
  assert.doesNotMatch(reason, /请确认电脑连着公司网络|网络是通的/);
  assert.equal(fs.readdirSync(path.dirname(dest)).filter(f => f.endsWith('.part')).length, 0, '失败不留任何 .part 半截文件');
});

test('#20 返工 r1：一直断但每次有一点进展，总次数到 20 次封顶', async () => {
  const net = openxNet({ plan: Array(40).fill(10) });
  const r = await run(net);
  assert.equal(r.ok, false);
  assert.equal(net.calls.length, 21, '首次 + 20 次续传');
  assert.match(r.attempts[0].reason, /已自动重试 20 次/);
});

test('#20 真连不上内源时仍提示检查公司网络（原口径不变）', () => {
  assert.match(openxSource.userReason('内源连不上：fetch failed', { file: FILE }), /请确认电脑连着公司网络/);
});

// 返工 r2：多片（.000/.001/.002）——内源单个附件有大小上限，PPT Doctor 实际就是分片放的。
// plan 每一项对应一次请求分片：{ cut, mode:'error' } 先给 cut 字节再报 HTTP/2 错；{ cut, mode:'trunc' } 给 cut 字节后静默结束；省略 = 正常给完。
function pieceNet({ plan = [] } = {}) {
  const parts = [body.subarray(0, 100 * 1024), body.subarray(100 * 1024, 200 * 1024), body.subarray(200 * 1024)];
  const names = parts.map((_, i) => `${FILE}.${String(i).padStart(3, '0')}`);
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith(API + 'by_project_id')) return json({ code: '0', data: { records: [{ id: 7, version: 'ppt-doctor-2.1.0', releaseTime: '2026-12-01 09:00:00' }] } });
    if (url.startsWith(API + 'by_id')) return json({ code: '0', data: { binaryPackages: names.map(name => ({ originalFileName: name, url: FILE_HOST + name })) } });
    const i = names.findIndex(name => url === FILE_HOST + name);
    if (i < 0) return new Response('nope', { status: 404 });
    const range = init.headers && init.headers.Range;
    calls.push(`${i}:${range || 'full'}`);
    const start = range ? Number(/bytes=(\d+)-/.exec(range)[1]) : 0;
    if (start >= parts[i].length) return new Response('', { status: 416, headers: { 'content-range': `bytes */${parts[i].length}` } });
    const slice = parts[i].subarray(start), step = plan[n++];
    let stream = new Response(slice).body;
    if (step && step.mode === 'error') stream = brokenStream(slice, step.cut);
    if (step && step.mode === 'trunc') stream = new Response(slice.subarray(0, step.cut)).body;
    const headers = { 'content-length': String(slice.length) };
    if (start) headers['content-range'] = `bytes ${start}-${parts[i].length - 1}/${parts[i].length}`;
    return new Response(stream, { status: start ? 206 : 200, headers });
  };
  return { fetchImpl, calls };
}

test('#20 返工 r2：多片中间一片被静默截断，当场在这一片续传，不白下后面的片', async () => {
  const net = pieceNet({ plan: [undefined, { mode: 'trunc', cut: 40 * 1024 }] });
  const dest = tmpDest();
  const r = await run(net, { dest });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.deepEqual(net.calls, ['0:full', '1:full', `1:bytes=${40 * 1024}-`, '2:full']);
  assert.equal(sha(dest), expect.sha256);
});

test('#20 返工 r2：某片收满后在流尾报错，从末尾续传回 416：按这片下完处理，接着下一片', async () => {
  const net = pieceNet({ plan: [{ mode: 'error', cut: 100 * 1024 }] });
  const dest = tmpDest();
  const r = await run(net, { dest });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.deepEqual(net.calls, ['0:full', `0:bytes=${100 * 1024}-`, '1:full', '2:full']);
  assert.equal(sha(dest), expect.sha256);
});

test('#20 返工 r2：「文件不完整」与续传遇网关确认页都不再说成没连公司网络', () => {
  assert.doesNotMatch(openxSource.userReason('内源下载失败：文件不完整：应为 1 MB，只收到 0.5 MB', { file: FILE }), /请确认电脑连着公司网络/);
  assert.match(openxSource.userReason('内源下载失败：续传时收到的是网页而不是文件，可能被公司代理拦截', { file: FILE }), /安全网关/);
});
