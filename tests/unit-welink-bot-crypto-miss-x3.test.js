'use strict';
// RSI r6 X3（#537 后续）：系统加密长期不可用时，connect() 只按退避无限重试，lastError 一直为空，
// 助理页接通状态行永远停在「正在连接 WeLink…」，没有终态也没有「立即重连」。
// 修复：连续 CRYPTO_MISS_LIMIT 次未就绪写出错原因（状态行据此显示「出错 + 立即重连」），后台仍按退避重试；
// 加密恢复后接通即清掉；用户点「立即重连」时若仍不可用，立即给出错终态。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const B = require('../core/company-assistant/welink-bot');

class FakeWS {
  constructor(url) { this.url = url; this.handlers = {}; FakeWS.all.push(this); }
  addEventListener(name, fn) { (this.handlers[name] ||= []).push(fn); }
  emit(name, ev = {}) { for (const fn of this.handlers[name] || []) fn(ev); }
  send() {}
  close() { this.emit('close', { code: 1000, reason: '' }); }
  terminate() { this.emit('close', { code: 1006, reason: '' }); }
}
FakeWS.all = [];

function fixture() {
  let appReady = true, changed = 0;
  const safeStorage = { isEncryptionAvailable: () => appReady, encryptString: s => Buffer.from('enc:' + s), decryptString: b => String(b).slice(4) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-bot-x3-'));
  const a = { dir, now: () => Date.now(), changed() { changed += 1; }, read: (n, fb) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return fb; } },
    write: (n, v) => fs.writeFileSync(path.join(dir, n), JSON.stringify(v)) };
  const events = [];
  const bot = new B.WelinkBot(a, { safeStorage, welinkBot: { manual: true, WebSocket: FakeWS, domain: 'example.com', mac: 'aa:bb', log: (e, d) => events.push([e, d]), isOnline: () => true } });
  bot.saveCred({ ak: 'AK', sk: 'SK' });
  return { bot, events, setReady: v => { appReady = v; }, changed: () => changed };
}

test('X3 加密一直不可用：前几次仍显示「正在连接」，连续 N 次后写出错原因并通知界面刷新', () => {
  const { bot, events, setReady, changed } = fixture();
  setReady(false);
  bot.start(); // 第 1 次
  for (let i = 1; i < B.CRYPTO_MISS_LIMIT - 1; i += 1) bot.connect();
  assert.equal(bot.status().lastError, '', '刚启动的短暂未就绪不报错');
  const c0 = changed();
  bot.connect(); // 第 N 次
  assert.equal(bot.status().lastError, B.CRYPTO_MISS_ERROR);
  assert.match(bot.status().lastError, /立即重连/);
  assert.notEqual(bot.status().phase, 'ready');
  assert.ok(changed() > c0, '写了出错原因要通知界面刷新');
  assert.notEqual(bot.credBroken, true, '不判凭据坏了，看门狗仍会重试');
  const c1 = changed();
  bot.connect();
  assert.equal(changed(), c1, '已在出错态时不重复写盘、不刷屏');
  assert.ok(events.some(([e, d]) => e === 'crypto-not-ready' && d.kind === 'limit'), '日志记一笔到达上限');
  // 后台重试照常：加密恢复后看门狗连上、接通后清掉错误
  setReady(true);
  const n = FakeWS.all.length;
  assert.equal(bot.tick(), null, 'manual 模式下 tick 不自动重连');
  bot.connect();
  assert.equal(FakeWS.all.length, n + 1);
  const ws = FakeWS.all.at(-1);
  ws.emit('open');
  ws.emit('message', { data: JSON.stringify({ type: 'register_ok' }) });
  assert.equal(bot.status().phase, 'ready');
  assert.equal(bot.status().lastError, '');
  assert.equal(bot.cryptoMiss, 0);
  bot.close();
});

test('X3 用户点「立即重连」时加密仍不可用：立即给出错终态，不回到无尽的「正在连接」', () => {
  const { bot, setReady } = fixture();
  setReady(false);
  bot.start();
  assert.equal(bot.status().lastError, '');
  assert.equal(bot.reconnectByUser(), true);
  assert.equal(bot.status().lastError, B.CRYPTO_MISS_ERROR);
  bot.close();
});

test('X3 后台退避有上限（不会越等越久超过 5 分钟）', () => {
  const { bot, setReady } = fixture();
  setReady(false);
  bot.manual = false;
  bot.start();
  for (let i = 0; i < 12; i += 1) { clearTimeout(bot.retry); bot.retry = null; bot.connect(); }
  assert.ok(bot.backoff <= B.BACKOFF_MAX_MS);
  assert.equal(bot.status().lastError, B.CRYPTO_MISS_ERROR);
  bot.close();
});
