'use strict';
// 第二批（2026-12-04）非会话后台功能减负：额度自动刷新随档位关、没有 Clash 不记流量、进展卡少读、网页会话 / 分身 / 助理预开按档位。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ht = require('../core/hardware-tier');
const { createOptionalFeatures } = require('../core/optional-features');

const MIN = 60 * 1000;
const quiet = { log() {}, warn() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bg-tier-'));
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('档位表：高配档新增字段全是「现状」（null / false），轻载、标准按任务书', () => {
  const h = ht.effectivePolicy('high', true);
  assert.deepEqual([h.quotaRefreshAutoOff, h.webIdleMs, h.webBackgroundProbeMs, h.avatarIdleMs, h.assistantPrewarmTtlMs], [false, null, null, null, null]);
  for (const t of ['light', 'standard']) assert.equal(ht.effectivePolicy(t, false), ht.HIGH_POLICY, `${t} 模式关 = 现状`);
  const l = ht.effectivePolicy('light', true), s = ht.effectivePolicy('standard', true);
  assert.deepEqual([l.quotaRefreshAutoOff, l.webIdleMs, l.webBackgroundProbeMs, l.avatarIdleMs, l.assistantPrewarmTtlMs], [true, 30 * MIN, 10000, 10 * MIN, 0]);
  assert.deepEqual([s.quotaRefreshAutoOff, s.webIdleMs, s.webBackgroundProbeMs, s.avatarIdleMs, s.assistantPrewarmTtlMs], [true, 30 * MIN, 10000, 15 * MIN, MIN]);
});

// ---------- 1. 额度自动刷新 ----------
function features(dir, obj) {
  fs.writeFileSync(path.join(dir, 'optional-features.json'), JSON.stringify(obj));
  return createOptionalFeatures({ dataDir: dir, detectFreshInstall: true, logger: quiet });
}
test('额度自动刷新①：档位自动开省资源模式 → 一并关掉，只做一次，不收起左侧入口；恢复原样时恢复', () => {
  const dir = tmpDir();
  const f = features(dir, { lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1, quotaRefresh: true });
  assert.equal(f.applyTierAuto({ tier: 'standard', label: '标准' }), true);
  assert.deepEqual(f.applyTierBackgroundOff({ tier: 'standard' }), ['quotaRefresh']);
  assert.equal(f.get('quotaRefresh'), false);
  assert.equal(f.navHidden('quotaRefresh'), false, '不是用户亲手关的，入口照常');
  assert.deepEqual(f.tierAutoOff(), ['quotaRefresh']);
  const again = createOptionalFeatures({ dataDir: dir, detectFreshInstall: true, logger: quiet });
  assert.deepEqual(again.applyTierBackgroundOff({ tier: 'standard' }), [], '重启不重复关');
  again.setLowOverhead(false);                         // 「恢复原样」
  assert.deepEqual(again.restoreTierBackground(), ['quotaRefresh']);
  assert.equal(again.get('quotaRefresh'), true);
  assert.deepEqual(again.tierAutoOff(), []);
});

test('额度自动刷新②：5.6.194 已按档位自动开过的老用户也补关一次；用户亲手开回的保持开、恢复原样不动它', () => {
  const dir = tmpDir();
  const f = features(dir, { lowOverhead: true, lowOverheadVersion: 1, tierNotice: { tier: 'light' }, quotaRefresh: true });
  assert.deepEqual(f.applyTierBackgroundOff({ tier: 'light' }), ['quotaRefresh'], '自动开着、用户没表态 → 补关');
  f.set('quotaRefresh', true);                         // 用户在设置里亲手打开
  assert.deepEqual(f.tierAutoOff(), [], '亲手开关过的不再归档位管');
  const g = createOptionalFeatures({ dataDir: dir, logger: quiet });
  assert.equal(g.get('quotaRefresh'), true);
  assert.deepEqual(g.applyTierBackgroundOff({ tier: 'light' }), [], '不再关');
});

test('额度自动刷新③：高配档、用户亲手开的省资源模式、模式关着都不动', () => {
  const hi = features(tmpDir(), { lowOverhead: true, lowOverheadVersion: 1, quotaRefresh: true });
  assert.deepEqual(hi.applyTierBackgroundOff({ tier: 'high' }), []);
  const user = features(tmpDir(), { lowOverhead: true, lowOverheadUserSet: true, lowOverheadVersion: 1, quotaRefresh: true });
  assert.deepEqual(user.applyTierBackgroundOff({ tier: 'light' }), [], '用户亲手开的模式：他自己管后台功能');
  const off = features(tmpDir(), { lowOverhead: false, lowOverheadHint: false, lowOverheadVersion: 1, quotaRefresh: true });
  assert.deepEqual(off.applyTierBackgroundOff({ tier: 'light' }), [], '模式关着（用户关过）');
  const main = read('main.js');
  assert.match(main, /const off = optionalFeatures\.applyTierBackgroundOff\(hardwareTier\.info\(\)\)/);
  assert.match(main, /optionalFeatures\.setLowOverhead\(false\);[\s\S]{0,200}const back = optionalFeatures\.restoreTierBackground\(\);/);
});

// ---------- 2. VPN 流量账本 ----------
test('VPN 流量：没有 Clash 配置不取租约、不写盘、读配置也按 5 分钟一次；配置出现后照常开始；界面说清原因', async () => {
  const { createVpnTrafficRecorder } = require('../core/vpn-traffic-recorder');
  const dir = tmpDir();
  const cfg = path.join(dir, 'clash.yaml');
  let t = 1_000_000;
  let probes = 0;
  const spyFs = { ...fs, promises: { ...fs.promises, access: async p => { if (p === cfg) probes++; return fs.promises.access(p); } } };
  const rec = createVpnTrafficRecorder({ dir, fs: spyFs, now: () => t, listPipes: () => [], configPath: cfg, noClashRecheckMs: 5 * MIN });
  for (let i = 0; i < 10; i++) { await rec.tick(); t += 2000; }
  assert.equal(fs.existsSync(path.join(dir, 'recorder.lock')), false, '没写租约');
  assert.equal(probes, 1, '20 秒里只看了 1 次配置');
  assert.equal(rec.report().status.error, 'clash-config-missing');
  fs.writeFileSync(cfg, 'mixed-port: 7897\n');
  t += 5 * MIN;
  await rec.tick();
  assert.equal(fs.existsSync(path.join(dir, 'recorder.lock')), true, '装上 Clash 后 5 分钟内开始');
  rec.stop();
  assert.match(read('renderer/vpn-traffic-panel.js'), /本机没检测到 Clash，不记录流量；装好 Clash 后 5 分钟内自动开始/);
});

// ---------- 3. 进展卡 ----------
test('进展卡：首次只从末尾 2 MB 读；休眠 / 已关会话不读（放在记活之后，醒来接着读）', () => {
  const src = read('main/progress-card-service.js');
  assert.match(src, /const FIRST_READ_TAIL = 2 \* 1024 \* 1024;/);
  assert.match(src, /alive\.add\(s\.id\);\s*\/\/[^\n]*\n\s*if \(\/\^\(dormant\|closed\|suspending\)\$\/\.test\(String\(s\.status \|\| ''\)\)\) continue;/);
});

// ---------- 4. 网页会话 ----------
test('网页会话：闲置挂起时长与非前台探测间隔走档位；正在答题、当前显示、自动化中的照常', () => {
  const src = read('main/web-sessions.js');
  assert.match(src, /getIdleMs = \(\) => IDLE_MS, getBackgroundProbeMs = \(\) => 0 \}\) \{/);
  assert.match(src, /const slow = bgProbeMs > 0 && !foreground && !l\.generating && !automated\.has\(id\) && t - \(l\.probedAt \|\| 0\) < bgProbeMs;/);
  assert.match(src, /if \(id !== shownId && !l\.generating && !automated\.has\(id\) && t - \(item\.lastActiveAt \|\| 0\) > idleMs\) suspend\(id, 'idle'\);/);
  const main = read('main.js');
  assert.match(main, /getIdleMs: \(\) => currentTierPolicy\(\)\.webIdleMs \|\| 0,/);
  assert.match(main, /getBackgroundProbeMs: \(\) => currentTierPolicy\(\)\.webBackgroundProbeMs \|\| 0,/);
});

