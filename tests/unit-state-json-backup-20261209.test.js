'use strict';
// 负责人 #1075：state.json（会话和群聊的总表）读坏时不能静默当成空状态。
// 真实的 core/state-store.js，真实文件系统（临时数据目录）：写入前保留 .bak；读坏时回退到 .bak 并记下这次回退，界面据此明确提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-bak-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const stateStore = require('../core/state-store.js');
const STATE_FILE = path.join(dataDir, 'state.json');
const session = (id, title) => ({ hubId: id, kind: 'codeagent', title, cwd: dataDir, updatedAt: Date.now() });
const state = sessions => ({ version: stateStore.CURRENT_VERSION, cleanShutdown: true, sessions, meetings: [{ id: 'mt-1', title: '讨论群', subSessions: [], updatedAt: Date.now() }], immersiveByMeeting: {} });
const reset = () => { for (const f of fs.readdirSync(dataDir)) if (f.startsWith('state.json')) fs.rmSync(path.join(dataDir, f), { force: true }); stateStore._resetBackupForTest?.(); };

test('#1075 写入前保留 state.json.bak；state.json 读坏时改读 .bak，坏文件另存不删，并记下这次回退', () => {
  reset();
  stateStore.save(state([session('s-1', '甲')]), { sync: true });
  stateStore.save(state([session('s-1', '甲'), session('s-2', '乙')]), { sync: true });
  assert.ok(fs.existsSync(STATE_FILE + '.bak'), '覆盖前留了一份 .bak');
  const backedUp = JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8'));
  assert.deepEqual(backedUp.sessions.map(s => s.hubId), ['s-1']);
  // 总表被截断（写到一半断电、外部工具改坏）。
  fs.writeFileSync(STATE_FILE, '{"version":2,"sessions":[{"hubId":"s-1"');
  const loaded = stateStore.load();
  assert.deepEqual(loaded.sessions.map(s => s.hubId), ['s-1'], '读坏时改读 .bak，不是空的');
  assert.deepEqual(loaded.meetings.map(m => m.id), ['mt-1']);
  const info = stateStore.lastLoadRecovery();
  assert.equal(info.restored, true);
  assert.match(info.reason, /读不通/);
  assert.ok(info.corruptCopy && fs.readFileSync(info.corruptCopy, 'utf8').startsWith('{"version":2'), '坏文件另存一份');
  const text = require('../renderer/state-recovery-notice.js').message(info);
  assert.match(text, /已改用备份 state\.json\.bak/);
  assert.match(text, /没有删/);
});

test('#1075 state.json 读坏、也没有可用的 .bak：照实记下、界面提示「没有可用的备份」，不当成什么都没发生', () => {
  reset();
  fs.writeFileSync(STATE_FILE, 'not json at all');
  const loaded = stateStore.load();
  assert.deepEqual(loaded.sessions, []);
  const info = stateStore.lastLoadRecovery();
  assert.equal(info?.restored, false);
  assert.match(require('../renderer/state-recovery-notice.js').message(info), /没有可用的备份/);
});

test('#1075 全新安装（两份都没有）不算出错，不弹提示；正常读写不留回退记录', () => {
  reset();
  assert.deepEqual(stateStore.load().sessions, []);
  assert.equal(stateStore.lastLoadRecovery(), null);
  stateStore.save(state([session('s-9', '丙')]), { sync: true });
  assert.deepEqual(stateStore.load().sessions.map(s => s.hubId), ['s-9']);
  assert.equal(stateStore.lastLoadRecovery(), null);
  assert.equal(require('../renderer/state-recovery-notice.js').message(null), '');
});

// ── 负责人 #1099（m20 复审）──────────────────────────────────────────
const full = (sessions, meetings) => ({ version: stateStore.CURRENT_VERSION, cleanShutdown: true, sessions, meetings, immersiveByMeeting: {} });
const meetingRow = id => ({ id, title: '群' + id, subSessions: [], updatedAt: Date.now() });

test('#1099 P1-2 运行中 state.json 读坏后再保存：不拿旧 .bak 合并，已删的会话和群聊不会复活', () => {
  reset();
  stateStore.save(full([session('s1', '甲'), session('s2', '乙')], [meetingRow('m1')]), { sync: true });
  stateStore.save(full([session('s1', '甲'), session('s2', '乙')], [meetingRow('m1')]), { sync: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8')).sessions.map(s => s.hubId), ['s1', 's2'], '前提：.bak 里有 s2、m1');
  stateStore.markRemovedSession('s2');
  stateStore.markRemovedMeeting('m1');
  stateStore.save(full([session('s1', '甲')], []), { sync: true });
  fs.writeFileSync(STATE_FILE, 'BROKEN_JSON');
  stateStore.save(full([session('s1', '甲')], []), { sync: true });
  const now = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  assert.deepEqual(now.sessions.map(s => s.hubId), ['s1'], '删掉的 s2 没复活');
  assert.deepEqual(now.meetings.map(m => m.id), [], '删掉的 m1 没复活');
  assert.ok(fs.readdirSync(dataDir).some(f => f.startsWith('state.json.corrupt-')), '坏文件照样另存');
});

test('#1099 P1-3 空的 state.json（一条会话、一个群聊都没有）不覆盖有内容的 .bak', () => {
  reset();
  stateStore.save(full([session('s1', '甲')], [meetingRow('m1')]), { sync: true });
  stateStore.save(full([session('s1', '甲')], [meetingRow('m1')]), { sync: true });
  const bakBefore = JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8'));
  assert.equal(bakBefore.sessions.length + bakBefore.meetings.length, 2);
  // 总表变成合法但空的一份（外部工具写坏、异常流程落空），之后到了下一次留 .bak 的时候。
  fs.writeFileSync(STATE_FILE, JSON.stringify(full([], [])));
  stateStore._resetBackupForTest();
  stateStore.save(full([session('s9', '丙')], []), { sync: true });
  const bakAfter = JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8'));
  assert.deepEqual(bakAfter.sessions.map(s => s.hubId), ['s1'], '有内容的 .bak 还在');
  assert.equal(fs.existsSync(STATE_FILE + '.bak.tmp'), false);
});

test('#1109 P2-1 异步保存不再同步读、解析 state.json；空总表跳过写 .bak 也记一次限频，不会每次保存都去读 .bak', async () => {
  reset();
  await stateStore.saveForRestart(full([session('s1', '甲')], [meetingRow('m1')]));
  await stateStore.saveForRestart(full([session('s1', '甲')], [meetingRow('m1')]));
  assert.equal(JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8')).sessions.length, 1, '前提：.bak 有内容');
  fs.writeFileSync(STATE_FILE, JSON.stringify(full([], [])));
  stateStore._resetBackupForTest();
  const realRead = fs.readFileSync;
  const reads = { state: 0, bak: 0 };
  fs.readFileSync = function (file, ...rest) {
    if (path.resolve(String(file)) === path.resolve(STATE_FILE)) reads.state++;
    if (path.resolve(String(file)) === path.resolve(STATE_FILE + '.bak')) reads.bak++;
    return realRead.call(this, file, ...rest);
  };
  try {
    for (let i = 0; i < 3; i++) await stateStore.saveForRestart(full([], []));
  } finally { fs.readFileSync = realRead; }
  assert.equal(reads.state, 0, '异步保存没有同步读 state.json');
  assert.ok(reads.bak <= 1, `跳过之后 10 分钟内不再读 .bak（读了 ${reads.bak} 次）`);
  assert.equal(JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8')).sessions.length, 1, '有内容的 .bak 还在');
});
