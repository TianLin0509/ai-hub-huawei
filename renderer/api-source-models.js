'use strict';

// 「设置 → 自有 API → API 网关」里的多源管理（2026-12-07 R2）：源列表条 + 选中源的模型勾选面板。
// 纯函数出 HTML（单测直接调），bind 只挂事件；数据与保存都经主进程的 api-sources:* 接口（main/ipc/config-handlers.js）。
// 一屏原则：模型多时按页显示（每页 PAGE_SIZE 个），不出长滚动条。
const PAGE_SIZE = 21;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 体检结果 → 行尾小标签。
function healthTag(choice) {
  if (!choice || choice.ok === undefined) return { state: 'pending', text: '未测速' };
  if (choice.ok === false) return { state: 'failed', text: '测速失败' };
  const ms = Number(choice.firstMs);
  return { state: 'ok', text: ms > 0 ? `首字 ${(ms / 1000).toFixed(1)} 秒` : '能用' };
}

// 源列表条：每个源一枚（状态点、名字、已勾 K / M、启用开关），最后是「+ 添加 API 源」。
function barHtml(sources, selectedId, adding = false) {
  const items = (sources || []).map(s => {
    const total = (s.models || []).length + (s.customModels || []).length;
    const shown = (s.enabledModels || []).length;
    const state = !s.keySet ? 'nokey' : s.enabled ? 'on' : 'off';
    const stateText = !s.keySet ? '还没保存 Key' : s.enabled ? '已启用' : '已停用';
    return `<div class="api-src-chip" data-src-chip="${esc(s.id)}" aria-current="${s.id === selectedId && !adding ? 'true' : 'false'}">`
      + `<button type="button" class="api-src-pick" data-src-select="${esc(s.id)}" title="${esc(s.baseURL || '')}"><i class="api-src-dot" data-state="${state}" aria-label="${esc(stateText)}"></i>`
      + `<span class="api-src-name">${esc(s.label)}</span><small>已勾 ${shown} / ${total}</small></button>`
      + (s.keySet ? `<label class="api-src-switch" title="启用后在启动中心展示这个源的模型"><input type="checkbox" data-src-enable="${esc(s.id)}"${s.enabled ? ' checked' : ''}><span>启用展示</span></label>` : '')
      + '</div>';
  }).join('');
  return `<div class="api-src-bar" role="tablist" aria-label="API 源">${items}<button type="button" class="api-src-add" data-src-action="add" aria-pressed="${adding}">+ 添加 API 源</button></div>`;
}

// 添加源的表单（名称、接口地址、Key）。
function authHtml(source = {}) {
  const header = source.headerAuth;
  const select = (name, choices, selected) => `<select name="${name}">${choices.map(([v, title]) =>
    `<option value="${v}"${selected === v ? ' selected' : ''}>${title}</option>`).join('')}</select>`;
  return `<details class="api-src-auth"${header ? ' open' : ''}><summary>协议和自定义请求头</summary>`
    + `<label>对话协议${select('protocol', [['auto', '自动识别'], ['chat', 'OpenAI Chat'], ['anthropic', 'Anthropic Messages']], source.protocol)}</label>`
    + `<label>认证方式${select('authMode', [['', '默认'], ['replace', '使用自定义头替代默认认证'], ['extra', '保留默认认证并附加请求头']], header?.mode)}</label>`
    + `<label>请求头名称<input name="headerName" value="${esc(header?.name || '')}" autocomplete="off" placeholder="如 X-Auth-Token"></label>`
    + '<label>附加值<input name="headerValue" type="password" autocomplete="off" placeholder="仅附加时填写，原地址留空沿用"></label></details>'
    + '<p class="company-api-note">验证会发送一条测试消息，可能消耗少量额度。</p>';
}
function authFields(form) {
  const f = form.elements, mode = f.authMode?.value;
  const headerAuth = mode ? { name: f.headerName.value.trim(), mode,
    ...(mode === 'extra' ? { value: f.headerValue.value } : {}) } : null;
  return { protocol: f.protocol?.value || 'auto', headerAuth };
}
function addFormHtml() {
  return '<form class="api-src-add-form" data-src-add-form>'
    + '<p class="company-api-note">添加后和已有的源同时可用：启动中心并排展示各个源已勾选的模型，新建会话时点哪张卡就走哪个源。</p>'
    + '<label>源名称<input name="label" maxlength="40" placeholder="例如：自建 vLLM、部门第二网关" autocomplete="off" spellcheck="false"></label>'
    + '<label>接口地址<input name="baseURL" placeholder="OpenAI 兼容地址，通常以 /v1 结尾" autocomplete="off" spellcheck="false"></label>'
    + '<label>API Key<input name="apiKey" type="password" placeholder="粘贴这个接口的 Key" autocomplete="off" spellcheck="false"></label>'
    + '<label>模型名<input name="model" placeholder="自动识别，接口不提供列表时填写" autocomplete="off"></label>'
    + authHtml()
    + '<p class="company-api-message" role="status" aria-live="polite"></p>'
    + '<footer><button type="button" data-src-action="cancel-add">取消</button><button type="submit" class="primary">验证并添加</button></footer></form>';
}

