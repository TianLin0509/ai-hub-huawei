'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ACP_KINDS = ['qwen', 'deepseek-acp', 'glm'];
const HUB_TEAM_ENV_KEYS = Object.freeze(['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_TEAM_TOKEN', 'CLAUDE_HUB_DATA_DIR', 'CLAUDE_HUB_CLI']);
// DSH 给命令工具起子进程时，会去掉名字像凭据的变量（@deepseek-ai/dsh-subprocess：/KEY|PASSWORD|SECRET|TOKEN/i），
// 两个令牌到了成员的终端里就没了。另用这两个别名再给一份，scripts/hub-team.js 缺原名时读它们。
// 只给本会话自己的身份；R58b 真机实测（DSH 0.2.2-rc.5）原名确实被清掉。
const HUB_TEAM_ENV_ALIASES = Object.freeze({ CLAUDE_HUB_TOKEN: 'CLAUDE_HUB_HOOK_AUTH', CLAUDE_HUB_TEAM_TOKEN: 'CLAUDE_HUB_TEAM_AUTH' });
const PLAN_BASE_URL = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
const { HARNESS_LABELS: LABELS } = require('./ai-kinds');
// 终端里跑、由 Hub 观察扩展报状态的 provider CLI（不走 ACP 协议，但会话记录、恢复、卡片走同一套 acpSid / cliRuntime 管道）。
// pi（r39）：core/pi-cli-session.js。ACP_KINDS 仍只列有 ACP 设置页的三家。
// opencode（2026-11-26）：core/opencode-cli-session.js，经它自带的本机服务收发。
const PROVIDER_CLI_KINDS = ['pi', 'opencode'];
// Hermes（2026-11-28）：官方 ACP 服务，由卡片会话（core/acp-session.js）直接驱动，启动参数见 core/hermes-cli-profile.js。
const NATIVE_ACP_KINDS = ['hermes'];
function isAcpKind(kind) { const base = String(kind).replace(/-resume$/, ''); return ACP_KINDS.includes(base) || PROVIDER_CLI_KINDS.includes(base) || NATIVE_ACP_KINDS.includes(base); }
function isPiKind(kind) { return String(kind || '').replace(/-resume$/, '') === 'pi'; }
// Windows 上新建目录链接偶尔遇到 EBUSY/EPERM（杀毒或索引正占着刚建的目录）；短暂等一下重试，最多 5 次。
// DSH 模型名校验：relaxed（公司模型 / 自有接口 / API 网关）允许 / : ( ) + @；套餐线路只允许字母数字和 . _ -。
// 放宽口径也不收 ..（纵深防御：模型名现在只进 JSON，不拼路径，但别让以后的用法踩到）。
function dshModelNameOk(model, relaxed) {
  const value = String(model || '');
  if (relaxed && value.includes('..')) return false;
  return (relaxed ? /^[A-Za-z0-9][A-Za-z0-9._:/()+@-]{0,127}$/ : /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).test(value);
}
function linkWithRetry(target, link) {
  for (let attempt = 1; ; attempt++) {
    try { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); return; }
    catch (error) {
      if (fs.existsSync(link)) return;
      if (attempt >= 5 || !['EBUSY', 'EPERM'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
}
// 会话 profile 的 node_modules 链接指向当前运行环境：恢复旧会话时运行环境可能已换（升级、换装法），
// 就把链接原子换成当前目录，不报错（r26a3 复审）。用 lstat 认出失效链接；只摘链接本身，不进入它指向的目录。
function pointLinkAt(target, link) {
  const real = p => { try { return fs.realpathSync(p); } catch (_) { return null; } };
  let st = null;
  try { st = fs.lstatSync(link); } catch (_) {}
  if (!st) { linkWithRetry(target, link); }
  else if (real(link) !== real(target)) {
    if (!st.isSymbolicLink()) throw new Error(`DSH CLI 运行环境位置被普通目录占用（${link}）`);
    const suffix = `${process.pid}-${Date.now().toString(36)}`;
    const tmp = `${link}.tmp-${suffix}`, old = `${link}.old-${suffix}`;
    const unlinkOnly = p => { try { fs.unlinkSync(p); } catch (_) { try { fs.rmdirSync(p); } catch (_) {} } };
    try {
      linkWithRetry(target, tmp);
      fs.renameSync(link, old);
      try { fs.renameSync(tmp, link); } catch (error) { try { fs.renameSync(old, link); } catch (_) {} throw error; }
      unlinkOnly(old);
    } finally { try { fs.lstatSync(tmp); unlinkOnly(tmp); } catch (_) {} }
  }
  if (real(link) !== real(target)) throw new Error('DSH CLI 运行环境链接不一致');
}
// 同一 DSH 家目录可能有几个宿主同时冷启动（群聊卡片成员每人一个宿主）：内容没变就不重写；要写时先写临时文件再改名替换，
// 别的进程不会读到被截断的半截文件。改名被占用（Windows 上对方正打开着）按退避重试约 1 秒，每次先看对方是否已写成同样内容；
// 仍不行就保留旧文件、不截断，抛出人话原因，由建会话一方按启动失败提示（不带着写坏的配置启动）。
const WRITE_RETRY_DELAYS_MS = [20, 40, 80, 160, 300, 400];
function writeJson(file, object, { sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), rename = fs.renameSync } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(object, null, 2);
  const same = () => { try { return fs.readFileSync(file, 'utf8') === text; } catch (_) { return false; } };
  if (same()) return;
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try { rename(tmp, file); return; }
      catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        if (same()) return;
        if (attempt >= WRITE_RETRY_DELAYS_MS.length) {
          throw Object.assign(new Error(`DSH 配置文件 ${path.basename(file)} 正被别的程序占用，约 1 秒内没能更新，这次没有启动；请稍后重试（原文件未改动）`),
            { code: 'PROFILE_WRITE_BUSY', cause: error });
        }
        sleep(WRITE_RETRY_DELAYS_MS[attempt]);
      }
    }
  } finally { try { fs.unlinkSync(tmp); } catch (_) { /* 已改名或没建成 */ } }
}
// DSH 由系统上单独的 Node 运行，读不了 app.asar 里面的文件；这些文件打包时解压到 app.asar.unpacked（package.json 的 asarUnpack）。
function dshRuntimeFile(name, baseDir = __dirname) {
  return path.join(baseDir, name).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}
