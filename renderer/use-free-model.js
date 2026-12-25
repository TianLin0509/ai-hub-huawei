'use strict';
// 「改用免费模型继续」（2026-12-09，m34 第 3 项）：CodeAgent 账号没有模型权限（新建会话报「没有可用模型」「签名初始化没完成」、
// 助理问答一问就报错）时，就地落到免费模型，不再让用户去申请权限。
// 顺序：已有能用的 API key 就直接用（Claude Code 切到网关）；没有就用 w3 一键领免费模型（领到后 Claude Code / Codex / DSH 一起切到网关）；
// 免费模型要靠 Claude Code 作答，本机没有就顺手装一份 Hub 自管的（带下载进度）；助理问答再把助理的线路改成网关。
// 每一步都经 onStep 报一句人话；任何一步失败都返回 { ok:false, code, error }，调用方在按钮旁画原因和下一步按钮（failureHtml）。
// 成功后怎么接着做：启动中心里 continueInLaunch（选中网关模型卡再点「创建会话」），助理里 retryAssistant（按问题 id 找活的「重问」）。

const GATEWAY_KINDS = Object.freeze(['claude', 'codex', 'deepseek-acp']);

async function claudeInstalled(ipcRenderer) {
  const [setup, tools] = await Promise.all([
    ipcRenderer.invoke('community:setup').catch(() => null),
    ipcRenderer.invoke('cli-tools:state').catch(() => null),
  ]);
  const installed = !!(tools && tools.installed && tools.installed.claude)
    || !!(setup && Array.isArray(setup.providers) && setup.providers.some(p => p && p.id === 'claude' && p.installed));
  return { installed, available: !!(tools && tools.available) };
}

