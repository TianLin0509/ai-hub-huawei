'use strict';
// Token 开销账本：每天两个时间点在后台统计一次，也能手动统计。账本存 Hub 数据目录，原始日志被清理后历史数字还在。
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

// 版本号保持 1：旧版程序读到别的版本号会当坏文件清空重写，回退一次就丢掉 90 天外的历史。
const VERSION = 1;
// 口径迁移记在 migrations 字段（旧版程序会忽略它）。
// dsh-event-rows（2026-12-06，#168）：DSH 用量改为读逐轮事件、按会话去重。没做过这次迁移的账本，后台按 90 天重扫一次：
// 重扫到的天里 DSH 以新结果为准（可能变小：旧扫描器把续接会话重放的历史重复计了），新结果为 0 时保留旧值（原始日志可能已清理），
// 其余工具照旧取大；窗口外旧天保留。扫描有读不了的文件就不覆盖、不记完成，等下一个统计整点再试。
// hub-codex-homes（2026-12-08，#525 #168 #103）：Codex 用量补扫 Hub 数据目录下各会话目录。以前这部分整段漏计，
// 只重扫最近 4 天补不回历史，所以同样按 90 天重扫一次；这项迁移只增不减，按日取大合并即可。
const MIGRATION = 'dsh-event-rows';
const MIGRATE_PROVIDER = 'dsh';
const MIGRATIONS = [MIGRATION, 'hub-codex-homes'];
const FIRST_DAYS = 90;   // 第一次把本机还留着的记录尽量算全
const ROUTINE_DAYS = 4;  // 之后只重算最近几天
const KEEP_DAYS = 400;
const SHOW_DAYS = 92;
const SLOTS = [[12, 30], [23, 30]];
const CHECK_MS = 10 * 60 * 1000;
const START_DELAY_MS = 3 * 60 * 1000;
const DAY_MS = 86400000;

const startOfDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const dayStart = day => new Date(day + 'T00:00:00').getTime();
const dayTotal = rows => (rows || []).reduce((s, r) => s + r[3] + r[4] + r[5] + r[6], 0);
// 日志被清理或压缩后，重算的那天可能变少；取大的，已记下的开销不倒退。
function mergeDays(old, scanned) {
  const days = { ...old };
  for (const [day, rows] of Object.entries(scanned)) if (dayTotal(rows) >= dayTotal(days[day])) days[day] = rows;
  return days;
}
// 版本迁移用：重扫到的天里，迁移涉及的工具（DSH）直接用新结果覆盖，其余工具的行按原规则整体取大。
function migrateDays(old, scanned, provider = MIGRATE_PROVIDER) {
  const days = { ...old };
  const split = rows => [(rows || []).filter(r => r[0] !== provider), (rows || []).filter(r => r[0] === provider)];
  for (const [day, rows] of Object.entries(scanned)) {
    const [oldOther] = split(days[day]);
    const [, oldMigrated] = split(days[day]);
    const [newOther, newMigrated] = split(rows);
    const other = dayTotal(newOther) >= dayTotal(oldOther) ? newOther : oldOther;
    days[day] = [...other, ...(dayTotal(newMigrated) > 0 ? newMigrated : oldMigrated)];
  }
  return days;
}
function slotTimes(now, offsets) {
  const out = [];
  for (const offset of offsets) for (const [h, m] of SLOTS) { const d = new Date(now); d.setDate(d.getDate() + offset); d.setHours(h, m, 0, 0); out.push(d.getTime()); }
  return out;
}
const lastSlot = now => Math.max(...slotTimes(now, [-1, 0]).filter(t => t <= now));
const nextSlot = now => Math.min(...slotTimes(now, [0, 1]).filter(t => t > now));

