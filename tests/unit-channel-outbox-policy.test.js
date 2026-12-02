// tests/unit-channel-outbox-policy.test.js —— 待发箱（游标对账、补发计数持久化、交人判断）与自动兜底策略。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const test = require('node:test');
const { Outbox, normalizeText } = require('../core/channel/outbox');
const { FallbackPolicy } = require('../core/channel/fallback-policy');
const { installed, wrapSync, RETRIES } = require('../core/fs-rename-retry');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'choutbox-'));

(function run() {
  // O1：持久化与原子写，重开后还在
  {
    const box = new Outbox({ directory: TEMP, sessionId: 's1' });
    const e = box.add('你好\r\n  世界 ', 'user');
    assert.strictEqual(e.state, 'pending');
    assert.strictEqual(new Outbox({ directory: TEMP, sessionId: 's1' }).list().length, 1);
    assert.strictEqual(normalizeText('你好\r\n  世界 '), normalizeText('你好\n世界'));
    console.log('PASS O1 persist');
  }

  // O2：游标对账 —— 只认游标之后、且不早于发出时刻的同文 user 条目；哈希按实际发出的文字
  {
    let t = 1000;
    const box = new Outbox({ directory: TEMP, sessionId: 's2', now: () => t });
    const a = box.add('继续', 'user');
    t = 10_000;
    box.markSent(a.id, { cursor: 'L10' });
    const e = box.get(a.id);
    assert.strictEqual(Outbox.judge(e, []), 'missing', '游标之后没有');
    assert.strictEqual(Outbox.judge(e, [{ text: '继续', at: 5000 }]), 'missing', '早于发出时刻的是以前说的');
    assert.strictEqual(Outbox.judge(e, [{ text: '继续', at: 10_500 }]), 'confirmed');
    assert.strictEqual(Outbox.judge(e, [{ text: '继续' }]), 'confirmed', '记录没带时间时只看游标');
    assert.strictEqual(Outbox.judge({ ...e, cursor: null }, [{ text: '继续' }]), 'unknown', '没有游标：判断不了');
    assert.strictEqual(Outbox.judge(e, null), 'unknown', '读不到记录：判断不了');
    // 同文两条：一条记录只抵一个
    const b = box.add('继续', 'group'); box.markSent(b.id, { cursor: 'L10' });
    const used = new Set(); const rows = [{ text: '继续', at: 10_100 }];
    assert.strictEqual(Outbox.judge(box.get(a.id), rows, used), 'confirmed');
    assert.strictEqual(Outbox.judge(box.get(b.id), rows, used), 'missing');
    // 实际发出的文字（群聊包装后）和净文本都认（修订 2 第 3 条 + 修订 3 B2）；别的话不认
    const c = box.add('原文', 'group'); box.markSent(c.id, { cursor: 1, text: '【群聊】原文' });
    assert.strictEqual(Outbox.judge(box.get(c.id), [{ text: '【群聊】原文' }]), 'confirmed');
    assert.strictEqual(Outbox.judge(box.get(c.id), [{ text: '原文' }]), 'confirmed');
    assert.strictEqual(Outbox.judge(box.get(c.id), [{ text: '原文还多了一句' }]), 'missing');
    console.log('PASS O2 cursor judge');
  }

  // O3：补发计数持久化；unsure / requeue / drop；全部处理完删文件
  {
    const box = new Outbox({ directory: TEMP, sessionId: 's3' });
    const a = box.add('一', 'user');
    box.markSent(a.id, { cursor: 1 });
    box.markNotSent(a.id);
    box.markSent(a.id, { cursor: 2, replay: true });
    assert.strictEqual(new Outbox({ directory: TEMP, sessionId: 's3' }).get(a.id).replayCount, 1, 'replayCount 落盘');
    box.markUnsure(a.id);
    assert.deepStrictEqual(box.unsure().map(e => e.text), ['一']);
    assert.ok(box.requeue(a.id));
    assert.strictEqual(box.get(a.id).state, 'pending');
    box.drop(a.id);
    assert.strictEqual(box.pendingCount(), 0);
    assert.ok(!fs.existsSync(path.join(TEMP, 's3.json')), '处理完删除文件');
    console.log('PASS O3 replayCount/unsure/requeue/drop');
  }

  // O4：坏文件改名留证；非法会话 id
  {
    fs.writeFileSync(path.join(TEMP, 's5.json'), '{broken', 'utf8');
    const bad = new Outbox({ directory: TEMP, sessionId: 's5' });
    assert.ok(bad.loadError);
    assert.ok(fs.readdirSync(TEMP).some(f => f.startsWith('s5.json.corrupt-')));
    assert.throws(() => new Outbox({ directory: TEMP, sessionId: '../x' }));
    console.log('PASS O4 corrupt/bad id');
  }

  // O5（修订 3 B2 / 修订 4 第 7 条）：先原生消息 id，再 clientSubmissionId，最后剥掉 Hub 包装块的净文本；一条证据只用一次
  {
    const box = new Outbox({ directory: TEMP, sessionId: 's6' });
    const a = box.add('同一句', 'user', { clientSubmissionId: 'cs-a' }); box.markSent(a.id, { cursor: 0 }); box.note(a.id, { userMessageId: 'u-9' });
    const b = box.add('同一句', 'user', { clientSubmissionId: 'cs-b' }); box.markSent(b.id, { cursor: 0 });
    const rows = [{ id: 'u-1', text: '同一句', pos: 1 }, { id: 'u-9', text: '同一句', pos: 2 }];
    const used = new Set();
    assert.strictEqual(Outbox.judge(box.get(a.id), rows, used), 'confirmed');
    assert.ok(used.has('id:u-9'), 'a 用的是自己的原生 id 那条');
    assert.strictEqual(Outbox.judge(box.get(b.id), rows, used), 'confirmed', 'b 拿剩下那条');
    assert.strictEqual(Outbox.judge(box.get(b.id), rows, used), 'missing', '证据只能消费一次');
    const c = box.add('包装后的话', 'group'); box.markSent(c.id, { cursor: 0 });
    const wrapped = '<ai-hub-rules ref="r1">\n规则\n</ai-hub-rules>\n\n包装后的话';
    const clean = t => require('../core/synthetic-user-filter').splitHubEnvelopes(t).text;
    assert.strictEqual(Outbox.judge(box.get(c.id), [{ text: wrapped }]), 'missing', '不剥包装不算');
    assert.strictEqual(Outbox.judge(box.get(c.id), [{ text: wrapped }], new Set(), { cleanText: clean }), 'confirmed');
    const d = box.add('x', 'user', { clientSubmissionId: 'cs-d' }); box.markSent(d.id, { cursor: 0 });
    assert.strictEqual(Outbox.judge(box.get(d.id), [{ text: '别的话', clientSubmissionId: 'cs-d' }]), 'confirmed', 'clientSubmissionId 优先于文字');
    console.log('PASS O5 one-to-one evidence');
  }

  // P1：第一次失败重连；10 分钟内第二次 → 转 PTY 并钉住；reset 后重新计数；不跨会话
  {
    let now = 0;
    const p = new FallbackPolicy({ now: () => now });
    assert.strictEqual(p.onStructuredFailure('a', 'x').action, 'reconnect');
    now += 9 * 60 * 1000;
    assert.strictEqual(p.onStructuredFailure('a', '退出码 1').action, 'takeover-pty');
    assert.ok(p.isPinnedToPty('a'));
    assert.strictEqual(p.onStructuredFailure('a').action, 'stay-pty');
    assert.strictEqual(p.onStructuredFailure('b').action, 'reconnect');
    p.reset('a');
    assert.strictEqual(p.onStructuredFailure('a').action, 'reconnect');
    console.log('PASS P1 policy');
  }
  // P2：间隔超过 10 分钟不累计
  {
    let now = 0;
    const p = new FallbackPolicy({ now: () => now });
    p.onStructuredFailure('a');
    now += 11 * 60 * 1000;
    assert.strictEqual(p.onStructuredFailure('a').action, 'reconnect');
    console.log('PASS P2 window');
  }

  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
  console.log('ALL PASS unit-channel-outbox-policy');
})();