// 装 Claude Code：订阅安装进度（下载 MB、剩余秒数），每秒刷新已用秒数；结束时把监听和计时器都收掉。
async function installClaude(ipcRenderer, step, { setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const started = Date.now();
  let text = '正在准备安装 Claude Code（免费模型靠它作答）…';
  const show = () => step(`${text}（已用 ${Math.floor((Date.now() - started) / 1000)} 秒）`);
  const onState = (_event, s) => {
    let line = '';
    try { line = require('./onboarding').toolLine(s && s.tools && s.tools.claude); } catch { line = ''; }
    if (line) { text = line; show(); }
  };
  ipcRenderer.on('cli-tools:state', onState);
  const timer = setIntervalFn(show, 1000);
  show();
  try { return await ipcRenderer.invoke('cli-tools:install', { id: 'claude' }); }
  catch (error) { return { ok: false, error: error.message }; }
  finally { clearIntervalFn(timer); ipcRenderer.removeListener('cli-tools:state', onState); }
}

// 员工助手（C12，2026-12-10）：员工助手自己当 agent，不用装 Claude Code，也不动 Claude Code / Codex / DSH 的线路。
// 已有能用的 API 源就直接切；没有就 w3 一键领（只领 key、不改别的工具线路），领到后按存进的那个源切。
async function useFreeForWeclaw({ ipcRenderer, claimAvailable, step, claimUi }) {
  const switchTo = gatewayId => ipcRenderer.invoke('weclaw:set-route', { route: 'gateway', ...(gatewayId ? { gatewayId } : {}) }).catch(error => ({ ok: false, error: error.message }));
  step('正在切换员工助手的线路…');
  let r = await switchTo('');
  if (r && r.code === 'no-key') {
    if (!claimAvailable) return { ok: false, code: 'no-claim', error: '这个版本没有免费模型，请到 Token 页「部门 API」点「添加 API Key」，粘贴部门发的 API key。' };
    const ui = claimUi || require('./api-gateway-claim');
    const claimed = await ui.runClaim({ ipcRenderer, useFor: [], onTick: p => step(ui.busyLine(p)) });
    if (!claimed || !claimed.ok) return { ok: false, code: (claimed && claimed.code) || 'claim', error: (claimed && claimed.error) || '这次没领到免费模型。' };
    step('已领到免费模型，正在把员工助手切过去…');
    r = await switchTo(typeof ui.savedView === 'function' ? ui.savedView(claimed).sourceId : '');
  }
  if (!r || r.ok === false) return { ok: false, code: 'weclaw', error: '员工助手切换线路没成功：' + ((r && r.error) || '未知原因') };
  // free=false：切到的是部门 / 自有 API 源（没有 w3 免费 key 时），提示里如实写源名
  return { ok: true, model: '', applied: !!r.applied, ...(typeof r.free === 'boolean' ? { free: r.free, label: r.label || '' } : {}) };
}

// where：'session'（新建会话）| 'assistant'（助理问答）| 'weclaw'（员工助手页）。claimAvailable：这个版本有没有 w3 一键领取。
// 免费模型用哪个外壳（2026-12-11 产品口径：DSH 补齐前先推荐 Claude Code，偏好见 launch-free-shell-hint.js FREE_LINE_PREFERRED）：
// 推荐的装了用它；没有但另一个装了用另一个；都没有就一键装推荐的那个（带进度）。只在调用方要求 preferDsh 时走这里
// （CodeAgent 会话无权限的入口；参数名沿用旧名，含义是「按免费线推荐外壳」），其余入口保持原样。
async function shellChoice(ipcRenderer) {
  let st = null;
  const hint = require('./launch-free-shell-hint');
  try { st = await hint.readState(ipcRenderer); } catch { st = null; }
  const installed = (st && st.installed) || {};
  const KIND = { dsh: 'deepseek-acp', claude: 'claude' };
  const order = hint.preferredOrder();
  const hit = order.find(id => installed[id]);
  if (hit) return { kind: KIND[hit], id: hit, installed: true };
  return { kind: KIND[order[0]], id: order[0], installed: false, available: !!(st && st.available) };
}
async function installTool(ipcRenderer, id, name, step, { setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const started = Date.now();
  let text = `正在准备安装 ${name}（免费模型靠它作答）…`;
  const show = () => step(`${text}（已用 ${Math.floor((Date.now() - started) / 1000)} 秒）`);
  const onState = (_event, s) => {
    let line = '';
    try { line = require('./onboarding').toolLine(s && s.tools && s.tools[id], name); } catch { line = ''; }
    if (line) { text = line; show(); }
  };
  ipcRenderer.on('cli-tools:state', onState);
  const timer = setIntervalFn(show, 1000);
  show();
  try { return await ipcRenderer.invoke('cli-tools:install', { id }); }
  catch (error) { return { ok: false, error: error.message }; }
  finally { clearIntervalFn(timer); ipcRenderer.removeListener('cli-tools:state', onState); }
}

async function useFreeModel({ ipcRenderer, where = 'session', claimAvailable = false, onStep = () => {}, claimUi = null, timers, preferDsh = false } = {}) {
  // 新建会话一律按免费线推荐外壳选（2026-12-11 审查 P1-2：入口不再分裂，偏好只认 FREE_LINE_PREFERRED 一处）；preferDsh 参数保留兼容。
  if (where === 'session') return useFreeModelDsh({ ipcRenderer, claimAvailable, onStep, claimUi, timers });
  const step = text => { try { onStep(text); } catch { /* 按钮已不在 */ } };
  if (where === 'weclaw') return useFreeForWeclaw({ ipcRenderer, claimAvailable, step, claimUi });
  step('正在检查免费模型…');
  const got = await ipcRenderer.invoke('api-gateway:get').catch(() => null);
  let gateway = got && got.gateway;
  if (gateway && gateway.keySet && gateway.enabled === false) {
    // 默认 API 源被停用了：不悄悄切到一个用不了的源（领取也只会另存，切不过去），告诉用户去启用。
    return { ok: false, code: 'gateway-disabled', error: '默认的 API 源被停用了：到 Token 页「部门 API」点任一工具的「设置」，在「API 网关」里勾上它的「启用展示」，再点「重试」。' };
  }
  if (gateway && gateway.keySet) {
    // 已有 key（领过免费模型或部门发的）：让 Claude Code 走网关。
    const saved = await ipcRenderer.invoke('company-api:save', { kind: 'claude', backend: 'gateway', ...(gateway.model ? { model: gateway.model } : {}) }).catch(error => ({ ok: false, error: error.message }));
    if (!saved || saved.ok === false) return { ok: false, code: 'switch', error: '切到免费模型没成功：' + ((saved && saved.error) || '未知原因') };
  } else {
    if (!claimAvailable) return { ok: false, code: 'no-claim', error: '这个版本没有免费模型，请到 Token 页「部门 API」点「添加 API Key」，粘贴部门发的 API key。' };
    const ui = claimUi || require('./api-gateway-claim');
    const claimed = await ui.runClaim({ ipcRenderer, useFor: GATEWAY_KINDS.slice(), onTick: p => step(ui.busyLine(p)) });
    if (!claimed || !claimed.ok) return { ok: false, code: (claimed && claimed.code) || 'claim', error: (claimed && claimed.error) || '这次没领到免费模型。' };
    gateway = claimed.gateway || gateway;
  }
  const claude = await claudeInstalled(ipcRenderer);
  if (!claude.installed) {
    if (!claude.available) return { ok: false, code: 'install-unavailable', error: '这台电脑暂时不能一键安装 Claude Code（免费模型靠它作答），可以在「Token › 部门 API › 连接与安装」里手动装。' };
    const installed = await installClaude(ipcRenderer, step, timers);
    if (!installed || !installed.ok) return { ok: false, code: 'install', error: 'Claude Code 没装上：' + ((installed && installed.error) || '未知原因') };
  }
  if (where === 'assistant') {
    step('正在把助理切到免费模型…');
    const r = await ipcRenderer.invoke('feature-agents:set', { feature: 'assistant', choice: { kind: 'api-gateway', ...(gateway && gateway.model ? { model: gateway.model } : {}) } }).catch(error => ({ ok: false, error: error.message }));
    if (!r || r.ok === false) return { ok: false, code: 'assistant', error: '助理切到免费模型没成功：' + ((r && r.error) || '未知原因') };
  }
  return { ok: true, model: (gateway && gateway.model) || '' };
}

// 免费线推荐外壳的版本：key 的处理与上面相同，外壳按 shellChoice 选；成功返回 kind，调用方据此打开对应的新建会话。
async function useFreeModelDsh({ ipcRenderer, claimAvailable, onStep, claimUi, timers }) {
  const step = text => { try { onStep(text); } catch { /* 按钮已不在 */ } };
  step('正在检查免费模型…');
  const got = await ipcRenderer.invoke('api-gateway:get').catch(() => null);
  let gateway = got && got.gateway;
  if (gateway && gateway.keySet && gateway.enabled === false) {
    return { ok: false, code: 'gateway-disabled', error: '默认的 API 源被停用了：到 Token 页「部门 API」点任一工具的「设置」，在「API 网关」里勾上它的「启用展示」，再点「重试」。' };
  }
  const shell = await shellChoice(ipcRenderer);
  const name = shell.id === 'dsh' ? 'DSH' : 'Claude Code';
  if (gateway && gateway.keySet) {
    const saved = await ipcRenderer.invoke('company-api:save', { kind: shell.kind, backend: 'gateway', ...(gateway.model ? { model: gateway.model } : {}) }).catch(error => ({ ok: false, error: error.message }));
    if (!saved || saved.ok === false) return { ok: false, code: 'switch', error: '切到免费模型没成功：' + ((saved && saved.error) || '未知原因') };
  } else {
    if (!claimAvailable) return { ok: false, code: 'no-claim', error: '这个版本没有免费模型，请到 Token 页「部门 API」点「添加 API Key」，粘贴部门发的 API key。' };
    const ui = claimUi || require('./api-gateway-claim');
    const claimed = await ui.runClaim({ ipcRenderer, useFor: GATEWAY_KINDS.slice(), onTick: p => step(ui.busyLine(p)) });
    if (!claimed || !claimed.ok) return { ok: false, code: (claimed && claimed.code) || 'claim', error: (claimed && claimed.error) || '这次没领到免费模型。' };
    gateway = claimed.gateway || gateway;
  }
  if (!shell.installed) {
    if (!shell.available) return { ok: false, code: 'install-unavailable', error: `这台电脑暂时不能一键安装 ${name}（免费模型靠它作答），可以在「Token › 部门 API › 连接与安装」里手动装。` };
    const installed = await installTool(ipcRenderer, shell.id, name, step, timers);
    if (!installed || !installed.ok) return { ok: false, code: 'install', error: `${name} 没装上：` + ((installed && installed.error) || '未知原因') };
  }
  return { ok: true, model: (gateway && gateway.model) || '', kind: shell.kind };
}

// 失败时按钮旁的一行：人话原因 + 下一步按钮（提示里说到的按钮都要有）。原按钮立刻恢复可点，就是「重试」。
function failureActions(code) {
  const acts = [];
  if (code === 'needs_login') acts.push({ label: '打开 w3 登录窗口', act: 'known:w3-login' }, { label: '手动登录', act: 'known:w3-manual' });
  if (['no_sso', 'create_failed', 'key_failed', 'no_edge', 'failed', 'claim'].includes(code)) acts.push({ label: '打开网站', act: 'known:open-free-site' });
  if (code === 'install') acts.push({ label: '重试安装 Claude Code', act: 'known:install-claude' });
  if (code === 'install' || code === 'install-unavailable') acts.push({ label: '去安装运行组件', act: 'known:open-accounts' });
  acts.push({ label: '打开连接管理', act: 'known:open-company-api' });
  return acts;
}
function failureHtml(result, esc = s => String(s)) {
  const r = result || {};
  return `<span class="hub-free-model-why">${esc(r.error || '没接上免费模型。')}</span>`
    + failureActions(r.code).map(a => `<button type="button" class="hub-err-btn" data-hub-err-act="${esc(a.act)}">${esc(a.label)}</button>`).join('');
}

const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(fn, ms, step = 200) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleepMs(step); }
  return null;
}

