'use strict';
// 草稿库的生命周期：永久删除会话连带删草稿、已删 id 拒收、启动清孤儿、总量上限。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-lifecycle-'));
process.env.CLAUDE_HUB_DATA_DIR = dir;
const drafts = require('../core/native-draft-store');

test.after(() => { drafts._resetSharedForTest(); fs.rmSync(dir, { recursive: true, force: true }); });

function handlers(live = {}) {
  const map = new Map();
  const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');
  const reg = registerPromptSubmitIpc({ handle: (n, fn) => map.set(n, fn) }, {
    sessionManager: { getSession: id => live[id], on() {}, off() {}, removeListener() {} },
    sendToRenderer() {}, logger: { warn() {}, log() {} }, busyQueuedOptions: { autoStart: false },
  });
  return { reg, read: id => map.get('native-draft:read')(null, { sessionId: id }),
    save: (id, text, revision) => map.get('native-draft:save')(null, { sessionId: id, text, revision }) };
}

test('启动后第一次用草稿库时清孤儿：state.json 和 sessions/ 里都没有的会话草稿删掉，其余保留', () => {
  drafts._resetSharedForTest();
  const seed = new drafts.NativeDraftStore(dir);
  for (const id of ['keep-state', 'keep-file', 'orphan-1']) seed.save(id, '稿 ' + id, 0);
  seed.close();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 2, sessions: [{ hubId: 'keep-state' }], meetings: [] }));
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions', 'keep-file.json'), '{}');
  const store = drafts.sharedDraftStore({ logger: { log() {}, warn() {} }, prune: true });
  assert.deepEqual(store.ids().sort(), ['keep-file', 'keep-state']);
});

test('state.json 读不到时不清（宁可留着，不误删）', () => {
  drafts._resetSharedForTest();
  fs.rmSync(path.join(dir, 'state.json'), { force: true });
  const seed = new drafts.NativeDraftStore(dir); seed.save('maybe-alive', 'x', seed.read('maybe-alive').revision); seed.close();
  const store = drafts.sharedDraftStore({ logger: { log() {}, warn() {} }, prune: true });
  assert.ok(store.ids().includes('maybe-alive'));
});

test('永久删除会话：草稿行删掉，之后迟到的读写一律拒收', async () => {
  drafts._resetSharedForTest();
  const h = handlers();
  try {
    assert.equal((await h.save('del-1', '要删的会话里的稿', 0)).ok, true);
    drafts.forgetSessionDraft('del-1');
    assert.equal(drafts.sharedDraftStore().read('del-1').text, null);
    const late = await h.save('del-1', '迟到的保存', 0);
    assert.equal(late.ok, false);
    assert.equal(late.code, 'session-deleted');
    assert.equal(drafts.sharedDraftStore().read('del-1').text, null, '没有复活');
  } finally { h.reg.dispose(); }
});

test('delete-session 成功后调用 forgetSessionDraft', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  const i = src.indexOf("ipcMain.handle('delete-session'");
  assert.match(src.slice(i, i + 1600), /if \(result\?\.ok\) \{\s*try \{ require\('..\/..\/core\/native-draft-store'\)\.forgetSessionDraft\(sessionId\); \}/);
});

test('总量上限：超了拒存并给 NATIVE_DRAFT_QUOTA，不挤掉别人的稿', () => {
  const sub = fs.mkdtempSync(path.join(dir, 'quota-'));
  const store = new drafts.NativeDraftStore(sub);
  store.totalLimit = 100;
  try {
    store.save('a', 'x'.repeat(60), 0);
    assert.throws(() => store.save('b', 'y'.repeat(50), 0), e => e.code === 'NATIVE_DRAFT_QUOTA');
    assert.equal(store.read('a').text.length, 60);
    store.save('a', 'x'.repeat(90), 1); // 改自己那条只算别人的占用
  } finally { store.close(); }
});

test('配额按 UTF-8 实际字节计数，另一连接增删或回滚后立即生效', () => {
  const root = fs.mkdtempSync(path.join(dir, 'quota-shared-'));
  const a = new drafts.NativeDraftStore(root), b = new drafts.NativeDraftStore(root);
  try {
    a.totalLimit = b.totalLimit = 12;
    a.save('a', '文🙂', 0);
    b.save('b', '文ab', 0);
    assert.throws(() => a.save('a', '文🙂!', 1), { code: 'NATIVE_DRAFT_QUOTA' });
    assert.equal(a.read('a').revision, 1);
    b.delete('b');
    assert.equal(a.save('a', '文🙂!', 1).revision, 2);
    assert.equal(b.save('b', '🙂', 0).revision, 1);
  } finally { b.close(); a.close(); }
});
