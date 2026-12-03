'use strict';
// 首次启动准备的主进程入口（core/first-run-prep.js）。
//   first-run:state → { mode }；first-run:start { mode } → 跑一遍，进度经 first-run:event 推给页面。
// 隔离实例（测试）默认不显示，设 AI_HUB_FIRST_RUN_PREP=1 才显示，免得盖住其他界面测试。
const path = require('node:path');
const fs = require('node:fs');

function cliFile(env = process.env) {
  const config = require('../../core/codeagent-config');
  let command = '';
  try { command = config.resolveCodeAgentConfig(env).command; } catch { return ''; }
  const file = config.commandFile(command, env);
  if (!file) return '';
  // 启动壳（codeagent.cmd）升级时不一定变，优先比安装目录里的主程序。
  const dir = path.dirname(file);
  const root = path.basename(dir).toLowerCase() === 'bin' ? path.dirname(dir) : dir;
  const main = path.join(root, 'bin', 'codeagentcli.exe');
  return fs.existsSync(main) ? main : file;
}

function registerFirstRunIpc(ipcMain, { dataDir, isCompany, send, envCheck, toolDiscovery, proxyService, lanPool, systemProxy, fetchImpl }) {
  const prep = require('../../core/first-run-prep');
  const proxy = () => require('../../core/company-model-proxy');
  const usesOwnProxy = () => { try { return !!proxyService?.isEnabled() && !lanPool?.()?.client()?.enabled; } catch { return false; } };

  const deps = {
    discover: async () => { require('../../core/codeagent-config').clearCommandCache(); if (toolDiscovery?.()) await toolDiscovery().list('codeagent', { force: true }); },
    codeagentFile: () => cliFile(),
    fingerprint: () => prep.fingerprint(cliFile()),
    readState: () => prep.readState(dataDir()),
    saveState: state => prep.writeState(dataDir(), state),
    envCheck: () => envCheck(),
    loginState: async () => {
      const pool = require('../../core/codeagent-pool');
      const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
      return pool.accountState(pool.readCredentials(config.configDir));
    },
    readModels: async () => {
      const serve = require('../../core/codeagent-serve');
      if (!serve.serveEnabled(dataDir())) return { skipped: true };
      const pool = require('../../core/codeagent-pool'), probe = require('../../core/codeagent-model-probe');
      const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
      const served = await serve.readAccount({ command: config.command, configDirEnv: config.configDirEnv, configDir: config.configDir,
        dataDir: dataDir(), cwd: pool.probeCwd(dataDir()), readyTimeoutMs: 20000 });
      if (served?.ok && served.models?.length) {
        const current = pool.readSettingsModel(config.configDir);
        probe.writeProbed(pool.personalModelsFile(dataDir()), { ...served, source: 'serve',
          defaultModel: served.models.find(model => model.toLowerCase() === String(current || '').toLowerCase()) || '' });
      } else if (served?.error === serve.SERVE_EMPTY_MODELS) probe.writeEmptyCatalog(pool.personalModelsFile(dataDir())); // R49-2 审查 P1-1
      return served?.ok ? served : { ok: false, error: served?.error || '未知原因' };
    },
    proxyEnabled: usesOwnProxy,
    proxyReady: () => proxyService.ensureReady({ timeoutMs: 35000 }),
    proxyReload: async () => { await proxyService.restart(); return proxyService.ensureReady({ timeoutMs: 35000 }); },
    hello: async () => {
      const endpoint = proxy().readEndpoint(dataDir());
      if (!endpoint?.port || !endpoint?.key) return { ok: false, error: '读不到本机连接信息' };
      return prep.helloAny({ port: endpoint.port, key: endpoint.key, models: proxy().MODEL_IDS });
    },
    systemProxy: () => systemProxy(),
    clockSkew: async () => {
      // 用公司内源站点的时间对照（R29/R35：下载只走内源）。
      const page = require('../../core/app-update/openx-config').fileSite;
      if (!page || !fetchImpl) return null;
      const response = await fetchImpl(page, { method: 'HEAD' });
      const server = Date.parse(response.headers.get('date') || '');
      return Number.isFinite(server) ? Date.now() - server : null;
    },
  };

  let running = null, again = null;
  const runner = prep.createPrep({ isCompany: isCompany(), deps, emit: event => send('first-run:event', event) });
  // 正在跑时又要求重查（如刚装好 CodeAgent）：跑完再补一轮，不吞掉这次请求，免得页面停在旧结果上（2026-12-02）。
  const start = mode => {
    if (running) { again = again === 'full' || mode === 'full' ? 'full' : mode; return running; }
    running = runner.run(mode).finally(() => {
      running = null;
      const next = again; again = null;
      if (next) void start(next).catch(error => console.warn('[first-run] 补跑没完成：' + error.message));
    });
    return running;
  };
  function mode() {
    const isolated = require('../../core/data-dir').isIsolatedHub();
    if (isolated && process.env.AI_HUB_FIRST_RUN_PREP !== '1') return 'none';
    return prep.decide(prep.readState(dataDir()), deps.fingerprint());
  }
  ipcMain.handle('first-run:state', () => { try { return { mode: mode(), layout: prep.layout({ isCompany: isCompany() }) }; } catch { return { mode: 'none' }; } });
  ipcMain.handle('first-run:start', (_event, request = {}) => {
    const wanted = request.mode === 'changed' ? 'changed' : 'full';
    if (wanted === 'changed') { try { require('../../core/codeagent-version-probe').forgetCodeAgentVersion(); } catch { /* 下次会重读 */ } }
    void start(wanted).catch(error => console.warn('[first-run] 准备没跑完：' + error.message));
    return { ok: true };
  });

  // 新同事首次引导（core/first-steps.js，2026-11-19 体验 8）：首页「连接你的 AI」的三步。
  // 隔离实例（测试）默认不显示，设 AI_HUB_FIRST_STEPS=1 才显示，免得改变其他界面测试的首页。
  const steps = require('../../core/first-steps');
  ipcMain.handle('first-steps:state', (_event, request = {}) => {
    try {
      const decision = steps.decide({ state: steps.readState(dataDir()), sessionsCount: Math.max(0, Number(request.sessionsCount) || 0),
        prepState: prep.readState(dataDir()), isolated: require('../../core/data-dir').isIsolatedHub(), forced: process.env.AI_HUB_FIRST_STEPS === '1' });
      if (decision.write) steps.writeState(dataDir(), decision.write);
      return { show: decision.show, reason: decision.reason, state: decision.state, firstPrompt: steps.FIRST_PROMPT };
    } catch (error) { return { show: false, reason: 'error', error: error.message }; }
  });
  ipcMain.handle('first-steps:update', (_event, request = {}) => {
    const state = steps.readState(dataDir()) || {};
    const next = { ...state };
    if (request.pick && typeof request.pick.kind === 'string') next.pick = { kind: request.pick.kind, model: String(request.pick.model || '') };
    if (request.dismiss) next.dismissedAt = Date.now();
    if (request.complete) { next.completedAt = Date.now(); next.completedBy = 'user'; }
    return { ok: steps.writeState(dataDir(), next), state: next };
  });
}

module.exports = { registerFirstRunIpc, cliFile };
