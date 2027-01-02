'use strict';

// 设置页「模型池总览」独立视图（#3594 / #3298 / #3264 / #3549）：
// - 只读聚合当前所有工具与渠道的可用模型、来源、状态、默认模型与上下文上限，绝不修改任何 CLI 独立配置；
// - 支持按工具/来源筛选、关键词搜索、一键设为默认、内联设置或清空自定义上下文窗口（4,096 ～ 2,000,000）；
// - CodeAgent 分组仅在存在只读 Credit 数据时展示余量与忙闲胶囊，无数据时静默隐藏。

const {
  formatContextWindow,
  parseContextWindowOverride,
  setRuntimeContextOverrides,
} = require('../core/unified-model-pool');
const { creditBadgeHtml } = require('./codeagent-credit-status');

const DEFAULT_VISIBLE_MODELS = 5;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function modelRowKey(provider, modelId) {
  return `${String(provider || '').toLowerCase()}\u0000${String(modelId || '').toLowerCase()}`;
}

function formatInputValue(tokens) {
  if (!Number.isInteger(tokens) || tokens <= 0) return '';
  if (tokens % 1000000 === 0) return `${tokens / 1000000}M`;
  if (tokens % 1000 === 0) return `${tokens / 1000}K`;
  return String(tokens);
}

