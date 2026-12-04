'use strict';
// 按电脑配置分档（2026-12-03 卡顿治理第一批）：分档边界、策略表（高配 = 现状）、老用户迁移、内存紧张自救选人、
// 群聊成员资格、新建会话预估、动画与终端回滚、探测层缓存。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ht = require('../core/hardware-tier');
const { createOptionalFeatures } = require('../core/optional-features');
const suspend = require('../main/session-auto-suspend');
const loPolicy = require('../core/low-overhead-policy');

const GB = 1024 ** 3;
const MIN = 60 * 1000;
const quiet = { log() {}, warn() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hw-tier-'));

// ---------- 分档 ----------
test('分档边界：12 / 24 GB、4 / 8 核，按标称 GB 四舍五入', () => {
  const c = (gb, cores) => ht.classify({ totalBytes: gb * GB, cores }).tier;
  assert.equal(c(12, 16), 'light', '12 GB 算轻载');
  assert.equal(c(11.8, 16), 'light');
  assert.equal(c(13, 16), 'standard');
  assert.equal(c(64, 4), 'light', '4 核算轻载');
  assert.equal(c(64, 5), 'standard');
  assert.equal(c(15.7, 8), 'standard', '16 GB 机常读出 15.7 GB');
  assert.equal(c(23.4, 8), 'high', '24 GB 机读出 23.4 GB 仍按 24 GB');
  assert.equal(c(22, 8), 'high', '24 GB 机核显占去 2 GB');
  assert.equal(c(19.7, 8), 'standard', '20 GB');
  assert.equal(c(13.9, 8), 'standard', '16 GB 机核显占去 2 GB');
  assert.equal(c(10.6, 8), 'light', '12 GB');
  assert.equal(c(24, 7), 'standard', '7 核不够高配');
  assert.equal(c(24, 8), 'high');
  assert.equal(c(64, 20), 'high', '64 GB / 20 核的高配机');
});

test('读不到内存或核数 → 标准档，来源 fallback；界面写「未识别配置，按标准档」', () => {
  assert.deepEqual(ht.classify({ totalBytes: 0, cores: 8 }), { tier: 'standard', source: 'fallback' });
  assert.deepEqual(ht.classify({ totalBytes: 16 * GB, cores: 0 }), { tier: 'standard', source: 'fallback' });
  assert.deepEqual(ht.classify({}), { tier: 'standard', source: 'fallback' });
  assert.equal(ht.describe({ tier: 'standard', source: 'fallback', hardware: {} }), '未识别配置，按标准档');
  assert.equal(ht.describe({ tier: 'standard', source: 'auto', hardware: { memGB: 16, cores: 8, disk: 'ssd', gpu: 'integrated' } }), '标准（16 GB · 8 核 · 固态 · 核显）');
});

test('覆盖顺序：环境变量 > 设置 > 识别；非法值回到自动', () => {
  const detected = { tier: 'high', source: 'auto' };
  assert.deepEqual(ht.resolveTier({ detected, setting: 'auto', env: '' }), { tier: 'high', source: 'auto' });
  assert.deepEqual(ht.resolveTier({ detected, setting: 'light', env: '' }), { tier: 'light', source: 'manual' });
  assert.deepEqual(ht.resolveTier({ detected, setting: 'light', env: 'standard' }), { tier: 'standard', source: 'env' });
  assert.deepEqual(ht.resolveTier({ detected, setting: 'bogus', env: 'bogus' }), { tier: 'high', source: 'auto' });
  assert.deepEqual(ht.resolveTier({ detected: { tier: 'standard', source: 'fallback' }, setting: 'auto' }), { tier: 'standard', source: 'fallback' });
});

test('显卡与系统盘：Intel 视为核显，读不到 unknown；盘类型 SSD / HDD / 其他', () => {
  assert.equal(ht.gpuKindFromInfo({ gpuDevice: [{ vendorId: 0x8086, active: true }] }), 'integrated');
  assert.equal(ht.gpuKindFromInfo({ gpuDevice: [{ vendorId: 0x8086 }, { vendorId: 0x10de, active: true }] }), 'discrete');
  assert.equal(ht.gpuKindFromInfo({}), 'unknown');
  assert.equal(ht.gpuKindFromInfo({ gpuDevice: [{ vendorId: 0x1414, active: true }] }), 'unknown', '微软基础显示驱动（虚拟机）不算独显');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(mainSrc, /if \(!\(isIsolatedHub\(\) && !process\.env\.AI_HUB_HW_TIER\)\) \{\s*app\.whenReady\(\)/, '隔离测试实例不探测显卡与系统盘');
  assert.equal(ht.gpuKindFromInfo(null), 'unknown');
  assert.equal(ht.diskKindFromMediaType('SSD\r\n'), 'ssd');
  assert.equal(ht.diskKindFromMediaType('HDD'), 'hdd');
  assert.equal(ht.diskKindFromMediaType('Unspecified'), 'unknown');
});

test('探测层：内存核数当场读；显卡、盘后台读一次并缓存，第二次启动不再调 PowerShell；隔离实例按高配', async () => {
  const dir = tmpDir();
  let diskCalls = 0;
  const osApi = { totalmem: () => 15.7 * GB, cpus: () => new Array(8).fill({}) };
  const a = ht.createHardwareTier({ dataDir: dir, osApi, env: {}, logger: quiet,
    getGPUInfo: async () => ({ gpuDevice: [{ vendorId: 0x8086, active: true }] }), probeDisk: async () => { diskCalls++; return 'ssd'; } });
  assert.equal(a.tier(), 'standard');
  assert.equal(a.info().hardware.gpu, 'unknown', '启动时还没读显卡');
  let pushed = 0; a.onChange(() => pushed++);
  await a.probe();
  assert.equal(a.info().label, '标准（16 GB · 8 核 · 固态 · 核显）');
  assert.ok(pushed >= 1, '读到后通知界面');
  const b = ht.createHardwareTier({ dataDir: dir, osApi, env: {}, logger: quiet, probeDisk: async () => { diskCalls++; return 'hdd'; } });
  await b.probe();
  assert.equal(diskCalls, 1, '盘只查一次');
  assert.equal(b.info().hardware.disk, 'ssd');
  const iso = ht.createHardwareTier({ dataDir: dir, osApi, env: {}, isolated: true, logger: quiet });
  assert.deepEqual([iso.tier(), iso.info().source], ['high', 'isolated'], '隔离测试实例不随机器变');
  const isoForced = ht.createHardwareTier({ dataDir: dir, osApi, env: { AI_HUB_HW_TIER: 'light' }, isolated: true, logger: quiet });
  assert.deepEqual([isoForced.tier(), isoForced.info().source], ['light', 'env']);
  const manual = ht.createHardwareTier({ dataDir: dir, osApi, env: {}, getSetting: () => 'high', logger: quiet });
  assert.deepEqual([manual.tier(), manual.info().source, manual.info().detected], ['high', 'manual', 'standard']);
});

// ---------- 策略表 ----------
test('策略表：高配档与现状逐项相等；模式关着时任何档位都等于现状', () => {
  const high = ht.effectivePolicy('high', true);
  assert.equal(high, ht.HIGH_POLICY);
  assert.equal(high.codeagentIdleMs, suspend.CODEAGENT_IDLE_MS, 'CodeAgent 闲置 30 分钟');
  assert.equal(high.idleMs, suspend.AUTO_SUSPEND_IDLE_MS, '普通会话 5 小时');
  assert.equal(high.memoryFloorBytes, null, '内存按百分比判紧');
  assert.equal(high.memoryRescue, false);
  assert.equal(high.groupMemberIdleMs, null, '群聊成员豁免');
  assert.equal(high.animation, 'normal');
  assert.equal(high.scrollback, null, '终端回滚走 L5');
  assert.equal(high.codeFoldLines, 0);
  assert.equal(high.newSessionPreflight, false);
  assert.equal(high.keepAlive, null, '保活数沿用设置');
  for (const tier of ['light', 'standard', 'high']) assert.equal(ht.effectivePolicy(tier, false), ht.HIGH_POLICY, `${tier} 模式关 = 现状`);
  const light = ht.effectivePolicy('light', true), std = ht.effectivePolicy('standard', true);
  assert.deepEqual([light.keepAlive, light.codeagentIdleMs, light.idleMs, light.memoryFloorBytes, light.groupMemberIdleMs, light.animation, light.scrollback, light.codeFoldLines],
    [1, 10 * MIN, 60 * MIN, 2.5 * GB, 30 * MIN, 'none', 1000, 30]);
  assert.deepEqual([std.keepAlive, std.codeagentIdleMs, std.idleMs, std.memoryFloorBytes, std.groupMemberIdleMs, std.animation, std.scrollback, std.codeFoldLines],
    [2, 15 * MIN, 120 * MIN, 3.5 * GB, 60 * MIN, 'running-only', 3000, 30]);
});

test('保活数：用户亲手设过以用户为准；否则按档位（轻载 1、标准 2、高配沿用 2）', () => {
  assert.equal(ht.effectiveKeepAlive({ tier: 'light', userKeepAlive: 2, userSet: false }), 1);
  assert.equal(ht.effectiveKeepAlive({ tier: 'light', userKeepAlive: 3, userSet: true }), 3);
  assert.equal(ht.effectiveKeepAlive({ tier: 'standard', userKeepAlive: 2, userSet: false }), 2);
  assert.equal(ht.effectiveKeepAlive({ tier: 'high', userKeepAlive: 2, userSet: false }), 2);
});

// ---------- 老用户迁移 ----------
function writeFeatures(dir, obj) { fs.writeFileSync(path.join(dir, 'optional-features.json'), JSON.stringify(obj)); }
const std = { tier: 'standard', label: '标准（16 GB · 8 核）' };

test('老用户迁移①：升级提示还挂着（从没表态）→ 标准档自动打开并留一次提示；恢复原样后不再自动开', () => {
  const dir = tmpDir();
  writeFeatures(dir, { lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1, assistant: true });
  const f = createOptionalFeatures({ dataDir: dir, detectFreshInstall: true, logger: quiet });
  assert.equal(f.applyTierAuto(std), true);
  assert.equal(f.lowOverhead(), true);
  assert.equal(f.get('assistant'), true, '自动开只开模式、不动用户开着的可选功能');
  assert.equal(f.tierNotice().tier, 'standard');
  assert.equal(f.lowOverheadHintPending(), false);
  f.setLowOverhead(false);                          // 「恢复原样」
  assert.equal(f.lowOverheadUserSet(), true);
  assert.equal(f.tierNotice(), null);
  const again = createOptionalFeatures({ dataDir: dir, detectFreshInstall: true, logger: quiet });
  assert.equal(again.applyTierAuto(std), false, '已表态，重启也不再自动开');
  assert.equal(again.lowOverhead(), false);
});

test('老用户迁移②：文件里没有低开销这一项 → 自动打开', () => {
  const dir = tmpDir();
  writeFeatures(dir, { assistant: false, lowOverheadVersion: 1 });
  const f = createOptionalFeatures({ dataDir: dir, detectFreshInstall: true, logger: quiet });
  assert.equal(f.applyTierAuto({ tier: 'light', label: '轻载' }), true);
  assert.equal(f.lowOverhead(), true);
  const reread = JSON.parse(fs.readFileSync(path.join(dir, 'optional-features.json'), 'utf8'));
  assert.equal(reread.lowOverhead, true);
  assert.equal(reread.tierNotice.tier, 'light');
});

test('老用户迁移③：曾手动关过或关掉过提示（hint=false 且关着）→ 尊重，不自动开；高配档一律不开', () => {
  const dir = tmpDir();
  writeFeatures(dir, { lowOverhead: false, lowOverheadHint: false, lowOverheadVersion: 1 });
  const f = createOptionalFeatures({ dataDir: dir, detectFreshInstall: true, logger: quiet });
  assert.equal(f.applyTierAuto(std), false);
  assert.equal(f.lowOverhead(), false);
  const dir2 = tmpDir();
  writeFeatures(dir2, { lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1 });
  const g = createOptionalFeatures({ dataDir: dir2, detectFreshInstall: true, logger: quiet });
  assert.equal(g.applyTierAuto({ tier: 'high', label: '高配' }), false, '高配档默认行为零变化');
  assert.equal(g.lowOverheadHintPending(), true, '高配档的升级提示照旧');
  const dir3 = tmpDir();
  writeFeatures(dir3, { lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1 });
  const h = createOptionalFeatures({ dataDir: dir3, detectFreshInstall: true, logger: quiet });
  h.dismissLowOverheadHint();                       // 点了「不用了」
  assert.equal(h.applyTierAuto(std), false, '关掉提示也算表过态');
});

test('保活数「用户设过」：老文件里不是默认 2 的视为设过；亲手改过记下来', () => {
  const dir = tmpDir();
  writeFeatures(dir, { lowOverhead: true, lowOverheadKeepAlive: 3 });
  assert.equal(createOptionalFeatures({ dataDir: dir, logger: quiet }).lowOverheadKeepAliveSet(), true);
  const dir2 = tmpDir();
  writeFeatures(dir2, { lowOverhead: true, lowOverheadKeepAlive: 2 });
  const f = createOptionalFeatures({ dataDir: dir2, logger: quiet });
  assert.equal(f.lowOverheadKeepAliveSet(), false);
  f.setLowOverheadKeepAlive(2);
  assert.equal(createOptionalFeatures({ dataDir: dir2, logger: quiet }).lowOverheadKeepAliveSet(), true);
  assert.equal(createOptionalFeatures({ dataDir: dir2, logger: quiet }).perfTier(), 'auto');
  f.setPerfTier('light');
  assert.equal(createOptionalFeatures({ dataDir: dir2, logger: quiet }).perfTier(), 'light');
});

// ---------- 自动休眠：闲置时长与内存紧张自救 ----------
function fakeManager(items) {
  const calls = { preview: [], suspended: [], idle: [] };
  return {
    calls,
    suspendIdleSessions(opts) { calls.idle.push(opts); return { ok: true, count: 0 }; },
    previewIdleSuspend(opts) {
      calls.preview.push(opts);
      return { items: items.map(i => ({ ...i, eligible: i.eligible !== false && i.idleMs >= opts.idleMs })) };
    },
    suspendSession(id, opts) { calls.suspended.push({ id, reason: opts.reason, opts }); return { ok: true }; },
  };
}

test('闲置时长：轻载 1 小时 / CodeAgent 10 分钟，标准 2 小时 / 15 分钟，高配与原来一样 5 小时 / 30 分钟', () => {
  for (const [tier, idle, ca] of [['light', 60, 10], ['standard', 120, 15], ['high', 300, 30]]) {
    const mgr = fakeManager([]);
    const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getTierPolicy: () => ht.effectivePolicy(tier, true), getMemoryUsage: () => 0.1 });
    s.sweep();
    assert.equal(mgr.calls.idle[0].idleMs, idle * MIN, tier);
    assert.equal(mgr.calls.idle[0].codeagentIdleMs, ca * MIN, tier);
    assert.equal(mgr.calls.idle[0].meetingMemberIdleMs, undefined, '没给在途判定时群聊成员仍豁免');
  }
  const mgr = fakeManager([]);
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getTierPolicy: () => ht.effectivePolicy('standard', true), isMeetingMemberBusy: () => false });
  s.sweep();
  assert.equal(mgr.calls.idle[0].meetingMemberIdleMs, 60 * MIN, '标准档群聊成员闲置 60 分钟可收');
});