// ---------- 5. 分身 ----------
test('分身常驻会话：闲置时长走档位（轻载 10 / 标准 15 分钟），不给 = 原 45 分钟', async () => {
  const { FleetService } = require('../core/avatar/fleet');
  const closeIdle = FleetService.prototype.closeIdle;
  const run = async (getIdleMs, idleFor) => {
    const closed = [];
    const st = { session: { id: 'sess-1', lastAt: 0 } };
    const self = { accountEpoch: 1, current: () => true, state: () => st, running: new Set(), now: () => idleFor, d: { getIdleMs },
      mutate: () => {}, sessions: { close: async id => closed.push(id) }, buildMemory() {} };
    await closeIdle.call(self, 'me', { avatars: [{ id: 'a1', tpl: 'x' }] });
    return closed.length;
  };
  assert.equal(await run(undefined, 20 * MIN), 0, '原来 45 分钟：20 分钟不关');
  assert.equal(await run(() => 15 * MIN, 20 * MIN), 1, '标准 15 分钟：关');
  assert.equal(await run(() => 0, 20 * MIN), 0, '高配给 0 = 原 45 分钟');
  assert.match(read('main.js'), /getIdleMs: \(\) => currentTierPolicy\(\)\.avatarIdleMs \|\| 0,/);
});

