'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const A = require('../core/community/announce');
const { createAnnounceHost, createAnnounceInbox, KEY_HOLD_MS } = require('../core/community/announce-store');
const { createCommunityClient } = require('../core/community/client');

const PASS = 'TEST-ONLY-PASS-PHRASE-0001';
const KEY = A.deriveAdminKey(PASS);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-announce-'));
const DAY = A.DAY_MS;

test('内置公钥格式正确，且与测试口令不同（测试不会碰到真钥匙）', () => {
  const k = crypto.createPublicKey({ key: Buffer.from(A.ADMIN_PUBLIC_KEY_B64, 'base64'), format: 'der', type: 'spki' });
  assert.strictEqual(k.asymmetricKeyType, 'ed25519');
  assert.notStrictEqual(KEY.publicKeyB64, A.ADMIN_PUBLIC_KEY_B64);
});

test('口令推钥匙：大小写、横线、空格不影响结果；太短拒绝', () => {
  assert.strictEqual(A.deriveAdminKey('test only pass phrase 0001').publicKeyB64, KEY.publicKeyB64);
  assert.throws(() => A.deriveAdminKey('abc'));
});

test('验签：管理员签的能过；改一个字、换钥匙、乱签名都不认', () => {
  const t = Date.now();
  const signed = A.signBulletin({ seq: t, items: [{ id: 'abcdef123456', level: 'normal', title: '新年快乐', body: '大家新年快乐', at: t, exp: t + DAY }] }, KEY.privateKey);
  const ok = A.verifyBulletin(signed, KEY.publicKeyB64);
  assert.strictEqual(ok.items[0].title, '新年快乐');
  assert.strictEqual(A.verifyBulletin({ ...signed, p: signed.p.replace('新年快乐', '新年快樂') }, KEY.publicKeyB64), null);
  const other = A.deriveAdminKey('SOMEONE-ELSE-FORGED-KEY');
  assert.strictEqual(A.verifyBulletin(A.signBulletin({ seq: t, items: [] }, other.privateKey), KEY.publicKeyB64), null, '冒充的收件机自己签的不认');
  assert.strictEqual(A.verifyBulletin({ p: signed.p, s: 'AAAA' }, KEY.publicKeyB64), null);
  assert.strictEqual(A.verifyBulletin(null, KEY.publicKeyB64), null);
  assert.strictEqual(A.verifyBulletin({ p: { toString: null }, s: 1 }, KEY.publicKeyB64), null);
  // 用内置真公钥验测试钥匙签的：不认。
  assert.strictEqual(A.verifyBulletin(signed), null);
});

test('纯文本清洗：去控制/零宽/方向字符，HTML 原样当文字，限长', () => {
  const zw = String.fromCharCode(0x200b), rlo = String.fromCharCode(0x202e), bel = String.fromCharCode(7);
  assert.strictEqual(A.cleanTitle(` <b>新年${zw}快乐</b>${rlo}${bel} \n 啦 `), '<b>新年快乐</b> 啦');
  assert.strictEqual([...A.cleanTitle('字'.repeat(80))].length, A.TITLE_MAX);
  assert.strictEqual(A.cleanBody('第一行\r\n\r\n\r\n\r\n第二行  \n<script>x</script>'), '第一行\n\n第二行\n<script>x</script>');
  assert.strictEqual([...A.cleanBody('😀'.repeat(900))].length, A.BODY_MAX);
  assert.strictEqual(A.sanitizeItem({ id: 'abcdef123456', level: 'shout', title: 'x', at: 1, exp: 2 }), null);
  assert.strictEqual(A.sanitizeItem({ id: 'abcdef123456', level: 'normal', title: 'x', at: 1, exp: 1 + 31 * DAY }), null, '有效期最长 30 天');
});

function rig() {
  const dir = tmp(); let t = Date.UTC(2026, 11, 31, 8);
  const now = () => t;
  const host = createAnnounceHost({ dataDir: dir, now, publicKeyB64: KEY.publicKeyB64, ackCounts: ids => Object.fromEntries(ids.map(id => [id, 3])) });
  const inbox = createAnnounceInbox({ dataDir: tmp(), now, publicKeyB64: KEY.publicKeyB64 });
  return { dir, host, inbox, now, tick: ms => { t += ms; } };
}

test('发布要口令：没口令要口令、错口令拒绝；对了之后 30 分钟内免输', () => {
  const { host, tick } = rig();
  assert.strictEqual(host.publish({ level: 'normal', title: '新年快乐' }).needPass, true);
  assert.strictEqual(host.publish({ level: 'normal', title: '新年快乐', passphrase: 'WRONG-PASSPHRASE-XX' }).error, '口令不对');
  assert.strictEqual(host.signed(), null);
  const r = host.publish({ level: 'normal', title: '新年快乐', body: '祝大家', days: 3, passphrase: PASS });
  assert.ok(r.ok && r.published);
  assert.strictEqual(r.items[0].acks, 3);
  assert.ok(host.publish({ level: 'urgent', title: '内源规格已改' }).ok, '30 分钟内免输口令');
  tick(KEY_HOLD_MS + 1);
  assert.strictEqual(host.publish({ level: 'urgent', title: '再来一条' }).needPass, true);
  assert.strictEqual(host.publish({ level: 'urgent', title: '' , passphrase: PASS }).error, '标题不能为空');
});