class TokenUsageService {
  constructor({ dataDir, homeDir, codeAgentDir = () => '', publish = () => {}, logger = console, now = () => Date.now(), runScan = null }) {
    Object.assign(this, { dataDir, homeDir, codeAgentDir, publish, logger, now });
    this.file = path.join(dataDir, 'token-usage-ledger.json');
    this.runScan = runScan || (opts => this.runWorker(opts));
    this.ledger = this.load();
    this.running = null; this.stage = ''; this.error = ''; this.timers = []; this.worker = null; this.started = false;
  }
  load() {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (v?.version === VERSION && v.days) return v;
    } catch {}
    return { version: VERSION, days: {}, syncedAt: 0 };
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.ledger));
    fs.renameSync(tmp, this.file);
  }
  armInterval() {
    if (!this.started || this.timers.length) return;
    const interval = setInterval(() => this.tick(), CHECK_MS);
    interval.unref?.();
    this.timers.push(interval);
  }
  start() {
    this.started = true;
    // 新装尚未统计过（无账本）：不在启动 3 分钟后自动首扫全盘，推迟到用户首次打开 Token 页触发 token-usage:sync 后再激活定时。
    if (!this.ledger.syncedAt) return;
    if (this.timers.length) return;
    this.timers.push(setTimeout(() => this.tick(), START_DELAY_MS), setInterval(() => this.tick(), CHECK_MS));
    for (const t of this.timers) t.unref?.();
  }
  dispose() { this.started = false; for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.timers = []; void this.worker?.terminate(); }
  pendingMigrations() { const done = Array.isArray(this.ledger.migrations) ? this.ledger.migrations : []; return MIGRATIONS.filter(m => !done.includes(m)); }
  needsMigration() { return this.pendingMigrations().length > 0; }
  // 迁移没成功时不每 10 分钟重扫 90 天：等下一个统计整点（12:30 / 23:30）再试。
  tick() {
    const due = this.ledger.syncedAt < lastSlot(this.now());
    const migrate = this.needsMigration() && this.now() >= (this.migrateRetryAt || 0);
    if (due || migrate) void this.sync(migrate ? 'migrate' : 'auto');
  }
  // API 账号的显示名（键是账本里的「API·<编号>」）；读不到就给空表，界面回落到通用名，不影响统计。
  accountLabels() { try { return require('./scanner').apiAccountLabels(this.dataDir); } catch { return {}; } }
  state() {
    const cutoff = startOfDay(this.now()) - SHOW_DAYS * DAY_MS;
    const days = Object.fromEntries(Object.entries(this.ledger.days).filter(([d]) => dayStart(d) >= cutoff));
    return { days, syncedAt: this.ledger.syncedAt, trigger: this.ledger.trigger || '', files: this.ledger.files || 0, errors: this.ledger.errors || 0,
      running: !!this.running, migrating: !!(this.running && this.migrating), stage: this.stage, error: this.error, nextAt: nextSlot(this.now()), now: this.now(),
      accountLabels: this.accountLabels() };
  }
  runWorker(opts) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: opts });
      this.worker = worker;
      let settled = false;
      const done = (fn, v) => { if (settled) return; settled = true; this.worker = null; fn(v); };
      worker.on('message', m => {
        if (m.stage) { this.stage = m.stage; this.publish(this.state()); }
        else if (m.result) done(resolve, m.result);
        else if (m.error) done(reject, Error(m.error));
      });
      worker.on('error', e => done(reject, e));
      worker.on('exit', () => done(reject, Error('统计线程提前退出')));
    });
  }
  sync(trigger = 'manual') {
    if (this.started) this.armInterval();
    if (this.running) return this.running;
    const first = !this.ledger.syncedAt;
    const migrate = this.pendingMigrations();
    const sinceMs = startOfDay(this.now()) - ((first || migrate.length ? FIRST_DAYS : ROUTINE_DAYS) - 1) * DAY_MS;
    this.error = ''; this.stage = '准备'; this.migrating = migrate.length > 0;
    this.running = this.perform(trigger, sinceMs, migrate);
    this.publish(this.state());
    return this.running;
  }
  async perform(trigger, sinceMs, migrate = []) {
    try {
      const r = await this.runScan({ homeDir: this.homeDir, dataDir: this.dataDir, codeAgentDir: this.codeAgentDir(), sinceMs });
      // 迁移这次有读不了的文件：照旧取大合并，不覆盖 DSH、不记完成（被锁的那部分不能永久少算）
      const migrated = migrate.length > 0 && !(r.errors > 0);
      // 只有 DSH 口径迁移要用新结果覆盖 DSH；其余迁移（Codex 补扫）按日取大
      const days = migrated && migrate.includes(MIGRATION) ? migrateDays(this.ledger.days, r.days) : mergeDays(this.ledger.days, r.days);
      const keepFrom = startOfDay(this.now()) - KEEP_DAYS * DAY_MS;
      for (const d of Object.keys(days)) if (dayStart(d) < keepFrom) delete days[d];
      const migrations = [...new Set([...(Array.isArray(this.ledger.migrations) ? this.ledger.migrations : []), ...(migrated ? migrate : [])])];
      this.ledger = { version: VERSION, days, syncedAt: this.now(), trigger, files: r.files, errors: r.errors, ...(migrations.length ? { migrations } : {}) };
      this.save();
      if (migrate.length && !migrated) this.migrateRetryAt = nextSlot(this.now());
    } catch (e) {
      this.error = e.message || String(e);
      this.logger.warn('[token-usage] sync failed:', this.error);
      if (migrate.length) this.migrateRetryAt = nextSlot(this.now());
    } finally {
      this.running = null; this.stage = ''; this.migrating = false;
      this.publish(this.state());
    }
    return this.state();
  }
}

module.exports = { TokenUsageService, mergeDays, migrateDays, lastSlot, nextSlot, VERSION, MIGRATION, MIGRATIONS };
