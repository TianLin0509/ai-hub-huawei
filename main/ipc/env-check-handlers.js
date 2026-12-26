'use strict';
// 环境体检的主进程入口（5.5.24）：env-check:run 汇总各项检测（core/env-check.js），env-check:fix 执行修复按钮里要主进程做的那几件事。
// 修复只做用户点了才做的、可撤回的小动作：再找一次 welink-cli、重启公司模型反代、打开下载页/数据目录。
// 打开网址只认上一次体检结果里这一项自己带的地址，页面传不进任意网址。
function registerEnvCheckIpc(ipcMain, deps) {
  const envCheck = require('../../core/env-check');
  let last = null, running = null;
  const doctorInstaller = require('../../core/company-assistant/ppt-doctor-install').createDoctorInstaller({
    dataDir: deps.dataDir(),
    onState: state => deps.send?.('components:doctor-state', state),
    configure: async exe => {
      const assistant = deps.assistant();
      if (!assistant?.ppt?.doctor) throw new Error('这个版本没有 PPT 联动');
      assistant.setSettings({ ppt: { doctorExe: exe } });
      assistant.ppt.doctor.cached = null;
    },
    // R31：本机已装的版本，安装器据此绝不装回更旧的完整基线。
    installedVersion: async () => (await deps.assistant()?.ppt?.doctor?.installedVersion?.()) || '',
  });

  const context = () => ({
    env: process.env,
    platform: process.platform,
    dataDir: deps.dataDir(),
    version: deps.version(),
    isCompany: deps.isCompany(),
    kindAllowed: kind => require('../../core/distribution').kindAllowed(kind),
    assistant: deps.assistant,
    proxy: deps.proxy,
    appUpdate: deps.appUpdate,
    getConfig: deps.getConfig,
    discoverAttendanceDomain: deps.discoverAttendanceDomain,
    probeAttendancePage: deps.probeAttendancePage,
    codeagentCommand: () => require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).command,
    // 定位中心（2026-11-20）：各 CLI 那一行用它的结论。主进程没建好时（老测试夹具）不传，回到原来的检测。
    ...(deps.locator ? { locator: deps.locator() } : {}),
    // 组件目录里的最新版本（只看内存和随包快照，不联网）：能用但不是最新的，条目上带 updateAvailable。
    ...(deps.cliLatest ? { cliLatest: deps.cliLatest } : {}),
  });

  // 体检结果合并写回首启准备结果（core/first-run-prep.js mergeEnvCheck）：写失败不影响体检本身。
  function mergeIntoFirstRunPrep(items) {
    try {
      const prep = require('../../core/first-run-prep');
      const next = prep.mergeEnvCheck(prep.readState(deps.dataDir()), items);
      if (next) prep.writeState(deps.dataDir(), next);
    } catch (error) { console.warn('[env-check] 准备结果没写回：' + error.message); }
  }

  // fresh：「重新体检」为 true（定位中心真重测），打开体检为 false（复用 2 分钟内的结论）；不传按 true。
  async function run({ fresh = true } = {}) {
    fresh = fresh !== false;
    // 连点「重新体检」时共用进行中的那一次；进行中的是复用缓存的那种、这次要真重测时，等它结束再重测一轮。
    if (running && (!fresh || running.fresh)) return running;
    if (running) await running.catch(() => {});
    if (running && running.fresh) return running;
    const job = envCheck.runEnvCheck({ ...context(), locateFresh: fresh }).then(result => {
      last = result;
      mergeIntoFirstRunPrep(result.items);
      return { ok: true, ...result, features: require('../../core/feature-readiness').featureReadiness(result.items), report: [envCheck.formatReport(result), deps.portDiagnosis?.()].filter(Boolean).join('\n') };
    }).catch(error => ({ ok: false, error: error.message })).finally(() => { if (running === job) running = null; });
    job.fresh = fresh;
    running = job;
    return job;
  }

  ipcMain.handle('env-check:run', (_event, request = {}) => run({ fresh: !request || request.fresh !== false }));
  ipcMain.handle('components:state', () => ({ doctor: doctorInstaller.snapshot() }));
  ipcMain.handle('components:doctor-install', async () => {
    if (!deps.assistant()?.ppt?.doctor) return { ok: false, error: '这个版本没有 PPT 联动' };
    const state = await doctorInstaller.install();
    return { ok: state.phase === 'done', state, error: state.error };
  });
  ipcMain.handle('components:doctor-cancel', () => doctorInstaller.cancel());

  ipcMain.handle('env-check:fix', async (_event, request = {}) => {
    const id = String(request.id || ''), act = String(request.act || '');
    const item = last?.items?.find(x => x.id === id) || null;
    try {
      // 定位中心的修复动作（合同 v1：harness-pick / harness-clear-manual / harness-borrow-node / harness-repair）。返回最新的定位结论。
      if (act.startsWith('harness-') && deps.locator) {
        const locator = deps.locator();
        const handlers = require('./harness-locator-handlers');
        const target = String(request.target || request.harnessId || id);
        const result = await handlers.applyFix(locator, { ...request, id: target, act }, { pick: handlers.makePick(locator), installTool: require('../../core/harness-locator').installTool });
        if (!result) return { ok: true, canceled: true };
        const ok = result.verdict === 'ok' && !result.repairError;
        return { ok: result.reasonCode !== 'manual-path-failed' && !result.repairError, locate: result,
          message: ok ? `${result.label} 能用了` : result.repairError ? `没补齐：${result.repairError}` : result.reason, ...(result.reasonCode === 'manual-path-failed' ? { error: result.reason } : {}) };
      }
      if (act === 'welink-install') {
        const assistant = deps.assistant();
        if (!assistant) throw new Error('这个版本没有助理');
        const r = await assistant.installCli();
        return r.ok ? { ok: true, message: r.already ? '这台电脑已经装了 welink-cli' : 'welink-cli 装好了，到助理页扫码登录即可' } : { ok: false, error: r.error || '安装未完成' };
      }
      if (act === 'doctor-install') {
        if (!deps.assistant()?.ppt?.doctor) throw new Error('这个版本没有 PPT 联动');
        const state = await doctorInstaller.install();
        return state.phase === 'done' ? { ok: true, message: state.message } : { ok: false, error: state.error || state.message || '安装未完成' };
      }
      if (act === 'ocr-install') {
        // 识别组件一键更新（r54）：和 PPT 页的【一键更新】共用同一个安装器，同时点只装一次。
        const ppt = deps.assistant()?.ppt;
        if (!ppt?.ocr) throw new Error('这个版本没有 PPT 联动');
        // r59：安装过程推给组件中心画统一进度条。
        const off = ppt.ocr.onState?.(s => deps.send?.('components:ocr-state', s));
        let state;
        try { state = await ppt.ocr.install(); } finally { off?.(); }
        if (ppt.doctor) ppt.doctor.cached = null;
        return state.phase === 'done' ? { ok: true, message: state.message } : { ok: false, error: state.error || state.message || '更新未完成' };
      }
      if (act === 'welink-find') {
        const assistant = deps.assistant();
        if (!assistant) throw new Error('这个版本没有助理');
        const search = await assistant.findCli({ force: true });
        return { ok: true, message: search?.state === 'found' ? '找到了 welink-cli' : '还是没找到，可以到助理页手动选择程序位置', search };
      }
      if (act === 'proxy-restart') {
        const restart = deps.proxyRestart;
        if (!restart) throw new Error('这个版本没有公司模型反代');
        await restart();
        return { ok: true, message: '已重新启动模型通道' };
      }
      if (act === 'open-url') {
        const fix = item?.fixes?.find(f => f.act === 'open-url' && f.url === request.url) || item?.fixes?.find(f => f.act === 'open-url');
        if (!fix || !/^https:\/\//.test(String(fix.url || ''))) throw new Error('这一项没有可打开的网址');
        await deps.openExternal(fix.url);
        return { ok: true };
      }
      if (act === 'open-data-dir') {
        const error = await deps.openPath(deps.dataDir());
        if (error) throw new Error(error);
        return { ok: true };
      }
      throw new Error('不认识的操作');
    } catch (error) { return { ok: false, error: error.message }; }
  });

  return { run };
}

module.exports = { registerEnvCheckIpc };
