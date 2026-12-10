'use strict';

// 「员工助手 Beta」页的主进程一侧（2026-11-26）：一键把 HUB-H 公司模型接进员工助手、断开、自动维护。
// 接入后：HUB-H 公司模型代理常驻（main.js 的 isEnabled 读 weclaw-link.json）；每分钟看一次员工助手，
// 员工助手刚打开、HUB-H 重启后端口或钥匙变了、模型清单变了，就自动重写那一条模型配置，用户不用再点。
// 线路（2026-12-10，C12）：有 CodeAgent 模型权限的照旧走公司模型；没权限（签名初始化报「没有可用的模型」等）且已有免费 key 的，
// 由同一个每分钟同步自动改走免费模型（反代的 API 网关会话），记下后不再来回切；用户在页面上点过就按用户的。
const link = require('../core/weclaw-link');

const SYNC_MS = 60 * 1000;

// 安装包核对：Windows 自带的 Authenticode 校验，安装包必须签名有效（证书链被本机信任）。签名方要和「锚」对上：
// - 已装的员工助手主程序签名有效时，锚就是它的签名方（证书主题整串相同，和原来一样）；
// - 已装主程序没有签名时（Issue #125：12-04 实测 7.11.100 版的 WeClaw Desktop.exe 是 NotSigned，只有安装包签了名），
//   锚改为员工助手发行方证书主题摘要：证书主题里 CN、O、C 各只出现一次，规范化（去首尾空白、小写）后按「CN|O|C」拼起来算 SHA-256，
//   和下面的常量一致才算发行方（源码里只放摘要，不放可读的发行方名称）。
//   不因为已装程序没签名就放行任意签名的安装包。
// 主题按 RDN 拆分由 Windows 自己做（X500DistinguishedName.Decode，每个 RDN 一行、不加引号），
// 所以值里带逗号、引号或「C=CN」字样（如 OU="X,C=CN,Y"）都只算那一项自己的值，伪造不出 C=CN。
// 结果用 ConvertTo-Json 回传，不靠分隔符拼串；路径经环境变量传给 PowerShell（不拼进命令文本，避免引号注入）。
// 员工助手发行方证书主题摘要（12-04 实测安装包证书算出）。
const WECLAW_PUBLISHER_DIGEST = 'f8209955cb04a3b4df6c3b5ea8f3d45e71e690a7a3f3231f4c57258a3105c19c';
const SIGNATURE_SCRIPT = [
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  "$flags=[System.Security.Cryptography.X509Certificates.X500DistinguishedNameFlags]'UseNewLines,DoNotUseQuotes'",
  'function Sig($f){ $s=Get-AuthenticodeSignature -LiteralPath $f; $c=$s.SignerCertificate; $r=@(); $sub=""',
  '  if($c){ $sub=[string]$c.Subject; $r=@(($c.SubjectName.Decode($flags) -split "`r?`n") | Where-Object { $_ -ne "" }) }',
  '  return @{ status=[string]$s.Status; subject=$sub; rdn=$r } }',
  '$o=@{ installer=(Sig $env:WECLAW_INSTALLER); installed=(Sig $env:WECLAW_INSTALLED) }',
  '[Console]::Out.Write(($o | ConvertTo-Json -Compress -Depth 4))',
].join('; ');

