'use strict';
// WeLink 扫码登录：码到期自动换新码 + 倒计时 + 保存图片（2026-12-17）。
// 依据 2026-12-17 绿区实测 welink-cli 1.0.20（隔离目录、不扫）：出码后等满 300 秒，打「QR code scan timeout, please try again」退出码 1。
// 下面 CLI 原文的行序、措辞照真机；二维码图案用 vendor 生成器合成（真机图案每次不同）。
// 旧代码：码到期 → 面板「登录没成功：二维码超时了」，要本人点「重新获取二维码」；Hub 自己的 5 分钟硬时限还比 CLI 先到。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const W = require('../core/company-assistant/welink');
const { CompanyAssistant } = require('../core/company-assistant/service');

function matrixOf(text) {
  const q = require('../core/vendor/qrcode-generator')(0, 'M');
  q.addData(text); q.make();
  const n = q.getModuleCount(), m = [];
  for (let y = 0; y < n; y++) { const r = []; for (let x = 0; x < n; x++) r.push(q.isDark(y, x)); m.push(r); }
  return m;
}
// 真机 1.0.20 的 auth login 输出（12-17 绿区原样的非图案行）。
const qrOutput = (id, { elapsed = [3, 6], timeout = false, scanned = false } = {}) => [
  'Obtaining QR code...',
  '========================================',
  '     WeLink QR Code Login',
  '========================================',
  'Please scan QR code below with WeLink mobile app:',
  W.qrBlocksFromMatrix(matrixOf('https://example.invalid/qr/' + id)),
  'If QR code is not displayed correctly, open this URL to scan:',
  'https://example.invalid/qrcodes/img/' + id,
  'Waiting for scan...',
  ...elapsed.map(s => `Waiting for scan... (elapsed ${s} seconds)`),
  ...(scanned ? ['Scan successful! Obtaining login credentials...'] : []),
  ...(timeout ? ['Error: QR code scan timeout, please try again'] : []),
].join('\n') + '\n';

const tick = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await tick(5); } return false; }

