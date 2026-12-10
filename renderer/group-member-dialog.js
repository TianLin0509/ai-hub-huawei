'use strict';

// 群聊成员配置弹窗（12-09 终版「小号新建会话」，2026-12-10 改回终版）。
// 点群聊页的成员卡弹出：左栏选 AI（与新建会话左栏同一套行样式与名称表），右栏 模型 / 文件夹 / 运行方式 / 权限 / 插件工具，
// 复用关系（不另写一套）：
//   - 可选项：WorkspaceController.memberLaunchFields —— 新建会话与成员「详细配置」共用的同一份来源；
//   - 取值写回：member-detail-modal.js 的 applyFieldValues / lockFields（同一份纯函数）；
//   - 显示：launch-f1.js 的 KIND_META、RUN_TEXT、PERMISSION_TEXT、MCP_TEXT 与 F1 的行、分段按钮、MCP 档位样式（外层带 .lc-f1）。
// 改完自动保存：每改一项就写回成员卡；「完成」、×、Esc、点弹窗外都是关闭，行为一致。

const detailModal = require('./member-detail-modal');
const f1 = require('./launch-f1');

const MISSING_TITLE = '这台电脑还没装，点一下去新建会话安装';
// 运行方式：与新建会话同一张表；DSH 的取值叫 card，显示同「卡片视图」。
const RUN_TABLE = { ...f1.RUN_TEXT, card: f1.RUN_TEXT.serve };
const NO = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];
const MAIN_KEYS = new Set(['model', 'codeagentRunMode', 'cardRunMode', 'permissionMode', 'memberWritable', 'mcpProfile']);

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 分段按钮上的短字：去掉「（PTY）」之类的括注；跟随项写「跟随设置」。
const SPLIT_KEYS = new Set(['effort', 'codexSpeedTier', 'deepseekRoute']);
function segText(field, option, table) {
  if (table && table[option.value]) return table[option.value][0];
  const label = String(option.label || option.value || '');
  if (field && SPLIT_KEYS.has(field.key)) return label.split(/ · |（/)[0].replace(/\s+(最强|深入思考|省额度|最省|默认)$/, '');
  // 跟随项的长说明（「跟随设置（当前：卡片模式）」「跟随群设置 · 完全放开」）只留前半句，全文在悬停提示里。
  if (option.value === '' && label.length > 10) return label.split(/ · |（/)[0];
  return label.replace(/（PTY）$/, '');
}

// 改一项时只带上可改的字段（与 member-detail-modal 的 :not(:disabled) 同一口径）：
// 负责人编排锁住的权限档不随别的改动被写回、清掉。
function editableValues(fields) {
  return detailModal.fieldValues((fields || []).filter(field => !field.disabled));
}
// 重画后焦点落在选中的那一项；逗号选择器按文档顺序会先命中外层容器，所以分两次查。
function focusTarget(root, key) {
  return root.querySelector(`[data-gmd-key="${key}"] [aria-checked="true"]`) || root.querySelector(`[data-gmd-key="${key}"]`);
}

// 只读成员的权限说明：建群时还没有会话，不写「保存会重启」。
function permissionNote(field, { kind, writableMode, cardRun, writableChecked = false }) {
  if (kind === 'codeagent' && cardRun) {
    if (!writableMode && writableChecked) return '这位成员在讨论群里已单独放开：可以改文件、运行命令（红线操作仍由成员守卫拦截）；取消勾选即改回只读。';
    return writableMode ? '开发模式和负责人模式下，CodeAgent 成员可以改文件、运行命令（红线操作仍由成员守卫拦截）。要改回只读，建群后在该成员的「详细配置」里设置。'
      : '讨论群里 CodeAgent 成员只读，只读代码、跑查看类命令；要它改文件，勾选下面一项或改用开发模式。';
  }
  return field.hint || '';
}