// 一行一个 RDN（「键=值」，值里可以有逗号、等号）→ { 键: [值, …] }；不是「键=值」形状的行整体判无效。
function rdnFields(lines) {
  const out = {};
  for (const line of [].concat(lines || [])) {
    const m = /^\s*([A-Za-z][A-Za-z0-9.]*)=(.*)$/.exec(String(line));
    if (!m) return null;
    (out[m[1].toUpperCase()] ||= []).push(m[2].trim());
  }
  return out;
}
// CN、O、C 各恰好一项时，返回规范化后「CN|O|C」的 SHA-256；缺项、重复或有读不懂的行时返回空串。
function subjectDigest(rdn) {
  const f = rdnFields(rdn);
  if (!f) return '';
  const parts = [];
  for (const key of ['CN', 'O', 'C']) {
    if (!Array.isArray(f[key]) || f[key].length !== 1) return '';
    parts.push(f[key][0].trim().toLowerCase());
  }
  return require('node:crypto').createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
}
function isPublisher(rdn, digest = WECLAW_PUBLISHER_DIGEST) {
  const d = subjectDigest(rdn);
  return !!d && d === digest;
}
function judgeSignatures({ installer = {}, installed = {} } = {}, { publisherDigest = WECLAW_PUBLISHER_DIGEST } = {}) {
  const st1 = String(installer.status || ''), st2 = String(installed.status || '');
  const who = side => { const f = rdnFields(side.rdn); return (f && (f.O?.[0] || f.CN?.[0])) || '未知'; };
  const sides = `安装包 ${st1 || '未知'}，已装的员工助手 ${st2 || '未知'}`;
  if (st1 !== 'Valid' || !installer.subject) return { ok: false, detail: `${sides}：安装包签名无效` };
  if (st2 === 'Valid' && installed.subject) {
    return installer.subject === installed.subject ? { ok: true, detail: 'Valid', anchor: 'installed' }
      : { ok: false, detail: `${sides}：签名方和已装的员工助手不一致（安装包 ${who(installer)}，已装 ${who(installed)}）` };
  }
  if (st2 === 'NotSigned') {
    return isPublisher(installer.rdn, publisherDigest) ? { ok: true, detail: 'Valid（已装程序未签名，按发行方核对）', anchor: 'publisher' }
      : { ok: false, detail: `${sides}：已装程序没有签名，安装包的签名方（${who(installer)}）也不是员工助手发行方` };
  }
  // 已装程序签名坏了（HashMismatch 等）或读不出来：不装，原样告诉用户。
  return { ok: false, detail: `${sides}：已装的员工助手签名异常，没法比对` };
}
function verifySameSigner(file, installedExe, { execFile = require('node:child_process').execFile, publisherDigest = WECLAW_PUBLISHER_DIGEST } = {}) {
  return new Promise(resolve => {
    if (!installedExe) { resolve({ ok: false, detail: '没找到已装的员工助手，无法比对签名' }); return; }
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SIGNATURE_SCRIPT],
      { windowsHide: true, timeout: 30000, env: { ...process.env, WECLAW_INSTALLER: String(file), WECLAW_INSTALLED: String(installedExe) } }, (error, stdout) => {
        if (error) { resolve({ ok: false, detail: error.message }); return; }
        let parsed;
        try { parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim()); } catch { resolve({ ok: false, detail: '读不出签名核对结果' }); return; }
        resolve(judgeSignatures(parsed || {}, { publisherDigest }));
      });
  });
}
// 静默升级：员工助手安装包支持 --upgrade --silent（11-26 公司真机：员工助手开着也能装，约 1 分钟，装完不会自己重开）。
// 要管理员权限时（740 / EACCES）改用 RunAs 再试一次，由 Windows 弹确认框；用户点「否」或启动失败都如实返回非 0。
function runSilentInstaller(file, { spawn = require('node:child_process').spawn, execFile = require('node:child_process').execFile } = {}) {
  const viaRunAs = () => new Promise(resolve => {
    const script = "$ErrorActionPreference='Stop'; try { $p=Start-Process -FilePath $env:WECLAW_INSTALLER -ArgumentList '--upgrade','--silent' -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { windowsHide: true, timeout: 15 * 60 * 1000, env: { ...process.env, WECLAW_INSTALLER: String(file) } },
      error => resolve(error ? (typeof error.code === 'number' && error.code !== 0 ? error.code : 1) : 0));
  });
  return new Promise(resolve => {
    let child;
    try { child = spawn(file, ['--upgrade', '--silent'], { windowsHide: true, stdio: 'ignore' }); } catch { resolve(viaRunAs()); return; }
    child.once('error', error => resolve(error.code === 'EACCES' || error.errno === 740 || /740|elevation/i.test(error.message) ? viaRunAs() : 1));
    child.once('exit', code => resolve(code === 740 ? viaRunAs() : (code ?? 1)));
  });
}
// 防「核对后被换掉」：先把安装包复制到 HUB-H 自己的临时目录，核对和执行都用这份副本。
function stageInstaller(file, dataDir) {
  const fs = require('node:fs'), path = require('node:path');
  const dir = path.join(dataDir, 'weclaw-upgrade');
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, old), { force: true }); } catch { /* 上次的副本还被占用就留着 */ } }
  const copy = path.join(dir, `${Date.now()}-${path.basename(file)}`);
  fs.copyFileSync(file, copy);
  return copy;
}