function renderUnifiedModelPoolHtml(snapshot, state = {}) {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  const activeGroup = state.activeGroup || 'all';
  const query = String(state.query || '').trim().toLowerCase();
  const expanded = state.expandedGroups instanceof Set ? state.expandedGroups : new Set();
  const busyKeys = state.busyKeys instanceof Set ? state.busyKeys : new Set();
  const rowErrors = state.rowErrors instanceof Map ? state.rowErrors : new Map();
  const draftInputs = state.draftInputs instanceof Map ? state.draftInputs : new Map();

  const summary = snapshot?.summary || { totalGroups: groups.length, totalModels: 0, overriddenCount: 0 };
  const summaryParts = [
    `${summary.totalGroups || 0} 个来源`,
    `${summary.totalModels || 0} 个模型`,
  ];
  if (summary.overriddenCount > 0) summaryParts.push(`已自定义上下文 ${summary.overriddenCount} 项`);

  const filterButtons = [
    `<button type="button" class="ump-filter-btn${activeGroup === 'all' ? ' is-active' : ''}" data-ump-group="all" aria-pressed="${activeGroup === 'all'}">全部</button>`,
    ...groups.map(g => {
      const selected = activeGroup === g.id;
      return `<button type="button" class="ump-filter-btn${selected ? ' is-active' : ''}" data-ump-group="${escapeHtml(g.id)}" aria-pressed="${selected}">${escapeHtml(g.label)}<span>${g.modelCount}</span></button>`;
    }),
  ].join('');

  const visibleGroups = groups
    .filter(g => activeGroup === 'all' || g.id === activeGroup)
    .map(g => {
      const filteredModels = !query
        ? g.models
        : g.models.filter(m =>
            String(m.label || '').toLowerCase().includes(query)
            || String(m.modelId || '').toLowerCase().includes(query)
            || String(g.label || '').toLowerCase().includes(query)
            || String(m.sourceLabel || '').toLowerCase().includes(query));
      return { ...g, filteredModels };
    })
    .filter(g => !query || g.filteredModels.length > 0);

  let bodyHtml = '';
  if (state.loading && !snapshot) {
    bodyHtml = '<div class="ump-empty" role="status">正在读取模型池…</div>';
  } else if (state.error && !groups.length) {
    bodyHtml = `<div class="ump-empty is-error" role="alert">${escapeHtml(state.error)}</div>`;
  } else if (!visibleGroups.length) {
    bodyHtml = `<div class="ump-empty" role="status">${query ? '没有匹配的模型' : '暂未发现可用模型'}</div>`;
  } else {
    bodyHtml = visibleGroups.map(g => {
      const isExpanded = expanded.has(g.id) || !!query || activeGroup !== 'all';
      const list = g.filteredModels || [];
      const shown = isExpanded ? list : list.slice(0, DEFAULT_VISIBLE_MODELS);
      const hiddenCount = Math.max(0, list.length - shown.length);
      const creditHtml = g.credit ? creditBadgeHtml(g.credit) : '';

      const rowsHtml = shown.length
        ? shown.map(m => {
            const key = modelRowKey(m.provider, m.modelId);
            const busyDefault = busyKeys.has(`default:${key}`);
            const busyCtx = busyKeys.has(`ctx:${key}`);
            const rowErr = rowErrors.get(key) || '';
            const showId = String(m.label || '').toLowerCase() !== String(m.modelId || '').toLowerCase();
            const effectiveText = m.effectiveContextWindow ? formatContextWindow(m.effectiveContextWindow) : '未知';
            const builtinPlaceholder = m.builtinContextWindow ? `默认 ${formatContextWindow(m.builtinContextWindow)}` : '自定义上限';
            const inputVal = draftInputs.has(key)
              ? draftInputs.get(key)
              : (m.overrideContextWindow ? formatInputValue(m.overrideContextWindow) : '');
            const ctxBadge = m.hasOverride
              ? `<span class="ump-ctx-value is-custom" title="自定义上下文上限 ${Number(m.overrideContextWindow).toLocaleString()} tokens">${escapeHtml(effectiveText)}</span>`
              : `<span class="ump-ctx-value" title="${m.builtinContextWindow ? `内置上下文 ${Number(m.builtinContextWindow).toLocaleString()} tokens` : '上下文窗口未知'}">${escapeHtml(effectiveText)}</span>`;

            const defaultBtn = m.canSetDefault
              ? (m.isDefault
                ? '<button type="button" class="ump-btn is-current" disabled>当前默认</button>'
                : `<button type="button" class="ump-btn" data-ump-action="set-default" data-ump-kind="${escapeHtml(g.kind)}" data-ump-model="${escapeHtml(m.modelId)}"${busyDefault ? ' disabled' : ''}>${busyDefault ? '保存中…' : '设为默认'}</button>`)
              : '';
            const resetBtn = m.hasOverride
              ? `<button type="button" class="ump-btn ump-btn-ghost" data-ump-action="reset-context" data-ump-provider="${escapeHtml(m.provider)}" data-ump-model="${escapeHtml(m.modelId)}"${busyCtx ? ' disabled' : ''}>恢复默认</button>`
              : '';
            const statusClass = m.status === 'unavailable' || m.status === 'upgrade-required' ? ' is-warn' : '';
            return `<div class="ump-row" data-ump-provider="${escapeHtml(m.provider)}" data-ump-model="${escapeHtml(m.modelId)}">
              <div class="ump-col-name">
                <div class="ump-model-title">
                  <span class="ump-model-label" title="${escapeHtml(m.modelId)}">${escapeHtml(m.label)}</span>
                  ${m.isDefault ? '<span class="ump-tag is-default">默认</span>' : ''}
                  ${m.status !== 'available' ? `<span class="ump-tag${statusClass}" title="${escapeHtml(m.statusNote || m.statusLabel)}">${escapeHtml(m.statusLabel)}</span>` : ''}
                </div>
                ${showId ? `<div class="ump-model-id">${escapeHtml(m.modelId)}</div>` : ''}
              </div>
              <div class="ump-col-ctx">
                ${ctxBadge}
                <div class="ump-ctx-editor">
                  <input type="text" class="ump-ctx-input" value="${escapeHtml(inputVal)}" placeholder="${escapeHtml(builtinPlaceholder)}" aria-label="自定义上下文窗口" spellcheck="false" autocomplete="off" data-ump-ctx-input data-ump-provider="${escapeHtml(m.provider)}" data-ump-model="${escapeHtml(m.modelId)}"${rowErr ? ' aria-invalid="true"' : ''}>
                  <button type="button" class="ump-btn ump-btn-ghost" data-ump-action="save-context" data-ump-provider="${escapeHtml(m.provider)}" data-ump-model="${escapeHtml(m.modelId)}"${busyCtx ? ' disabled' : ''}>${busyCtx ? '保存中…' : '应用'}</button>
                  ${resetBtn}
                </div>
                ${rowErr ? `<div class="ump-row-error" role="alert">${escapeHtml(rowErr)}</div>` : ''}
              </div>
              <div class="ump-col-actions">${defaultBtn}</div>
            </div>`;
          }).join('')
        : '<div class="ump-group-empty">暂无已读取的模型，沿用工具本机配置</div>';

      const moreHtml = hiddenCount > 0
        ? `<button type="button" class="ump-more-btn" data-ump-expand="${escapeHtml(g.id)}">展开其余 ${hiddenCount} 个模型</button>`
        : (expanded.has(g.id) && !query && activeGroup === 'all' && list.length > DEFAULT_VISIBLE_MODELS
          ? `<button type="button" class="ump-more-btn" data-ump-collapse="${escapeHtml(g.id)}">收起</button>`
          : '');

      return `<section class="ump-group" data-ump-group-card="${escapeHtml(g.id)}">
        <header class="ump-group-head">
          <div class="ump-group-title">
            <strong>${escapeHtml(g.label)}</strong>
            <span class="ump-source-pill">${escapeHtml(g.sourceLabel || '')}</span>
            <span class="ump-status-pill" data-state="${escapeHtml(g.status || 'configured')}">${escapeHtml(g.statusLabel || '')}</span>
          </div>
          <div class="ump-group-right">${creditHtml}</div>
        </header>
        <div class="ump-rows">${rowsHtml}</div>
        ${moreHtml}
      </section>`;
    }).join('');
  }

  return `<div class="ump-shell">
    <div class="ump-head">
      <div class="ump-head-title">
        <h4>模型池总览</h4>
        <span class="ump-info-icon" title="只读聚合各工具当前已配置的模型，绝不覆盖任何 CLI 独立配置。自定义上下文窗口仅存于 Hub 本地偏好，留空即可恢复内置默认值。">ⓘ</span>
        <span class="ump-summary">${escapeHtml(summaryParts.join(' · '))}</span>
      </div>
      <div class="ump-head-actions">
        <input type="search" class="ump-search" value="${escapeHtml(state.query || '')}" placeholder="搜索模型或来源…" aria-label="搜索模型池" data-ump-search>
        <button type="button" class="ump-btn" data-ump-action="refresh"${state.loading ? ' disabled' : ''}>${state.loading ? '刷新中…' : '刷新'}</button>
      </div>
    </div>
    <div class="ump-filters" role="group" aria-label="按工具筛选">${filterButtons}</div>
    ${state.notice ? `<div class="ump-notice" role="status">${escapeHtml(state.notice)}</div>` : ''}
    <div class="ump-body">${bodyHtml}</div>
  </div>`;
}