// DSH 自有接口同一地址下的其他模型（设置里测试连接拿到的列表），会话里可切换。
function dshOwnModelList(config) {
  const list = Array.isArray(config.dshApiModels) ? config.dshApiModels : config.acp?.companyApi?.modelList;
  return Array.isArray(list) ? list.filter(id => typeof id === 'string' && id.trim()) : [];
}
// DSH 自有接口（2026-12-07；12-09 P24 改）：内网 / 私网接口加进 NO_PROXY 直连；公网接口照用会话代理（只能经代理上外网的机器上直连会被拒）。
function clearOwnRouteProxy(env, baseURL) {
  let origin = '';
  try { origin = new URL(baseURL).origin; } catch { origin = ''; }
  require('./company-model-proxy').applyOwnEndpointNoProxy(env, { origin });
}

// 旧版千问会话的 approval-mode：完全放开 yolo、自动改文件 auto-edit、每步确认 default、只讨论不改 plan。
function legacyQwenApproval(opts = {}) {
  if (opts.autonomous === true) return 'yolo';
  return { bypassPermissions: 'yolo', acceptEdits: 'auto-edit', default: 'default', plan: 'plan' }[opts.permissionMode] || 'yolo';
}
function buildAcpOptions(kind, opts, config, dataDir, baseEnv = process.env) {
  kind = kind.replace(/-resume$/, '');
  // 点名了某个 API 源的 DSH 会话（R2，core/api-source-route.js）：只对这一个会话改成「经本机反代 → 该源」。
  const apiSource = kind === 'deepseek-acp' ? require('./api-source-route').sessionSource(kind, opts, !!config.companyCli) : null;
  if (apiSource) config = require('./api-source-route').dshConfig(config);
  // 建会话时是公司模型线路的 DSH 会话：恢复、重启仍走公司模型，不随全局接入方式切到网关（core/api-source-route.js companyPinned）。
  else if (kind === 'deepseek-acp' && require('./api-source-route').companyPinned(kind, opts, !!config.companyCli)) config = require('./api-source-route').companyDshConfig(config);
  if (!isAcpKind(kind)) throw new Error('未知 ACP Harness');
  const profile = config.acp || {};
  const entry = profile.providers?.[kind];
  // 公司版 DSH 选了「公司模型」：经本机反代用 CodeAgent 账号（core/company-model-proxy.js），不走套餐和 DeepSeek 备用线路。
  // 选了「自有接口」：用户自己的 OpenAI 兼容地址直连（2026-11-20），其余启动步骤与公司模型相同。
  const contextWindowOverride = require('./agent-context-windows').forLaunch(kind, opts, config);
  const companyRoute = kind === 'deepseek-acp' && config.companyCli && config.dshBackend === 'proxy'
    ? require('./company-model-proxy').dshRoute({ dataDir, sessionId: opts.dshCardKeyTag || opts.id, model: opts.model || config.dshApiModel, account: opts.companyProxyAccount,
      gateway: config.dshUpstream === 'gateway', gatewayId: apiSource ? apiSource.gatewayId : '', midStreamRetry: !!(opts.dshCliRuntime && !opts.dshCardAcp), contextWindowOverride })
    : kind === 'deepseek-acp' && config.companyCli && config.dshBackend === 'api'
      ? require('./company-model-proxy').dshOwnRoute({ dataDir, baseURL: config.dshApiBaseUrl, apiKey: config.dshApiKey, model: opts.model || config.dshApiModel, modelList: dshOwnModelList(config), contextWindowOverride,
        interactiveCard: !!(opts.dshCardAcp && (opts.dshCardScope || opts.dshStreamTap)) }) : null;
  // 套餐额度用完且配了 DeepSeek Key 时，DeepSeek 旧 Harness 整条会话改走 DeepSeek 官方 API；千问 / GLM 等重置（core/token-plan-fallback.js）。
  const fallback = require('./token-plan-fallback');
  const requestedRoute = kind === 'deepseek-acp' ? opts.deepseekRoute : undefined;
  if (requestedRoute != null && !['tokenplan', 'api'].includes(requestedRoute)) throw new Error('DeepSeek 消费通道无效');
  const route = companyRoute ? { route: 'company' } : requestedRoute === 'api'
    ? { route: 'deepseek', apiKey: String(config.deepseekApiKey || '').trim() }
    : fallback.resolveRoute({ config, dataDir, kind });
  if (requestedRoute === 'api' && !route.apiKey) throw new Error('请先配置 DeepSeek API Key');
  const deepseekRoute = route.route === 'deepseek';
  const key = companyRoute ? companyRoute.key : deepseekRoute ? route.apiKey : profile.apiKey || baseEnv.AI_HUB_TOKEN_PLAN_KEY;
  if (!key) throw new Error('请先配置套餐专属 Key');
  // Hub 只在本机没有可用的 Node 22+ 时才装自己的 node（core/cli-tools/installer.js），装了就给 DSH 用它。
  let hubNode = null;
  if (companyRoute && !profile.nodePath) { try { hubNode = require('./cli-tools/registry').managedBin('node', baseEnv); } catch (_) {} }
  // 本机 Node 不只看 PATH：常见安装目录、nvm、CodeAgent 自带的 Node 也认（core/local-node.js，2026-11-12）。
  const localNode = require('./local-node');
  // 定位中心给 DSH 选中的那份 Node 优先（2026-11-21 审查返工）：体检试跑用哪份 Node，建会话就用哪份，
  // 否则本机 Node 22 + 借用 CodeAgent 的 Node 24 时，体检绿灯、建会话却用 22 起不来。
  let locatorNode = null;
  if (companyRoute && !profile.nodePath) { try { const l = require('./harness-locator').launchSpec('dsh', { env: baseEnv }); locatorNode = l && !l.pending && l.node ? l.node.path : null; } catch (_) {} }
  // 用户自己装的内源 DSH（core/harness-locator/inner-dsh.js）：客户端用它自己的程序当 Node，压缩包 / 源码版用试跑时选中的那份 Node。
  const inner = kind === 'deepseek-acp' ? opts.dshCliRuntime?.inner : null;
  let dshSkillRoots;
  const nodePath = inner?.command || profile.nodePath || (companyRoute ? locatorNode || hubNode || localNode.findNode({ env: baseEnv }) : '');
  if (companyRoute && !nodePath) throw new Error(`DSH 需要本机的 Node.js 22 或更新版本，在${localNode.SEARCHED_HINT}里都没找到：请安装 Node.js 22+（装好后不用重启 Hub）再新建会话`);
  if (!entry?.entryPath || !nodePath || (!entry.model && !companyRoute)) throw new Error('请配置原生 Harness 路径、Node 路径和套餐模型');
  // 客户端的入口在 app.asar 里：不去读它（Electron 会一直占着文件，用户升级不了），只核对程序在不在。
  for (const file of inner?.desktop ? [nodePath] : [entry.entryPath, nodePath]) {
    if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) throw new Error('Harness 可执行文件不存在或不是绝对路径');
  }
  const catalog = require('./acp-model-catalog');
  let model = companyRoute ? companyRoute.model : opts.model || entry.model;
  // 千问老路收到的是新 Qwen Code 的 Hub 线路模型名（hub-xxx/模型）：老路认不了，用套餐配置的模型（审查 P1-4）。
  if (kind === 'qwen' && /^hub-[a-z]+\//.test(String(model || ''))) model = entry.model;
  // 备用期间按原档位换成 DeepSeek（flash 对 flash，其余对 pro）；回到套餐时按原档位换回
  // （Flash 回到套餐上的 V4.1 Flash），该外壳的套餐目录里没有对应模型时才用配置模型。
  if (deepseekRoute) model = fallback.fallbackModel(model);
  else if (!companyRoute && fallback.isApiModel(model) && !catalog.acpModelOptions(kind).some(m => m.id === model)) {
    const back = fallback.tokenPlanModel(model);
    model = catalog.acpModelOptions(kind).some(m => m.id === back) ? back : entry.model;
  }
  const models = companyRoute ? (companyRoute.own ? companyRoute.providerConfig.models.map(m => ({ id: m.id, label: m.id, source: 'own-api' })) : config.dshUpstream === 'gateway'
      ? require('./company-model-proxy').gatewayModelIds(dataDir).map(id => ({ id, label: id, source: 'company-proxy' }))
      : require('./company-model-proxy').MODELS.map(m => ({ ...m, source: 'company-proxy' })))
    : deepseekRoute ? fallback.FALLBACK_MODELS.map(id => ({ id, label: id, source: 'deepseek-api' }))
    : catalog.acpModelOptions(kind, model);
  // 公司模型 / 网关 / 自有接口的模型名按自有接口同口径放宽（部门平台的模型名常带 / : 或括号，R45-3 审查 P1-2）；只有套餐线路用严格口径。
  // 网关路线的模型名另由 launchModel 限定在网关模型表内；放宽口径仍拒收 ..（dshModelNameOk）。
  if(!dshModelNameOk(model, !!companyRoute))throw new Error(companyRoute ? `DSH 的模型名「${model}」格式不对：只能含字母、数字和 . _ : / - ( ) + @，请在设置里点「测试连接」从列表里选` : '请填写套餐模型 ID，不可切到其他供应商命名空间');
  let mcpServers=[];
  if(opts.assistantMcpServers) {
    if(opts.purpose!=='hub-assistant'||!Array.isArray(opts.assistantMcpServers)
      ||opts.assistantMcpServers.length!==1||opts.assistantMcpServers[0]?.name!=='hub_assistant'
      ||!opts.assistantMcpServers[0].env?.some(e=>e.name==='HUB_ASSISTANT_SESSION_ID'&&e.value===opts.id))
      throw new Error('助理 MCP 配置身份不一致');
    mcpServers=opts.assistantMcpServers;
  }
  if(entry.mcpConfigPath && !opts.assistantMcpServers) {
    if(!path.isAbsolute(entry.mcpConfigPath))throw new Error('MCP 配置文件必须使用绝对路径');
    mcpServers=JSON.parse(fs.readFileSync(entry.mcpConfigPath,'utf8').replace(/^\uFEFF/,''));
    if(!Array.isArray(mcpServers))throw new Error('MCP 配置应为 ACP server 数组');
    const names=new Set();
    for(const s of mcpServers) {
      if(!s || typeof s.name!=='string' || !s.name || names.has(s.name))throw new Error('MCP 名称为空或重复');names.add(s.name);
      const pairs=items=>Array.isArray(items) && items.every(i=>i && typeof i.name==='string' && typeof i.value==='string');
      if(!s.type || s.type==='stdio') {
        if(typeof s.command!=='string' || !s.command || !Array.isArray(s.args) || !s.args.every(a=>typeof a==='string') || !pairs(s.env || []))throw new Error('MCP stdio 配置无效：'+s.name);
      } else if(['http','sse'].includes(s.type)) {
        if(!/^https?:\/\//.test(s.url || '') || !pairs(s.headers || []))throw new Error('MCP 网络配置无效：'+s.name);
      } else throw new Error('MCP 传输类型无效：'+s.name);
    }
  }
  // Hub 内置的额外 MCP（session-manager 按提供者标 acp 的条目注入，如 w3 只读取数）：助理会话不加，同名不覆盖已有配置，只收 stdio。
  // 标记记在名单里而不写进条目：mcpServers 会原样发给 ACP 的 session/new，多出的字段可能被严格的外壳拒收。
  const optionalMcp=new Set();
  if(Array.isArray(opts.extraAcpMcpServers) && !opts.assistantMcpServers) {
    const have=new Set(mcpServers.map(s=>s.name));
    for(const s of opts.extraAcpMcpServers) {
      if(!s || typeof s.name!=='string' || !s.name || have.has(s.name) || typeof s.command!=='string' || !s.command
        || !Array.isArray(s.args) || !s.args.every(a=>typeof a==='string') || !Array.isArray(s.env) || !s.env.every(i=>i && typeof i.name==='string' && typeof i.value==='string')) continue;
      have.add(s.name); optionalMcp.add(s.name); mcpServers=[...mcpServers,{ name:s.name, command:s.command, args:s.args, env:s.env }];
    }
  }
  const baseURL = companyRoute ? companyRoute.baseURL : deepseekRoute ? fallback.DEEPSEEK_API_BASE : profile.baseURL || PLAN_BASE_URL;
  // A shared subscription credential must never be routed to an unrelated host.
  if (!companyRoute && !deepseekRoute && baseURL.replace(/\/$/, '') !== PLAN_BASE_URL) throw new Error('套餐 profile 只允许已核对的阿里云 Token Plan 端点');
  const profileId = companyRoute ? (companyRoute.own ? 'own-api:' : 'company-proxy:') + kind : (deepseekRoute ? fallback.DEEPSEEK_ROUTE_PREFIX : fallback.TOKEN_PLAN_ROUTE_PREFIX) + kind;
  // DSH 卡片试点：共享 ACP 进程和接力的真实终端必须读同一份原生会话，所以按线路范围共用目录。
  const sessionRoot = path.join(dataDir, 'acp', opts.dshCardScope ? 'card-' + opts.dshCardScope : createHash('sha256').update(opts.id).digest('hex'));
  const home = path.join(sessionRoot, 'home');
  if (opts.acpFork?.dshNative) {
    // The child already lives in this scoped journal. Copying the entire
    // profile would also copy unrelated conversations and credentials.
    if (kind!=='deepseek-acp' || !opts.dshCardAcp || !opts.dshCardScope || !fs.existsSync(home) ||
        fs.realpathSync(opts.acpFork.home)!==fs.realpathSync(home))
      throw new Error('分支与原会话的配置不一致，请重新打开原会话。');
  } else if (opts.acpFork) {
    const source = fs.realpathSync(opts.acpFork.home);
    const allowed = fs.realpathSync(path.join(dataDir,'acp')) + path.sep;
    if (!source.startsWith(allowed) || source === home || fs.existsSync(home)) throw new Error('ACP 分叉目录身份无效');
    fs.cpSync(source,home,{recursive:true,dereference:false,errorOnExist:true,force:false,
      filter: file => !path.relative(source,file).split(path.sep).includes('node_modules')});
  }
  fs.mkdirSync(home, { recursive: true });
  const env = { ...baseEnv, HOME: home, USERPROFILE: home };
  for (const name of Object.keys(env)) {
    if (/API_KEY|AUTH_TOKEN|CODEX_THREAD|CODEX_SESSION|CLAUDE_HUB_(TEAM_TOKEN|TOKEN|PORT|SESSION|HOOK_AUTH|TEAM_AUTH)|HUB_(?:W3_READER|ONEBOX_MCP|LOCAL_DOCS)_|AI_TEAM_HUB_CALLBACK/.test(name)
        || /^(ZCODE_|DSH_|QWEN_|CODEX_)/.test(name)
        || ['AI_HUB_TOKEN_PLAN_KEY','ELECTRON_RUN_AS_NODE','NODE_OPTIONS','CLAUDECODE','CLAUDE_CONFIG_DIR'].includes(name)) delete env[name];
  }
  // Hub 招来的 DSH 组队成员（R58b）：补回本会话自己的组队身份，成员才能跑 hub-team send 交回执。只认这几项，别的照样清掉。
  if (kind === 'deepseek-acp' && opts.hubTeamEnv && typeof opts.hubTeamEnv === 'object') {
    for (const name of HUB_TEAM_ENV_KEYS) if (typeof opts.hubTeamEnv[name] === 'string' && opts.hubTeamEnv[name]) env[name] = opts.hubTeamEnv[name];
    for (const [name, alias] of Object.entries(HUB_TEAM_ENV_ALIASES)) if (env[name]) env[alias] = env[name];
    // _hubTeamEnv 只携带身份，不带 PATH。在宿主环境重组完成后，把本实例的命令目录放在同名外部程序之前。
    const cli = opts.hubTeamEnv.CLAUDE_HUB_CLI;
    const bin = typeof cli === 'string' && path.isAbsolute(cli) && path.join(path.dirname(cli), 'bin');
    if (bin && fs.existsSync(path.join(bin, 'hub'))) {
      for (const key of Object.keys(env).filter(k => k.toUpperCase() === 'PATH')) {
        const parts = String(env[key] || '').split(path.delimiter).filter(Boolean);
        env[key] = [bin, ...parts.filter(p => path.resolve(p).toLowerCase() !== bin.toLowerCase())].join(path.delimiter);
      }
    }
  }
  let args = [entry.entryPath];
  let authMethod;
  let authMeta;
  if (kind === 'qwen') {
    // 旧版千问老路（审查 P1-4）：权限档按启动中心选的给（没选的后台会话仍完全放开），不再一律 yolo。
    args.push('--acp', '--model', model, '--approval-mode', legacyQwenApproval(opts));
    Object.assign(env, { OPENAI_API_KEY: key, OPENAI_BASE_URL: baseURL, OPENAI_MODEL: model,
      QWEN_CODE_DISABLE_AUTO_UPDATE: '1', NO_COLOR: '1' });
    authMethod = 'openai';
    writeJson(path.join(home, '.qwen/settings.json'), {
      general: { enableAutoUpdate: false },
      modelProviders: { openai: models.map(({id}) => ({ id, name: id, baseUrl: baseURL, envKey: 'OPENAI_API_KEY' })) },
    });
  } else if (kind === 'deepseek-acp') {
    if (process.platform === 'win32') args.unshift('--require', dshRuntimeFile('dsh-windows-link-retry.cjs'));
    if (inner) { args.unshift(...inner.nodeArgs); Object.assign(env, inner.env); }
    if(!opts.dshCliRuntime && !entry.bridgePath)throw new Error('DeepSeek 完整交互需要配置 ACP 扩展包目录');
    env.DSH_HOME = path.join(home, '.dsh');
    const providerId = companyRoute ? companyRoute.providerId : 'bailian-tpp';
    if (companyRoute) {
      env[companyRoute.keyEnv] = key;
      // 本机反代必须绕开代理；自有接口直连也清掉外网代理（2026-12-07，和 Claude Code / Codex 的自有接口直连一致）。
      if (!companyRoute.own) require('./company-model-proxy').applyEndpointNoProxy(env, { origin: companyRoute.baseURL });
      else clearOwnRouteProxy(env, companyRoute.baseURL);
    } else env.BAILIAN_API_KEY = key;
    // authenticate persists the native provider credential in this isolated
    // profile. DSH rejects that write if the same key is injected read-only
    // through BAILIAN_TPP_API_KEY. The model adapter uses BAILIAN_API_KEY.
    const settings = companyRoute ? {
      'agent-default-model': { provider: providerId, model },
      'llm-pi-ai': { providers: { [providerId]: companyRoute.providerConfig } },
    } : {
      'agent-default-model': { provider: 'bailian-tpp', model },
      'llm-pi-ai': { providers: { 'bailian-tpp': { api: 'openai-completions', baseURL,
        apiKeyEnv: 'BAILIAN_API_KEY', models: models.map(({id}) => ({ id,
          reasoningEfforts: deepseekRoute ? { high: 'high', max: 'max' } : catalog.deepseekReasoningEfforts(id),
          compat: { thinkingFormat: 'deepseek', supportsDeveloperRole: false } })) } } },
    };
    writeJson(path.join(env.DSH_HOME, 'settings.yaml'), settings);
    const patchName = (opts.dshCliRuntime && !opts.dshCardAcp ? 'cli-route' : 'acp-route') + (opts.dshCardScope ? '-' + createHash('sha256').update(opts.id).digest('hex').slice(0, 16) : '') + '.yaml';
    const patch = path.join(sessionRoot, patchName);
    const routePatches = [{ id: 'llm-pi-ai', config: settings['llm-pi-ai'] },
      { id: 'agent-default-model', config: settings['agent-default-model'] },
      { id: 'acp', config: { provider: providerId, model } }];
    // 内源 DSH 的工具插件已不收 mode 字段（写了会起不来），也不去读它的包。
    if (companyRoute) routePatches.unshift(...companyRoute.disabledPatches,
      ...inner ? [] : require('./dsh-tools-compat').companyToolsPatch({ modules: opts.dshCliRuntime?.modules, entryPath: entry.entryPath }));
    // 启动中心选的权限模式（core/permission-modes.js dshPermission）：没选（组队、群聊、助理等后台会话）仍是完全放开。
    const dshPerm = kind === 'deepseek-acp' ? require('./permission-modes').dshPermission(opts.autonomous === true ? null : opts.permissionMode) : null;
    if (opts.dshCliRuntime && !opts.dshCardAcp) {
      args[args.indexOf(entry.entryPath)] = dshRuntimeFile('dsh-cli-launch.mjs');
      env.AI_HUB_DSH_CLI_ENTRY = entry.entryPath;
      const profileHome = path.join(env.DSH_HOME, 'profiles/hub-cli');
      fs.mkdirSync(profileHome, { recursive: true });
      const link = path.join(profileHome, 'node_modules');
      pointLinkAt(opts.dshCliRuntime.modules, link);
      writeJson(path.join(profileHome, 'package.json'), { name: 'hub-dsh-cli-profile', private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', opts.dshCliRuntime.tuiPackage || '@deepseek-harness-tui/dsh-tui'], patchReload: 'startup' } } });
      Object.assign(env, { DSH_PERMISSION_MODE: dshPerm.sandbox, DSH_TUI_BACKEND: 'dsh',
        DSH_TUI_WORKSPACE_TARGET: opts.cwd, DSH_TUI_NO_LAUNCHPAD: '1' });
      if (opts.acpSid || opts.acpFork?.sessionId) env.DSH_TUI_RESUME_SESSION = opts.acpFork?.sessionId || opts.acpSid;
      // Hub already owns credential, model and workspace onboarding.
      writeJson(path.join(home, '.dsh-tui/onboarding.json'), { completed: true, version: 1 });
      writeJson(path.join(home, '.dsh-tui/model.json'), { provider: providerId, model });
      routePatches.pop();
      routePatches.push({ insert: [{ id: 'hub-cli-observer', name: dshRuntimeFile('dsh-cli-observer.mjs') }] });
      routePatches.push({ id: 'dsh-tui', inject: ['hubCliObserver', 'agents', 'workspaceRegistry',
        'tuiWorkspaces', 'tuiScenes', 'tuiPanels', 'tuiDialogs', 'tuiStatus', 'tuiShortcuts', 'tuiRenderers', 'tuiThemes'],
        config: { provider: providerId, model, backend: 'dsh', fullscreen: true, launchpad: false,
          workspace: opts.cwd, sessionId: env.DSH_TUI_RESUME_SESSION,
          effort: deepseekRoute && !['high', 'max'].includes(opts.effort) ? undefined : opts.effort,
          modes: dshPerm.modes } });
      // dsh-tui 的配置层在 Windows 上把沙箱钉死为完全放开、审批钉死为 never（它认为 Windows 没有沙箱后端），
      // DSH_PERMISSION_MODE 因此不生效。选了保守档时由 Hub 的补丁（排在 dsh-tui 之后）改回所选沙箱 + 越界要问；
      // 完全放开不加这两行，老用户的启动配置与升级前一致。
      if (dshPerm.policy !== 'bypass') routePatches.push(
        { id: 'sandbox-policy', config: { mode: dshPerm.sandbox, workspaceRoot: opts.cwd } },
        { id: 'approval', config: { policy: 'ask' } });
      if (mcpServers.length) routePatches.push({ insert: mcpServers.map((s, i) => ({
        id: 'hub-mcp-' + i, name: '@deepseek-ai/dsh-mcp-client', config: {
          serverName: s.name, failOnStartupError: !optionalMcp.has(s.name), // Hub 自带的辅助 MCP 起不来不挡 DSH 启动；用户自己配的照旧
          ...(!s.type || s.type === 'stdio' ? { transport: 'stdio', command: s.command, args: s.args,
            env: Object.fromEntries((s.env || []).map(e => [e.name, e.value])), cwd: opts.cwd }
            : { transport: 'streamable-http', url: s.url, headers: Object.fromEntries((s.headers || []).map(e => [e.name, e.value])) }),
        },
      })) });
    } else if (opts.dshCardAcp) {
      Object.assign(env, { DSH_PERMISSION_MODE: dshPerm.sandbox, AI_HUB_DSH_HOST_PRESET: dshPerm.sandbox });
      // 宿主的权限档说了算（Issue #1094）：DSH 把权限档钉在会话记录里、恢复时沿用，换档后在新档宿主上恢复也还是旧档；
      // 插件在宿主建出或恢复每个会话时切到宿主的档（与 DSH 自己的 /permission 命令同一个方法）。已是这一档的会话不动。
      routePatches.push({ insert: [{ id: 'hub-permission-sync', name: dshRuntimeFile('dsh-permission-sync.mjs') }] });
      // 只有显式传了 dshStreamTap 才加，旧卡片试点的宿主不变。
      if (typeof opts.dshStreamTap === 'string' && opts.dshStreamTap) {
        env.AI_HUB_DSH_STREAM_LOG = opts.dshStreamTap;
        routePatches.push({ insert: [{ id: 'hub-acp-stream-tap', name: dshRuntimeFile('dsh-acp-stream-tap.mjs') }] });
      }
      if (opts.dshCardScope || opts.dshStreamTap) {
        // Only the DSH child may resolve optional plugins inside a desktop app.asar.
        routePatches.push({ insert: [{ id: 'hub-dsh-plan', name: dshRuntimeFile('dsh-plan-plugin.mjs'),
          config: { dshEntry: entry.entryPath, ...(companyRoute ? { retryProvider: providerId, retryAfterTextOnly: !companyRoute.own } : {}) } }] });
      }
    } else if (entry.bridgePath) {
      if (!path.isAbsolute(entry.bridgePath) || !fs.existsSync(path.join(entry.bridgePath, 'package.json'))) throw new Error('DeepSeek ACP 扩展包路径无效');
      const scope = path.join(env.DSH_HOME, 'profiles/acp/node_modules/@openma');
      fs.mkdirSync(scope, { recursive: true });
      const link = path.join(scope, 'deepseek-harness-acp');
      if (!fs.existsSync(link)) linkWithRetry(entry.bridgePath, link);
      if (fs.realpathSync(link) !== fs.realpathSync(entry.bridgePath)) throw new Error('ACP 扩展包链接目标已变化');
      writeJson(path.join(env.DSH_HOME, 'profiles/acp/package.json'), { name: 'hub-dsh-acp-profile', private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@openma/deepseek-harness-acp'], patchReload: 'startup' } } });
      Object.assign(env, { DSH_PROVIDER: 'bailian-tpp', DSH_MODEL: model,
        DSH_ACP_MODELS: models.map(m => m.id).join(','), DSH_SESSION_ROOT: path.join(env.DSH_HOME, 'sessions') });
      authMethod = 'api-key:bailian-tpp';
      authMeta = { 'api-key': { provider:'bailian-tpp',apiKey:key } };
      routePatches.pop();
      routePatches.push({ id: 'acp-plugin', config: { provider: 'bailian-tpp', model } });
      routePatches.push({ id:'acp-bridge',disabled:true });
      routePatches.push({ insert:[{id:'hub-acp-bridge',name:dshRuntimeFile('acp-dsh-stdio.mjs')}] });
      env.AI_HUB_DSH_BRIDGE = entry.bridgePath;
    }
    // 进展卡提醒（2026-10-24）：DSH 没有 shell 钩子，用插件做和 Claude / Codex 钩子相同的两条提醒。
    if (!opts.assistantMcpServers) {
      const market = require('./skill-plaza/dsh-target');
      const overlay = market.sessionSkillPatch({ ...opts.dshCliRuntime, entryPath: entry.entryPath },
        dataDir, baseEnv, config.companyCli && config.unifiedTools !== false);
      // Capture the roots selected by personalSkillRoots for this exact launch.
      // Older profiles may have a marketplace plugin but no personal mounts.
      const { dshHome, agentsHome } = overlay?.config || {};
      if (dshHome || agentsHome) dshSkillRoots = { dshHome, agentsHome };
      if (overlay) routePatches.push(overlay);
    }
    if (!opts.dshCardAcp) routePatches.push({ insert: [{ id: 'hub-card-reminder', name: dshRuntimeFile('dsh-card-reminder.mjs') }] });
    // Keep the native tool and explicit user decisions available; ordinary
    // implementation choices belong to the agent in Hub's delegated workflow.
    routePatches.push({ id: 'system-prompt', config: { personaSuffix:
      '你正在 AI Hub 中协作。对用户已经授权的任务持续执行到可交付；先通过读取项目和工具查清可查证的信息。常规实现细节由你选择合理方案并执行，汇报必要的假设与取舍。仅当缺少用户独有的信息、选择会实质改变目标或造成显著返工、或用户规则要求审批时，使用 ask_user_question 等待回答。用户明确要求比较或选择时正常提问。需要用户决定的事项由用户亲自回答。' } });
    writeJson(patch, routePatches);
    args.push('--profile', opts.dshCliRuntime && !opts.dshCardAcp ? 'hub-cli' : 'acp', '--patch', patch);
  } else {
    if (!entry.backendPath || !path.isAbsolute(entry.backendPath) || !fs.existsSync(entry.backendPath)) throw new Error('缺少原生 ZCode 后端路径');
    Object.assign(env, { ZCODE_BIN: entry.backendPath, ZCODE_NODE: profile.nodePath, ZCODE_MODEL: model,
      ZCODE_BASE_URL: baseURL, ZCODE_ACP_RUNTIME: 'node', ZCODE_ACP_REMOTE: '0' });
    writeJson(path.join(home, '.zcode/v2/config.json'), { provider: { 'hub-token-plan': {
      name: deepseekRoute ? 'DeepSeek API（Token Plan 额度用完时的备用）' : '阿里云 Token Plan', kind: 'openai', enabled: true,
      options: { baseURL, apiKey: key }, models: { [model]: { name: model } },
    } } });
  }
  // Credentials/history remain isolated; personal rules use the same source.
  const userContext = require('./agent-user-context').syncNativeUserContext({kind,
    nativeHome:path.join(home,{qwen:'.qwen','deepseek-acp':'.dsh',glm:'.zcode'}[kind]),
    env:baseEnv,dataDir});
  // DeepSeek 线路只提供 high / max；套餐 flash 档的 low 等档位换线路后不存在，交给外壳默认，免得启动时被拒。
  const effort = deepseekRoute && !['high', 'max'].includes(opts.effort) ? undefined : opts.effort;
  const dshPermOut = kind === 'deepseek-acp' ? require('./permission-modes').dshPermission(opts.autonomous === true ? null : opts.permissionMode) : null;
  // DSH normalizes unsupported launch modes to full access. Keep an explicit
  // read-only request from acquiring a tool endpoint during that fallback.
  const probeSessionTools = dshPermOut && opts.permissionMode !== 'plan' && opts.sandbox !== 'read-only' &&
    dshPermOut.mode !== 'plan' && config.companyCli &&
    config.unifiedTools !== false && opts.dshCardAcp && opts.dshCliRuntime && !opts.assistantMcpServers &&
    (() => {
      try {
        return require('./dsh-session-tools').sessionFactory(baseEnv,opts.cwd,mcpServers,dataDir,(message,kind)=>{
          probeSessionTools.warning = message;
          probeSessionTools.warningKind = kind;
          probeSessionTools.notify?.(message,kind);
        },'dsh',undefined,opts.toolSourceRoots);
      } catch {
        probeSessionTools.warning = 'DSH 工具入口暂不可用，发送下一条消息时自动重试。';
        probeSessionTools.warningKind = null;
        probeSessionTools.notify?.(probeSessionTools.warning);
        return null;
      }
    });
  const createSessionTools = probeSessionTools && probeSessionTools();
  return { id: opts.id, kind, cwd: opts.cwd, profileId, tokenPlanRoute: route.route,
    ...(dshSkillRoots ? { dshSkillRoots } : {}),
    ...(createSessionTools ? {createSessionTools} : {}),
    ...(probeSessionTools ? {probeSessionTools} : {}),
    // 公司代理 / 网关 / 自有接口的模型名可带 / : ( )（与 dshModelNameOk 放宽口径一致），卡片里换模型时同样放行（审查 W2 P1-2）
    ...(companyRoute ? { relaxedModelNames: true } : {}),
    ...(companyRoute ? { dshRouteKind: companyRoute.own ? 'own' : 'company', dshImageModels: dshImageModels(companyRoute, config.dshUpstream) } : {}),
    userContextWarning: userContext?.warning || null,
    tokenPlanWait: route.waitForReset ? { missingKey: route.missingKey } : null, model, effort,mcpServers,
    // DSH 非完全放开档：越界申请要用户点「允许一次 / 拒绝」，不能由 Hub 自动批准。
    permissionPolicy: dshPermOut ? dshPermOut.policy : kind === 'qwen' && legacyQwenApproval(opts) !== 'yolo' ? 'ask' : 'bypass',
    defaultMode: dshPermOut ? dshPermOut.sandbox : kind === 'qwen' ? legacyQwenApproval(opts) : {glm:'yolo'}[kind], approvalMode: kind === 'qwen' ? legacyQwenApproval(opts) : undefined,
    resumeId: opts.acpFork?.sessionId || opts.acpSid, forkCli:opts.acpFork?.forkCli===true, restoredRuntime: opts.nativeRuntime, forkHistory: opts.acpFork?.history,
    storeDir: path.join(dataDir, 'acp-history'), home, authMethod, authMeta,
    launch: { command: nodePath, args, cwd: opts.cwd, env, secrets: [key] } };
}
// A shared ACP host can advertise images even when this route has no catalog.
function dshImageModels(route, upstream) {
  if (route.own || upstream === 'gateway') return [];
  return route.providerConfig.models.filter(m => m.input?.includes('image')).map(m => m.id);
}
module.exports = { dshImageModels, dshRuntimeFile, ACP_KINDS, PROVIDER_CLI_KINDS, NATIVE_ACP_KINDS, LABELS, PLAN_BASE_URL, isAcpKind, isPiKind, buildAcpOptions, linkWithRetry, dshModelNameOk, dshOwnModelList, clearOwnRouteProxy, writeJson };