// ---------- 6. 助理预开 ----------
test('助理预开：轻载不预开（0）、标准空闲 1 分钟回收、高配也 1 分钟（包1#A，原 5 分钟）', () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const P = CompanyAssistant.prototype;
  const ttl = v => P.prewarmTtlMs.call({ deps: { getPrewarmTtlMs: () => v } });
  assert.equal(ttl(0), 0);
  assert.equal(ttl(MIN), MIN);
  assert.equal(ttl(null), MIN);
  assert.equal(P.prewarmTtlMs.call({ deps: {} }), MIN, '不给 = 默认 1 分钟');
  let opened = 0;
  const self = { closed: false, paused: false, deps: { getPrewarmTtlMs: () => 0 }, warm: {}, warming: {}, prewarmTtlMs: P.prewarmTtlMs, pageOpen: () => true,
    openPooled: () => { opened++; return Promise.resolve('x'); } };
  assert.equal(P.prewarm.call(self, 'desk'), null);
  assert.equal(opened, 0, '轻载档不起预开会话');
  assert.match(read('main.js'), /getPrewarmTtlMs: \(\) => currentTierPolicy\(\)\.assistantPrewarmTtlMs \?\? null,/);
});

// ---------- 审查 P1：不覆盖用户亲手打开的额度自动刷新（三类人群） ----------
test('额度刷新不覆盖亲手打开的：① 新装后亲手开的 ② 旧版手动开低开销又亲手开回的 ③ 194 已点「知道了」的', () => {
  const fresh = features(tmpDir(), { lowOverhead: true, lowOverheadVersion: 1, quotaRefresh: true });
  assert.deepEqual(fresh.applyTierBackgroundOff({ tier: 'standard' }), [], '① 新装：盘上 quotaRefresh=true 必是亲手开的');
  assert.equal(fresh.get('quotaRefresh'), true);
  const old193 = features(tmpDir(), { lowOverhead: true, lowOverheadHint: false, lowOverheadVersion: 1, quotaRefresh: true });
  assert.deepEqual(old193.applyTierBackgroundOff({ tier: 'light' }), [], '② 旧版手动开低开销（没有 lowOverheadUserSet 字段）');
  const dismissed = features(tmpDir(), { lowOverhead: true, lowOverheadVersion: 1, quotaRefresh: true });   // 194 自动开过、已点「知道了」：tierNotice 已清
  assert.deepEqual(dismissed.applyTierBackgroundOff({ tier: 'light' }), [], '③ 提示条已关掉');
  // 对照：提示条还挂着（194 自动开、还没点）→ 关；这次启动刚自动打开 → 关（额度① 已覆盖）。
  const pending = features(tmpDir(), { lowOverhead: true, lowOverheadVersion: 1, tierNotice: { tier: 'light' }, quotaRefresh: true });
  assert.deepEqual(pending.applyTierBackgroundOff({ tier: 'light' }), ['quotaRefresh']);
});