function createGroupMemberDialog({ document, controller, adapter }) {
  const wc = () => controller || document.defaultView.WorkspaceController;
  let overlay = null;
  let state = null; // { index, fields, more, loading, loadStarted, loadError, tick }

  function ensure() {
    if (overlay && overlay.isConnected) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'group-member-dialog';
    overlay.className = 'gmd-overlay';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="gmd-dialog lc-f1" role="dialog" aria-modal="true" aria-labelledby="gmd-name">
        <aside class="gmd-left">
          <div class="lc-f1-group"><span>这位成员用哪个 AI</span></div>
          <div class="session-kind-grid lc-f1-kind-list gmd-kinds" role="radiogroup" aria-label="这位成员用哪个 AI"></div>
          <p class="gmd-left-foot"></p>
        </aside>
        <section class="gmd-right">
          <header class="gmd-head">
            <span class="gmd-no"></span><img class="gmd-logo" alt="">
            <div class="gmd-title"><strong id="gmd-name"></strong><small class="gmd-sub"></small></div>
            <button type="button" class="gmd-nav" data-gmd-nav="-1">‹ 上一位</button>
            <button type="button" class="gmd-nav" data-gmd-nav="1">下一位 ›</button>
            <button type="button" class="gmd-close" aria-label="关闭" title="关闭（Esc）">×</button>
          </header>
          <div class="gmd-scroll">
            <div class="lc-f1-rows gmd-rows"></div>
            <div class="gmd-more" hidden></div>
          </div>
          <footer class="gmd-foot">
            <button type="button" class="gmd-more-btn" aria-expanded="false">更多设置 ▾</button>
            <button type="button" class="lc-f1-btn gmd-dup">复制一位</button>
            <button type="button" class="lc-f1-btn gmd-remove">移出群聊</button>
            <span class="gmd-status" role="status" aria-live="polite"></span>
            <button type="button" class="lc-f1-btn primary gmd-done">完成</button>
          </footer>
        </section>
      </div>`;
    (adapter.host ? adapter.host() : document.body).appendChild(overlay);
    overlay.addEventListener('mousedown', event => { if (event.target === overlay) close(); });
    overlay.querySelector('.gmd-close').addEventListener('click', () => close());
    overlay.querySelector('.gmd-done').addEventListener('click', () => close());
    overlay.querySelector('.gmd-more-btn').addEventListener('click', () => { if (!state) return; state.more = !state.more; paint(); });
    overlay.querySelector('.gmd-dup').addEventListener('click', () => {
      if (!state) return;
      const next = adapter.duplicate(state.index);
      if (next >= 0) { state.index = next; recompute(); paint(); setStatus('已复制一位，正在改新的这一位'); }
    });
    overlay.querySelector('.gmd-remove').addEventListener('click', () => {
      if (!state) return;
      adapter.remove(state.index);
      const count = adapter.slots().length;
      if (!count) { close(); return; }
      state.index = Math.min(state.index, count - 1);
      state.more = false; load(); paint(); setStatus('已移出群聊');
    });
    overlay.querySelectorAll('[data-gmd-nav]').forEach(button => button.addEventListener('click', () => {
      if (!state) return;
      const next = state.index + Number(button.dataset.gmdNav);
      if (next < 0 || next >= adapter.slots().length) return;
      state.index = next; state.more = false; load(); paint();
    }));
    overlay.querySelector('.gmd-kinds').addEventListener('click', event => {
      const button = event.target.closest('[data-gmd-kind]');
      if (!button || !state) return;
      if (button.getAttribute('aria-disabled') === 'true') { adapter.install?.(button.dataset.gmdKind); return; }
      const spec = adapter.slots()[state.index];
      if (!spec || spec.kind === button.dataset.gmdKind) return;
      adapter.setSlot(state.index, { kind: button.dataset.gmdKind }, { kindChanged: true });
      setStatus('');
      load(); paint();
    });
    const body = event => onControl(event);
    overlay.querySelector('.gmd-rows').addEventListener('click', body);
    overlay.querySelector('.gmd-rows').addEventListener('change', body);
    overlay.querySelector('.gmd-more').addEventListener('click', body);
    overlay.querySelector('.gmd-more').addEventListener('change', body);
    return overlay;
  }

  function spec() { return state ? adapter.slots()[state.index] : null; }
  function writableMode() { return !!adapter.writableMode?.(); }

  // 与新建会话同一份选项；讨论群的 CodeAgent 成员按「讨论群」口径给出只读说明与「允许改文件」开关。
  function recompute() {
    const current = spec();
    if (!current) { state.fields = []; return; }
    const selection = spec => (spec.kind === 'codeagent' && !writableMode() ? { ...spec, sessionLine: { discussionGroup: true } } : spec);
    let result = wc().memberLaunchFields(current.kind, selection(current));
    // 卡片方式的 CodeAgent 成员：权限一项本身就置灰（成员守卫作答）。按加锁前的原始选项判断，
    // 负责人编排把权限锁住时不会把终端成员误当成卡片成员。
    const cardRunOf = fields => current.kind === 'codeagent' && !!fields.find(field => field.key === 'permissionMode')?.disabled;
    state.cardRun = cardRunOf(result.fields);
    // 因别的选择变得不可选的详细项（如切回卡片后权限档置灰）不保留旧值，与详细配置同一口径：
    // 按 lockFields 之前的原始选项判断，负责人模式锁住的权限不算（否则点开看一眼就抹掉了原来的选择）。
    // 终端方式的 CodeAgent 不用「讨论群里允许改文件」（权限档直接生效），一并清掉。
    const drop = new Set(result.fields.filter(field => field.scope === detailModal.FIELD_SCOPES.detail && field.disabled
      && current.detail && field.key in current.detail).map(field => field.key));
    if (current.kind === 'codeagent' && !state.cardRun && current.detail && 'memberWritable' in current.detail) drop.add('memberWritable');
    if (drop.size) {
      const detail = { ...current.detail };
      for (const key of drop) delete detail[key];
      const next = { ...current };
      if (Object.keys(detail).length) next.detail = detail; else delete next.detail;
      adapter.setSlot(state.index, next);
      const now = spec();
      result = wc().memberLaunchFields(now.kind, selection(now));
      state.cardRun = cardRunOf(result.fields);
    }
    let fields = detailModal.lockFields(result.fields, { mode: 'create', lockPermission: !!adapter.lockPermission?.() });
    // 开发 / 负责人模式：CodeAgent 成员建群时统一放开可写，单独的「讨论群里允许改文件」不再给；终端成员也不给。
    if (writableMode() || !state.cardRun) fields = fields.filter(field => field.key !== 'memberWritable');
    state.fields = fields;
  }

  // 读该 AI 的模型目录与号池（与新建会话同一个读取函数）。读取中右栏照常可用，模型一行显示进度和已用秒数。
  function load() {
    const current = spec();
    if (!state || !current) return;
    const token = state.loadToken = (state.loadToken || 0) + 1;
    state.loading = true; state.loadError = ''; state.loadStarted = Date.now();
    recompute();
    clearInterval(state.tick);
    state.tick = setInterval(() => { if (state && state.loading) paintLoading(); }, 500);
    const finish = error => {
      if (!state || state.loadToken !== token) return;
      state.loading = false; clearInterval(state.tick);
      state.loadError = error ? (error.message || String(error)) : '';
      recompute(); paint();
    };
    const timer = setTimeout(() => finish(new Error('读取模型列表超过 20 秒没有返回，先用已有清单；可以关掉再点开重试')), 20000);
    Promise.resolve(wc().loadMemberLaunchState ? wc().loadMemberLaunchState(current.kind) : null)
      .then(() => { clearTimeout(timer); finish(null); }, error => { clearTimeout(timer); finish(error); });
  }

  function onControl(event) {
    if (!state) return;
    const target = event.target;
    let key = '', value;
    const seg = target.closest && target.closest('[data-gmd-value]');
    if (event.type === 'click' && seg && !seg.disabled) { key = seg.closest('[data-gmd-key]').dataset.gmdKey; value = seg.dataset.gmdValue; }
    else if (event.type === 'change' && target.dataset && target.dataset.gmdKey) {
      key = target.dataset.gmdKey; value = target.type === 'checkbox' ? target.checked : target.value;
    }
    if (!key) return;
    const field = state.fields.find(item => item.key === key);
    if (!field || field.disabled) return;
    const values = editableValues(state.fields);
    values[key] = value;
    const next = detailModal.applyFieldValues(spec(), state.fields, values);
    adapter.setSlot(state.index, next);
    recompute(); paint();
    focusTarget(overlay, key)?.focus?.();
  }

  function segHtml(field, table) {
    const options = (field.options || []).filter(option => !option.hidden);
    return `<div class="lcc-seg lc-f1-seg" role="radiogroup" data-gmd-key="${esc(field.key)}" aria-label="${esc(field.label)}">${options.map(option => {
      const on = String(option.value) === String(field.value);
      const title = [option.label, table && table[option.value] ? table[option.value][1] : '', option.title || ''].filter(Boolean).join('：');
      return `<button type="button" role="radio" aria-checked="${on}" data-gmd-value="${esc(option.value)}"${field.disabled || option.disabled ? ' disabled' : ''} title="${esc(title)}">${esc(segText(field, option, table))}</button>`;
    }).join('')}</div>`;
  }
  function selectHtml(field, cls = '') {
    return `<select class="gmd-select ${cls}" data-gmd-key="${esc(field.key)}" aria-label="${esc(field.label)}"${field.disabled ? ' disabled' : ''}>${(field.options || []).map(option =>
      `<option value="${esc(option.value)}"${String(option.value) === String(field.value) ? ' selected' : ''}${option.disabled ? ' disabled' : ''}${option.title ? ` title="${esc(option.title)}"` : ''}>${esc(option.label)}</option>`).join('')}</select>`;
  }
  function checkHtml(field) {
    return `<label class="gmd-check"${field.hint ? ` title="${esc(field.hint)}"` : ''}><input type="checkbox" data-gmd-key="${esc(field.key)}"${field.value ? ' checked' : ''}${field.disabled ? ' disabled' : ''}> ${esc(field.checkLabel || field.label)}</label>`;
  }
  // 普通字段：选项少且短时画成分段按钮（与新建会话一致），否则下拉。
  function controlHtml(field, table) {
    if (field.type === 'check') return checkHtml(field);
    const options = field.options || [];
    const short = options.length >= 1 && options.length <= 6 && options.every(option => segText(field, option, table).length <= 10);
    return short ? segHtml(field, table) : selectHtml(field);
  }
  const row = (key, label, content) => `<div class="lc-f1-row" data-gmd-row="${key}"><span class="lc-f1-lbl">${esc(label)}</span><div class="lc-f1-cell">${content}</div></div>`;

  function loadingText() {
    const sec = Math.max(0, Math.round((Date.now() - (state.loadStarted || Date.now())) / 1000));
    return `正在读取模型列表… 已用 ${sec} 秒`;
  }
  function paintLoading() {
    const el = overlay && overlay.querySelector('.gmd-loading-text');
    if (el) el.textContent = loadingText();
  }

  function paintLeft(current) {
    const slots = adapter.slots();
    const kinds = adapter.kinds();
    const html = kinds.map(kind => {
      const meta = f1.KIND_META[kind === 'deepseek-acp' ? 'deepseek' : kind] || { name: adapter.label(kind) };
      const available = adapter.available(kind);
      const missing = available === false;
      const on = current && current.kind === kind;
      const sub = missing ? '还没装 · 去新建会话安装' : (meta.sub || adapter.sub?.(kind) || '');
      return `<button type="button" class="new-session-option${on ? ' selected' : ''}${missing ? ' gmd-missing' : ''}" role="radio" aria-checked="${on}" data-gmd-kind="${esc(kind)}"${missing ? ` aria-disabled="true" title="${esc(MISSING_TITLE)}"` : ''}>`
        + `<img class="ai-logo" src="${esc(adapter.logo(kind))}" alt=""><span class="lc-f1-row-text"><strong>${esc(meta.name || adapter.label(kind))}</strong><small>${esc(sub)}</small></span>`
        + `<span class="lc-f1-row-end">${on ? '<span class="lc-f1-dot ok"></span>' : ''}</span></button>`;
    }).join('');
    const list = overlay.querySelector('.gmd-kinds');
    if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
    overlay.querySelector('.gmd-left-foot').textContent = `群聊支持这 ${kinds.length} 种；Kimi 等在「新建会话」单独用。`;
    return slots;
  }

  function paint() {
    if (!state || !overlay) return;
    const slots = adapter.slots();
    const current = spec();
    if (!current) { close(); return; }
    paintLeft(current);
    const i = state.index;
    const kind = current.kind;
    const lead = adapter.leadIndex?.() === i;
    overlay.querySelector('.gmd-no').textContent = NO[i] || String(i + 1);
    overlay.querySelector('.gmd-logo').src = adapter.logo(kind);
    overlay.querySelector('#gmd-name').textContent = (f1.KIND_META[kind === 'deepseek-acp' ? 'deepseek' : kind] || {}).name || adapter.label(kind);
    overlay.querySelector('.gmd-sub').textContent = lead ? `第 ${i + 1} 位 / 共 ${slots.length} 位 · 👑 队长 · 改完自动保存` : `第 ${i + 1} 位 / 共 ${slots.length} 位 · 改完自动保存`;
    overlay.querySelector('[data-gmd-nav="-1"]').disabled = i <= 0;
    overlay.querySelector('[data-gmd-nav="1"]').disabled = i >= slots.length - 1;
    const dup = overlay.querySelector('.gmd-dup');
    dup.disabled = slots.length >= (adapter.max || 8);
    dup.title = dup.disabled ? `最多 ${adapter.max || 8} 位成员` : '按这一位的配置再加一位';
    const remove = overlay.querySelector('.gmd-remove');
    remove.hidden = i < 1;
    const byKey = key => state.fields.find(field => field.key === key);
    const rows = [];
    // 模型
    const model = byKey('model');
    const loading = state.loading
      ? `<span class="gmd-loading" role="status"><span class="gmd-bar" aria-hidden="true"></span><span class="gmd-loading-text">${esc(loadingText())}</span></span>` : '';
    const loadError = state.loadError ? `<small class="gmd-note bad" role="status">${esc(state.loadError)}</small>` : '';
    rows.push(row('model', '模型', (model ? selectHtml(model, 'gmd-model') : '<span class="gmd-muted">沿用这个工具当前的模型</span>') + loading + loadError));
    // 文件夹：沿用群的工作文件夹（在群聊页改）
    const dir = adapter.folder();
    rows.push(row('dir', '工作目录', `<div class="lc-f1-sel gmd-dir" title="${esc(dir.path || '')}"><span class="lc-f1-folder" aria-hidden="true"></span><b>${esc(dir.path || dir.label)}</b><small>沿用群的工作文件夹 · 在群聊页改</small></div>`));
    // 运行方式
    const run = byKey('codeagentRunMode') || byKey('cardRunMode');
    rows.push(row('run', '运行方式', run ? segHtml(run, RUN_TABLE) + (run.hint ? `<small class="gmd-note">${esc(run.hint)}</small>` : '')
      : '<span class="gmd-muted">跟随全局运行设置（这种 AI 在群里不单独选）</span>'));
    // 权限（含讨论群可写）
    const perm = byKey('permissionMode');
    const writable = byKey('memberWritable');
    const cardRun = !!state.cardRun;
    let permHtml = '';
    if (perm) {
      const shown = kind === 'codeagent' && cardRun
        ? { ...perm, options: [{ value: '', label: writableMode() ? '跟随群设置（可写）' : (current.detail?.memberWritable ? '可写（已单独放开）' : '只读（讨论群）') }], value: '' }
        : { ...perm, options: (perm.options || []).map(option => option.value === '' ? { ...option, label: `跟随群设置 · ${option.label.replace(/^群聊默认 · /, '')}` } : option) };
      permHtml = controlHtml(shown, f1.PERMISSION_TEXT);
      const note = permissionNote(perm, { kind, writableMode: writableMode(), cardRun, writableChecked: current.detail?.memberWritable === true });
      if (writable) permHtml += checkHtml({ ...writable, hint: '', checkLabel: '在讨论群里允许改文件与运行命令' });
      if (note) permHtml += `<small class="gmd-note">${esc(note)}</small>`;
    } else {
      permHtml = '<span class="gmd-muted">跟随群聊设置</span>';
    }
    rows.push(row('perm', '权限模式', permHtml));
    // 插件工具（MCP）：与新建会话同一组档位
    const mcp = byKey('mcpProfile');
    if (mcp) {
      const items = (mcp.options || []).map(option => {
        const t = f1.MCP_TEXT[option.value] || [option.label, ''];
        const on = String(option.value) === String(mcp.value);
        return `<button type="button" class="lc-f1-mcp-item${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-gmd-value="${esc(option.value)}"${option.disabled ? ' disabled' : ''} title="${esc(t[0] + (t[1] ? '：' + t[1] : ''))}"><span class="lc-f1-radio" aria-hidden="true"></span><b>${esc(t[0])}</b><small>${esc(t[1])}</small></button>`;
      }).join('');
      rows.push(row('mcp', 'MCP 工具', `<div class="lc-f1-mcp-list gmd-mcp" role="radiogroup" aria-label="MCP 工具" data-gmd-key="mcpProfile">${items}</div>`));
    } else {
      rows.push(row('mcp', 'MCP 工具', '<span class="gmd-muted">这种 AI 用它自己的插件配置；公司常驻工具按版本自动加载。</span>'));
    }
    const rowsEl = overlay.querySelector('.gmd-rows');
    const rowsHtml = rows.join('');
    if (rowsEl.dataset.html !== rowsHtml) { rowsEl.innerHTML = rowsHtml; rowsEl.dataset.html = rowsHtml; }
    const extra = state.fields.filter(field => !MAIN_KEYS.has(field.key));
    const moreBtn = overlay.querySelector('.gmd-more-btn');
    moreBtn.hidden = !extra.length;
    moreBtn.textContent = `更多设置 ${state.more ? '▴' : '▾'}`;
    moreBtn.setAttribute('aria-expanded', String(!!state.more));
    const more = overlay.querySelector('.gmd-more');
    more.hidden = !state.more || !extra.length;
    const moreHtml = extra.map(field => row(field.key, field.label, controlHtml(field, null) + (field.hint && field.type !== 'check' ? `<small class="gmd-note">${esc(field.hint)}</small>` : ''))).join('');
    if (more.dataset.html !== moreHtml) { more.innerHTML = moreHtml; more.dataset.html = moreHtml; }
  }

  function setStatus(text) {
    const el = overlay && overlay.querySelector('.gmd-status');
    if (el) el.textContent = text || '';
  }

  function keyListener(event) {
    if (!state || event.key !== 'Escape') return;
    // 下拉自己的弹层开着时先交给它收起。
    if (document.querySelector('.launch-select-popover:not([hidden])')) return;
    event.preventDefault(); event.stopPropagation();
    close();
  }

  function open(index) {
    if (!adapter.slots()[index]) return;
    ensure();
    if (!state) document.defaultView.addEventListener('keydown', keyListener, true);
    state = { index, fields: [], more: false };
    overlay.hidden = false;
    setStatus('');
    load();
    paint();
    overlay.querySelector('.new-session-option.selected, .gmd-done')?.focus?.();
  }

  function close() {
    if (!state) return;
    clearInterval(state.tick);
    state = null;
    document.defaultView.removeEventListener('keydown', keyListener, true);
    if (overlay) overlay.hidden = true;
    adapter.onClose?.();
  }

  return { open, close, isOpen: () => !!state, index: () => (state ? state.index : -1), refresh: () => { if (state) { recompute(); paint(); } } };
}

module.exports = { createGroupMemberDialog, segText, editableValues, focusTarget, MAIN_KEYS };