test('outbox atomically replaces its file after transient EPERM and EBUSY', { skip: process.platform !== 'win32' }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'choutbox-retry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionId = 'retry';
  const box = new Outbox({ directory, sessionId });
  const entry = box.add('等待占用解除');
  const previous = fs.readFileSync(box.file, 'utf8');
  const rename = fs.renameSync;
  const errors = ['EPERM', 'EBUSY'];
  const temporaryFiles = new Set();
  const renameWithContention = (source, target) => {
    if (target !== box.file) return rename(source, target);
    temporaryFiles.add(source);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), previous);
    const code = errors.shift();
    if (code) throw Object.assign(new Error('fixture sharing violation'), { code });
    return rename(source, target);
  };
  // The full-suite runner preloads the global policy. Keep that layer active around the injected failures.
  t.mock.method(fs, 'renameSync', installed() ? wrapSync(renameWithContention, { sleep() {} }) : renameWithContention);

  assert.strictEqual(box.markSent(entry.id, { cursor: 'L1' }), true);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(temporaryFiles.size, 1, 'retries reuse the same temp file');
  assert.strictEqual(new Outbox({ directory, sessionId }).get(entry.id).state, 'sent');
  assert.deepStrictEqual(fs.readdirSync(directory), ['retry.json']);
});

test('outbox leaves the previous file intact when rename keeps failing', { skip: process.platform !== 'win32' }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'choutbox-retry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const box = new Outbox({ directory, sessionId: 'retry' });
  const entry = box.add('等待改名');
  const previous = fs.readFileSync(box.file, 'utf8');
  let attempts = 0;
  let code = 'EBUSY';
  const failRename = () => {
    attempts++;
    throw Object.assign(new Error('fixture rename failure'), { code });
  };
  t.mock.method(fs, 'renameSync', installed() ? wrapSync(failRename, { sleep() {} }) : failRename);

  assert.throws(() => box.markSent(entry.id, { cursor: 'L1' }), { code: 'EBUSY' });
  assert.strictEqual(attempts, installed() ? RETRIES + 1 : 6);
  assert.strictEqual(fs.readFileSync(box.file, 'utf8'), previous);
  assert.deepStrictEqual(fs.readdirSync(directory), ['retry.json']);

  attempts = 0;
  code = 'ENOENT';
  assert.throws(() => box.markSent(entry.id, { cursor: 'L1' }), { code: 'ENOENT' });
  assert.strictEqual(attempts, 1);
  assert.strictEqual(fs.readFileSync(box.file, 'utf8'), previous);
  assert.deepStrictEqual(fs.readdirSync(directory), ['retry.json']);
});