test('额度刷新：用户亲手开关过就记下，以后档位永不覆盖；省资源模式批量开关不算亲手', async () => {
  const dir = tmpDir();
  const f = features(dir, { lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1, quotaRefresh: false });
  f.set('quotaRefresh', true);                         // 用户亲手打开
  assert.equal(f.applyTierAuto({ tier: 'light', label: '轻载' }), true);
  assert.deepEqual(f.applyTierBackgroundOff({ tier: 'light' }), [], '亲手开过：刚自动开省资源模式也不关');
  assert.equal(createOptionalFeatures({ dataDir: dir, logger: quiet }).get('quotaRefresh'), true);
  const g = features(tmpDir(), { lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1, quotaRefresh: true });
  await g.sweep(async () => { g.set('quotaRefresh', false); g.set('quotaRefresh', true); });
  g.applyTierAuto({ tier: 'light' });
  assert.deepEqual(g.applyTierBackgroundOff({ tier: 'light' }), ['quotaRefresh'], '批量开关不记亲手');
});

// ---------- 审查 P2 ----------
test('P2：网页会话慢探测见到开始生成立刻回到 2 秒确认；分身正被查看不回收；卸载 Clash 删掉自己的锁', async () => {
  const web = read('main/web-sessions.js');
  assert.match(web, /if \(probe\.generating && !l\.generating\) l\.probedAt = 0;/);
  const { FleetService } = require('../core/avatar/fleet');
  const closed = [];
  const st = { session: { id: 'sess-1', lastAt: 0 } };
  const self = { accountEpoch: 1, current: () => true, state: () => st, running: new Set(), now: () => 60 * MIN,
    d: { getIdleMs: () => 10 * MIN, isViewing: id => id === 'sess-1' }, mutate: () => {}, sessions: { close: async id => closed.push(id) }, buildMemory() {} };
  await FleetService.prototype.closeIdle.call(self, 'me', { avatars: [{ id: 'a1', tpl: 'x' }] });
  assert.equal(closed.length, 0, '正被查看');
  self.d.isViewing = () => false;
  await FleetService.prototype.closeIdle.call(self, 'me', { avatars: [{ id: 'a1', tpl: 'x' }] });
  assert.equal(closed.length, 1);
  assert.match(read('main.js'), /isViewing: id => \{ try \{ return \(sessionManager\.getFocusedSessionState\?\.\(\)\.id \|\| sessionManager\.focusedSessionId\) === id;/);
  const { createVpnTrafficRecorder } = require('../core/vpn-traffic-recorder');
  const dir = tmpDir(), cfg = path.join(dir, 'clash.yaml');
  fs.writeFileSync(cfg, 'mixed-port: 7897\n');
  let t = 1_000_000;
  const rec = createVpnTrafficRecorder({ dir, now: () => t, listPipes: () => [], configPath: cfg, noClashRecheckMs: 5 * MIN });
  await rec.tick();
  assert.equal(fs.existsSync(path.join(dir, 'recorder.lock')), true, '有 Clash：持有租约');
  fs.unlinkSync(cfg); t += 2000;
  await rec.tick();
  assert.equal(fs.existsSync(path.join(dir, 'recorder.lock')), false, '卸载 Clash：删掉自己的锁');
  rec.stop();
});
