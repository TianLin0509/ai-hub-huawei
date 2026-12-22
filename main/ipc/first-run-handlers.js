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
  // 新版（1.2616 起）命令行在 versions\<版本>\bin 下（Issue #850）。
  const main = require('../../core/company-proxy/codeagent-cli-path.cjs').codeagentCliFile(root);
  return fs.existsSync(main) ? main : file;
}

function registerFirstRunIpc(ipcMain, { dataDir, isCompany, send, envCheck, toolDiscovery, proxyService, lanPool, systemProxy, fetchImpl }) {
  const prep = require('../../core/first-run-prep');
  const proxy = () => require('../../core/company-model-proxy');
  const usesOwnProxy = () => { try { return !!proxyService?.isEnabled() && !lanPool?.()?.client()?.enabled; } catch { return false; } };

  const deps = {
    discover: async () => { require('../../core/codeagent-config').clearCommandCache(); if (toolDiscovery?.()) await toolDiscovery().list('codeagent', { force: true }); },
    codeagentFile: () => cliFile(),
    w3Xgate: async () => {
      const center = require('../w3-login-route').getCenter();
      if (!center?.xgatePort) return null;
      return { xgate: center.status().xgate, port: await center.xgatePort() };
    },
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
    if (request.pick && typeof request.pick.kind === 'string') next.pick = { kind: request.pick.kind, model: String(request.pick.model || ''), ...(request.pick.gatewayId ? { gatewayId: String(request.pick.gatewayId) } : {}) };
    if (request.dismiss) next.dismissedAt = Date.now();
    if (request.complete) { next.completedAt = Date.now(); next.completedBy = 'user'; }
    return { ok: steps.writeState(dataDir(), next), state: next };
  });

  // 新人一道题（core/onboarding.js，2026-12-09）：第一次打开先问用途，答案只存一次，按答案定首页样式。
  // 隔离实例（测试）默认不出题、首页保持完整界面，设 AI_HUB_ONBOARDING=1 才出，免得改变其他界面测试。
  const onboarding = require('../../core/onboarding');
  const appVersion = () => { try { return String(require('../../package.json').version || ''); } catch { return ''; } };
  const sessionFiles = () => { try { return fs.readdirSync(path.join(dataDir(), 'sessions')).filter(f => f.endsWith('.json')).length; } catch { return 0; } };
  const installDay = () => {
    const born = p => { try { const st = fs.statSync(p); return Math.min(st.birthtimeMs || Infinity, st.mtimeMs || Infinity); } catch { return 0; } };
    const prepState = prep.readState(dataDir()) || {};
    const stepsState = steps.readState(dataDir()) || {};
    return onboarding.installDayOf([prepState.at, stepsState.startedAt, born(dataDir()), born(path.join(dataDir(), 'sessions'))]);
  };
  const onboardingGate = () => {
    const isolated = require('../../core/data-dir').isIsolatedHub();
    return { isolated, forced: process.env.AI_HUB_ONBOARDING === '1' };
  };
  const saveOnboarding = next => {
    if (!onboarding.writeState(dataDir(), next)) return { ok: false, error: '记录没写进数据目录，请检查数据目录是否可写' };
    const layout = onboarding.layoutOf(next);
    try { send('onboarding:changed', { layout }); } catch { /* 窗口没开 */ }
    return { ok: true, layout, state: next };
  };
  ipcMain.handle('onboarding:state', (_event, request = {}) => {
    try {
      const { isolated, forced } = onboardingGate();
      const state = onboarding.readState(dataDir());
      const decision = onboarding.decide({ state, isCompany: isCompany(), isolated, forced });
      // 会话数：会话文件数与界面报来的（含休眠）取大，用来在「老用户」那张卡上写「本机有 N 个会话」。
      const sessions = Math.max(sessionFiles(), Math.max(0, Number(request.sessionsCount) || 0));
      const prepMode = mode();
      const gated = !isCompany() || (isolated && !forced);
      return { show: decision.show, reason: decision.reason, layout: isolated && !forced ? 'full' : onboarding.layoutOf(state),
        answered: !!(state && state.answered), choice: state?.choice || '', sessions, prepMode, resume: gated ? '' : onboarding.resumeRoute({ state, prepMode }) };
    } catch (error) { return { show: false, reason: 'error', layout: 'full', error: error.message }; }
  });
  // 卡片视图样式默认值的判据（core/card-view-style.js，2026-12-11）：只读本机已有记录，不写。
  ipcMain.handle('card-view-style:facts', () => {
    try {
      const { isolated } = onboardingGate();
      // 本次启动之前就存在的历史文件 / 目录（目录要非空）：任何一个在就算老用户（宁可新用户判成经典，不把老用户判成清爽）。
      const startedAt = Date.now() - process.uptime() * 1000;
      // 另并上启动早期（自愈改写文件之前）拍的快照，两者任一有就算。
      const cvs = require('../../core/card-view-style');
      const historyFiles = [...new Set([...(cvs.snapshottedHistory() || []), ...cvs.listHistory({ fs, path, dir: dataDir(), before: startedAt })])];
      return { ok: true, isolated, forced: String(process.env.AI_HUB_CARD_STYLE || ''),
        onboardingExists: fs.existsSync(path.join(dataDir(), 'onboarding.json')), sessions: sessionFiles(), historyFiles };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('onboarding:answer',(_event, request = {}) => {
    try {
      return saveOnboarding(onboarding.answer(onboarding.readState(dataDir()), { choice: String(request.choice || ''), version: appVersion(), installDay: installDay() }));
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('onboarding:layout', (_event, request = {}) => {
    try {
      return saveOnboarding(onboarding.setLayout(onboarding.readState(dataDir()), String(request.layout || ''), { version: appVersion(), installDay: installDay() }));
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('onboarding:beta', () => {
    const state = onboarding.readState(dataDir());
    const next = onboarding.markBeta(state);
    if (!next || next === state) return { ok: true, changed: false };
    return { ok: onboarding.writeState(dataDir(), next), changed: true };
  });
  // 精简准备跑完（renderer/onboarding.js）：写一份首启准备结果，下次打开不再弹完整准备页。已经有准备结果（老用户）就不覆盖。
  // 这条路线自己的几行另存在 onboarding 里，标准的 rows / problems 留空：精简准备的行号不是首启准备的行，
  // 放进 rows 会被算成「N 项准备未完成」、点「查看准备结果」又一组都对不上（审查 P1-4）。没准备好的项由主页「先连上 AI」接住。
  ipcMain.handle('onboarding:prep-done', (_event, request = {}) => {
    try {
      if (prep.readState(dataDir())?.at) return { ok: true, kept: true };
      const steps = {};
      for (const r of Array.isArray(request.rows) ? request.rows.slice(0, 12) : []) {
        if (!r || typeof r.id !== 'string' || !/^[a-z-]{2,20}$/.test(r.id)) continue;
        steps[r.id] = { status: ['ok', 'warn', 'bad', 'off'].includes(r.status) ? r.status : 'off', detail: String(r.detail || '').slice(0, 300) };
      }
      const route = ['agent', 'office'].includes(request.route) ? request.route : '';
      return { ok: prep.writeState(dataDir(), { schema: prep.SCHEMA, at: Date.now(), fingerprint: deps.fingerprint(), rows: {}, problems: [], route, onboarding: { route, steps } }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  // 新用户三条引导提示（core/newbie-hints.js，2026-12-05）：只读本机已有数据判定新老用户，不新增上报。
  // 隔离实例（测试）默认不显示，设 AI_HUB_NEWBIE_HINTS=1 才显示，免得改变其他界面测试。
  const hints = require('../../core/newbie-hints');
  const hintsState = () => {
    const state = hints.readState(dataDir());
    if (state.veteranAt) return { state, prepState: {}, veteran: true }; // 已判老用户：不再多读别的文件
    const fs1 = steps.readState(dataDir()) || {};
    const prepState = prep.readState(dataDir()) || {};
    // 早于本功能的老用户：首次引导那时就判过「已有会话」，直接记老用户。
    if (!state.veteranAt && fs1.completedBy === 'existing-user') return { state: { ...state, veteranAt: Date.now(), via: 'first-steps' }, prepState, inherited: true };
    // 最早痕迹：首次准备、首次引导、数据目录与会话目录的创建时间。会话数：会话文件数与界面报来的（含休眠）取大。
    const born = p => { try { const st = fs.statSync(p); return Math.min(st.birthtimeMs || Infinity, st.mtimeMs || Infinity); } catch { return 0; } };
    const sessionsDir = path.join(dataDir(), 'sessions');
    let files = 0;
    try { files = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')).length; } catch { files = 0; }
    const firstAt = Math.min(...[prepState.at, fs1.startedAt, state.firstAt, born(dataDir()), born(sessionsDir)].map(Number).filter(n => n > 0 && Number.isFinite(n)), Date.now());
    return { state, prepState, firstAt, files };
  };
  // 缺 welink-cli：首次准备把它当「用到时再装」的可选项，没装时落盘为 off +「没装，用到时再装」（不是 bad），两种都认。
  const welinkMissing = row => !!row && (row.status === 'bad' || (row.status === 'off' && /没装|没找到/.test(String(row.detail || ''))));
  ipcMain.handle('newbie-hints:state', (_event, request = {}) => {
    try {
      if (require('../../core/data-dir').isIsolatedHub() && process.env.AI_HUB_NEWBIE_HINTS !== '1') return { newbie: false, reason: 'isolated' };
      const { state, prepState, firstAt, files, inherited, veteran } = hintsState();
      if (veteran) return { newbie: false, reason: 'veteran' };
      if (inherited) { hints.writeState(dataDir(), state); return { newbie: false, reason: 'veteran' }; }
      // 第一次判定、会话目录又是空的：请界面报一次含休眠会话的总数再判（已判过的人不再要，老用户启动零额外开销）。
      const reported = request && request.sessionsCount != null;
      if (!state.firstAt && !files && !reported) return { newbie: false, reason: 'need-count', needCount: true };
      const historySessions = Math.max(files || 0, Math.max(0, Number(request && request.sessionsCount) || 0));
      const d = hints.decide({ state, rounds: state.rounds, firstAt, historySessions });
      const next = d.write || state;
      if (d.write) hints.writeState(dataDir(), d.write);
      if (!d.newbie) return { newbie: false, reason: d.reason };
      const welink = prepState.rows && prepState.rows.welink;
      return { newbie: true, reason: d.reason, rounds: Number(next.rounds) || 0,
        can: Object.fromEntries(hints.HINT_IDS.map(id => [id, hints.canShow(next, id, true)])),
        left: Object.fromEntries(hints.HINT_IDS.map(id => [id, Math.max(0, hints.MAX_SHOWS - (Number(next.hints && next.hints[id] && next.hints[id].shown) || 0))])),
        missing: welinkMissing(welink) ? [{ id: 'welink', label: 'welink-cli', canInstall: true }] : [] };
    } catch (error) { return { newbie: false, reason: 'error', error: error.message }; }
  });
  ipcMain.handle('newbie-hints:note', (_event, request = {}) => {
    try {
      const state = hints.readState(dataDir());
      const id = String(request.id || '');
      const next = request.act === 'round' ? hints.noteRound(state)
        : request.act === 'shown' && hints.HINT_IDS.includes(id) ? hints.noteShown(state, id)
        : request.act === 'dismissed' && hints.HINT_IDS.includes(id) ? hints.noteDismissed(state, id) : null;
      if (next) hints.writeState(dataDir(), next);
      return { ok: true, state: next || state };
    } catch (error) { return { ok: false, error: error.message }; }
  });
}

module.exports = { registerFirstRunIpc, cliFile };