test('紧张自救：可用低于阈值每分钟收 1 个最久没动、已答完的；在跑的、不合格的永远不选；回到阈值 + 1.5 GB 才停', () => {
  const items = [
    { sessionId: 'running', settled: false, idleMs: 99 * MIN, lastActivityAt: 1 },
    { sessionId: 'pinned', eligible: false, settled: true, idleMs: 99 * MIN, lastActivityAt: 2 },
    { sessionId: 'old', settled: true, idleMs: 60 * MIN, lastActivityAt: 100, title: '老会话' },
    { sessionId: 'new', settled: true, idleMs: 6 * MIN, lastActivityAt: 900 },
  ];
  let free = 3 * GB;
  const rescued = [];
  const mgr = fakeManager(items);
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.8, getFreeBytes: () => free,
    getTierPolicy: () => ht.effectivePolicy('standard', true), onMemoryRescue: e => rescued.push(e) });
  s.memorySweep();                                   // 第一次低：先确认
  let r = s.memorySweep();
  assert.equal(r.rescue, true);
  assert.deepEqual(mgr.calls.suspended.map(c => c.id), ['old'], '每分钟 1 个，挑最久没动的');
  assert.equal(rescued[0].requested[0].title, '老会话');
  free = 4.5 * GB;                                   // 回到 3.5 GB 以上但没到 5 GB：继续收
  r = s.memorySweep();
  assert.equal(s.rescueActive(), true);
  free = 5.1 * GB;                                   // 超过 3.5 + 1.5：停
  r = s.memorySweep();
  assert.equal(s.rescueActive(), false);
  free = 4 * GB;                                     // 4 GB > 3.5：没进入紧张
  mgr.calls.suspended.length = 0;
  r = s.memorySweep();
  assert.equal(mgr.calls.suspended.length, 0);
  for (const c of [].concat(mgr.calls.suspended)) assert.notEqual(c.id, 'running');
});

