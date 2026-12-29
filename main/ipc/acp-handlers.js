'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getConfigPath, getConfig, clearConfigCache } = require('../../core/hub-config');
const { ACP_KINDS, PLAN_BASE_URL } = require('../../core/acp-profiles');
function publicSettings(config) {
  const value = config.acp || {};
  return { nodePath: value.nodePath || '', baseURL: value.baseURL || PLAN_BASE_URL,
    apiKeySet: !!value.apiKey, providers: value.providers || {} };
}
function registerAcpIpc(ipcMain, {sessionManager, companyProxy = () => null, getConfig: readConfig = getConfig} = {}) {
  // 公司版 Hub 线路工具查状态前先拉起本机反代（core/hub-route-proxy.js）；拉不起来时在模型清单里给一条带原因、不可选的项，
  // 那条不可选项（id 为空）给读清单的调用方看；启动中心的下拉按 id 过滤掉它，原因与按钮由 companyRoute 驱动的提示行显示（复审 P2-1）。
  const hubRoute = require('../../core/hub-route-proxy');
  // background：打开启动中心时的顺带预查（renderer loadPrimaryModelCatalogs）；工具没装等情况不为它拉反代。
  const withCompanyRoute = async (kind, compute, { background = false } = {}) => {
    const config = readConfig(), dataDir = require('../../core/data-dir').getHubDataDir();
    const before = background ? compute(config, dataDir) : null;
    const installed = !before || before.diagnosis?.state !== 'none';
    const route = await hubRoute.prepareForStatus(kind, config, companyProxy(), { dataDir, background, installed });
    const status = before && route.ok && hubRoute.skipBackgroundPull(config, { installed }) ? before : compute(config, dataDir);
    if (route.ok) return status;
    // 本机端点先于签名和模型目录可用。不能把内置的临时选项交给建群界面当成用户点名。
    const models = (status.models || []).filter(m => !m.source?.endsWith('-company') && !/^(?:hub-company|company-proxy)\//.test(m.id));
    return { ...status, models: [hubRoute.problemOption(route), ...models], companyRoute: route,
      routes: (status.routes || []).filter(r => r.id !== 'company'),
      defaultModel: models.some(m => m.id === status.defaultModel) ? status.defaultModel : '' };
  };
  ipcMain.handle('acp:queue', (_event, {sessionId,id,action,epoch,withAttachments} = {}) => {
    const session=sessionManager?.getNativeSession(sessionId);
    if(session?.isCliProvider)throw new Error('请在 CLI 中管理待发送消息');
    if(!session?.promptQueue)throw new Error('ACP 会话不可用');
    if(epoch!==session.runtime.epoch)throw new Error('待发送消息来自旧连接');
    if(action==='read') {
      const record=session.promptQueue.records.find(r=>r.id===id);
      if(!record)throw new Error('消息已发送或移除');
      // 只交回用户原话：剥掉 Hub 自己附带的规则 / 记忆索引块（与点停止退回输入框同一口径）。
      let text=record.text;
      try { text=require('../../core/synthetic-user-filter').splitHubEnvelopes(record.text).text; } catch {}
      // 撤回到输入框时才交回附件（看全文不落盘）：本地图片给路径；内嵌图片落成临时文件再给路径，和粘贴图片同一种形式。
      const attachmentPaths=[];
      if(withAttachments) (record.attachments || []).forEach((attachment,index)=>{
        if(attachment?.type==='localImage' && typeof attachment.path==='string')attachmentPaths.push(attachment.path);
        else if(attachment?.type==='image' && /^data:image\/(png|jpeg|webp|gif);base64,./.test(attachment.url || '')) {
          try {
            const [header,data]=attachment.url.split(',');
            const ext=header.slice(11,header.indexOf(';')).replace('jpeg','jpg');
            const dir=path.join(require('node:os').tmpdir(),'hub-queue-restore');fs.mkdirSync(dir,{recursive:true});
            // 文件名取提交编号的摘要：不同消息不会撞名，同一条重复撤回只覆盖自己。
            const name=require('node:crypto').createHash('sha1').update(String(id)).digest('hex').slice(0,16);
            const file=path.join(dir,`${name}-${index}.${ext}`);
            fs.writeFileSync(file,Buffer.from(data,'base64'));attachmentPaths.push(file);
          } catch { /* 落不成文件就只还文字 */ }
        }
      });
      return {ok:true,text,attachmentPaths};
    }
    return session.promptQueue.action(id,action,epoch);
  });
  ipcMain.handle('acp:tool-result', async (_event, reference = {}) => {
    const session = sessionManager?.getNativeSession(reference.hubSessionId);
    if (!session?.readToolResult || session.options?.kind && !require('../../core/acp-profiles').isAcpKind(session.options.kind)) throw new Error('原生工具来源不可用，请重新载入会话');
    await session.start();
    return session.readToolResult(reference);
  });
  ipcMain.handle('acp:settings:get', () => publicSettings(getConfig()));
  // pi（r39）：装没装、能用哪些模型线路。只读文件，不起进程；钥匙不出主进程。
  ipcMain.handle('pi:status', (_event, request = {}) => withCompanyRoute('pi', (config, dataDir) => {
    const pi = require('../../core/pi-cli-profile');
    return { diagnosis: pi.diagnosePi(process.env), models: pi.piModelOptions(config, process.env, { dataDir }),
      defaultModel: pi.defaultPiModel(config, process.env, { dataDir }),
      routes: pi.availableRoutes(config, process.env, { dataDir }).map(route => ({ id: route.id, label: pi.routeLabel(route) })) };
  }, { background: !!request?.background }));
  // opencode（2026-11-26）：装没装、能用哪些模型线路（一键安装走 cli-tools:install，只从内源下载）。钥匙不出主进程。
  // Hermes（2026-11-28）：装没装、能用哪些模型线路（一键安装走 cli-tools:install，只从内源下载）。钥匙不出主进程。
  ipcMain.handle('hermes:status', (_event, request = {}) => withCompanyRoute('hermes', (config, dataDir) => {
    const hm = require('../../core/hermes-cli-profile');
    return { diagnosis: hm.diagnoseHermes(process.env), models: hm.hermesModelOptions(config, process.env, { dataDir }),
      defaultModel: hm.defaultHermesModel(config, process.env, { dataDir }),
      routes: hm.availableRoutes(config, process.env, { dataDir }).map(route => ({ id: route.id, label: hm.routeLabel(route) })) };
  }, { background: !!request?.background }));
  // Kimi Code（2026-12-08）：装没装、Kimi 自己的模型 + Hub 模型线路（公司版公司线路排最前）。钥匙不出主进程。
  ipcMain.handle('kimi:status', (_event, request = {}) => withCompanyRoute('kimi', (config, dataDir) => {
    const km = require('../../core/kimi-acp-profile');
    const native = require('../../core/model-options').MODEL_OPTIONS_BY_KIND?.kimi || [];
    const hub = km.kimiRouteModelOptions(config, process.env, { dataDir });
    return { diagnosis: km.diagnoseKimi(process.env), // 公司版有 Hub 线路时只列 Hub 线路（公司内网用不了 Kimi 自己的登录），默认就是公司线路；个人版 Kimi 自己的模型在前。
    models: config.companyCli ? hub : [...native, ...hub], // 公司版不退回 Kimi 自带模型（内网用不了，选了会静默落到自带登录）
      defaultModel: km.defaultKimiModel(config, process.env, { dataDir }),
      routes: km.availableRoutes(config, process.env, { dataDir }).map(route => ({ id: route.id, label: km.routeLabel(route) })) };
  }, { background: !!request?.background }));
  // Qwen Code（2026-12-08）：装没装、Hub 模型线路（只走 Hub 线路，qwen 自己的登录已被官方移除）。钥匙不出主进程。
  ipcMain.handle('qwen:status', (_event, request = {}) => withCompanyRoute('qwen', (config, dataDir) => {
    const qm = require('../../core/qwen-acp-profile');
    return { diagnosis: qm.diagnoseQwen(process.env), models: qm.qwenModelOptions(config, process.env, { dataDir }),
      defaultModel: qm.defaultQwenModel(config, process.env, { dataDir }),
      routes: qm.availableRoutes(config, process.env, { dataDir }).map(route => ({ id: route.id, label: qm.routeLabel(route) })) };
  }, { background: !!request?.background }));
  // ZCode 公司版（2026-12-12）：装没装、公司线路的模型。enabled=false 时（非公司版或开关关着）界面按原来的 ZCode 处理。钥匙不出主进程。
  // 公司线路同样靠本机反代：和 pi / Kimi / Qwen / opencode / Hermes 一样先拉起反代再算线路（core/hub-route-proxy.js 对公司版 ZCode 的 glm 生效）。
  ipcMain.handle('zcode:status', (_event, request = {}) => {
    const zm = require('../../core/zcode-acp-profile');
    if (!zm.enabled()) return { enabled: false };
    return withCompanyRoute('glm', (config, dataDir) => ({ enabled: true, diagnosis: zm.diagnoseZcode(process.env), models: zm.zcodeModelOptions(config, process.env, { dataDir }),
      defaultModel: zm.defaultZcodeModel(config, process.env, { dataDir }),
      routes: zm.availableRoutes(config, process.env, { dataDir }).map(route => ({ id: route.id, label: zm.routeLabel(route) })) }), { background: !!request?.background });
  });
  ipcMain.handle('opencode:status', (_event, request = {}) => withCompanyRoute('opencode', (config, dataDir) => {
    const oc = require('../../core/opencode-cli-profile');
    return { diagnosis: oc.diagnoseOpencode(process.env), models: oc.opencodeModelOptions(config, process.env, { dataDir }),
      defaultModel: oc.defaultOpencodeModel(config, process.env, { dataDir }),
      routes: oc.availableRoutes(config, process.env, { dataDir }).map(route => ({ id: route.id, label: oc.routeLabel(route) })) };
  }, { background: !!request?.background }));
  // pi 会话存的模型这次能不能用（r39 审查 P1）：缺钥匙时返回线路和要补的 Key，界面就地给输入框。不返回钥匙本身。
  ipcMain.handle('pi:route-check', (_event, { model, profileId } = {}) => {
    const pi = require('../../core/pi-cli-profile');
    const dataDir = require('../../core/data-dir').getHubDataDir();
    const result = pi.piRouteCheck(String(model || ''), getConfig(), process.env, { dataDir, profileId: String(profileId || '') });
    return result.ok ? { ok: true } : { ok: false, route: result.route, label: result.label, keyField: result.keyField, model: result.model, message: result.message };
  });
  ipcMain.handle('acp:settings:save', (_event, request = {}) => {
    try {
      const configPath = getConfigPath();
      let config = {};
      try { config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')); }
      catch (error) { if (error.code !== 'ENOENT') throw new Error('现有配置无法读取，未覆盖'); }
      const previous = config.acp || {};
      const providers = {};
      for (const kind of ACP_KINDS) {
        const value = request.providers?.[kind] || previous.providers?.[kind] || {};
        providers[kind] = {};
        for (const key of ['entryPath','backendPath','bridgePath','cliRoot','model','mcpConfigPath']) {
          if (value[key] != null && typeof value[key] !== 'string') throw new Error('配置字段必须是文字');
          providers[kind][key] = (value[key] || '').trim();
        }
      }
      if (request.apiKey != null && typeof request.apiKey !== 'string') throw new Error('Key 格式无效');
      // 只改这张表单管的字段：DSH 的模型来源（companyApi）等其他字段原样留着，补一次 Key 不能把来源清掉。
      config.acp = { ...previous, nodePath: String(request.nodePath || previous.nodePath || '').trim(),
        baseURL: PLAN_BASE_URL, providers, apiKey: request.apiKey?.trim() || previous.apiKey || '' };
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const temp = configPath + '.' + randomUUID() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temp, configPath);
      clearConfigCache();
      return { ok: true, settings: publicSettings(config) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
}
module.exports = { registerAcpIpc, publicSettings };
