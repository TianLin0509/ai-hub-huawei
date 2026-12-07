'use strict';
// #537 每次 Hub 重启后 WeLink 私聊助手都断：助理服务在 app ready 之前就 start，Windows 上 safeStorage 此时还不可用，
// 以前 connect() 把它当成「凭据读不出来」并标记 credBroken，看门狗从此不再重试，只能重新绑定。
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
  let appReady = true;
  const safeStorage = { isEncryptionAvailable: () => appReady, encryptString: s => Buffer.from('enc:' + s), decryptString: b => String(b).slice(4) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-bot-537-'));
  const a = { dir, now: () => Date.now(), changed() {}, read: (n, fb) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return fb; } },
    write: (n, v) => fs.writeFileSync(path.join(dir, n), JSON.stringify(v)) };
  const bot = new B.WelinkBot(a, { safeStorage, welinkBot: { manual: true, WebSocket: FakeWS, domain: 'example.com', mac: 'aa:bb', log: () => {}, isOnline: () => true } });
  bot.saveCred({ ak: 'AK', sk: 'SK' });
  return { bot, setReady: v => { appReady = v; } };
}

test('#537 重启时加密还没就绪：不判凭据坏了、排队重连，就绪后看门狗自动连上', () => {
  const { bot, setReady } = fixture();
  setReady(false); // 模拟 Hub 刚启动、app ready 之前
  bot.manual = false;
  const n = FakeWS.all.length;
  bot.start();
  assert.equal(FakeWS.all.length, n, '加密没就绪时不建连接');
  assert.notEqual(bot.credBroken, true, '不能标成凭据坏了');
  assert.equal(/凭据读不出来/.test(bot.status().lastError), false, '状态页不报「凭据读不出来」');
  assert.ok(bot.retry, '已排好稍后重连');
  clearTimeout(bot.retry); bot.retry = null;
  setReady(true);
  assert.equal(bot.tick(), 'lost');
  assert.equal(FakeWS.all.length, n + 1, '就绪后看门狗立即重连');
  bot.close();
});

test('#537 凭据确实读不出来时显示原因；用户点「立即重连」会清掉标记重新连', () => {
  const { bot } = fixture();
  const realSafe = bot.safe.bind(bot);
  bot.safe = () => ({ decryptString: () => { throw new Error('bad'); } });
  bot.start();
  assert.equal(bot.credBroken, true);
  assert.match(bot.status().lastError, /立即重连/);
  bot.safe = realSafe;
  const n = FakeWS.all.length;
  assert.equal(bot.reconnectByUser(), true);
  assert.equal(bot.credBroken, false);
  assert.equal(FakeWS.all.length, n + 1, '点了就立刻重连');
  assert.equal(bot.status().lastError, '');
  bot.close();
  bot.forget();
  assert.equal(bot.reconnectByUser(), false, '没绑定时不连');
});