test('紧张自救：高配档完全沿用现状（百分比判据），可用内存再低也不按绝对值收', () => {
  const mgr = fakeManager([{ sessionId: 'a', settled: true, idleMs: 99 * MIN, lastActivityAt: 1 }]);
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.5, getFreeBytes: () => 0.5 * GB,
    getTierPolicy: () => ht.effectivePolicy('high', true) });
  const r = s.memorySweep();
  assert.equal(r.tier, null);
  assert.equal(r.rescue, undefined);
  assert.equal(mgr.calls.suspended.length, 0);
  const s2 = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.5, getFreeBytes: () => 0.5 * GB,
    getTierPolicy: () => ht.effectivePolicy('light', false) });
  s2.memorySweep();
  assert.equal(mgr.calls.suspended.length, 0, '低开销模式关着（用户恢复原样）也不收');
});

test('紧张自救：占用 ≥90% 时仍走原分档（每分钟 2–3 个）', () => {
  const items = [1, 2, 3].map(i => ({ sessionId: 's' + i, settled: true, idleMs: 99 * MIN, lastActivityAt: i }));
  const mgr = fakeManager(items);
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.96, getFreeBytes: () => 0.6 * GB,
    getTierPolicy: () => ht.effectivePolicy('light', true) });
  const r = s.memorySweep();
  assert.equal(r.tier.perTick, 3);
  assert.equal(mgr.calls.suspended.length, 3);
});

// ---------- 群聊成员资格（真实 SessionManager 闸门） ----------
test('群聊成员：默认 / 高配一律不收；轻载标准档闲置够久、没有在途回合才可收', () => {
  const { SessionManager } = require('../core/session-manager');
  const now = Date.now();
  const session = { info: { meetingId: 'm1', kind: 'claude' }, startedAt: now - 90 * MIN, lastInputAt: now - 90 * MIN, lastOutputAt: now - 90 * MIN };
  const may = opts => SessionManager.prototype._meetingMemberMayRest.call({}, 's1', session, { now, ...opts });
  assert.equal(may({}), false, '不给参数 = 原来的豁免');
  assert.equal(may({ meetingMemberIdleMs: 60 * MIN }), false, '没有在途判定 = 不收');
  assert.equal(may({ meetingMemberIdleMs: 60 * MIN, isMeetingMemberBusy: () => true }), false, '有在途回合不收');
  assert.equal(may({ meetingMemberIdleMs: 120 * MIN, isMeetingMemberBusy: () => false }), false, '闲置不够久不收');
  assert.equal(may({ meetingMemberIdleMs: 60 * MIN, isMeetingMemberBusy: () => false }), true);
  assert.equal(may({ meetingMemberIdleMs: 60 * MIN, isMeetingMemberBusy: () => { throw new Error('x'); } }), false, '判定出错按在途处理');
});

// 派发前唤醒（返工 r1：下沉到 dispatcher 入口；按派发器同一套规则解目标；全失败如实返回；停止本轮不再派发；切回高配仍唤醒被自动收走的）。
const tmw = require('../main/groupchat/tier-member-wake');
function wakeRig({ enabled = true, members = ['sa', 'sb', 'sc'], asleep = ['sb', 'sc'], fail = {}, hang = [], reasons = {}, meetingStatus = 'idle', titles = {} } = {}) {
  const events = [], resumed = [];
  const live = new Map(members.filter(m => !asleep.includes(m)).map(m => [m, { status: 'idle' }]));
  const meeting = { id: 'm1', groupChat: true, status: meetingStatus, subSessions: members, participants: members.map((_, i) => i),
    slotSpecs: members.map((_, i) => ({ memberId: 'm' + (i + 1) })) };
  const title = sid => titles[sid] || ('成员' + sid.slice(1).toUpperCase());
  const wake = tmw.createTierMemberWake({
    isEnabled: () => enabled, logger: quiet, timeoutMs: 50,
    getSession: sid => live.get(sid) || null,
    loadMeta: sid => (fail[sid] === 'no-meta' ? null : { id: sid, title: title(sid), suspendReason: reasons[sid] || 'idle-timeout' }),
    resumeSession: async meta => {
      resumed.push(meta.hubId);
      if (hang.includes(meta.hubId)) return new Promise(() => {});
      if (fail[meta.hubId] === 'resume') return false;
      if (fail[meta.hubId] === 'throw') throw new Error('PTY 起不来');
      live.set(meta.hubId, { status: 'starting' });
      return true;
    },
    setMeetingIdle: () => { meeting.status = 'idle'; },
    emit: (channel, payload) => events.push({ channel, ...payload }),
  });
  // 醒着成员的名册（同 dispatcher groupMembersForMeeting 的形状）。
  const awake = () => members.map((sid, index) => (live.has(sid) ? { sid, index, memberId: 'm' + (index + 1), displayName: title(sid), aliases: ['m' + (index + 1), title(sid)] } : null)).filter(Boolean);
  const prepare = (args = {}) => wake.prepareTurn(meeting, { awakeMembers: awake(), ...args });
  return { wake, prepare, events, resumed, meeting, live };
}

test('群聊唤醒①：整群发——先推「正在唤醒 N 位成员…」，再逐个唤醒；全部成功收起横幅', async () => {
  const r = wakeRig({ meetingStatus: 'dormant' });
  const out = await r.prepare({ userInput: 'hi' });
  assert.deepEqual(r.events.map(e => e.phase), ['start', 'done']);
  assert.deepEqual(r.resumed.sort(), ['sb', 'sc']);
  assert.deepEqual([out.woke, out.failed.length, !!out.abort], [2, 0, false]);
  assert.equal(r.meeting.status, 'idle');
  assert.deepEqual(tmw.bannerText(r.events[0]), { level: 'info', text: '正在唤醒 2 位成员…' });
  assert.equal(tmw.bannerText(r.events[1]), null);
});

test('群聊唤醒②：界面单选头像（recipientSids）只唤醒选中的；@点名优先；工作流传的成员编号（memberId）也认', async () => {
  const one = wakeRig();
  await one.prepare({ recipientSids: ['sc'], userInput: '看看这个' });
  assert.deepEqual(one.resumed, ['sc'], '单选 C：不唤醒整群');
  const at = wakeRig();
  await at.prepare({ recipientSids: ['sa'], userInput: '@成员B 你来' });
  assert.deepEqual(at.resumed, ['sb'], '头像选 A、正文 @成员B：@点名优先，只唤醒 B');
  const wf = wakeRig();
  await wf.prepare({ targetMemberIds: ['m3'] });
  assert.deepEqual(wf.resumed, ['sc'], '成员编号 m3 → 第 3 位');
  const awakeOnly = wakeRig();
  assert.equal(await awakeOnly.prepare({ recipientSids: ['sa'] }), null, '选中的都醒着：不唤醒、不弹横幅');
  assert.equal(awakeOnly.events.length, 0);
});