test('同时最多 5 条；重启后从盘上恢复并重新验签', () => {
  const { dir, host, now } = rig();
  for (let i = 0; i < A.MAX_ITEMS; i++) assert.ok(host.publish({ level: 'normal', title: `第${i}条`, passphrase: PASS }).ok);
  assert.match(host.publish({ level: 'normal', title: '第六条' }).error, /最多 5 条/);
  const again = createAnnounceHost({ dataDir: dir, now, publicKeyB64: KEY.publicKeyB64 });
  assert.strictEqual(again.list().items.length, A.MAX_ITEMS);
  // 盘上文件被改过：验签不过，当作没有。
  const f = again.file, raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  raw.signed.p = raw.signed.p.replace('第0条', '假的');
  fs.writeFileSync(f, JSON.stringify(raw));
  assert.strictEqual(createAnnounceHost({ dataDir: dir, now, publicKeyB64: KEY.publicKeyB64 }).list().items.length, 0);
});

test('成员端：紧急先弹、已读不再弹、过期不弹、旧清单重放无效、撤回后消失', () => {
  const { host, inbox, tick } = rig();
  host.publish({ level: 'normal', title: '新年快乐', days: 1, passphrase: PASS });
  tick(1000);
  host.publish({ level: 'urgent', title: '内源规格已改', days: 7 });
  const first = host.signed();
  assert.strictEqual(inbox.accept(first), true);
  assert.strictEqual(inbox.accept(first), false, '同一份不重复触发');
  assert.deepStrictEqual(inbox.pending().map(x => x.level), ['urgent', 'normal']);
  const urgentId = inbox.pending()[0].id;
  assert.strictEqual(inbox.ack(urgentId), true);
  assert.strictEqual(inbox.ack(urgentId), false);
  assert.deepStrictEqual(inbox.pending().map(x => x.level), ['normal']);
  assert.deepStrictEqual(inbox.ackedLive(), [urgentId]);
  // 撤回紧急那条，再撤回剩下那条：一条不剩也要发出空清单，成员端跟着清空。
  tick(1000);
  host.revoke({ id: urgentId });
  const normalId = host.list().items[0].id;
  tick(1000);
  host.revoke({ id: normalId });
  const empty = host.signed();
  assert.ok(empty, '撤回到空也继续下发');
  assert.strictEqual(inbox.accept(empty), true);
  assert.deepStrictEqual(inbox.pending(), []);
  assert.strictEqual(inbox.accept(first), false, '撤回前的旧清单重放不认');
  assert.deepStrictEqual(inbox.pending(), []);
  // 30 天后不再带空清单。
  tick(31 * DAY);
  assert.strictEqual(host.signed(), null);
});

test('成员端：过期公告不弹；本地公告记录文件被篡改就当没有', () => {
  const { host, inbox, tick } = rig();
  host.publish({ level: 'normal', title: '新年快乐', days: 1, passphrase: PASS });
  inbox.accept(host.signed());
  tick(DAY + 1);
  assert.deepStrictEqual(inbox.pending(), []);
  const raw = JSON.parse(fs.readFileSync(inbox.file, 'utf8'));
  raw.signed.p = raw.signed.p.replace('新年快乐', '假公告');
  fs.writeFileSync(inbox.file, JSON.stringify(raw));
  assert.deepStrictEqual(createAnnounceInbox({ dataDir: path.dirname(path.dirname(inbox.file)), publicKeyB64: KEY.publicKeyB64 }).all(), []);
});

test('发送端：心跳回复和榜单回复里的公告交给 onNotice，榜单缓存里不留公告', async () => {
  const got = [];
  const notice = { p: '{}', s: 'x' };
  const fetchImpl = async (url) => ({ status: 200, ok: true, text: async () => JSON.stringify(url.endsWith('/pulse')
    ? { ok: true, board: { boards: {}, online: 1 }, notice } : { ok: true, boards: {}, online: 2, notice }) });
  const client = createCommunityClient({ receiverAddress: { resolve: async () => ({ urls: ['http://recv'] }) }, buildPayload: () => ({ iid: 'a'.repeat(32) }),
    fetchImpl, onNotice: n => got.push(n), logger: { warn() {} } });
  await client.pulse();
  const b = await client.getBoard({ force: true });
  assert.strictEqual(got.length, 2);
  assert.strictEqual(b.notice, undefined);
  client.stop();
});
