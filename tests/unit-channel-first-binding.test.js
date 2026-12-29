'use strict';

// 首次打开 DSH 时，后台保存卡片与原生 session/new 可能同时结束。
// 用真的会话目录和名称锁，把异步改名暂时停住，不靠定时器碰运气。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c-bind-'));
process.env.CLAUDE_HUB_DATA_DIR = root;
const { SessionManager } = require('../core/session-manager');
const store = require('../core/session-store');
const { withTitleBackupWrite } = require('../core/title-backup-write');
after(() => fs.rmSync(root, {recursive: true, force: true}));

const first = '00000000-0000-4000-8000-000000000321';
const second = '00000000-0000-4000-8000-000000000322';
function open(t, id) {
  const sm = new SessionManager();
  const info = { id, kind: 'deepseek-acp', title: '排查圆桌重开', titleRevision: 1, channelPrimary: 'structured' };
  const file = path.join(root, 'sessions', id + '.json');
  const c = sm.getChannelController();
  sm.sessions.set(id, { info, pty: {pid: 0, kill() {}} });
  const { fence } = c.register(id, {kind: info.kind, channel: 'structured', channelPrimary: 'structured', key: 'hub:' + id});
  t.after(() => { c.unregister(id); sm.sessions.delete(id); });
  const bind = (sid = first) => {
    info.acpSid = sid;
    return c.onIdChange(id, sm._channelKey(id, info.kind, info));
  };
  const disk = () => store.loadSessionFile(id, {strict: true});
  assert.equal(disk().channelFence, fence);
  return { sm, info, c, id, file, fence, bind, disk };
}

async function overlap({id, info, file}, bound) {
  let unlock, entered;
  const pause = new Promise(resolve => { unlock = resolve; });
  const locked = new Promise(resolve => { entered = resolve; });
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    if (to === file) { entered(true); await pause; }
    return rename(from, to);
  };
  const writing = store.markDirtyImmediate(id, {...info});
  try {
    assert.equal(await Promise.race([locked, writing.then(() => false)]), true);
    assert.ok(fs.existsSync(file + '.title.lock'));
    await bound();
  } finally {
    fs.promises.rename = rename;
    unlock();
    await writing;
    await store.withWriteLock(id, () => {});
  }
}

