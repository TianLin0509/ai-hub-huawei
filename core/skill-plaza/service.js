'use strict';
// 技能广场服务（2026-11-27）：员工助手 + 本机已装 + AgentCenter 三路汇成一张清单，外加预览、导入、移除、委托。
// 员工助手那一路要递归读写文件，放到 Worker 线程里跑（ops.js / worker.js），主进程不同步阻塞。
// 不联网、不上报；日志只写技能名与结果，不写正文。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const rules = require('./rules');
const source = require('./weclaw-source');
const installer = require('./installer');
const plazaInstaller = require('../community-plaza/installer');
const { OPS } = require('./ops');
// 场景归类模块只在用户打开广场（list 等调用）时才加载
let scenesMod = null;
const scenes = new Proxy({}, { get: (_t, k) => (scenesMod ||= require('./scenes'))[k] });
// 官方技能安装记录（#3053）：按需加载，和 scenes 一样不拖慢启动。
const cloudLedger = new Proxy({}, { get: (_t, k) => require('./cloud-ledger')[k] });

const LOCAL_AGENTS = new Set(['claude', 'codex', 'codeagent', 'deepseek', 'deepseek-acp', 'deepseek-claude', 'pi']);
const TARGET_OF_AGENT = agent => (agent === 'claude' ? 'claude' : agent === 'codeagent' ? 'codeagent' : 'agents');
const CACHE_MS = 60 * 1000;
// 读（扫描、预览）超时就停掉 Worker；写（导入、移除）从不强停，只是界面先不等了。
const READ_TIMEOUT_MS = 30000;
// 本机已装、AgentCenter 两路各自限时：一路慢或坏了，那一块就地报原因，其余照常显示（2026-11-28 反馈「加载不出来」）。
const SOURCE_TIMEOUT_MS = 25000;
function withTimeout(promise, ms, message) {
  let timer = null;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); timer.unref?.(); })])
    .finally(() => clearTimeout(timer));
}
const WRITE_UI_WAIT_MS = 120000;

class SkillPlazaService {
  /**
   * @param {object} o
   * @param {string} o.dataDir Hub 数据目录（台账所在）
   * @param {string} [o.homeDir]
   * @param {() => string|boolean} [o.findInstall] 员工助手安装路径，没装返回空串
   * @param {(o:{force:boolean}) => Promise<{file:string}>} [o.locateInstall] 默认位置之外逐级找安装位置（卸载登记、协议登记、运行中的进程）
   * @param {(refresh:boolean) => Promise<{rows:any[]}>} [o.catalog] 本机已装能力（capability-service）
   * @param {() => void} [o.invalidateCatalog] 导入/移除后清掉本机已装的缓存
   * @param {{status?:Function, list:Function, install:Function}} [o.market] AgentCenter（CodeAgent 本机市场）
   * @param {() => string} [o.codeagentDir] CodeAgent 配置目录
   * @param {(text:string) => void} [o.writeClipboard]
   * @param {(url:string) => Promise<void>} [o.openExternal]
   * @param {() => void} [o.openManage]
   * @param {import('./agentcenter-cloud').AgentCenterCloud} [o.cloud] 全公司官方市场目录（公司版才有）
   * @param {import('./agentcenter-cloud').AgcInstaller} [o.agc] 官方命令行安装器
   * @param {{listCodeAgentExperts:Function}} [o.expertsReader] CodeAgent 专家读取模块（默认按需加载 ./codeagent-experts，没有就当来源不在）
   */
  constructor(o) {
    this.dataDir = o.dataDir;
    this.homeDir = o.homeDir || os.homedir();
    this.findInstall = o.findInstall || (() => require('../weclaw-link').findInstall());
    this.locateInstall = o.locateInstall || (opts => require('../weclaw-link').locateInstall(opts));
    this.sourceTimeoutMs = o.sourceTimeoutMs || SOURCE_TIMEOUT_MS;
    this.catalog = o.catalog || (async () => ({ rows: [] }));
    this.invalidateCatalog = o.invalidateCatalog || (() => {});
    this.market = o.market || null;
    this.codeagentDir = o.codeagentDir || (() => path.join(this.homeDir, '.cac'));
    this.writeClipboard = o.writeClipboard || (() => {});
    this.openExternal = o.openExternal || (async () => { throw new Error('打不开员工助手'); });
    this.openManageImpl = o.openManage || (() => {});
    this._cloud = o.cloud || null;
    this._agc = o.agc || null;
    this.cloudFactory = o.cloudFactory || null; // 怠速零开销：第一次用到才创建官方市场目录与安装器
    this.expertsReader = o.expertsReader || null;
    this.roots = o.roots || null; // 测试用
    this.compatEnv = o.compatEnv || null; // 测试用：固定「本机装了哪些命令行」，不看真实电脑
    this.fs = o.fs || null;       // 测试用：注入 fs 桩做故障注入（会改在本线程跑）
    this.testHooks = null;        // 测试用
    this.inline = o.inline === true;
    this.onChanged = o.onChanged || (() => {});
    this.writeUiWaitMs = o.writeUiWaitMs || WRITE_UI_WAIT_MS;
    this.log = o.log || (msg => console.log('[skill-plaza] ' + msg));
    this.cache = null;
    this.localDirty = false;
    this.lastInstallFile = '';
    this.generation = 0; // 代次号：每次导入、移除写完就加一（同 capability-service 的 catalogGeneration）
  }