class WeclawLinkService {
  constructor({ dataDir, proxy, readEndpoint, listModels, fetchImpl = (...args) => fetch(...args), onChanged = () => {},
    findInstall = () => link.findInstall({ dataDir }), locateInstall = opts => link.locateInstall({ dataDir, ...(opts || {}) }), log = console,
    openPath = async () => '不支持', openExternal = async () => {}, readVersion = exe => link.readInstalledVersion({ exe }), findInstaller = () => link.findDownloadedInstaller(),
    verifySignature = verifySameSigner, runInstaller = runSilentInstaller, stage = stageInstaller, probe = link.probeModel, relaunchDelayMs = 3000, resetVersionCache = () => link.resetFileVersionCache(),
    timers = { setTimeout, clearTimeout, setInterval, clearInterval }, gatewaySource = () => null }) {
    Object.assign(this, { dataDir, proxy, readEndpoint, listModels, fetchImpl, onChanged, findInstall, locateInstall, log, openPath, openExternal, readVersion, findInstaller, verifySignature, runInstaller, stage, probe, relaunchDelayMs, resetVersionCache, timers, gatewaySource });
    this.upgrading = null; this.lastUpgrade = null; this.lastTest = null; this.testing = false; this.upgradeDone = null;
    // 测试用：AI_HUB_WECLAW_BASE 指向假的员工助手本机服务（tests/e2e-weclaw-page-cdp.js）。
    this.base = process.env.AI_HUB_WECLAW_BASE || '';
    this.lastError = '';
    this.lastSyncAt = 0;
    this.started = false;
    this.timer = null;
    this.initialSyncTimer = null;
    this.syncing = null;
    this.queue = Promise.resolve();
  }

  enabled() { return link.readState(this.dataDir).enabled; }

  syncTimer() {
    if (!this.started) return;
    const state = link.readState(this.dataDir);
    if (state.enabled || state.pendingRemove) {
      if (!this.timer) {
        this.timer = this.timers.setInterval(() => { void this.sync(); }, SYNC_MS);
        this.timer?.unref?.();
      }
    } else if (this.timer) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    const state = link.readState(this.dataDir);
    // 2026-12-10（包3#7）：启动时不查安装（不起 PowerShell 查注册表），打开员工助手页时再查；未接入且无待移除时不挂 60 秒轮询定时器。
    this.syncTimer();
    if (state.enabled || state.pendingRemove) {
      this.initialSyncTimer = this.timers.setTimeout(() => { this.initialSyncTimer = null; void this.sync(); }, 15000);
      this.initialSyncTimer?.unref?.();
    }
  }
  stop() {
    this.started = false;
    if (this.timer) { this.timers.clearInterval(this.timer); this.timer = null; }
    if (this.initialSyncTimer) { this.timers.clearTimeout(this.initialSyncTimer); this.initialSyncTimer = null; }
  }

  async locate() {
    this.base = await link.findAgentBase(this.fetchImpl, { hint: this.base });
    return this.base;
  }