test('DSH 首次绑定与会话备份重合，群聊首句等存好再发一次', async t => {
  const s = open(t, 'first');
  const { c, id, bind, disk, fence } = s;
  const sent = [];
  let answer;
  await overlap(s, async () => {
    bind();
    assert.equal(c.inputGate(id, 'structured').ok, false);
    answer = c.submit(id, '请只复核重开流程', 'group', {}, async text => {
      sent.push([text, disk().acpSid, disk().channelFence]);
      return { ok: true };
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 0);
  });
  const reply = await answer;
  assert.equal(c.getState(id).phase, 'active', c.getState(id).reason || '');
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(sent, [['请只复核重开流程', first, fence + 1]]);
  assert.equal(c.inputGate(id, 'structured').ok, true);
  assert.equal(disk().channelFence, c.getState(id).fence);
});

test('DSH 备份结束前再次换绑，只落最后一个编号和写权', async t => {
  const s = open(t, 'second');
  await overlap(s, () => { s.bind(); s.bind(second); });
  assert.equal(s.c.getState(s.id).phase, 'active');
  assert.equal(s.disk().acpSid, second);
  assert.equal(s.disk().channelFence, s.fence + 2);
  assert.equal(s.c.inputGate(s.id, 'structured').ok, true);
});

test('备份过程中关闭，迟到的绑定不能复活旧会话或发送首句', async t => {
  const s = open(t, 'closed');
  let calls = 0, pending;
  await overlap(s, () => {
    s.bind();
    pending = s.c.submit(s.id, '先复核', 'user', {}, async () => { calls++; return {ok: true}; });
    s.c.unregister(s.id);
    s.sm.sessions.delete(s.id);
  });
  assert.equal((await pending).ok, false);
  assert.equal(calls, 0);
  assert.equal(s.c.has(s.id), false);
  assert.equal(s.disk().acpSid, null);
});

test('真正的其他写入方持有标题锁时仍拒绝写入', t => {
  const s = open(t, 'locked');
  withTitleBackupWrite(s.file, 1, () => { s.bind(); });
  assert.equal(s.c.getState(s.id).phase, 'fencePersistFailed');
  assert.equal(s.c.inputGate(s.id, 'structured').ok, false);
  assert.equal(s.disk().channelFence, s.fence);
});

test('另一个窗口已更名且旧快照被拒，不能把没写下的编号当作已落盘', t => {
  const s = open(t, 'renamed');
  store.saveSessionFile(s.id, {...s.info, title: '已定位重开时序', titleRevision: 2});
  s.bind();
  assert.equal(s.disk().title, '已定位重开时序');
  assert.equal(s.c.inputGate(s.id, 'structured').ok, false);
  assert.equal(s.c.getState(s.id).phase, 'fencePersistFailed');
  assert.equal(s.disk().channelFence, s.fence);
});

test('没有备份竞争时仍同步绑定，不让其他会话互相等待', t => {
  const s = open(t, 'ordinary');
  assert.equal(s.bind(), true);
  assert.equal(s.c.inputGate(s.id, 'structured').ok, true);
  assert.equal(s.disk().acpSid, first);
  assert.equal(s.disk().channelFence, s.fence + 1);
});

test('等待旧备份时不阻塞别的会话，换过编号的首句也不跟着转发', async t => {
  const s = open(t, 'move');
  const other = open(t, 'parallel');
  let calls = 0, pending;
  await overlap(s, () => {
    s.bind();
    pending = s.c.submit(s.id, '只给本次排查', 'group', {}, async () => { calls++; return {ok: true}; });
    assert.equal(other.bind(second), true);
    assert.equal(other.disk().acpSid, second);
    assert.equal(other.c.inputGate(other.id, 'structured').ok, true);
    s.bind(second);
  });
  assert.equal((await pending).notSent, true);
  assert.equal(calls, 0);
  assert.equal(s.disk().acpSid, second);
  assert.equal(s.c.inputGate(s.id, 'structured').ok, true);
});

test('同编号换了会话实例，旧绑定不能修改新卡片或继续发送', async t => {
  const s = open(t, 'swapped');
  const replacement = {info: {id: s.id, kind: s.info.kind, title: '另一张卡片'}};
  await overlap(s, () => {
    s.bind();
    s.sm.sessions.set(s.id, replacement);
  });
  assert.equal(s.c.inputGate(s.id, 'structured').ok, false);
  assert.equal(replacement.info.channelFence, undefined);
  assert.equal(s.disk().acpSid, null);
});

test('备份结束但新写入失败时保留拒写和未发送提示', async t => {
  const s = open(t, 'backup-failed');
  let calls = 0, pending;
  const rename = fs.renameSync;
  try {
    await overlap(s, () => {
      fs.renameSync = (from, to) => {
        if (to === s.file) throw Object.assign(new Error('写入失败'), {code: 'ENOSPC'});
        return rename(from, to);
      };
      s.bind();
      pending = s.c.submit(s.id, '本轮群聊', 'group', {}, async () => { calls++; return {ok: true}; });
    });
    assert.equal((await pending).notSent, true);
    assert.equal(calls, 0);
    assert.equal(s.c.getState(s.id).phase, 'fencePersistFailed');
    assert.match(s.c.getState(s.id).reason, /写入失败/);
    assert.equal(s.c.inputGate(s.id, 'structured').ok, false);
    assert.equal(s.disk().channelFence, s.fence);
  } finally { fs.renameSync = rename; }
});

test('待绑定时不强行切换终端；备份完成后写权恢复', async t => {
  const s = open(t, 'force');
  await overlap(s, async () => {
    s.bind();
    assert.equal((await s.c.forceTerminal(s.id)).busy, true);
    assert.equal(s.c.beginRestart(s.id).busy, true);
    assert.equal(s.c.inputGate(s.id, 'structured').ok, false);
    assert.equal(s.c.getState(s.id).channel, 'structured');
  });
  assert.equal(s.c.inputGate(s.id, 'structured').ok, true);
  assert.equal(s.disk().channelFence, s.fence + 1);
});