test('群聊唤醒③：部分失败给原因并照常派发；目标全失败如实返回「没有发出去」不派发；卡住按 60 秒超时收尾', async () => {
  const part = wakeRig({ fail: { sb: 'resume', sc: 'no-meta' } });
  const out = await part.prepare({ userInput: 'hi' });
  assert.equal(out.abort, undefined, 'A 本来醒着，照常派发');
  const done = part.events.find(e => e.phase === 'done');
  assert.deepEqual(done.failed, [{ label: '成员B', reason: '没有恢复成功' }, { label: 'm3', reason: '找不到它的会话记录' }]);
  assert.match(tmw.bannerText(done).text, /成员B（没有恢复成功）、m3（找不到它的会话记录） 没唤醒，这条已照常发给其余成员/);
  const all = wakeRig({ fail: { sb: 'throw' } });
  const out2 = await all.prepare({ recipientSids: ['sb'] });
  assert.equal(out2.abort, true, '单选的 B 没醒：本轮不派发');
  assert.match(out2.reason, /成员B（唤醒出错：PTY 起不来） 没唤醒，这条没有发出去/);
  const hang = wakeRig({ hang: ['sc'] });
  const out3 = await hang.prepare({ targetMemberIds: ['m3'] });
  assert.equal(out3.abort, true);
  assert.match(out3.reason, /唤醒超过 60 秒没完成/);
});

test('群聊唤醒④：唤醒期间点「停止本轮」→ 不派发，横幅说明；高配档只唤醒被自动休眠收走的，其余与原来一样不碰', async () => {
  let stopped = false;
  const r = wakeRig();
  const out = await r.prepare({ userInput: 'hi', isInterrupted: () => stopped || (stopped = true) });
  assert.equal(out.interrupted, true);
  assert.equal(tmw.bannerText(r.events.find(e => e.phase === 'done')).text, '已停止本轮，唤醒的成员保持运行，这条没有发出去');
  const high = wakeRig({ enabled: false, reasons: { sb: 'manual', sc: 'shutdown' } });
  assert.equal(await high.prepare({ userInput: 'hi' }), null, '高配档：手动休眠、退出时休眠的成员不碰（原样当缺席）');
  assert.equal(high.events.length, 0);
  const back = wakeRig({ enabled: false, reasons: { sb: 'idle-timeout', sc: 'manual' } });
  await back.prepare({ userInput: 'hi' });
  assert.deepEqual(back.resumed, ['sb'], '低配时被闲置巡检收走、之后切回高配：仍会唤醒');
});

test('群聊唤醒⑤（真实 dispatcher）：目标全失败返回原因、不发送；唤醒期间停止不发送；不给钩子与原来一样', async t => {
  const gc = require('../core/group-chat-orchestrator');
  const watcher = require('../core/group-chat-watcher');
  const answers = require('../core/group-answer-files');
  const { EventEmitter } = require('node:events');
  const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
  const origEnabled = answers.enabled, origInit = watcher.init, origSend = watcher.sendToPty;
  answers.enabled = () => false; watcher.init = () => {};
  let sends = 0;
  watcher.sendToPty = async () => { sends++; return { ok: false, stopped: true, notSent: true, reason: 'cancelled_before_submit' }; };
  t.after(() => { answers.enabled = origEnabled; watcher.init = origInit; watcher.sendToPty = origSend; });
  const make = prepareTurnTargets => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-wake-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const meeting = { id: 'meet-wake-' + path.basename(dataDir), title: 'fixture', groupChat: true, subSessions: ['sid-1'], participants: [0], slotSpecs: [{ memberId: 'm1' }] };
    const session = { id: 'sid-1', kind: 'claude', status: 'idle' };
    const tap = new EventEmitter(); tap.clearStreamingBuf = () => {};
    const dispatcher = createGroupChatDispatcher({ meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null) },
      groupchat: { ...gc, buildSystemPromptText: () => '' }, getHubDataDir: () => dataDir,
      sessionManager: { getSession: () => session, getGroupChatReady: () => true, writeToSession() {}, getNativeClaude: () => null, getNativeCodex: () => null },
      logger: quiet, sendToRenderer() {}, transcriptTap: tap, isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {}, prepareTurnTargets });
    return { dispatcher, meeting };
  };
  const a = make(async () => ({ abort: true, reason: '成员B（没有恢复成功） 没唤醒，这条没有发出去；请点开成员会话手动恢复后再发' }));
  const ra = await a.dispatcher.dispatchGroupChatTurn(a.meeting.id, { userInput: 'q' });
  assert.deepEqual([ra.status, ra.wakeFailed, sends], ['error', true, 0]);
  assert.match(ra.reason, /这条没有发出去/);
  const b = make(async () => ({ woke: 1, failed: [], interrupted: true }));
  const rb = await b.dispatcher.dispatchGroupChatTurn(b.meeting.id, { userInput: 'q' });
  assert.deepEqual([rb.status, rb.cancelledBeforeDispatch, sends], ['error', true, 0]);
  const c = make(async () => null);
  await c.dispatcher.dispatchGroupChatTurn(c.meeting.id, { userInput: 'q' });
  assert.equal(sends, 1, '钩子说不用管：照常发送');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /prepareTurnTargets: \(meeting, args\) => tierMemberWakeInstance\(\)\.prepareTurn\(meeting, args\)/);
  assert.match(main, /dispatchGroupChatTurn: \(meetingId, args\) => global\.__squadEngine\n?\s*\? global\.__squadEngine\.userTurn\(meetingId, args, routeUserGroupTurn\)/, '外层入口恢复原样');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8'), /ipcRenderer\.on\('groupchat-member-wake'/);
});

// ---------- 审查 P0-2：自动休眠三条路径都不收「在等你确认 / 回答」的会话（真实 SessionManager） ----------
test('等待确认的会话：闲置巡检、内存百分比分档、档位自救都不收（真实 SessionManager 闸门）', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const old = Date.now() - 5 * 60 * MIN;
  const add = (id, extra = {}) => sm.sessions.set(id, { info: { id, kind: 'claude', agentRuntime: 'pty', ccSessionId: 'cc-' + id, status: 'idle', ...extra },
    startedAt: old, lastInputAt: old, lastOutputAt: old });
  add('ask', { attentionState: 'needs-input' });
  add('model', { modelConfirmationRequired: true });
  add('plain');
  const suspended = [];
  const realSuspend = sm.suspendSession.bind(sm);
  sm.suspendSession = (id, opts) => { const v = sm._evaluateSuspendEligibility(id, opts); if (v.ok) suspended.push(id); return v.ok ? { ok: true } : v; };
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: sm, logger: quiet, getTierPolicy: () => ht.effectivePolicy('light', true),
    getMemoryUsage: () => 0.96, getFreeBytes: () => 0.5 * GB });
  const preview = s.preview();
  const verdict = Object.fromEntries(preview.items.map(i => [i.sessionId, i.reason || 'ok']));
  assert.deepEqual([verdict.ask, verdict.model, verdict.plain], ['needs-user-input', 'needs-user-input', 'ok'], '巡检预演');
  s.memorySweep();                                       // 占用 96%：原百分比分档
  const s2 = suspend.createSessionAutoSuspendScheduler({ sessionManager: sm, logger: quiet, getTierPolicy: () => ht.effectivePolicy('light', true),
    getMemoryUsage: () => 0.5, getFreeBytes: () => 0.5 * GB });
  s2.memorySweep(); s2.memorySweep();                    // 档位自救（连续两次读数才动手）
  assert.ok(!suspended.includes('ask') && !suspended.includes('model'), JSON.stringify(suspended));
  assert.ok(suspended.includes('plain'), '对照：普通闲置会话照常可收');
  sm.suspendSession = realSuspend;
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'session-auto-suspend.js'), 'utf8');
  assert.equal((src.match(/excludeNeedsInput: true/g) || []).length, 3, '三条路径都传');
});