function makeAssistant(t, { clock = () => Date.now(), deps = {}, authed = () => false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-qr-renew-'));
  const logins = [], statuses = [];
  const a = new CompanyAssistant({
    dataDir: root, now: clock, noTools: true, bus: { latest: () => [] }, spawnRetryMs: 0, ...deps,
    welinkRun: (args, opts) => {
      if (args[1] === 'status') statuses.push(Date.now());
      if (args[1] === 'status') return Promise.resolve(authed() ? { code: 0, stdout: 'UID: user001\nUser Token: valid (expires in 27m)\n', stderr: '' } : { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' });
      if (args[1] === 'login') {
        const n = logins.length + 1, call = { n, opts, finish: null };
        logins.push(call);
        return new Promise((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('已停止这次 WeLink 登录'), { code: 'WELINK_ABORTED' })), { once: true });
          // 照 welink.run 的硬时限：超时按 WELINK_TIMEOUT 失败（只在测试把时限调小时会触发）
          if (opts.timeoutMs < 10000) setTimeout(() => reject(Object.assign(new Error(`welink-cli 超过 ${opts.timeoutMs} 毫秒没返回`), { code: 'WELINK_TIMEOUT' })), opts.timeoutMs);
          setTimeout(() => opts.onData?.(qrOutput('code' + n)), 2);
          // 测试里手动让这张码「到期」：先流出超时那行，再以退出码 1 结束（真机顺序）。
          // 只流出到期那行、进程不退（CLI 卡住）：交给 Hub 的硬时限
          call.printTimeoutOnly = () => opts.onData?.(qrOutput('code' + n, { timeout: true }));
          call.finish = (out = qrOutput('code' + n, { timeout: true })) => { opts.onData?.(out); setTimeout(() => resolve({ code: 1, stdout: out, stderr: '' }), 2); };
        });
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    },
  });
  a.cli = () => 'C:\\fixture\\welink-cli.exe';
  a.refresh = async () => ({});
  t.after(() => { a.loginStop?.abort(); a.welinkGate.flush(); a.auth.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { a, logins, root, statuses };
}

test('码到期（CLI 报 QR code scan timeout）：自动再要一张，不报失败、不用本人点；倒计时按出码时间算', async t => {
  let now = Date.parse('2026-12-17T15:00:00+08:00');
  const { a, logins } = makeAssistant(t, { clock: () => now });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr), '第一张码应出现');
  const first = a.loginFlow;
  assert.equal(first.round, 1);
  assert.equal(first.qrExpiresAt - first.qrAt, W.QR_SCAN_TIMEOUT_MS);
  assert.equal(W.QR_SCAN_TIMEOUT_MS, 300000);
  // 同一张码后续输出（elapsed 刷新）不重置倒计时
  now += 9000; logins[0].opts.onData(qrOutput('code1', { elapsed: [3, 6, 9] }));
  assert.equal(a.loginFlow.qrAt, first.qrAt);
  // 到期：超时那行一流出就显示「正在换新码」，不闪「登录没成功」
  now += 300000;
  const seen = [];
  const prevChanged = a.changed.bind(a);
  a.changed = () => { seen.push({ state: a.loginFlow?.state, phase: a.loginFlow?.progress?.phase, renewing: a.loginFlow?.renewing }); return prevChanged(); };
  logins[0].finish();
  assert.ok(await until(() => logins.length === 2), '应自动再起一次 auth login（旧代码不会）');
  assert.ok(await until(() => a.loginFlow?.qr && a.loginFlow.round === 2), '第二张码应出现');
  assert.ok(!seen.some(s => s.state === 'failed' || s.phase === 'failed'), '换码过程中不出现失败状态：' + JSON.stringify(seen));
  assert.ok(seen.some(s => s.renewing === true), '换码期间应标为 renewing');
  assert.equal(a.loginFlow.state, 'waiting');
  assert.equal(a.loginFlow.sessionStartedAt, first.sessionStartedAt, '30 分钟上限从本人点下去算起');
  assert.equal(a.loginFlow.qrAt, now);
});

test('连续 30 分钟没扫：停止换码，给「30 分钟没扫」和重新获取', async t => {
  let now = Date.parse('2026-12-17T15:00:00+08:00');
  const { a, logins } = makeAssistant(t, { clock: () => now });
  await a.login();
  for (let i = 0; i < 6; i++) {
    assert.ok(await until(() => logins.length === i + 1 && a.loginFlow?.qr), `第 ${i + 1} 张码`);
    now += 305000;
    logins[i].finish();
    if (i < 5) assert.ok(await until(() => logins.length === i + 2), `第 ${i + 2} 次要码`);
  }
  assert.ok(await until(() => a.loginFlow?.state === 'failed'));
  assert.equal(logins.length, 6, '30 分钟内 6 张码（每张 5 分钟），之后不再要');
  assert.equal(a.loginFlow.cause.id, 'qr-idle');
  assert.match(a.loginFlow.error, /30 分钟没扫/);
  await tick(30);
  assert.equal(logins.length, 6);
});

test('换码前查真实登录状态（不信缓存）：别处已登上就收尾为成功，不再要码', async t => {
  let online = false;
  const { a, logins, statuses } = makeAssistant(t, { authed: () => online });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  a.auth.status = () => ({ state: 'needs_scan' }); // 缓存仍说要扫码
  online = true;
  const before = statuses.length;
  logins[0].finish();
  assert.ok(await until(() => a.loginFlow?.state === 'ok'));
  assert.ok(statuses.length > before, '换码前应跑一次 auth status');
  await tick(20);
  assert.equal(logins.length, 1);
});

test('缓存说在线、实际已掉线：照样换码，不误报成功', async t => {
  const { a, logins } = makeAssistant(t, { authed: () => false });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  a.auth.status = () => ({ state: 'online' });
  logins[0].finish();
  assert.ok(await until(() => logins.length === 2), '应再要一张码');
  assert.notEqual(a.loginFlow.state, 'ok');
});

test('30 分钟整轮截止是硬的：到点就停，不等这张码自己到期', async t => {
  const { a, logins } = makeAssistant(t, { deps: { loginRenewMaxMs: 120 } });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  assert.ok(await until(() => a.loginFlow?.state === 'failed', 2000), '截止定时器应收尾');
  assert.equal(a.loginFlow.cause.id, 'qr-idle');
  assert.equal(logins.length, 1);
});

test('CLI 打出到期那行却不退出：Hub 硬时限到了照样换码（不按失败收尾）', async t => {
  const { a, logins } = makeAssistant(t, { deps: { loginProcMaxMs: 80 } });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  logins[0].printTimeoutOnly();
  assert.equal(a.loginFlow.renewing, true);
  assert.ok(await until(() => logins.length === 2, 3000), '硬时限后应自动再要码');
  assert.notEqual(a.loginFlow.state, 'failed');
});

test('扫过码后才超时：照常按失败核对，不自动换码', async t => {
  const { a, logins } = makeAssistant(t);
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  logins[0].finish(qrOutput('code1', { scanned: true, timeout: true }));
  assert.notEqual(a.loginFlow.renewing, true);
  assert.equal(a.loginFlow.progress?.phase, 'failed');
  // 命令以退出码 1 结束、核对没登上 → 失败收尾，不再要码
  assert.ok(await until(() => a.loginFlow?.state === 'failed'));
  await tick(20);
  assert.equal(logins.length, 1);
});

test('Hub 的登录命令硬时限比 CLI 的 5 分钟长：让 CLI 自己报到期（旧代码两者都是 300 秒）', async t => {
  const { a, logins } = makeAssistant(t);
  await a.login();
  assert.ok(await until(() => logins.length === 1));
  assert.ok(logins[0].opts.timeoutMs > W.QR_SCAN_TIMEOUT_MS + 30000, '硬时限 ' + logins[0].opts.timeoutMs);
});

test('保存图片默认开（用户手机实测相册能识别）；HUB_WELINK_QR_SAVE=0 可关', async t => {
  const { a, root } = makeAssistant(t);
  const prev = process.env.HUB_WELINK_QR_SAVE; delete process.env.HUB_WELINK_QR_SAVE;
  t.after(() => { if (prev === undefined) delete process.env.HUB_WELINK_QR_SAVE; else process.env.HUB_WELINK_QR_SAVE = prev; });
  assert.equal(W.qrSaveEnabled(), true, '默认开');
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  assert.ok(fs.existsSync(a.saveLoginQr({ dir: path.join(root, 'dl0') }).path));
  process.env.HUB_WELINK_QR_SAVE = '0';
  assert.equal(W.qrSaveEnabled(), false);
  assert.throws(() => a.saveLoginQr({ dir: root }), /没有开放保存二维码/);
});

test('面板提示写清码 5 分钟内有效、保存后尽快识别', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/w3-login-pill.js'), 'utf8');
  assert.match(src, /码 5 分钟内有效，保存后尽快在手机上识别/);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../core/i18n/locales/en/w3login.json'), 'utf8'));
  assert.ok(Object.keys(en).some(k => /码 5 分钟内有效/.test(k)));
});