  targets() {
    return plazaInstaller.resolveSkillTargets({ homeDir: this.homeDir, codeagentDir: this.codeagentDir(), dataDir: this.dataDir });
  }
  ctx(extra = {}) {
    return { homeDir: this.homeDir, dataDir: this.dataDir, roots: this.roots || source.weclawRoots(this.homeDir, this.lastInstallFile), targets: this.targets(),
      installFile: this.lastInstallFile, ...(this.compatEnv ? { compatEnv: this.compatEnv } : {}), ...extra };
  }

  /** 跑一个重活：正式环境开 Worker；注入了 fs 桩或测试钩子时在本线程跑（函数传不进 Worker）。 */
  run(op, ctx) {
    if (this.inline || this.fs || this.testHooks) {
      return new Promise((resolve, reject) => setImmediate(() => {
        try { resolve(OPS[op](ctx, { fs: this.fs || undefined, hooks: this.testHooks || undefined })); } catch (error) { reject(error); }
      }));
    }
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { op, ctx } });
      let settled = false;
      const done = (error, data) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); error ? reject(error) : resolve(data); };
      // 扫描、预览超时直接停；导入、移除不设超时（停在半路反而留下半截目录），这里的 Promise 只在 Worker 真正结束时才落定。
      const timer = op === 'scan' || op === 'preview' ? setTimeout(() => {
        void worker.terminate();
        done(new Error('读取员工助手技能超时，请刷新重试'));
      }, READ_TIMEOUT_MS) : null;
      timer?.unref?.();
      worker.once('message', r => done(r.ok ? null : Object.assign(new Error(r.error), r.residue ? { residue: r.residue } : {}), r.data));
      worker.once('error', e => done(e));
      worker.once('exit', code => { if (!settled) done(new Error(`技能广场后台任务提前退出（${code}）`)); });
    });
  }

  /**
   * 导入、移除：排进本数据目录的写队列，前一个 Worker 真正结束才开始下一个。
   * 界面最多等 writeUiWaitMs；等不及就先回 { pending:true }（任务照常在后台跑完），
   * 任务真正结束时（不论界面是否还在等）都清缓存并发 skill-plaza:changed 让界面刷新。
   */
  write(op, ctx, label, task) {
    task?.progress('等待写入技能目录', 30);
    let settledOut;
    const actual = installer.serializeLedgerWrite(this.dataDir, async () => {
      try {
        task?.begin('正在导入技能和写入安装记录', 30);
        const r = await this.run(op, ctx);
        this.changed();
        try { this.onChanged({ op, id: ctx.id, ok: true }); } catch { /* 通知失败不影响结果 */ }
        this.log(`${label}：完成`);
        return r;
      } catch (error) {
        this.changed();
        try { this.onChanged({ op, id: ctx.id, ok: false, error: error.message }); } catch { /* 通知失败不影响结果 */ }
        this.log(`${label}：失败`);
        throw error;
      }
    });
    if (task) return actual;
    settledOut = actual.then(r => ({ ok: true, r }), error => ({ ok: false, error }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ pending: true, installed: [], skipped: [], removed: [],
        message: '仍在后台进行，完成后页面会自动刷新' }), this.writeUiWaitMs);
      timer.unref?.();
      settledOut.then(({ ok, r, error }) => { clearTimeout(timer); ok ? resolve(r) : reject(error); });
    });
  }
  /** 等本数据目录的写队列全部结束（测试与退出前用）。 */
  whenIdle() { return installer.whenLedgerIdle(this.dataDir); }

  /**
   * 员工助手在不在：主程序（默认位置 → 卸载登记 → 协议登记 → 运行中的进程）或技能目录，有一样就算在。
   * 扫技能只要技能目录，不需要主程序路径；装在自选目录、主程序没认出来时照样能扫。
   */
  async weclawPresence(force = false) {
    const safe = fn => { try { return fn() || ''; } catch { return ''; } };
    let install = safe(() => this.findInstall());
    const initialRoots = this.roots || source.weclawRoots(this.homeDir, typeof install === 'string' ? install : '');
    let dataRoots = initialRoots.filter(r => { try { return fs.existsSync(r); } catch { return false; } });
    // 技能目录已在就够扫了，不必再等一次查登记（最长 15 秒）。
    if (!install && !dataRoots.length) {
      try { install = (await this.locateInstall({ force }))?.file || ''; } catch { install = ''; }
      if (!install) install = safe(() => this.findInstall());
      if (typeof install === 'string' && install && !this.roots) {
        dataRoots = source.weclawRoots(this.homeDir, install).filter(r => { try { return fs.existsSync(r); } catch { return false; } });
      }
    }
    const installFile = typeof install === 'string' ? install : '';
    if (installFile) this.lastInstallFile = installFile;
    return { present: !!install || dataRoots.length > 0, install: !!install, installFile, dataRoots };
  }

  /**
   * 员工助手装在自选目录、技能目录又已存在时，扫描不等「查安装位置」（最长 15 秒）。读安装包自带的插件和 MCP 前在这里补查；
   * 查到了就清缓存并通知页面重扫：它自带的命令行也因此可用，技能分档会跟着变。
   */
  async ensureInstallFile() {
    if (this.lastInstallFile) return this.lastInstallFile;
    let file = '';
    try { file = (await this.locateInstall({}))?.file || ''; } catch { file = ''; }
    if (file && !this.lastInstallFile) {
      this.lastInstallFile = file;
      this.changed();
      try { this.onChanged({ op: 'locate', id: '', ok: true }); } catch { /* 通知失败不影响结果 */ }
    }
    return this.lastInstallFile;
  }

  async scanWeclaw(force = false) {
    const where = await this.weclawPresence(force);
    if (!where.present) return { present: false, roots: [], items: [], ledgerDirs: [] };
    try {
      const extra = !this.roots && where.installFile ? { roots: source.weclawRoots(this.homeDir, where.installFile) } : {};
      const r = await this.run('scan', this.ctx(extra));
      const out = { present: true, ...r };
      if (!r.items.length && !where.dataRoots.length) out.reason = '员工助手已装好，但本机还没有它的技能目录：打开员工助手登录一次，它会把公司技能同步到本机，再点「重试」';
      return out;
    } catch (error) {
      this.log('员工助手技能读取失败：' + error.message);
      return { present: true, roots: [], items: [], ledgerDirs: [], error: error.message || '读取员工助手技能失败' };
    }
  }

  async scanLocal(refresh) {
    try {
      const res = await withTimeout(Promise.resolve().then(() => this.catalog(refresh === true)), this.sourceTimeoutMs,
        `读本机各家 AI 的技能超过 ${Math.round(this.sourceTimeoutMs / 1000)} 秒没读完`);
      return { rows: res?.rows || [] };
    } catch (error) {
      this.log('本机已装读取失败：' + error.message);
      return { rows: [], error: error.message || '读取本机已装技能失败' };
    }
  }
  localItems(rows, excludeNames) {
    const items = [];
    for (const r of rows) {
      if (r.type !== 'skill' || excludeNames.has(r.name)) continue;
      const sources = (r.sources || []).filter(s => !s.missing && LOCAL_AGENTS.has(s.agent) && !String(s.scope || '').startsWith('project:'));
      if (!sources.length) continue;
      const item = { id: 'local:' + r.name, source: 'local', name: r.name, displayName: r.displayName || r.name,
        description: String(r.summary || r.description || ''), category: rules.classifyCategory(r.name, r.description),
        use: 'installed', companyOnly: false, deps: [], installedIn: [...new Set(sources.map(s => TARGET_OF_AGENT(s.agent)))],
        path: sources[0].path ? path.dirname(sources[0].path) : undefined };
      // 附件只信任主进程扫描到的首个来源。账号目录与真实路径不随卡片序列化。
      const { agent, scope, realPath } = sources[0];
      Object.defineProperty(item, 'attachmentSource', { value: { agent, scope, realPath } });
      items.push(item);
    }
    return items;
  }

  marketAvailable() {
    if (!this.market) return false;
    try { return typeof this.market.status === 'function' ? this.market.status()?.available === true : true; } catch { return false; }
  }
  async scanMarket() {
    if (!this.marketAvailable()) return { present: false, items: [], reason: '这台电脑没装 CodeAgent，AgentCenter 的技能暂时用不了' };
    let res;
    try {
      res = await withTimeout(Promise.resolve().then(() => this.market.list()), this.sourceTimeoutMs,
        `读 AgentCenter 超过 ${Math.round(this.sourceTimeoutMs / 1000)} 秒没读完`);
    } catch (error) { return { present: true, items: [], error: error.message || '读取 AgentCenter 失败' }; }
    if (!res?.available) return { present: false, items: [], reason: res?.reason || '这台电脑没装 CodeAgent，AgentCenter 的技能暂时用不了' };
    // 还没同步过 AI 市场是正常状态（#2812）：不算失败，只在来源旁就地说明去哪弄
    if (res.code === 'MARKET_MISSING') return { present: true, items: [], reason: '还没同步 AI 市场：在 CodeAgent 里运行一次 /plugin，再刷新' };
    // CodeAgent 在、但市场清单读失败（list 把原因放在 reason 里）：按失败就地报，不当成「没有技能」
    if (!(res.rows || []).length && res.reason) return { present: true, items: [], error: res.reason };
    // 公司真机（Q-1209-02）aimarket 清单里的研发技能以 plugin 套件形式发布（如 codebase-win / developer-test-agent），
    // 一并纳入并支持一键安装，避免真机上 AgentCenter 显示 0 条。
    const items = (res.rows || []).filter(r => r?.type === 'skill' || r?.type === 'plugin').map(r => ({
      id: 'agentcenter:' + r.id, source: 'agentcenter', name: r.name, displayName: r.name, description: r.description || '',
      category: r.type === 'plugin' ? 'dev' : rules.classifyCategory(r.name, r.description), use: r.installed ? 'installed' : 'ok', companyOnly: false, deps: [],
      installedIn: r.installed ? ['codeagent'] : [], version: r.version || undefined, marketId: r.id,
      ...(r.type === 'plugin' ? { marketKind: 'plugin' } : {}),
      ...(r.author ? { author: r.author } : {}),
      ...(r.downloads > 0 ? { downloads: r.downloads } : {}),
      ...(r.likes > 0 ? { likes: r.likes } : {}),
      ...(r.featured ? { featured: true } : {}),
      ...(Array.isArray(r.tags) && r.tags.length ? { tags: r.tags } : {}),
      ...(r.rawCategory ? { rawCategory: r.rawCategory } : {}) }));
    return { present: true, items, reason: res.reason || '' };
  }

  /**
   * CodeAgent 专家（B15，2026-12-11）：CodeAgent CLI 自带的「专家」（预设角色）是本机文件，收进技能页。
   * 读取模块由 CodeAgent 桌面版对比线（2c758833）提供：core/skill-plaza/codeagent-experts.js，
   * 导出 listCodeAgentExperts({ homeDir, codeagentDir }) → { items:[{ id, name, description, path? }], reason? }。
   * 模块还没合进来、或这台电脑没装 CodeAgent：来源不在，不报错；读失败只在这一路报原因。
   */
  async scanExperts() {
    let reader = this.expertsReader;
    if (!reader) {
      try { reader = require('./codeagent-experts'); }
      catch (error) {
        if (error && error.code === 'MODULE_NOT_FOUND' && /codeagent-experts/.test(error.message)) return { present: false, items: [], reason: '' };
        return { present: false, items: [], error: error.message };
      }
    }
    try {
      const res = await withTimeout(Promise.resolve(reader.listCodeAgentExperts({ homeDir: this.homeDir, codeagentDir: this.codeagentDir(), targets: this.targets() })), this.sourceTimeoutMs, '读 CodeAgent 专家清单超时');
      const rows = Array.isArray(res && res.items) ? res.items : [];
      // 在 CodeAgent 里本来就能用；本机还有别家（Claude、Codex 等）没装过的，档位是「直接用」，可一键装过去
      const others = this.targets().filter(t => t.present && t.id !== 'codeagent').map(t => t.id);
      const items = rows.filter(r => r && r.id && r.name).map(r => {
        const inside = Array.isArray(r.installedIn) && r.installedIn.length ? [...new Set(['codeagent', ...r.installedIn])] : ['codeagent'];
        return {
          id: 'cae:' + r.id, source: 'codeagent-expert', name: String(r.id), displayName: String(r.displayName || r.name),
          description: String(r.description || ''), use: others.some(t => !inside.includes(t)) ? 'ok' : 'installed', installedIn: inside,
          companyOnly: false, deps: [], scene: 'dev', expertId: String(r.id),
          skills: Array.isArray(r.skills) ? r.skills : [], builtin: r.builtin !== false,
          ...(r.path ? { path: r.path } : {}),
        };
      });
      return { present: items.length > 0, items, reason: (res && res.reason) || '', ...(res && res.error ? { error: String(res.error) } : {}) };
    } catch (error) {
      return { present: false, items: [], error: error.message };
    }
  }

  async refresh(refresh = false, attempt = 0) {
    if (!refresh && this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache;
    const generation = this.generation;
    // 刚导入或移除过：本机已装那一路也要重扫，不用能力目录的旧缓存（否则已删的技能会以「本机·已装」冒出来）。
    const localRefresh = refresh || this.localDirty;
    // 三路同时读、各自兜底：任何一路失败只在那一块报原因，不让整个广场加载不出来。
    const [weclaw, localScan, market, experts] = await Promise.all([this.scanWeclaw(refresh), this.scanLocal(localRefresh), this.scanMarket(), this.scanExperts()]);
    const community = plazaInstaller.listInstalledPlazaSkills({ dataDir: this.dataDir, fs: this.fs || undefined });
    // 本模块与社区广场导入的目录会出现在本机已装里，避免同一个技能显示两遍。
    // 专家装给 Codex 等后会在 ~/.agents/skills 里多一个同名技能：由专家卡显示，不再单列成「本机已装」
    const excludeNames = new Set([...(weclaw.ledgerDirs || []), ...(community.ledgerDirs || []), ...experts.items.map(i => i.expertId)]);
    const local = this.localItems(localScan.rows, excludeNames);
    const marketDir = require('./dsh-target').installedDshRoot(this.dataDir);
    if (marketDir && this.targets().some(t => t.id === 'dsh' && t.present)) {
      const byName = new Map(local.map(i => [i.name, i]));
      let entries;
      try { entries = await fs.promises.readdir(marketDir, { withFileTypes: true }); }
      catch { localScan.error = '无法读取 DSH 专属技能目录，请检查权限后重新扫描'; }
      for (const entry of entries || []) {
        const name = entry.name, dir = path.join(marketDir, name);
        if (!entry.isDirectory() || excludeNames.has(name) || !require('./target-check').skillEntry(fs, dir)) continue;
        const item = byName.get(name);
        if (item) item.installedIn.push('dsh');
        else local.push({ id: 'local:' + name, source: 'local', name, displayName: name,
          description: '', category: rules.classifyCategory(name, ''), use: 'installed', companyOnly: false,
          deps: [], installedIn: ['dsh'], path: dir });
      }
    }
    const result = { at: Date.now(), weclaw, local, localError: localScan.error || '', market, community, experts,
      byId: new Map([...weclaw.items, ...community.items, ...local, ...market.items, ...experts.items].map(i => [i.id, i])) };
    // 扫描期间有导入或移除写完：这次结果可能是写之前的，丢弃——不回写缓存、不清脏标记，按新状态重扫（最多 3 次，之后只返回不缓存）。
    if (generation !== this.generation) return attempt < 3 ? this.refresh(true, attempt + 1) : result;
    // 有一路失败：这次结果照常返回，但不缓存，下次打开或点「重试」重新读。
    if (weclaw.error || result.localError || market.error || experts.error) {
      if (!localScan.error) this.localDirty = false;
      this.cache = null;
      // 页面上已显示的卡片照常能点：按编号找技能时先用这次结果，不为它再等一遍出错那一路超时。
      this.lastById = result.byId;
      return result;
    }
    this.localDirty = false;
    this.lastById = null;
    this.cache = result;
    return this.cache;
  }
  changed() { this.generation++; this.cache = null; this.lastById = null; this.localDirty = true; try { this.invalidateCatalog(); } catch { /* 清缓存失败下次照样重扫 */ } }

  get cloud() { this.ensureCloud(); return this._cloud; }
  get agc() { this.ensureCloud(); return this._agc; }
  ensureCloud() {
    if (!this.cloudFactory) return;
    const f = this.cloudFactory; this.cloudFactory = null;
    try { const made = f() || {}; this._cloud = made.cloud || null; this._agc = made.agc || null; }
    catch (error) { this.log('官方市场模块未启动：' + error.message); }
  }
  /** 测试与自检用：官方市场模块是否已经被创建（没打开广场时应为 false）。 */
  cloudLoaded() { return !this.cloudFactory && !!(this._cloud || this._agc); }

  cloudStatus() {
    if (!this.cloud) return { enabled: false, reason: '这个版本没有开放官方市场' };
    try { return this.cloud.status(); } catch (error) { return { enabled: false, reason: error.message }; }
  }

  async list({ refresh } = {}) {
    const c = await this.refresh(refresh === true);
    const experts = c.experts || { present: false, items: [] };
    const base = [...c.weclaw.items, ...c.community.items, ...c.market.items, ...c.local, ...experts.items];
    const cloud = this.cloudStatus();
    // 超级广场（2026-12-09）：公司版加上官方市场精选卡（没装 CodeAgent 也有东西可装）；
    // 精选里只能从员工助手拿的，本机没员工助手时给一张「装员工助手后可用」的卡，新人包不至于一片空白。
    const installedNames = new Set(base.filter(i => i.use === 'installed').map(i => scenes.assetKind(i) + ':' + scenes.nameKey(i.name)));
    const extra = cloud.enabled ? scenes.curatedCloudItems({ installedNames }) : [];
    const placeholders = cloud.enabled ? scenes.curatedPlaceholders(base, { weclawPresent: c.weclaw.present }) : [];
    // #3053：Hub 记录装过的官方技能，卡片上给「移除」（本机同名卡片也认，移除时按官方技能的记录删）。
    const locations = cloudLedger.ownedTargets(this.dataDir, this.fs || undefined);
    const cloudOwned = new Set(locations.keys());
    // 只给本机 / 官方卡打标；按技能名或目录名、忽略大小写对（SKILL.md 里的 name 可能和目录名不一样，#3053 审查）。
    const ownedLower = new Map([...cloudOwned].map(k => [k.slice('cloud:skill:'.length).toLowerCase(), k]));
    const ownedKey = i => {
      if (!['local', 'cloud'].includes(i.source) || scenes.assetKind(i) !== 'skill') return null;
      if (cloudOwned.has(i.id)) return i.id;
      for (const n of [i.name, i.cloudId, i.path && path.basename(i.path)]) { const k = n && ownedLower.get(String(n).toLowerCase()); if (k) return k; }
      return null;
    };
    const items = [...base, ...extra, ...placeholders].map(i => (i.scene ? i : { ...i, scene: scenes.classifyScene(i) }))
      .map(i => { const k = ownedKey(i); return k ? { ...i, cloudRemovableId: k, removableIn: locations.get(k) } : i; });
    return {
      items,
      // 每一路：present 在不在、count 几个；error 这一路读失败的原因（界面就地显示并给「重试」）；reason 不在或没技能的说明。
      sources: { weclaw: { present: c.weclaw.present, roots: c.weclaw.roots, count: c.weclaw.items.length,
        ...(c.weclaw.error ? { error: c.weclaw.error } : {}), ...(c.weclaw.reason ? { reason: c.weclaw.reason } : {}) },
        local: { count: c.local.length, ...(c.localError ? { error: c.localError } : {}) },
        agentcenter: { present: c.market.present, count: c.market.items.length, ...(c.market.error ? { error: c.market.error } : {}),
          ...(!c.market.present || (!c.market.items.length && c.market.reason) ? { reason: c.market.reason } : {}) },
        community: { present: true, count: c.community.items.length },
        'codeagent-expert': { present: experts.present, count: experts.items.length, ...(experts.error ? { error: experts.error } : {}), ...(experts.reason ? { reason: experts.reason } : {}) },
        cloud: { ...cloud, count: extra.length, agc: !!(this.agc && safePresent(this.agc)) } },
      targets: this.targets(), scannedAt: c.at,
    };
  }

  async find(id) {
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('请选择一个技能');
    const item = (this.cache?.byId || this.lastById)?.get(id) || (await this.refresh(false)).byId.get(id);
    if (!item) throw new Error('找不到这个技能，请刷新后重试');
    return item;
  }

  async preview({ id } = {}) {
    if (typeof id !== 'string' || !id) throw new Error('请选择一个技能');
    if (!id.startsWith(source.ID_PREFIX)) throw new Error('只有员工助手的技能需要转换格式');
    if (!(await this.weclawPresence()).present) throw new Error('这台电脑上没找到员工助手');
    return this.run('preview', this.ctx({ id }));
  }

  async import({ id, targets, acknowledgeRewrite, onlyNew } = {}, task) {
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('请选择一个技能');
    if (id.startsWith('local:')) throw new Error('这个技能已经装在本机，到「资源 → 工具」里管理');
    if (id.startsWith('inner:')) return require('./inner-install').installInner(this, id, targets, task);
    if (id.startsWith('cloud:')) {
      const [, kind, ...rest] = id.split(':');
      return this.cloudInstall({ kind, id: rest.join(':'), targets, onlyNew }, task);
    }
    if (id.startsWith('curated:')) throw new Error('这是员工助手自带的公司官方技能：先装上员工助手并登录一次，再点刷新');
    if (id.startsWith('cae:')) return this.importExpert({ id, targets }, task);
    if (id.startsWith('agentcenter:')) {
      if (!this.marketAvailable()) throw new Error('这台电脑没装 CodeAgent（或当前版本不支持 AgentCenter），装好 CodeAgent 后点刷新再试');
      const item = await this.find(id);
      if (onlyNew) {
        const t = this.targets().find(x => x.id === 'codeagent' && x.present);
        if (!t || !scenes.validAgcId(item.name)) throw Error('安装位置或名称不匹配，请在技能页安装');
        assertVacant(this.fs || require('node:fs'), t, item.name);
      }
      task?.begin('正在通过 CodeAgent 下载并安装', 60);
      const r = await this.market.install(item.marketId);
      this.changed();
      this.log(`AgentCenter 安装 ${item.name}：${r?.installed ? '成功' : '未确认'}`);
      return { installed: r?.installed ? [{ target: 'codeagent', dir: '' }] : [], skipped: r?.installed ? [] : [{ target: 'codeagent', reason: r?.message || 'CodeAgent 未确认安装' }], message: r?.message || '' };
    }
    if (!id.startsWith(source.ID_PREFIX)) throw new Error('找不到这个技能，请刷新后重试');
    if (!(await this.weclawPresence()).present) throw new Error('这台电脑上没找到员工助手');
    const all = this.targets();
    const wanted = Array.isArray(targets) ? [...new Set(targets)] : [];
    if (!wanted.length) throw new Error('请至少选一个安装位置');
    const chosen = [], skipped = [];
    for (const t of wanted) {
      const target = all.find(x => x.id === t);
      if (!target) throw new Error('安装位置无效');
      if (!target.present) skipped.push({ target: t, reason: `本机没有检测到 ${target.label}` });
      else chosen.push(target);
    }
    const res = await this.write('import', this.ctx({ id, chosen, skipped, onlyNew: onlyNew === true, acknowledgeRewrite: acknowledgeRewrite === true }), `导入 ${id.slice(source.ID_PREFIX.length)}`, task);
    const { name, ...data } = res;
    return data;
  }

  /** CodeAgent 专家装到别家：Claude 写成子 Agent，Codex 等转成技能；CodeAgent 自带不用装。同名不覆盖。 */
  async importExpert({ id, targets } = {}, task) {
    const item = await this.find(id);
    const all = this.targets();
    const wanted = Array.isArray(targets) && targets.length ? [...new Set(targets)] : all.filter(t => t.present && t.id !== 'codeagent').map(t => t.id);
    const chosen = wanted.map(t => all.find(x => x.id === t)).filter(Boolean);
    if (!chosen.length) throw new Error('没有可装的位置：Claude、Codex 这几家这台电脑上都没找到（CodeAgent 自带这个专家，不用装）');
    const reader = this.expertsReader || require('./codeagent-experts');
    task?.progress('等待写入专家配置', 30);
    const res = await installer.serializeLedgerWrite(this.dataDir, () => {
      task?.begin('正在转换并写入专家配置', 15);
      return reader.installCodeAgentExpert(item.expertId, chosen, { homeDir: this.homeDir, codeagentDir: this.codeagentDir() });
    });
    this.changed();
    try { this.onChanged({ op: 'import', id, ok: res.installed.length > 0 }); } catch { /* 通知失败不影响结果 */ }
    this.log(`CodeAgent 专家 ${item.expertId} 装到 ${res.installed.map(x => x.target).join('、') || '（无）'}`);
    return { installed: res.installed, skipped: res.skipped };
  }

  async remove({ id, targets: onlyTargets, archivePool } = {}) {
    if (typeof id !== 'string' || !id) throw new Error('请选择一个技能');
    if (onlyTargets !== undefined) {
      const known = new Set(this.targets().map(t => t.id));
      if (!Array.isArray(onlyTargets) || !onlyTargets.length || onlyTargets.some(x => !known.has(x)))
        throw new Error('请选择有效的移除位置');
      onlyTargets = [...new Set(onlyTargets)];
    }
    const poolCopies = archivePool === true && onlyTargets?.includes('codeagent') ? { archived: 0, kept: 0, incomplete: 0 } : undefined;
    if (id.startsWith('skill:')) {
      const res = await installer.serializeLedgerWrite(this.dataDir, () => {
        try {
          const out = plazaInstaller.removeSkill(id, { onlyTargets, poolCopies, dataDir: this.dataDir, homeDir: this.homeDir, codeagentDir: this.codeagentDir, fs: this.fs || undefined });
          this.changed();
          try { this.onChanged({ op: 'remove', id, ok: true }); } catch {}
          this.log(`移除社区精选 ${id}：完成`);
          return out;
        } catch (error) {
          this.changed();
          try { this.onChanged({ op: 'remove', id, ok: false, error: error.message }); } catch {}
          this.log(`移除社区精选 ${id}：失败`);
          throw error;
        }
      });
      return { ...require('./pool-copies').summary(res.poolCopies), removed: res.removed || [], ...(res.skipped?.length ? { kept: res.skipped, reasons: res.skipped.map(s => s.reason) } : {}) };
    }
    if (id.startsWith('cloud:skill:')) {
      // #3053：官方市场技能只删 Hub 记录过、内容对得上的那几处；用户自己放的同名技能和旧版本装的不动。
      const res = await installer.serializeLedgerWrite(this.dataDir, () => cloudLedger.removeInstalled(this.dataDir, id, this.targets(), { onlyTargets, poolCopies, io: this.fs || undefined }));
      this.changed();
      try { this.onChanged({ op: 'remove', id, ok: !res.kept.length }); } catch { /* 通知失败不影响结果 */ }
      this.log(`移除市场技能 ${id}：删 ${res.removed.length} 处，保留 ${res.kept.length} 处`);
      return { ...require('./pool-copies').summary(res.poolCopies), removed: res.removed, ...(res.kept.length ? { kept: res.kept, reasons: res.kept.map(k => k.reason) } : {}) };
    }
    if (!id.startsWith(source.ID_PREFIX)) throw new Error('只能移除从员工助手、社区精选、内源或官方市场装的技能；其他技能到「资源 → 工具」里管理');
    return this.write('remove', this.ctx({ id, onlyTargets, poolCopies }), `移除 ${id.slice(source.ID_PREFIX.length)}`);
  }

  async delegate({ id } = {}) {
    const item = await this.find(id);
    if (item.source !== 'weclaw') throw new Error('只有员工助手的技能能交给员工助手执行');
    const prompt = `请使用技能「${item.displayName}」（${item.name}）帮我完成：\n（在这里写你要办的事，比如时间、对象、要交付什么）`;
    this.writeClipboard(prompt);
    let opened = false;
    try { await this.openExternal('weclaw://home/chat'); opened = true; } catch { opened = false; }
    this.log(`委托 ${item.name}：${opened ? '已打开员工助手' : '员工助手没打开'}`);
    return { prompt, opened };
  }

  openManage() { this.openManageImpl(); return { opened: true }; }

  // ---- 第三层：全公司官方市场（只读目录 + 官方命令行安装） ----
  async cloudOverview({ refresh } = {}) {
    if (!this.cloud) return { enabled: false, reason: '这个版本没有开放官方市场', items: [] };
    return this.cloud.overview({ refresh: refresh === true });
  }
  async cloudSearch({ query, page, scope, browse } = {}) {
    if (!this.cloud) return { enabled: false, reason: '这个版本没有开放官方市场', items: [] };
    if (typeof query !== 'string' || (!query.trim() && !browse)) throw new Error('先输入要搜的技能');
    return this.cloud.search({ query, page, scope, browse });
  }
  /**
   * 装一个官方市场资产：本机有官方命令行就直接装；没有时回 { needAgc:true }，界面给「一键安装官方市场组件并装入技能」，
   * 用户点了再带 setupAgc:true 进来，先装组件再装技能。
   */
  async cloudInstall({ kind, id, setupAgc, targets, onlyNew } = {}, task) {
    if (!this.agc || !this.cloudStatus().enabled) throw new Error('这个版本没有开放官方市场');
    if (!scenes.AGC_KINDS.has(kind) || !scenes.validAgcId(id)) throw new Error('技能编号不对，请刷新后重试');
    const destinations = () => {
      const available = this.targets();
      const chosen = targets == null ? available : available.filter(t => Array.isArray(targets) && targets.includes(t.id));
      if (!chosen.length) throw new Error('安装位置已变化，请重新扫描');
      if (!chosen.some(t => t.present && (scenes.AGC_CLIENTS[t.id] || (kind === 'skill' && ['agents', 'dsh'].includes(t.id))))) {
        const clients = kind === 'skill' ? 'CodeAgent、Claude Code、兼容版本的 DSH 或 Codex' : 'CodeAgent 或 Claude Code';
        throw new Error('没找到可用的安装位置。请在启动中心先打开一次 ' + clients + '，再回来重试');
      }
      return chosen;
    };
    if (!safePresent(this.agc)) {
      if (setupAgc !== true) return { needAgc: true, installed: [], skipped: [], message: '第一次装官方市场的技能，要先装官方市场组件（约 1 分钟）' };
      destinations(); // 空配置先引导初始化，避免下载后才发现没有目标。
      task?.progress('正在下载并安装官方市场组件', 60);
      const s = await this.agc.setup();
      task?.check();
      if (!s.ok) throw new Error(s.error);
    }
    task?.progress('等待前一项写入完成', 30);
    const r = await installer.serializeLedgerWrite(this.dataDir, async () => {
      task?.check();
      const chosen = destinations();
      if (onlyNew && kind === 'skill') {
        for (const t of chosen.filter(x => x.present)) assertVacant(this.fs || require('node:fs'), t, id);
      }
      // #3053：装之前就有同名目录的不认领（可能是用户自己的）；Hub 真正写进去的记进台账，之后才能从本页移除。
      // 官方命令会用 -f 覆盖同名目录：装前先把用户自己的同名技能挪进备份，备份失败就不装（负责人 12-23 定）。
      const backups = kind === 'skill' && !onlyNew ? cloudLedger.backupUserCopies(this.dataDir, id, chosen.filter(t => t.present), { io: this.fs || undefined }) : [];
      const before = kind === 'skill' ? cloudLedger.snapshotBefore(id, chosen, this.fs || undefined) : null;
      // 取消能当场生效的目标：技能目录此刻确实不存在（用户自己的同名技能已挪进备份），里面的东西都是这次写的（#3143）。
      // 重装 Hub 装过的技能、连接器和命令行工具（改的是现有配置）不中止，等当前这步写完。
      const io = this.fs || require('node:fs');
      const missing = dir => { try { io.lstatSync(dir); return false; } catch (error) { return error.code === 'ENOENT'; } };
      const abortable = kind === 'skill' ? chosen.filter(t => t.present && t.dir && missing(path.join(t.dir, id))).map(t => t.id) : [];
      let out;
      try { out = await this.agc.install({ kind, id, targets: chosen, abortable, ...(onlyNew ? { onlyNew: true } : {}) }, task); }
      catch (error) {
        // 装失败：用户那份挪回原处；挪不回的把备份位置带进报错（负责人 12-23 抽查：以前这里的说明被丢掉）
        const notes = cloudLedger.restoreUnused(backups, [], { io: this.fs || undefined }).filter(b => b.note).map(b => `${b.label || b.target}：${b.note}`);
        if (notes.length) { try { error.message = `${error.message}；${notes.join('；')}`; } catch { throw new Error(`${error?.message || error}；${notes.join('；')}`); } }
        throw error;
      }
      const leftover = [];
      for (const x of (out.skipped || []).filter(s => s.aborted && abortable.includes(s.target))) {
        const t = chosen.find(c => c.id === x.target), dir = path.join(t.dir, id);
        try {
          if (missing(dir)) continue;
          const chain = installer.targetChainProblem(io, t.dir, dir);
          if (chain) throw new Error(chain);
          io.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch (error) { leftover.push(`${t.label || t.id} 里没装完的文件没清掉（${error.code || error.message}），位置在 ${dir}`); }
      }
      // 没装上的目标（要先登录、写入失败等）把用户那份放回原处（#3053 复核）
      if (backups.length) out.backups = cloudLedger.restoreUnused(backups, out.installed, { io: this.fs || undefined })
        .map(b => ({ target: b.target, label: b.label, to: b.to, ...(b.restored ? { restored: true } : {}), ...(b.note ? { note: b.note } : {}) }));
      if (task?.cancelled && !(out.installed || []).length) {
        const notes = [...leftover, ...(out.backups || []).filter(b => b.note).map(b => `${b.label || b.target}：${b.note}`)];
        throw new Error('已取消安装' + (notes.length ? '；' + notes.join('；') : ''));
      }
      if (before && (out.installed || []).length) {
        try { out.owned = cloudLedger.recordInstall(this.dataDir, id, out.installed, this.targets(), before, { io: this.fs || undefined }); }
        catch (error) { this.log(`官方技能 ${id} 安装记录没写上：${error.message}`); out.owned = { recorded: [], notOwned: [], error: error.message }; }
      }
      return out;
    });
    this.changed();
    try { this.onChanged({ op: 'import', id: `cloud:${kind}:${id}`, ok: !!r.ok }); } catch { /* 通知失败不影响结果 */ }
    if (r.needAgc) return { needAgc: true, installed: [], skipped: [], message: r.error };
    if (!r.ok && !(r.skipped || []).length) throw new Error(r.error || '没装上');
    return { installed: r.installed || [], skipped: r.skipped || [], ...(r.compat ? { compat: r.compat } : {}), ...(r.owned ? { owned: r.owned } : {}), ...(r.backups ? { backups: r.backups } : {}),
      // 台账没写上（单一故障就会碰到）：告诉用户这次装的以后不能在这里移除（负责人 12-23）
      message: [r.ok ? '' : (r.skipped[0]?.reason || ''), ...(r.owned?.error ? [`这次安装没能记下来（${r.owned.error}），以后不能在这里一键移除，需要时请到「资源 → 工具」里手动删`] : []), ...(r.backups || []).map(b => b.restored ? `${b.label} 里原有的同名技能已放回原处` : b.note ? `${b.label}：${b.note}` : `${b.label} 里原有的同名技能已备份到 ${b.to}`)].filter(Boolean).join('；') };
  }
}
function assertVacant(io, target, name) {
  const dir = path.join(target.dir, name);
  if (path.resolve(path.dirname(dir)) !== path.resolve(target.dir) || installer.targetChainProblem(io, target.dir, dir))
    throw Error('安装位置不安全，请在技能页核对');
  try { io.lstatSync(dir); } catch (e) {
    if (e.code === 'ENOENT') return;
    throw Error('无法核对安装位置，未写入');
  }
  throw Error('目标已有同名文件，未覆盖，请在技能页核对');
}
function safePresent(agc) { try { return agc.present() === true; } catch { return false; } }

module.exports = { SkillPlazaService, LOCAL_AGENTS };