// 非默认源的连接表单：名称、地址、Key、默认模型、后台快模型、删除。
function connectHtml(source) {
  const models = [...new Set([...(source.enabledModels || [])])];
  const option = (id, chosen) => `<option value="${esc(id)}"${id === chosen ? ' selected' : ''}>${esc(id)}</option>`;
  return '<form class="api-src-connect" data-src-connect>'
    + `<label>源名称<input name="label" maxlength="40" value="${esc(source.label)}" autocomplete="off" spellcheck="false"></label>`
    + `<label>接口地址<input name="baseURL" value="${esc(source.baseURL)}" autocomplete="off" spellcheck="false"></label>`
    + `<label>API Key<input name="apiKey" type="password" placeholder="${source.keySet ? '已加密保存；留空保留原 Key' : '粘贴这个接口的 Key'}" autocomplete="off" spellcheck="false"></label>`
    + `<label>默认模型<select name="model">${models.length ? models.map(id => option(id, source.model)).join('') : option(source.model, source.model)}</select></label>`
    + authHtml(source)
    + `<label class="company-api-check"><input type="checkbox" name="supportsAnthropic"${source.supportsAnthropic ? ' checked' : ''}> 接口原生支持 Anthropic /v1/messages（Claude Code 会话直通，能用上提示缓存）</label>`
    + '<p class="company-api-message" role="status" aria-live="polite"></p>'
    + `<footer><button type="button" data-src-action="remove">删除这个源</button><button type="button" data-src-action="refresh">重新拉取模型</button><button type="submit" class="primary">保存</button></footer></form>`;
}