test('档位自救：单次读数偏低不动手，连续两次低于阈值才收；Lite 共享后台不收', () => {
  const mgr = fakeManager([{ sessionId: 'old', settled: true, idleMs: 60 * MIN, lastActivityAt: 1 }]);
  let free = 2 * GB;
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.5, getFreeBytes: () => free,
    getTierPolicy: () => ht.effectivePolicy('standard', true) });
  s.memorySweep();
  assert.equal(mgr.calls.suspended.length, 0, '第一次低：先不收');
  free = 6 * GB; s.memorySweep(); free = 2 * GB; s.memorySweep();
  assert.equal(mgr.calls.suspended.length, 0, '中间回升过：重新计数');
  s.memorySweep();
  assert.equal(mgr.calls.suspended.length, 1, '连续两次低：收 1 个');
  assert.equal(mgr.calls.suspended[0].opts.excludeServe, true);
  assert.equal(mgr.calls.preview.at(-1).excludeServe, true);
});

// ---------- 新建会话前预估 ----------
test('新建预估：有实测均值用实测，否则 CodeAgent 终端 1.8 / 卡片 0.5 / 其他 0.6 GB；可用 − 预估 < 阈值才提示', () => {
  assert.equal(ht.estimateNewSessionBytes({ kind: 'codeagent', runMode: 'pty' }), 1.8 * GB);
  assert.equal(ht.estimateNewSessionBytes({ kind: 'codeagent', runMode: 'serve' }), 0.5 * GB);
  assert.equal(ht.estimateNewSessionBytes({ kind: 'claude' }), 0.6 * GB);
  assert.equal(ht.estimateNewSessionBytes({ kind: 'codeagent', avgBytes: 1.2 * GB }), 1.2 * GB);
  assert.deepEqual(ht.preflightAdvice({ freeBytes: 6 * GB, estimateBytes: 1.8 * GB, floorBytes: 3.5 * GB, idleCount: 3 }), { warn: false, suggest: 0 });
  const a = ht.preflightAdvice({ freeBytes: 4 * GB, estimateBytes: 1.8 * GB, floorBytes: 3.5 * GB, idleCount: 3, perSessionBytes: 1 * GB });
  assert.equal(a.warn, true);
  assert.equal(a.suggest, 2, '差 1.3 GB，每个约 1 GB → 2 个');
  assert.equal(ht.preflightAdvice({ freeBytes: 4 * GB, estimateBytes: 1.8 * GB, floorBytes: 3.5 * GB, idleCount: 0 }).suggest, 0, '没有闲着的');
  const bar = require('../renderer/memory-pressure-bar');
  assert.equal(bar.preflightModel({ warn: false }), null);
  const m = bar.preflightModel({ warn: true, suggest: 2, freeBytes: 4 * GB, estimateBytes: 1.8 * GB });
  assert.deepEqual(m.actions.map(x => x.id), ['pf-suspend', 'pf-go', 'pf-cancel']);
  assert.match(m.detail, /建议先休眠 2 个闲置会话/);
  assert.deepEqual(bar.preflightModel({ warn: true, suggest: 0, freeBytes: 1, estimateBytes: 1 }).actions.map(x => x.id), ['pf-go', 'pf-cancel'], '没得收时不给「休眠并新建」');
});

test('新建预估（memory-pressure-watch）：按实测均值算、挑最久没动的休眠', async () => {
  const { createMemoryPressureWatch } = require('../main/memory-pressure-watch');
  const rows = [
    { id: 'a', suspendable: true, lastActivityAt: 300, title: 'A' },
    { id: 'b', suspendable: true, lastActivityAt: 100, title: 'B' },
    { id: 'c', suspendable: false, running: true, lastActivityAt: 1, title: 'C' },
  ];
  const suspended = [];
  const sm = { describeSessionsForMemory: () => rows, suspendSession: (id) => { suspended.push(id); return { ok: true }; }, sessions: new Map() };
  const w = createMemoryPressureWatch({ getSessionManager: () => sm, osApi: { freemem: () => 4 * GB, totalmem: () => 16 * GB },
    delay: async () => {}, logger: quiet, listServeHosts: () => [], createInspector: () => ({ snapshot: async () => ({ processes: [] }) }) });
  const p = w.preflight({ kind: 'codeagent', runMode: 'pty', floorBytes: 3.5 * GB });
  assert.equal(p.warn, true);
  assert.equal(p.idleCount, 2);
  assert.equal(p.estimateBytes, 1.8 * GB);
  const r = await w.suspendOldest(1);
  assert.deepEqual(suspended, ['b'], '最久没动的先收，在跑的不碰');
  assert.equal(r.requested, 1);
});

// ---------- 界面侧：动画、终端回滚、代码块折叠 ----------
test('动画：轻载档状态类无限动画立即停，加载转圈照常；其余档位与原来相同', () => {
  const ab = require('../renderer/animation-budget');
  assert.equal(ab.graceFor('pulse', 'none'), 0);
  assert.equal(ab.graceFor('dr-spin', 'none'), ab.LOADER_GRACE_MS);
  assert.equal(ab.graceFor('pulse', 'running-only'), ab.STATUS_GRACE_MS);
  assert.equal(ab.graceFor('pulse'), ab.STATUS_GRACE_MS);
});

test('终端回滚：轻载 1000、标准 3000（低开销开着）；高配 / 模式关走 L5 原值', () => {
  const ui = require('../renderer/low-overhead-ui');
  assert.equal(ui.initialTerminalOptions({ on: true }, ht.effectivePolicy('light', true)).scrollback, 1000);
  assert.equal(ui.initialTerminalOptions({ on: true }, ht.effectivePolicy('standard', true)).scrollback, 3000);
  assert.equal(ui.initialTerminalOptions({ on: true }, ht.effectivePolicy('high', true)).scrollback, loPolicy.terminalOptions({ on: true }).scrollback);
  assert.equal(ui.initialTerminalOptions({ on: false }, ht.HIGH_POLICY).scrollback, 10000);
  const terms = [['s1', { terminal: { options: { scrollback: 10000, cursorBlink: true } } }]];
  let tp = ht.effectivePolicy('light', true);
  const tuner = ui.createTerminalTuner({ getTierPolicy: () => tp });
  tuner.apply(terms, { on: true }, () => true);
  assert.equal(terms[0][1].terminal.options.scrollback, 1000);
  tp = null;
  tuner.apply(terms, { on: false }, () => true);
  assert.equal(terms[0][1].terminal.options.scrollback, 10000, '恢复原样后回到 10000 行');
});

test('共享 store：主进程推来的档位信息单独取，get() 形状不变', async () => {
  const ui = require('../renderer/low-overhead-ui');
  const pushes = [];
  const store = ui.createLowOverheadStore({ invoke: async () => ({ ok: true, on: true, keepAlive: 1, tier: { tier: 'light' }, policy: ht.TABLE.light, tierNotice: { tier: 'light' } }), subscribe: fn => pushes.push(fn) });
  let changes = 0; store.onChange(() => changes++);
  await store.refresh();
  assert.deepEqual(store.get(), { on: true, enabled: true, keepAlive: 1 });
  assert.equal(store.tierPolicy().codeFoldLines, 30);
  assert.equal(store.tier().tier, 'light');
  pushes[0]({ on: true, keepAlive: 1, tier: { tier: 'standard' }, policy: ht.TABLE.standard, tierNotice: null });
  assert.equal(store.tierPolicy().scrollback, 3000);
  assert.equal(changes, 2, '档位变了也通知（终端回滚当场跟上）');
});