  // wait：用前先把代理拉起来。走免费模型（API 网关）只确认本机代理在跑（ensureRunning，同 main.js feature-agent-choice 的 gateway）；
  // 走公司模型才等 CodeAgent 上游就绪（ensureReady，可能重做签名初始化、等 20–90 秒）。gateway 不传时按当前线路判断。
  async proxyEndpoint({ wait = false, gateway } = {}) {
    let status = this.proxy.status();
    if (wait) {
      const viaGateway = typeof gateway === 'boolean' ? gateway : this.route(this.endpointOf(status)).kind === 'gateway';
      status = viaGateway && this.proxy.ensureRunning ? await this.proxy.ensureRunning() : await this.proxy.ensureReady();
    }
    return this.endpointOf(status);
  }
  endpointOf(status) {
    const endpoint = this.readEndpoint() || {};
    // 代理没在跑时 endpoint.json 里的端口只是「下次想用的」，不能拿去写员工助手的配置。
    const live = status?.state === 'running' || status?.state === 'not-ready';
    const port = live ? (Number(status?.port) || Number(endpoint.port) || 0) : 0;
    return { port, key: endpoint.key || '', state: status?.state || 'stopped', message: status?.message || '' };
  }

  // 改员工助手配置的操作（接入、断开、改号池、定时同步）一个接一个做：
  // 定时同步正在写的时候点「断开」，断开排在它后面、最后生效，不会被旧的写入盖回去。
  exclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }
  patchState(patch) { const next = { ...link.readState(this.dataDir), ...patch }; link.writeState(this.dataDir, next); return next; }

  // 这次走哪条线路（见文件头）。persist=true 时，自动判定的「改走免费模型」记进 weclaw-link.json，之后不因上游时好时坏来回切。
  route(proxy, state = link.readState(this.dataDir), { persist = false } = {}) {
    const source = id => { try { return this.gatewaySource(id) || null; } catch { return null; } };
    // gateway：这次要用的源（指定了就只认它）；available：页面「改用免费模型」会切到的源（没指定时的首选，免费源优先）。
    const gateway = source(state.gatewayId);
    const available = state.gatewayId ? source('') : gateway;
    const picked = link.pickRoute(state, proxy, gateway);
    if (picked.auto && persist) {
      this.patchState({ route: 'gateway', routeBy: 'auto', gatewayId: gateway.id });
      this.log.info?.(`[weclaw-link] CodeAgent 没有模型权限，员工助手改走免费模型（API 源 ${gateway.id}）`);
    }
    return { ...picked, gateway: picked.kind === 'gateway' ? gateway : null, available };
  }
  routeModels(route) {
    return route.kind === 'gateway' ? route.gateway.models : this.listModels();
  }
  expectedProvider(proxy, allowPool, route = { kind: 'codeagent' }) {
    return link.buildProvider({ port: proxy.port, key: proxy.key, models: this.routeModels(route), allowPool, gatewayId: route.kind === 'gateway' ? route.gatewayId : '' })[link.PROVIDER_ID];
  }

  // 给页面看的状态：只给「对不对得上」的结论，不把钥匙送到页面。
  // quick=true：启动时侧栏仅探测服务是否可用，不查安装、不读版本、不探端口（0 子进程）。
  async status({ quick = false } = {}) {
    if (quick) return { ok: true, available: true };
    const state = link.readState(this.dataDir);
    // 默认位置找不到时逐级查卸载登记、协议登记和运行中的进程（装在 D 盘等自选目录也认得出）
    if (!this.findInstall()) await Promise.resolve(this.locateInstall()).catch(() => {});
    const install = this.findInstall();
    const base = await this.locate();
    const proxy = await this.proxyEndpoint();
    const route = this.route(proxy, state);
    let linked = { present: false, port: 0, models: [] }, current = true, preview = { mine: [], others: [] }, online = { healthy: false, loggedIn: false };
    if (base) {
      try {
        const all = await link.readModels(this.fetchImpl, base);
        linked = link.describeLinked({ providers: all.mine ? [all.mine] : [] });
        preview = { mine: all.mineNames, others: all.others };
        if (all.mine && proxy.port > 0 && proxy.key) current = link.matchesExpected(all.mine, this.expectedProvider(proxy, state.allowPool, route));
      } catch (error) { this.lastError = error.message; }
      online = await link.readHealth(this.fetchImpl, base);
    }
    const installed = install ? await Promise.resolve(this.readVersion(install)).catch(() => '') : '';
    const pkg = this.findInstaller();
    const latest = pkg?.version || '';
    const models = this.routeModels(route).map(m => ({ id: m.id, label: m.label || m.id }));
    const free = route.available;
    // 给页面的线路：当前走哪条、谁定的、公司模型是不是因为没权限用不了、有没有现成的免费模型可切。
    const name = g => (g ? (g.free ? '免费模型' : (g.label || 'API 网关')) : '');
    const notReady = proxy.state === 'not-ready';
    const routeView = { kind: route.kind, by: state.routeBy || '', gatewayLabel: name(route.gateway), gatewayLost: !!route.lost,
      noPermission: notReady && link.noPermission(proxy.message), codeagentMissing: notReady && link.codeagentMissing(proxy.message),
      gatewayAvailable: !!free, gatewayFree: !!free?.free, availableLabel: name(free) };
    return { ok: true, available: true, installed: !!install, running: !!base, online, enabled: state.enabled, allowPool: state.allowPool, route: routeView,
      version: { installed, latest, upgradeAvailable: link.isNewerVersion(latest, installed) },
      upgrading: !!this.upgrading, lastUpgrade: this.lastUpgrade, lastTest: this.lastTest, testing: !!this.testing,
      pendingRemove: state.pendingRemove, linked, preview, proxy: { port: proxy.port, state: proxy.state, message: proxy.message }, models,
      stale: state.enabled && linked.present && !current,
      appliedAt: state.appliedAt, lastSyncAt: this.lastSyncAt, lastError: this.lastError };
  }

  // ---- 跳转：打开员工助手（开着就切到前台）、在员工助手里新建对话（它自己注册的 weclaw:// 协议）
  async open() {
    if (!this.findInstall()) await Promise.resolve(this.locateInstall({ force: true })).catch(() => {});
    const exe = this.findInstall();
    if (!exe) throw new Error('这台电脑上没找到员工助手');
    const error = await this.openPath(exe);
    if (error) throw new Error(`打不开员工助手：${error}`);
    return { ok: true };
  }
  // 走员工助手注册的协议，不依赖安装路径（装在非标准位置但开着也能用）；协议没注册时 openExternal 会失败。
  async newChat() {
    try { await this.openExternal('weclaw://home/chat'); }
    catch { throw new Error(this.findInstall() ? '员工助手没响应，先点「打开员工助手」再试' : '这台电脑上没找到员工助手'); }
    return { ok: true };
  }

  // ---- 一键升级：用员工助手自己下载好的安装包（核对签名与已装的员工助手同一签名方）静默升级；安装包会先关掉员工助手，装完由这里重新打开。
  async upgrade() {
    if (this.upgrading) return { ok: true, started: false, running: true };
    // 第一次 await 之前就占位，连点两下也只会起一个安装程序。
    this.upgrading = { startedAt: Date.now(), version: '' };
    let staged = '';
    try {
      const pkg = this.findInstaller();
      if (!pkg) throw new Error('没有找到员工助手下载好的新版安装包');
      this.upgrading.version = pkg.version;
      staged = this.stage(pkg.file, this.dataDir);
      const sig = await this.verifySignature(staged, this.findInstall());
      if (!sig.ok) throw new Error(`安装包签名核对没通过（${sig.detail || '未知'}），没有安装`);
      this.onChanged();
      this.upgradeDone = Promise.resolve().then(() => this.runInstaller(staged)).then(async code => {
        if (code !== 0) { this.lastUpgrade = { ok: false, at: Date.now(), version: pkg.version, error: code === 1223 ? '没有获得管理员权限，升级已取消' : `安装程序退出码 ${code}` }; return; }
        this.lastUpgrade = { ok: true, at: Date.now(), version: pkg.version };
        // 装完立刻作废版本缓存（文件版本、60 秒登记缓存）：不然页面继续显示旧版本，或把装机瞬间读到的空值记 10 分钟。
        this.resetVersionCache();
        await new Promise(r => setTimeout(r, this.relaunchDelayMs));
        if (!(await this.locate())) {
          try { await this.open(); } catch (error) { this.lastUpgrade.relaunchError = `升级完成，但没能自动重新打开员工助手：${error.message}`; }
        }
      }).catch(error => { this.lastUpgrade = { ok: false, at: Date.now(), version: pkg.version, error: error.message }; })
        .finally(() => { try { this.resetVersionCache(); } catch { /* 缓存清不掉下次照常过期 */ } this.upgrading = null; this.onChanged(); });
      return { ok: true, started: true, version: pkg.version };
    } catch (error) {
      this.upgrading = null;
      this.lastUpgrade = { ok: false, at: Date.now(), version: this.lastUpgrade?.version || '', error: error.message };
      this.onChanged();
      throw error;
    }
  }

  // ---- 试一次：按员工助手同样的方式经 HUB-H 代理发一句话，量首字时间（不进员工助手的历史记录）
  async test() {
    const state = link.readState(this.dataDir);
    if (!state.enabled) throw new Error('先完成第 3 步「接入 HUB-H」');
    const proxy = await this.proxyEndpoint({ wait: true });
    if (!(proxy.port > 0) || !proxy.key) throw new Error(proxy.message || 'HUB-H 公司模型代理没有启动');
    const route = this.route(proxy, link.readState(this.dataDir));
    const list = this.routeModels(route);
    const model = route.kind === 'gateway' ? route.gateway.defaultModel : (list.find(m => /glm-5\.3/i.test(m.id)) || list[0])?.id;
    if (!model) throw new Error(route.kind === 'gateway' ? '免费模型的模型表是空的' : '还没有可用的公司模型');
    this.testing = true; this.onChanged();
    try {
      const r = await this.probe({ fetchImpl: this.fetchImpl, port: proxy.port, key: link.apiKey(proxy.key, state.allowPool, route.kind === 'gateway' ? route.gatewayId : ''), model });
      const label = list.find(m => m.id === model)?.label || model;
      this.lastTest = { ...r, label, at: Date.now(), port: proxy.port, route: route.kind };
      return { ok: true, ...this.lastTest };
    } finally { this.testing = false; this.onChanged(); }
  }

  // 合入（或覆盖）员工助手里的 HUB-H 模型来源；员工助手没开时返回 not-running，打开后由定时同步合入。只在 exclusive 里调用。
  async apply({ wait = true } = {}) {
    const proxy = await this.proxyEndpoint({ wait });
    if (!(proxy.port > 0) || !proxy.key) throw new Error(proxy.message || 'HUB-H 公司模型代理没有启动，请确认已登录 CodeAgent 账号');
    const base = await this.locate();
    if (!base) return { ok: true, applied: false, reason: 'not-running' };
    if (!link.readState(this.dataDir).enabled) return { ok: true, applied: false, reason: 'disabled' };
    const route = this.route(proxy, link.readState(this.dataDir), { persist: true });
    const state = link.readState(this.dataDir);
    const provider = this.expectedProvider(proxy, state.allowPool, route);
    const result = await link.applyProvider(this.fetchImpl, base, { [link.PROVIDER_ID]: provider });
    if (result && result.ok === false) throw new Error(result.error || '员工助手没有接受这份配置');
    this.patchState({ port: proxy.port, appliedAt: Date.now(), models: Object.keys(provider.models) });
    this.lastError = '';
    return { ok: true, applied: true, pendingReload: !!result?.pendingReload, route: route.kind };
  }

  // 删掉员工助手里的这一条；本来就没有也算删掉。只在 exclusive 里调用。
  async remove(base) {
    try { await link.removeProvider(this.fetchImpl, base); return true; } catch (error) {
      let gone = false;
      try { gone = !(await link.readProvider(this.fetchImpl, base)); } catch { /* 读不到就照实报 */ }
      if (!gone) throw error;
      return true;
    }
  }

  connect({ allowPool } = {}) {
    return this.exclusive(async () => {
      this.patchState({ enabled: true, pendingRemove: false, ...(typeof allowPool === 'boolean' ? { allowPool } : {}) });
      this.syncTimer();
      // 让 main.js 的 isEnabled 立刻看到 enabled，代理按配置常驻。
      await this.proxy.syncWithConfig?.();
      try { return await this.apply({ wait: true }); } catch (error) { this.lastError = error.message; throw error; } finally { this.onChanged(); }
    });
  }

  // 断开：员工助手开着就当场删；没开（或这次没删掉）就记下「待移除」，员工助手打开后由定时同步补删。
  disconnect() {
    return this.exclusive(async () => {
      this.patchState({ enabled: false, pendingRemove: true });
      let removed = false;
      try {
        const base = await this.locate();
        if (base) { removed = await this.remove(base); this.patchState({ pendingRemove: false }); }
      } catch (error) { this.lastError = error.message; }
      this.syncTimer();
      await this.proxy.syncWithConfig?.();
      this.onChanged();
      return { ok: true, removed, pending: !removed };
    });
  }

  setAllowPool(allowPool) {
    return this.exclusive(async () => {
      const state = this.patchState({ allowPool: allowPool === true });
      const result = state.enabled ? await this.apply({ wait: false }).catch(error => { this.lastError = error.message; return { ok: false, error: error.message }; }) : { ok: true };
      this.onChanged();
      return result;
    });
  }

  // 页面上点「改用免费模型继续」/「切回公司模型」：记下用户的选择（之后不再自动改），接入并立刻重写员工助手里的那一条。
  // 要改走免费模型却还没有 key 时返回 code 'no-key'，页面先领 key（renderer/use-free-model.js）再来。
  setRoute({ route, gatewayId = '' } = {}) {
    return this.exclusive(async () => {
      if (!['codeagent', 'gateway'].includes(route)) return { ok: false, error: '不认识的线路' };
      let gateway = null;
      if (route === 'gateway') {
        gateway = this.gatewaySource(gatewayId) || null;
        if (!gateway) return { ok: false, code: 'no-key', error: '还没有免费模型 key' };
      }
      const id = gateway ? gateway.id : '';
      this.patchState({ route, routeBy: 'user', gatewayId: id, enabled: true, pendingRemove: false });
      this.syncTimer();
      await this.proxy.syncWithConfig?.();
      // 网关线路只确认本机代理在跑；公司模型线路等上游就绪（proxyEndpoint 按记下的线路判断）
      try { return { ...(await this.apply({ wait: true })), ...(gateway ? { free: !!gateway.free, label: gateway.label || '' } : {}) }; }
      catch (error) { this.lastError = error.message; throw error; }
      finally { this.onChanged(); }
    });
  }

  // 每分钟：已接入时，员工助手里没有这一条、或地址/钥匙/模型清单对不上，就重写；断开后还没删掉的，员工助手一打开就补删。
  sync() {
    if (this.syncing) return this.syncing;
    this.syncing = this.exclusive(async () => {
      const state = link.readState(this.dataDir);
      if (!state.enabled && !state.pendingRemove) return { ok: true, skipped: 'disabled' };
      const base = await this.locate();
      this.lastSyncAt = Date.now();
      if (!base) return { ok: true, skipped: 'not-running' };
      if (!state.enabled) {
        await this.remove(base);
        this.patchState({ pendingRemove: false });
        this.syncTimer();
        this.onChanged();
        return { ok: true, removed: true };
      }
      const proxy = await this.proxyEndpoint();
      if (!(proxy.port > 0) || !proxy.key) return { ok: true, skipped: 'proxy-not-ready' };
      const route = this.route(proxy, state);
      if (!route.auto && link.matchesExpected(await link.readProvider(this.fetchImpl, base), this.expectedProvider(proxy, state.allowPool, route))) return { ok: true, fresh: true };
      const result = await this.apply({ wait: false });
      this.log.info?.(`[weclaw-link] 已更新员工助手里的 HUB-H 配置（端口 ${proxy.port}）`);
      this.onChanged();
      return result;
    }).catch(error => { this.lastError = error.message; return { ok: false, error: error.message }; })
      .finally(() => { this.syncing = null; });
    return this.syncing;
  }
}

module.exports = { WeclawLinkService, verifySameSigner, judgeSignatures, rdnFields, isPublisher, subjectDigest, WECLAW_PUBLISHER_DIGEST, SIGNATURE_SCRIPT, runSilentInstaller, stageInstaller };