// 模型勾选面板。state：{ query, page, showHidden }。
function pickerHtml(source, choices, state = {}) {
  const query = String(state.query || '').trim().toLowerCase();
  const enabled = new Set(source.enabledModels || []);
  const byId = new Map((choices || []).map(c => [c.id, c]));
  const chat = [...(source.models || []), ...(source.customModels || [])];
  const hidden = source.nonChatModels || [];
  const rows = [
    ...chat.map(id => ({ id, nonChat: false, custom: (source.customModels || []).includes(id) })),
    ...(state.showHidden ? hidden.map(m => ({ id: m.id, nonChat: true, reason: m.reason })) : []),
  ].filter(r => !query || r.id.toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(Math.max(0, Number(state.page) || 0), pages - 1);
  const visible = rows.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  const failed = chat.filter(id => enabled.has(id) && byId.get(id)?.ok === false).length;
  const list = visible.map(r => {
    const tag = r.nonChat ? { state: 'hidden', text: r.reason || '非对话' } : r.custom ? { state: 'ok', text: '手填 · 已测通' } : healthTag(byId.get(r.id));
    return `<li data-src-row="${esc(r.id)}"><label><input type="checkbox" data-src-model="${esc(r.id)}"${enabled.has(r.id) || r.custom ? ' checked' : ''}${r.custom ? ' disabled' : ''}>`
      + `<span class="api-src-model">${esc(r.id)}</span><small class="api-src-tag" data-state="${tag.state}">${esc(tag.text)}</small></label></li>`;
  }).join('');
  const fastOptions = ['<option value="">不改道（用会话当前模型）</option>',
    ...[...enabled].filter(id => chat.includes(id)).map(id => `<option value="${esc(id)}"${id === source.fastModel ? ' selected' : ''}>${esc(id)}</option>`)].join('');
  return '<section class="api-src-picker" data-src-picker>'
    + '<div class="api-src-tools">'
    + `<input type="search" data-src-search value="${esc(state.query || '')}" placeholder="搜索模型名" aria-label="搜索模型名" autocomplete="off" spellcheck="false">`
    + '<button type="button" data-src-action="check-all">全选对话模型</button>'
    + '<button type="button" data-src-action="check-none">清空勾选</button>'
    + `<button type="button" data-src-action="drop-failed"${failed ? '' : ' disabled'}>剔除体检失败</button>`
    + `<button type="button" data-src-action="toggle-hidden" aria-pressed="${!!state.showHidden}"${hidden.length ? '' : ' disabled'}>${state.showHidden ? '收起非对话模型' : `已自动隐藏非对话模型（${hidden.length} 个）`}</button>`
    + '</div>'
    + `<p class="api-src-count" data-src-count>共拉到 ${chat.length} 个对话模型，已勾选 ${[...enabled].filter(id => chat.includes(id)).length} 个${hidden.length ? `；另有 ${hidden.length} 个向量、语音、生图等非对话模型已自动隐藏` : ''}。只有勾选的模型会出现在启动中心和会话内切换里。</p>`
    + (list ? `<ul class="api-src-list">${list}</ul>` : `<p class="company-api-note api-src-empty">${query ? '没有匹配的模型。' : '还没有模型：先保存 Key 拉取模型表。'}</p>`)
    + (pages > 1 ? `<div class="api-src-pager"><button type="button" data-src-page="${page - 1}"${page ? '' : ' disabled'}>上一页</button><span>第 ${page + 1} / ${pages} 页</span><button type="button" data-src-page="${page + 1}"${page + 1 < pages ? '' : ' disabled'}>下一页</button></div>` : '')
    + '<div class="api-src-foot">'
    + `<label class="api-src-fast">后台轻任务快模型<select data-src-fast>${fastOptions}</select></label>`
    + '<div class="api-src-custom"><input data-src-custom maxlength="128" placeholder="手填模型名" aria-label="手填模型名" autocomplete="off" spellcheck="false"><button type="button" data-src-action="add-custom">检测并加入</button></div>'
    + '<button type="button" class="primary" data-src-action="test">测速已勾选模型</button>'
    + '</div><p class="company-api-message" role="status" aria-live="polite"></p></section>';
}

// 勾选操作 → 新的勾选表（纯函数，便于单测）。
function nextEnabled(action, source, choices, { id, checked } = {}) {
  const chat = source.models || [];
  const current = new Set(source.enabledModels || []);
  if (action === 'check-all') return [...new Set([...chat, ...[...current].filter(x => !chat.includes(x))])];
  if (action === 'check-none') return [];
  if (action === 'drop-failed') {
    const failed = new Set((choices || []).filter(c => c.ok === false).map(c => c.id));
    return [...current].filter(x => !failed.has(x));
  }
  if (action === 'toggle') { if (checked) current.add(id); else current.delete(id); return [...current]; }
  return [...current];
}

// 概览与设置都复用启动中心的选择规则，避免把停用、已删或协议不匹配的来源显示成已选。
function namedSelection(kind, provider) {
  const id = provider?.launchPick?.gatewayId;
  if (!id || id === 'default') return null;
  const pick = require('./launch-model-cards').defaultPick(kind, provider);
  if (pick?.gatewayId !== id) return null;
  return { ...pick, label: provider.apiSources.find(s => s.id === id)?.label || id };
}

module.exports = { authHtml, authFields, PAGE_SIZE, healthTag, barHtml, addFormHtml, connectHtml, pickerHtml, nextEnabled, namedSelection };