test('代码块：轻载 / 标准档超过 30 行默认折叠、展开时才高亮；高配不变（源码合同）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'turn-card-renderer.js'), 'utf8');
  assert.match(src, /const foldByTier = tierFold > 0 && lines > tierFold;/);
  assert.match(src, /_foldedCodesState\.get\(codeKey\) : !foldByTier;/);
  assert.match(src, /\(expanded \|\| !foldByTier\)\) \{\s*try \{ code\.innerHTML = win\.Prism\.highlight/);
  assert.match(src, /code\[data-pending-highlight\]/);
  assert.match(src, /__hubLowOverhead\?\.tierPolicy\?\.\(\)\?\.codeFoldLines/);
});

// ---------- 主进程接线 ----------
test('主进程接线：一键反馈快照带档位；设置改档即时生效；恢复原样记为已表态；隔离实例按高配', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /\+ ` · \$\{tierSnapshotText\(list\)\}`/);
  assert.match(main, /档位 \$\{t \? `\$\{t\.label\} · 来源 \$\{t\.sourceLabel \|\| t\.source\}` : '未知'\} · 保活 \$\{effectiveKeepAliveNow\(\)\} 个 · 活会话 \$\{live\} 个 · 休眠会话 \$\{dormant\} 个/);
  assert.match(main, /ipcMain\.handle\('hardware-tier:set'[\s\S]{0,600}lowOverheadController\?\.sync\(\)/);
  assert.match(main, /ipcMain\.handle\('low-overhead:tier-notice'[\s\S]{0,300}optionalFeatures\.setLowOverhead\(false\)/);
  assert.match(main, /createHardwareTier\(\{[\s\S]{0,200}isolated: isIsolatedHub\(\)/);
  assert.match(main, /getTierPolicy: \(\) => currentTierPolicy\(\)/);
  assert.match(main, /getMode: \(\) => \(\{ on: optionalFeatures\.lowOverhead\(\), keepAlive: effectiveKeepAliveNow\(\) \}\)/);
  // 档位信息只进一键反馈，不进心跳。
  const community = ['main/community-service.js'].map(f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
  assert.doesNotMatch(community, /hardwareTier|hardware-tier/);
});

// ---------- 提交量（2026-12-03 补充：Windows 真机实测提交量 94–95% 时物理内存还有余） ----------
test('提交量：Windows 上可用 = 物理可用与提交量剩余取小；读不到提交量只看物理内存；非 Windows 不看', () => {
  const r = ht.memoryReading({ physFreeBytes: 8 * GB, systemInfo: { swapTotal: 40 * 1024 * 1024, swapFree: 2 * 1024 * 1024 }, platform: 'win32' });
  assert.equal(r.effectiveFreeBytes, 2 * GB, '提交量只剩 2 GB：按 2 GB 判');
  assert.equal(r.limitedBy, 'commit');
  assert.equal(r.commitTotalBytes, 40 * GB);
  const p = ht.memoryReading({ physFreeBytes: 3 * GB, systemInfo: { swapTotal: 40 * 1024 * 1024, swapFree: 20 * 1024 * 1024 }, platform: 'win32' });
  assert.deepEqual([p.effectiveFreeBytes, p.limitedBy], [3 * GB, 'physical']);
  assert.equal(ht.memoryReading({ physFreeBytes: 3 * GB, systemInfo: null, platform: 'win32' }).effectiveFreeBytes, 3 * GB, '读不到');
  assert.equal(ht.memoryReading({ physFreeBytes: 3 * GB, systemInfo: { swapTotal: 0, swapFree: 0 }, platform: 'win32' }).commitFreeBytes, null);
  assert.equal(ht.memoryReading({ physFreeBytes: 3 * GB, systemInfo: { swapTotal: 9, swapFree: 1 }, platform: 'linux' }).effectiveFreeBytes, 3 * GB);
  const thrown = ht.readMemory({ osApi: { freemem: () => 5 * GB }, getSystemMemoryInfo: () => { throw new Error('x'); } });
  assert.equal(thrown.effectiveFreeBytes, 5 * GB, '接口出错只看物理内存');
});

test('提交量：物理内存充足但提交量见底时，标准档照样自救；主进程接线不起进程', () => {
  const mgr = fakeManager([{ sessionId: 'old', settled: true, idleMs: 60 * MIN, lastActivityAt: 1 }]);
  const reading = ht.memoryReading({ physFreeBytes: 9 * GB, systemInfo: { swapTotal: 40 * 1024 * 1024, swapFree: 2 * 1024 * 1024 }, platform: 'win32' });
  const s = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.5,
    getFreeBytes: () => reading.effectiveFreeBytes, getTierPolicy: () => ht.effectivePolicy('standard', true) });
  s.memorySweep(); s.memorySweep();
  assert.deepEqual(mgr.calls.suspended.map(c => c.id), ['old']);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /getFreeBytes: \(\) => require\('\.\/core\/hardware-tier'\)\.readMemory\(\)\.effectiveFreeBytes/);
  assert.match(main, /提交量剩余 \$\{gb\(m\.commitFreeBytes\)\}/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'hardware-tier.js'), 'utf8');
  const readFn = src.slice(src.indexOf('function readMemory'), src.indexOf('// 新建会话预估占用'));
  assert.doesNotMatch(readFn, /execFile|spawn|powershell/i, '每分钟读数不起新进程');
});

// ---------- 提交量只提示（所有档位，高配档唯一的新增行为） ----------
test('提交量只提示：剩余低于上限 8% 判紧、回到 10% 以上才解除；读不到不看；高配档不因此自动休眠', async () => {
  const hint = require('../core/memory-pressure-hint');
  const base = { usage: 0.45, freeBytes: 30 * GB, rows: [] };
  assert.equal(hint.summarize({ ...base }).tight, false, '没有提交量读数 = 老行为');
  const t = hint.summarize({ ...base, commitFreeBytes: 4 * GB, commitTotalBytes: 64 * GB });
  assert.deepEqual([t.tight, t.commitTight], [true, true], '剩 6.25% < 8%');
  assert.equal(hint.summarize({ ...base, commitFreeBytes: 6 * GB, commitTotalBytes: 64 * GB, wasCommitTight: true }).tight, true, '9.4% 仍未回到 10%');
  assert.equal(hint.summarize({ ...base, commitFreeBytes: 7 * GB, commitTotalBytes: 64 * GB, wasCommitTight: true }).tight, false, '10.9% 解除');
  // 审查 P1：物理内存刚紧过（wasTight）不影响提交量门槛，反之亦然。
  assert.equal(hint.summarize({ ...base, commitFreeBytes: 6 * GB, commitTotalBytes: 64 * GB, wasTight: true }).commitTight, false, '物理紧过不串到提交量');
  assert.equal(hint.summarize({ usage: 0.82, freeBytes: 12 * GB, rows: [], wasCommitTight: true }).physTight, false, '提交量紧过不串到物理');
  assert.equal(hint.summarize({ ...base, commitFreeBytes: 6 * GB, commitTotalBytes: 64 * GB }).tight, false, '没紧过时 9.4% 不判紧');
  const bar = require('../renderer/memory-pressure-bar');
  assert.equal(bar.hintModel(t).head, '系统可分配内存只剩 4.0 GB，建议休眠几个闲置会话', '不吓人：不说「可能卡死」');
  // 主进程：提示读提交量；自动休眠在高配档仍不看它（HIGH_POLICY.memoryRescue = false）。
  const { createMemoryPressureWatch } = require('../main/memory-pressure-watch');
  const sent = [];
  const w = createMemoryPressureWatch({ getSessionManager: () => ({ describeSessionsForMemory: () => [] }), osApi: { freemem: () => 30 * GB, totalmem: () => 64 * GB },
    readCommit: () => ({ commitFreeBytes: 3 * GB, commitTotalBytes: 64 * GB }), send: s => sent.push(s), logger: quiet });
  const s = await w.check({});
  assert.equal(s.commitTight, true);
  assert.equal(sent.length, 1, '推给界面提示');
  const mgr = fakeManager([{ sessionId: 'a', settled: true, idleMs: 99 * MIN, lastActivityAt: 1 }]);
  const sched = suspend.createSessionAutoSuspendScheduler({ sessionManager: mgr, logger: quiet, getMemoryUsage: () => 0.45,
    getFreeBytes: () => 3 * GB, getTierPolicy: () => ht.effectivePolicy('high', true) });
  sched.memorySweep();
  assert.equal(mgr.calls.suspended.length, 0, '高配档不因提交量自动休眠');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), /readCommit: \(\) => require\('\.\/core\/hardware-tier'\)\.readMemory\(\)/);
});