// 启动中心里接着创建：重开启动中心选 Claude Code，等模型卡里出现免费模型（网关）那张并选中它，再点「创建会话」。
// 不在模型目录到之前抢点，也不让「设为默认」的公司模型把选择改回去。返回 { ok, reason }，reason 是给用户看的一句话。
// submitToo=false：只开好、选好，不替用户点「创建会话」（报错不在启动中心里时用）。
async function continueInLaunch({ doc, controller, wait = waitUntil, cardMs = 15000, submitToo = true, kind = 'claude' } = {}) {
  if (!controller || typeof controller.openNewSessionModal !== 'function') return { ok: false, reason: `已改用免费模型：新建会话时选 ${kind === 'deepseek-acp' ? 'DSH' : 'Claude Code'}` };
  controller.openNewSessionModal({ kind });
  const card = () => doc.querySelector('#new-session-model-cards .session-model-card[data-source="gateway"]');
  const first = await wait(card, cardMs);
  if (!first) return { ok: false, reason: '已改用免费模型：在启动中心选一个免费模型，点「创建会话」就能开始' };
  const checked = () => doc.querySelector('#new-session-model-cards .session-model-card[data-source="gateway"][aria-checked="true"]');
  if (!checked()) first.click();
  if (!(await wait(checked, 3000))) return { ok: false, reason: '已改用免费模型：在启动中心选一个免费模型，点「创建会话」就能开始' };
  if (!submitToo) return { ok: true, reason: '已改用免费模型：点「创建会话」就能开始' };
  const submit = await wait(() => { const el = doc.getElementById('new-session-submit'); return el && !el.disabled ? el : null; }, 8000);
  if (!submit) return { ok: false, reason: '已改用免费模型：点「创建会话」就能开始' };
  submit.click();
  return { ok: true, reason: '已改用免费模型，正在创建会话…' };
}

// 助理里接着问：按点击时记下的问题 id，在当前页面上找「重问」再点（领取和安装要一两分钟，期间页面可能整块重画，旧节点已不在）。
function retryAssistant({ doc, chatId }) {
  if (!chatId || !/^[\w-]+$/.test(chatId)) return false;
  const live = doc.querySelector(`[data-ca="retry:${chatId}"]`);
  if (!live || live.disabled) return false;
  live.click();
  return true;
}
function chatIdOf(turnEl) {
  const btn = turnEl && turnEl.querySelector && turnEl.querySelector('[data-ca^="retry:"]');
  const id = btn && btn.dataset ? String(btn.dataset.ca || '').slice('retry:'.length) : '';
  return /^[\w-]+$/.test(id) ? id : '';
}

module.exports = { useFreeModel, continueInLaunch, retryAssistant, chatIdOf, failureActions, failureHtml, GATEWAY_KINDS };