function createUnifiedModelPoolPanel({ document, root, ipcRenderer, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  if (!document || !root || !ipcRenderer) return null;
  let snapshot = null;
  let noticeTimer = null;
  const state = {
    loading: false,
    error: '',
    notice: '',
    activeGroup: 'all',
    query: '',
    expandedGroups: new Set(),
    busyKeys: new Set(),
    rowErrors: new Map(),
    draftInputs: new Map(),
  };

  function showNotice(text) {
    state.notice = text || '';
    clearTimeoutFn(noticeTimer);
    if (state.notice) {
      noticeTimer = setTimeoutFn(() => {
        state.notice = '';
        // 只移除提示节点，绝不全量重建 root.innerHTML，避免打断用户在其他模型输入框里的草稿与焦点。
        const node = root.querySelector?.('.ump-notice');
        if (node) {
          if (typeof node.remove === 'function') node.remove();
          else node.hidden = true;
        }
      }, 3500);
    }
  }

  function render() {
    const activeEl = document.activeElement;
    const isSearch = activeEl?.dataset?.umpSearch !== undefined && root.contains(activeEl);
    const isCtxInput = activeEl?.dataset?.umpCtxInput !== undefined && root.contains(activeEl);
    const focusProvider = isCtxInput ? activeEl.dataset.umpProvider : '';
    const focusModel = isCtxInput ? activeEl.dataset.umpModel : '';
    const selStart = (isSearch || isCtxInput) ? activeEl.selectionStart : null;
    const selEnd = (isSearch || isCtxInput) ? activeEl.selectionEnd : null;
    root.innerHTML = renderUnifiedModelPoolHtml(snapshot, state);
    let restoreEl = null;
    if (isSearch) {
      restoreEl = root.querySelector?.('[data-ump-search]') || null;
    } else if (isCtxInput && focusProvider && focusModel && typeof root.querySelectorAll === 'function') {
      const inputs = root.querySelectorAll('[data-ump-ctx-input]') || [];
      restoreEl = [...inputs].find(el => el.dataset?.umpProvider === focusProvider && el.dataset?.umpModel === focusModel) || null;
    }
    if (restoreEl && typeof restoreEl.focus === 'function') {
      restoreEl.focus({ preventScroll: true });
      if (typeof selStart === 'number' && typeof restoreEl.setSelectionRange === 'function') {
        try { restoreEl.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }

  async function refresh() {
    if (state.loading) return snapshot;
    state.loading = true;
    state.error = '';
    render();
    try {
      const res = await ipcRenderer.invoke('model-pool:snapshot');
      if (res && res.ok) {
        snapshot = res;
        if (res.overrides) setRuntimeContextOverrides(res.overrides);
      } else {
        state.error = res?.error || '读取模型池失败';
      }
    } catch (error) {
      state.error = error && error.message ? error.message : '读取模型池失败';
    } finally {
      state.loading = false;
      render();
    }
    return snapshot;
  }

  async function applyContextOverride(provider, modelId, rawValue) {
    const key = modelRowKey(provider, modelId);
    const draftStr = rawValue === null || rawValue === undefined ? '' : String(rawValue);
    let parsed;
    try {
      parsed = parseContextWindowOverride(rawValue);
      state.rowErrors.delete(key);
    } catch (error) {
      // 校验失败时保留草稿值，让用户就地修改而不必重打。
      state.draftInputs.set(key, draftStr);
      state.rowErrors.set(key, error.message);
      render();
      return { ok: false, error: error.message };
    }
    const busyTag = `ctx:${key}`;
    state.busyKeys.add(busyTag);
    render();
    try {
      const res = await ipcRenderer.invoke('model-pool:set-context-override', {
        provider,
        modelId,
        contextWindow: parsed,
      });
      if (!res || !res.ok) {
        state.draftInputs.set(key, draftStr);
        state.rowErrors.set(key, res?.error || '保存失败');
        return { ok: false, error: res?.error || '保存失败' };
      }
      state.draftInputs.delete(key);
      state.rowErrors.delete(key);
      if (res.overrides) setRuntimeContextOverrides(res.overrides);
      showNotice(parsed === null ? '已恢复内置上下文上限' : `已设置上下文上限为 ${formatContextWindow(parsed)}`);
      await refresh();
      return { ok: true, contextWindow: parsed };
    } catch (error) {
      const msg = error && error.message ? error.message : '保存失败';
      state.draftInputs.set(key, draftStr);
      state.rowErrors.set(key, msg);
      return { ok: false, error: msg };
    } finally {
      state.busyKeys.delete(busyTag);
      render();
    }
  }

  async function setDefaultModel(kind, modelId) {
    const group = (snapshot?.groups || []).find(g => g.kind === kind);
    const key = modelRowKey(group?.provider || kind, modelId);
    const busyTag = `default:${key}`;
    state.busyKeys.add(busyTag);
    render();
    try {
      const available = group ? group.models.map(m => m.modelId) : null;
      const res = await ipcRenderer.invoke('model-pool:set-default-model', { kind, modelId, available });
      if (!res || !res.ok) {
        showNotice(`设置默认模型失败：${res?.error || '未知原因'}`);
        return { ok: false, error: res?.error || '未知原因' };
      }
      showNotice(`已将 ${modelId} 设为默认模型`);
      await refresh();
      return { ok: true };
    } catch (error) {
      const msg = error && error.message ? error.message : '未知原因';
      showNotice(`设置默认模型失败：${msg}`);
      return { ok: false, error: msg };
    } finally {
      state.busyKeys.delete(busyTag);
      render();
    }
  }

  if (!root._umpBound) {
    root._umpBound = true;
    root.addEventListener('click', (event) => {
      const target = event.target?.closest?.('[data-ump-action], [data-ump-group], [data-ump-expand], [data-ump-collapse]');
      if (!target || !root.contains(target)) return;
      if (target.dataset.umpGroup) {
        state.activeGroup = target.dataset.umpGroup;
        render();
        return;
      }
      if (target.dataset.umpExpand) {
        state.expandedGroups.add(target.dataset.umpExpand);
        render();
        return;
      }
      if (target.dataset.umpCollapse) {
        state.expandedGroups.delete(target.dataset.umpCollapse);
        render();
        return;
      }
      const action = target.dataset.umpAction;
      if (action === 'refresh') {
        void refresh();
        return;
      }
      if (action === 'set-default') {
        void setDefaultModel(target.dataset.umpKind, target.dataset.umpModel);
        return;
      }
      if (action === 'save-context') {
        const row = target.closest('.ump-row');
        const input = row?.querySelector('[data-ump-ctx-input]');
        void applyContextOverride(target.dataset.umpProvider, target.dataset.umpModel, input ? input.value : '');
        return;
      }
      if (action === 'reset-context') {
        void applyContextOverride(target.dataset.umpProvider, target.dataset.umpModel, null);
      }
    });

    root.addEventListener('input', (event) => {
      const target = event.target;
      if (target?.dataset?.umpSearch !== undefined) {
        state.query = target.value || '';
        render();
        return;
      }
      if (target?.dataset?.umpCtxInput !== undefined) {
        const key = modelRowKey(target.dataset.umpProvider, target.dataset.umpModel);
        state.draftInputs.set(key, target.value || '');
      }
    });

    root.addEventListener('keydown', (event) => {
      const target = event.target;
      if (event.key === 'Enter' && target?.dataset?.umpCtxInput !== undefined) {
        event.preventDefault();
        void applyContextOverride(target.dataset.umpProvider, target.dataset.umpModel, target.value);
      }
    });
  }

  render();
  return {
    refresh,
    render,
    applyContextOverride,
    setDefaultModel,
    getSnapshot: () => snapshot,
  };
}

module.exports = {
  renderUnifiedModelPoolHtml,
  createUnifiedModelPoolPanel,
  DEFAULT_VISIBLE_MODELS,
};