test('审查 P1-4 / S3：新建预估防重入、只清自己、关启动中心即取消；保活数只在低开销模式开着时按档位', () => {
  const ws = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(ws, /if \(memoryPreflighting\) return null;\s*memoryPreflighting = true;/);
  assert.match(ws, /submitEl\.textContent = '检查内存…'; submitEl\.disabled = true;/);
  assert.match(ws, /submitEl\.disabled = beforeDisabled;/);
  const bar = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'memory-pressure-bar.js'), 'utf8');
  assert.match(bar, /if \(pending === mine\) \{ pending = null; paint\('launch'\); \}/);
  assert.match(bar, /if \(!open && wasOpen && pending\) pending\.cancel\(\);/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /function effectiveKeepAliveNow\(\) \{[\s\S]{0,200}if \(optionalFeatures\.lowOverhead\(\) !== true\) return optionalFeatures\.lowOverheadKeepAlive\(\);/);
});

// ---------- 2026-12-04 急修：页面文件自动管理时「提交上限」只是当前值，能自动扩 ----------
// 用户反馈「内存提交量剩 6.4 GB（上限 101.7 GB），再开会话可能卡死」误报。下面两组是两台 64 GB 办公电脑只读实测的真实数值。
{
  const hint = require('../core/memory-pressure-hint');
  const KB = 1024;
  const sys = (totalGB, freeGB) => ({ swapTotal: totalGB * GB / KB, swapFree: freeGB * GB / KB });
  const judge = (reading, extra = {}) => hint.summarize({ usage: 0.5, freeBytes: reading.physFreeBytes, rows: [],
    commitFreeBytes: reading.commitFreeBytes, commitTotalBytes: reading.commitTotalBytes, ...extra });

  test('页面文件自动管理：两台真实电脑的数值都不提示、不自救', () => {
    // 电脑 A（系统盘宽裕）：物理 63.4 GB、可用 37.6；提交 50.4 / 上限 70.0；自动管理、当前分配 6.7 GB；系统盘剩 1.7 TB（按 1.86 TB 盘算）
    const pcA = ht.memoryReading({ physFreeBytes: 37.6 * GB, physTotalBytes: 63.4 * GB, systemInfo: sys(70.0, 19.6), platform: 'win32',
      pagefile: { auto: true, maxMB: null, allocMB: 6.7 * 1024 }, disk: { freeBytes: 1700 * GB, totalBytes: 1863 * GB } });
    assert.ok(pcA.commitHeadroomBytes > 100 * GB, '还能扩约 120 GB：' + (pcA.commitHeadroomBytes / GB).toFixed(1));
    assert.equal(judge(pcA).tight, false);
    assert.equal(pcA.effectiveFreeBytes, 37.6 * GB, '自救看的「可用」回到物理可用');
    // 电脑 B（系统盘剩 103 GB）：物理 63.7 GB、可用 16.6；提交 78.1 / 上限 92.7（剩 16.3）；自动管理、当前分配 29.7 GB；系统盘剩 103 GB（按 476 GB 盘算）
    const pcB = ht.memoryReading({ physFreeBytes: 16.6 * GB, physTotalBytes: 63.7 * GB, systemInfo: sys(92.7, 16.3), platform: 'win32',
      pagefile: { auto: true, maxMB: null, allocMB: 29.7 * 1024 }, disk: { freeBytes: 103 * GB, totalBytes: 476 * GB } });
    assert.equal(judge(pcB).tight, false);
    assert.equal(pcB.effectiveFreeBytes, 16.6 * GB);
    // 用户截图那台：剩 6.4 / 上限 101.7（6.3%，原判据会提示）；自动管理、系统盘宽裕 → 不提示
    const colleague = ht.memoryReading({ physFreeBytes: 20 * GB, physTotalBytes: 64 * GB, systemInfo: sys(101.7, 6.4), platform: 'win32',
      pagefile: { auto: true, maxMB: null, allocMB: 38 * 1024 }, disk: { freeBytes: 300 * GB, totalBytes: 953 * GB } });
    assert.equal(judge(colleague).tight, false, '原来会误报');
    assert.equal(judge(ht.memoryReading({ physFreeBytes: 20 * GB, physTotalBytes: 64 * GB, systemInfo: sys(101.7, 6.4), platform: 'win32' })).tight, true,
      '读不到页面文件信息 = 不可扩，保持原判据');
  });

  test('固定大小页面文件且剩 5%：提示', () => {
    const fixed = ht.memoryReading({ physFreeBytes: 10 * GB, physTotalBytes: 32 * GB, systemInfo: sys(48, 2.4), platform: 'win32',
      pagefile: { auto: false, maxMB: 16 * 1024, allocMB: 16 * 1024 }, disk: { freeBytes: 400 * GB, totalBytes: 953 * GB } });
    assert.equal(fixed.commitHeadroomBytes, 0, '已到设置的最大值，扩不了');
    const s = judge(fixed);
    assert.deepEqual([s.tight, s.commitTight], [true, true]);
    assert.equal(fixed.effectiveFreeBytes, 2.4 * GB, '自救按提交剩余');
    // 设了最大值但还没到：只按「最大值 − 当前分配」算余量
    const roomy = ht.memoryReading({ physFreeBytes: 10 * GB, physTotalBytes: 32 * GB, systemInfo: sys(48, 2.4), platform: 'win32',
      pagefile: { auto: false, maxMB: 32 * 1024, allocMB: 16 * 1024 }, disk: { freeBytes: 400 * GB, totalBytes: 953 * GB } });
    assert.equal(roomy.commitHeadroomBytes, 16 * GB);
  });

  test('自动管理但系统盘也快满：扩不出来，提示', () => {
    const full = ht.memoryReading({ physFreeBytes: 10 * GB, physTotalBytes: 32 * GB, systemInfo: sys(48, 2.4), platform: 'win32',
      pagefile: { auto: true, maxMB: null, allocMB: 16 * 1024 }, disk: { freeBytes: 20 * GB, totalBytes: 256 * GB } });
    assert.equal(full.commitHeadroomBytes, 0, '系统盘剩 20 GB < 保留 25.6 GB（10%）');
    assert.deepEqual([judge(full).tight, judge(full).commitTight], [true, true]);
    // 上限已接近 3 倍物理内存：也扩不了
    const capped = ht.memoryReading({ physFreeBytes: 10 * GB, physTotalBytes: 16 * GB, systemInfo: sys(48, 2.4), platform: 'win32',
      pagefile: { auto: true, maxMB: null, allocMB: 32 * 1024 }, disk: { freeBytes: 400 * GB, totalBytes: 953 * GB } });
    assert.equal(capped.commitHeadroomBytes, 0);
  });

  test('页面文件探测：后台 PowerShell 一次（隐藏窗口），结果进缓存；每次读数只读系统盘、不起进程', async () => {
    const calls = [];
    const r = await ht.probePagefile({ platform: 'win32', execFile: (file, args, opts, cb) => { calls.push({ file, opts }); cb(null, '{"auto":true,"settings":[{"max":0}],"allocMB":6860}'); } });
    assert.deepEqual(r, { auto: true, settings: [{ max: 0 }], drives: [], allocMB: 6860 });
    assert.equal(calls[0].file, 'powershell.exe'); assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(await ht.probePagefile({ platform: 'win32', execFile: (f, a, o, cb) => cb(new Error('x')) }), null);
    ht.setPagefileInfo({ auto: true, settings: [{ max: 0 }], allocMB: 6860 });
    assert.deepEqual(ht.getPagefileInfo(), { auto: true, maxMB: null, allocMB: 6860, drives: [] });
    ht.setPagefileInfo({ auto: false, settings: [{ max: 4096 }, { max: 8192 }], allocMB: 6000 });
    assert.deepEqual(ht.getPagefileInfo(), { auto: false, maxMB: 12288, allocMB: 6000, drives: [] });
    ht.setPagefileInfo({ auto: false, settings: [], allocMB: 0 });
    assert.equal(ht.getPagefileInfo().maxMB, 0, '没有页面文件：不可扩');
    ht.setPagefileInfo(null);
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'hw-pf-'));
    try {
      const tier = ht.createHardwareTier({ dataDir: dir, osApi: { totalmem: () => 64 * GB, cpus: () => new Array(16) }, probeDisk: async () => 'ssd',
        probePagefileInfo: async () => ({ auto: true, settings: [], allocMB: 1000 }), logger: null });
      await tier.probe();
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ht.CACHE_FILE), 'utf8')).pagefile, { auto: true, settings: [], allocMB: 1000 });
      assert.equal(ht.getPagefileInfo().auto, true);
      ht.setPagefileInfo(null);
      ht.createHardwareTier({ dataDir: dir, osApi: { totalmem: () => 64 * GB, cpus: () => new Array(16) }, logger: null });
      assert.equal(ht.getPagefileInfo().auto, true, '下次启动先用缓存');
    } finally { ht.setPagefileInfo(null); fs.rmSync(dir, { recursive: true, force: true }); }
    const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'hardware-tier.js'), 'utf8');
    const readFn = src.slice(src.indexOf('function systemDiskSpace'), src.indexOf('function readMemory') + 900);
    assert.doesNotMatch(readFn, /execFile|spawn|powershell/i, '每次读数不起新进程');
    if (process.platform === 'win32') { const d = ht.systemDiskSpace(); assert.ok(d && d.totalBytes > 0 && d.freeBytes >= 0); }
  });
}