test('保存图片：存成手机认得的 PNG，图案与当前码一致；矩阵不随状态发给页面', async t => {
  const { a, root } = makeAssistant(t);
  process.env.HUB_WELINK_QR_SAVE = '1'; t.after(() => { delete process.env.HUB_WELINK_QR_SAVE; });
  assert.throws(() => a.saveLoginQr({ dir: root }), /没有可保存的二维码/);
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  assert.ok(!('matrix' in JSON.parse(JSON.stringify(a.loginFlow.qr))), '矩阵不进 JSON / IPC');
  const r = a.saveLoginQr({ dir: path.join(root, 'Downloads') });
  assert.match(r.name, /^WeLink登录二维码-\d{8}-\d{6}\.png$/);
  assert.equal(r.qrAt, a.loginFlow.qrAt);
  const png = fs.readFileSync(r.path);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // 解出像素，按模块回读，与码矩阵逐格一致
  const W0 = png.readUInt32BE(16), H0 = png.readUInt32BE(20);
  let off = 8, idat = [];
  while (off < png.length) { const len = png.readUInt32BE(off), type = png.toString('ascii', off + 4, off + 8); if (type === 'IDAT') idat.push(png.subarray(off + 8, off + 8 + len)); off += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const m = a.loginFlow.qr.matrix, cell = 10, margin = 4;
  assert.equal(W0, (m.length + margin * 2) * cell); assert.equal(H0, W0);
  for (let y = 0; y < m.length; y++) for (let x = 0; x < m.length; x++) {
    const px = raw[((y + margin) * cell + 5) * (W0 + 1) + 1 + (x + margin) * cell + 5];
    assert.equal(px === 0, m[y][x], `模块 ${x},${y}`);
  }
});

test('保存图片：码已过到期时间（CLI 还没换上新码）不给存；同一秒存两次不覆盖', async t => {
  let now = Date.parse('2026-12-17T15:00:00+08:00');
  const { a, root } = makeAssistant(t, { clock: () => now });
  process.env.HUB_WELINK_QR_SAVE = '1'; t.after(() => { delete process.env.HUB_WELINK_QR_SAVE; });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  const dir = path.join(root, 'dl');
  const r1 = a.saveLoginQr({ dir }), r2 = a.saveLoginQr({ dir });
  assert.notEqual(r1.path, r2.path);
  assert.ok(fs.existsSync(r1.path) && fs.existsSync(r2.path));
  now += W.QR_SCAN_TIMEOUT_MS;
  assert.throws(() => a.saveLoginQr({ dir }), /已到期/);
});

test('保存图片：已扫码或已失败时不给存（这张码已经没用）', async t => {
  const { a, root } = makeAssistant(t);
  process.env.HUB_WELINK_QR_SAVE = '1'; t.after(() => { delete process.env.HUB_WELINK_QR_SAVE; });
  await a.login();
  assert.ok(await until(() => a.loginFlow?.qr));
  a.loginFlow = { ...a.loginFlow, progress: { phase: 'scanned' } };
  assert.throws(() => a.saveLoginQr({ dir: root }), /没有可保存的二维码/);
});