// ---------- 急修审查 r1 ----------
{
  const KB = 1024, MB = 1024 * 1024;
  const sys = (totalGB, freeGB) => ({ swapTotal: totalGB * GB / KB, swapFree: freeGB * GB / KB });

  test('审查 P1：自定义范围页面文件运行中已扩满、缓存的当前分配过时，也不算出假余量', () => {
    // 物理 32 GB，页面文件 初始 8 GB / 最大 16 GB；缓存时分配 8 GB，运行中已扩到 16 GB（上限 48 GB），只剩 2 GB
    const r = ht.memoryReading({ physFreeBytes: 10 * GB, physTotalBytes: 32 * GB, systemInfo: sys(48, 2), platform: 'win32',
      pagefile: { auto: false, maxMB: 16 * 1024, allocMB: 8 * 1024 }, disk: { freeBytes: 400 * GB, totalBytes: 953 * GB } });
    assert.equal(r.commitHeadroomBytes, 0, '按实时上限：32 + 16 − 48 = 0');
    assert.equal(require('../core/memory-pressure-hint').summarize({ usage: 0.5, freeBytes: r.physFreeBytes, rows: [],
      commitFreeBytes: r.commitFreeBytes, commitTotalBytes: r.commitTotalBytes }).commitTight, true, '真紧照样提示');
    // 还没扩满（上限 40 GB）：余量 = min(16 − 8, 32 + 16 − 40) = 8 GB
    const half = ht.memoryReading({ physFreeBytes: 10 * GB, physTotalBytes: 32 * GB, systemInfo: sys(40, 2), platform: 'win32',
      pagefile: { auto: false, maxMB: 16 * 1024, allocMB: 8 * 1024 }, disk: { freeBytes: 400 * GB, totalBytes: 953 * GB } });
    assert.equal(half.commitHeadroomBytes, 8 * GB);
  });

  test('审查 P2-2：按页面文件所在的盘取剩余空间，多块盘各自扣保留再相加', () => {
    ht.setPagefileInfo({ auto: false, settings: [{ max: 0, name: 'D:\\pagefile.sys' }], drives: ['D:\\pagefile.sys'], allocMB: 4096 });
    assert.deepEqual(ht.getPagefileInfo().drives, ['D:']);
    const asked = [];
    const disks = ht.pagefileDisks(ht.getPagefileInfo(), ({ drive }) => { asked.push(drive); return { freeBytes: 200 * GB, totalBytes: 500 * GB }; });
    assert.deepEqual(asked, ['D:'], '看 D 盘，不看系统盘');
    assert.equal(disks.length, 1);
    ht.setPagefileInfo(null);
    assert.equal(ht.commitHeadroom({ pagefile: { auto: true, maxMB: null, allocMB: 0 }, physTotalBytes: 64 * GB, commitTotalBytes: 70 * GB,
      disk: [{ freeBytes: 30 * GB, totalBytes: 200 * GB }, { freeBytes: 15 * GB, totalBytes: 100 * GB }] }), 10 * GB + 5 * GB, '30−20 + 15−10');
    // 没有盘符信息（老缓存）：按系统盘
    const sysAsked = [];
    ht.pagefileDisks({ auto: true, maxMB: null, allocMB: 0, drives: [] }, ({ drive }) => { sysAsked.push(drive); return null; });
    assert.deepEqual(sysAsked, [null]);
    const sysDisk = ht.systemDiskSpace({ fsApi: { statfsSync: p => { sysAsked.push(p); return { bsize: 4096, bavail: 1, blocks: 2 }; } }, platform: 'win32', env: { SystemDrive: 'C:' }, drive: 'E:' });
    assert.equal(sysAsked.at(-1), 'E:\\');
    assert.deepEqual(sysDisk, { freeBytes: 4096, totalBytes: 8192 });
  });

  test('审查 P2-1：页面文件缓存超过 1 天不用；读成功就覆盖，连续读失败超过 1 天按不可扩', async () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'hw-pf-age-'));
    const osApi = { totalmem: () => 64 * GB, cpus: () => new Array(16) };
    const write = at => fs.writeFileSync(path.join(dir, ht.CACHE_FILE), JSON.stringify({ gpu: 'integrated', disk: 'ssd', diskProbedAt: 1, pagefile: { auto: true, settings: [], allocMB: 1 }, pagefileAt: at }));
    try {
      ht.setPagefileInfo(null);
      write(Date.now() - 2 * ht.PAGEFILE_CACHE_MAX_MS);
      ht.createHardwareTier({ dataDir: dir, osApi, logger: null });
      assert.equal(ht.getPagefileInfo(), null, '2 天前的缓存不用');
      write(Date.now() - 60 * 1000);
      const t = ht.createHardwareTier({ dataDir: dir, osApi, probeDisk: async () => 'ssd', probePagefileInfo: async () => null, logger: null });
      assert.equal(ht.getPagefileInfo().auto, true, '1 分钟前的缓存先用');
      await t.probe();
      assert.equal(ht.getPagefileInfo().auto, true, '这次读失败、缓存还新：保留');
      write(Date.now() - 2 * ht.PAGEFILE_CACHE_MAX_MS);
      ht.setPagefileInfo({ auto: true, settings: [], allocMB: 1 });
      const old = ht.createHardwareTier({ dataDir: dir, osApi, probeDisk: async () => 'ssd', probePagefileInfo: async () => null, logger: null });
      await old.probe();
      assert.equal(ht.getPagefileInfo(), null, '读失败且缓存超过 1 天：按不可扩');
      const fresh = ht.createHardwareTier({ dataDir: dir, osApi, probeDisk: async () => 'ssd', probePagefileInfo: async () => ({ auto: false, settings: [{ max: 2048, name: 'C:\\pagefile.sys' }], drives: [], allocMB: 2048 }), logger: null });
      await fresh.probe();
      const cached = JSON.parse(fs.readFileSync(path.join(dir, ht.CACHE_FILE), 'utf8'));
      assert.ok(Date.now() - cached.pagefileAt < 5000, '读成功就覆盖并记时间');
      assert.equal(ht.getPagefileInfo().maxMB, 2048);
    } finally { ht.setPagefileInfo(null); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
