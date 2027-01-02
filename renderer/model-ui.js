'use strict';

const {
  canSwitchInSession,
  modelOptionsFor,
  modelSwitchStrategy,
} = require('../core/model-options.js');
// 档位说明文案复用 Codex 模型目录那份，不在 UI 层再拄一份。
const { EFFORT_DESCRIPTIONS } = require('../core/codex-model-catalog.js');
// 版本比较同样复用发现模块那份，避免 UI 层自己写一个会把 2.1.9 判成大于 2.1.280 的比较。
const { compareCliVersions } = require('../core/claude-model-discovery.js');
const { speedControl } = require('../core/session-speed.js');

// 菜单只显示整数 K；整百万用 M。精确 token 数仍保留在悬停提示中。
function formatContextWindow(value) {
  const tokens = Number(value);
  if (!Number.isFinite(tokens) || tokens <= 0) return '上下文未知';
  const thousands = Math.round(tokens / 1000);
  if (thousands >= 1000 && thousands % 1000 === 0) return `${thousands / 1000}M`;
  return tokens < 1000 ? String(Math.round(tokens)) : `${thousands}K`;
}

function modelPickerIdText(option) {
  if (option.disabled && option.upgradeTo) return `需 ${option.upgradeTo}+`;
  // CodeAgent 配置里自配、账号清单还没读到的模型（core/codeagent-models.js settingsProviderModels）：标「自配」，不重复写一遍模型名。
  if (option.source === 'settings') return '自配';
  if (option.provider && String(option.label).toLowerCase().startsWith(String(option.id).toLowerCase() + ' · ')) return '';
  return String(option.label).toLowerCase() === String(option.id).toLowerCase() ? '' : option.id;
}

// Map a model id to a CSS family class for badge coloring.
function modelClass(id) {
  if (!id) return '';
  const s = id.toLowerCase();
  if (s.includes('opus')) return 'opus';
  if (s.includes('fable')) return 'fable';
  if (s.includes('sonnet')) return 'sonnet';
  if (s.includes('haiku')) return 'haiku';
  if (s.includes('gemini')) return 'gemini';
  if (s.startsWith('chatgpt-web/')) return 'codex';
  if (s.includes('codex') || s.includes('gpt-5') || s.includes('o3') || s.includes('o4-mini')) return 'codex';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('qwen')) return 'qwen';
  if (s.includes('minimax')) return 'minimax';
  // 公司 Code Agent 的 GLM（GLM-5.2-WX-Auto 等）用它自己的样式，不算智谱 ZCode。
  if (s.includes('-wx')) return 'codeagent';
  if (s.includes('glm')) return 'glm';
  if (s.includes('kimi') || s === 'k3') return 'kimi';
  return '';
}

// Short label for the sidebar badge. display_name is already compact
// ("Opus 4.6 (1M context)"); we strip the parenthetical to keep the pill slim.
function modelShort(m) {
  if (!m) return '';
  const web = require('../core/chatgpt-web-models').chatgptWebRoute(m.id);
  if (web) return web.label;
  const dn = m.displayName || '';
  if (dn) return dn.replace(/\s*\(.*?\)\s*$/, '').trim();
  const id = (m.id || '').toLowerCase();
  if (id.includes('opus')) return 'Opus';
  if (id.includes('fable')) return 'Fable';
  if (id.includes('sonnet')) return 'Sonnet';
  if (id.includes('haiku')) return 'Haiku';
  if (id.includes('gemini')) return id.replace(/^gemini-/, 'Gemini ').replace(/-/g, ' ');
  if (id.includes('codex')) return 'Codex';
  if (id.includes('deepseek')) return 'DS';
  if (id.includes('kimi') || id === 'k3') return 'Kimi K3';
  return m.id || '';
}

const EFFORT_RANK = Object.freeze({ low: 1, medium: 2, high: 3, xhigh: 4, max: 5, ultra: 6 });

function pickerRows(screen) {
  const rows = [];
  for (const line of String(screen || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(›|>)?\s*(\d+)\.\s+(.+?)\s*$/);
    if (!match) continue;
    rows.push({
      highlighted: !!match[1],
      number: Number(match[2]),
      text: match[3],
    });
  }
  return rows;
}

function reasoningLabelToEffort(label) {
  // 面板会在当前项后面挂 (current)，在默认项后面挂 (default)。
  // 2026-09-07 实测二级面板的行长这样：「Max (current)  For difficult problems…」，
  // 不把 (current) 摘掉就一个档位都认不出来。
  const value = String(label || '')
    .replace(/\s*\((?:default|current)\)/ig, ' ')
    .trim()
    .toLowerCase();
  if (value.startsWith('extra high') || value === 'xhigh') return 'xhigh';
  if (value.startsWith('ultra')) return 'ultra';
  if (value.startsWith('maximum') || value.startsWith('max')) return 'max';
  if (value.startsWith('high')) return 'high';
  if (value.startsWith('medium')) return 'medium';
  if (value.startsWith('low')) return 'low';
  return '';
}

// 光标在**哪一行**，只能从原始行里读，不能从"能认出档位的那些行"里读。
// 2026-09-07 血泪：Codex 的推理面板第 5 行是「More reasoning… (current)」——
// 它不是档位而是二级菜单入口，被过滤掉之后 highlighted 回落到第 1 行 Low，
// 于是方向键从错误的起点开始数。当前档位是 max（Hub 新建 Codex 会话的默认值）
// 时必踩：点 high 实际选成 medium，然后确认超时。
function pickerCursor(rows) {
  return rows.find(row => row.highlighted) || rows[0] || null;
}

function parseCodexModelPicker(screen, localModelIds = []) {
  if (!/Select Model and Effort/i.test(String(screen || ''))) return null;
  const rows = pickerRows(screen);
  const entries = rows.map(row => {
    const local = row.text.split(/\s/)[0];
    const match = localModelIds.some(id => id.toLowerCase() === local.toLowerCase()) ? [local, local]
      : row.text.match(/^((?:gpt-[\w.-]+|o\d[\w.-]*|deepseek-v4-(?:pro|flash)|deepseek-flash))\b/i);
    return match ? { ...row, value: match[1] } : null;
  }).filter(Boolean);
  if (!entries.length) return null;
  return {
    entries,
    rows,
    cursor: pickerCursor(rows),
    highlighted: entries.find(entry => entry.highlighted) || entries[0],
  };
}

// 一级面板：Low / Medium / High / Extra high +（可能有的）「More reasoning…」二级入口。
// max 与 ultra **不在这一页上**，它们在二级菜单里面。
function parseCodexReasoningPicker(screen, modelId = '') {
  const text = String(screen || '');
  if (!/Select Reasoning Level/i.test(text)) return null;
  if (modelId && !text.toLowerCase().includes(String(modelId).toLowerCase())) return null;
  const rows = pickerRows(text);
  const entries = rows.map(row => {
    const value = reasoningLabelToEffort(row.text);
    return value ? { ...row, value } : null;
  }).filter(Boolean);
  if (!entries.length) return null;
  return {
    entries,
    rows,
    cursor: pickerCursor(rows),
    advancedRow: rows.find(row => /more\s+reasoning/i.test(row.text)) || null,
    highlighted: entries.find(entry => entry.highlighted) || entries[0],
  };
}

// 二级面板（「Advanced Reasoning ⚠ Consumes usage limits faster」）：Max / Ultra。
function parseCodexAdvancedReasoningPicker(screen) {
  const text = String(screen || '');
  if (!/Advanced Reasoning/i.test(text)) return null;
  const rows = pickerRows(text);
  const entries = rows.map(row => {
    const value = reasoningLabelToEffort(row.text);
    return value ? { ...row, value } : null;
  }).filter(Boolean);
  if (!entries.length) return null;
  return { entries, rows, cursor: pickerCursor(rows) };
}

function pickerNavigationInput(fromNumber, toNumber) {
  const from = Number(fromNumber);
  const to = Number(toNumber);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return '';
  return (to > from ? '\x1b[B' : '\x1b[A').repeat(Math.abs(to - from));
}

function compatibleEffort(requested, entries, highlighted) {
  const available = (entries || []).map(entry => entry.value).filter(value => EFFORT_RANK[value]);
  if (!available.length) return null;
  const wanted = String(requested || '').toLowerCase();
  if (available.includes(wanted)) return wanted;
  const rank = EFFORT_RANK[wanted];
  if (rank) {
    const compatible = available.filter(value => EFFORT_RANK[value] <= rank);
    if (compatible.length) return compatible.sort((a, b) => EFFORT_RANK[b] - EFFORT_RANK[a])[0];
  }
  return highlighted && available.includes(highlighted.value) ? highlighted.value : available[0];
}

function modelSelectionMatches(actualId, selectedId) {
  const actual = String(actualId || '').replace(/\[1m\]$/i, '').toLowerCase();
  const selected = String(selectedId || '').replace(/\[1m\]$/i, '').toLowerCase();
  if (!actual || !selected) return false;
  if (actual === selected) return true;
  return ['fable', 'opus', 'sonnet', 'haiku'].some(alias => selected === alias && actual.includes(`-${alias}-`));
}

function terminalAcceptsModelCommand(screen, strategy) {
  const lines = String(screen || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (strategy === 'codex-picker') {
    const prompts = lines.filter(line => line.startsWith('›'));
    const last = prompts[prompts.length - 1] || '';
    return /^›\s*Ask Codex to do anything\s*$/i.test(last);
  }
  if (strategy === 'agy-inline') {
    // agy draws its input row as `>` between two rules; earlier `> text` lines are echoes.
    const prompts = lines.filter(line => line.startsWith('>'));
    return /^>\s*$/.test(prompts[prompts.length - 1] || '');
  }
  if (strategy === 'claude-inline') {
    const prompts = lines.filter(line => line.startsWith('❯'));
    const last = prompts[prompts.length - 1] || '';
    return /^❯\s*$/.test(last) || /^❯\s*Try\s+["“].+["”]\s*$/i.test(last);
  }
  return false;
}

function createModelUiController({
  document,
  ipcRenderer,
  sessions,
  terminalPanelEl,
  getActiveSessionId,
  escapeHtml,
  getModelOptions = modelOptionsFor,
  refreshModelCatalog = async () => null,
  getTerminalScreenText = () => '',
  isLiveTerminal = () => true,
  openCommandScreen = null,
  isSessionBusy = session => !!(session && session.status === 'running'),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
  switchTimeoutMs = 7000,
  setTimeoutFn = setTimeout,
  repaintActiveComposer = () => {},
  schedulePersist = () => {},
  openBackstage = null,
}) {
  if (!document) throw new Error('document is required');
  if (!ipcRenderer) throw new Error('ipcRenderer is required');
  if (!sessions) throw new Error('sessions is required');
  if (!terminalPanelEl) throw new Error('terminalPanelEl is required');
  if (typeof getActiveSessionId !== 'function') throw new Error('getActiveSessionId is required');
  if (typeof escapeHtml !== 'function') throw new Error('escapeHtml is required');

  // 模型名在界面上只有一个落点了：composer 底栏那个 chip（T1 挪过去，T2 删掉头部
  // 徽章）。所以这里不再自己造节点，只请 composer 重画一遍 —— 名字、切换中的
  // 「A → B」、点击打开选择器全都是 composer 那一处画完的，两份 DOM 必然分叉。
  function updateActiveModelChip() {
    const activeSessionId = getActiveSessionId();
    const session = activeSessionId ? sessions.get(activeSessionId) : null;
    if (!session) return;
    repaintActiveComposer(session);
  }

  // ---- Model picker dropdown ----
  // Claude accepts an inline model argument. Codex 0.151 uses two native
  // keyboard pickers. Both are driven through the real PTY and confirmed from
  // the live screen before Hub changes its own metadata.
  
  
  let openModelPicker = null; // { el, badge, onDocClick } while a picker is open

  // 点页面其他地方或按 Esc 关下拉（#534）。监听放在捕获阶段的 pointerdown：终端、卡片等区域会在冒泡阶段
  // 拦掉 click，旧的冒泡 click 监听收不到，下拉就关不掉。点下拉自身和触发它的按钮不算「其他地方」，交给它们自己的 click。
  function armPickerDismiss(menu, anchorEl) {
    const onDocClick = event => {
      const t = event.target;
      if (menu.contains(t) || (anchorEl && typeof anchorEl.contains === 'function' && anchorEl.contains(t))) return;
      if (openModelPicker?.el === menu) closeModelPicker();
    };
    // Esc 只关下拉：拦住后续传播，免得同一下 Esc 顺带退出群聊聚焦、对比、时光机等模式
    const onKey = event => { if (event.key === 'Escape' && openModelPicker?.el === menu) { event.preventDefault?.(); event.stopPropagation?.(); closeModelPicker(); anchorEl?.focus?.(); } };
    // 推迟一拍再挂，免得触发这次打开的同一个事件把它立刻关掉
    setTimeoutFn(() => {
      if (openModelPicker?.el !== menu) return;
      document.addEventListener('pointerdown', onDocClick, true);
      document.addEventListener('keydown', onKey, true);
    }, 0);
    return { onDocClick, onKey };
  }
  
  function attachModelPickerHandler(badgeEl, sessionId) {
    if (!badgeEl || badgeEl._modelPickerBound) return;
    badgeEl._modelPickerBound = true;
    badgeEl.classList.add('clickable');
    badgeEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openModelPicker && openModelPicker.badge === badgeEl) {
        closeModelPicker();
        return;
      }
      void showModelPicker(badgeEl, sessionId);
    });
  }

  // 挂载点从头部徽章挪到了 composer 底栏（T1），锚点在窗口底部：
  // 一律往下开会把整个菜单开到窗外。下方放不下就翻到锚点上方。
  // 2026-12-09（反馈「模型菜单最下面两项被挡住」）：以前只在打开时量一次高度，目录读回来、用量补上后菜单变高，
  // 底部就伸出窗口或压到输入栏上；上下都放不下时还会盖住 chip 自己。现在按内容实际高度选上 / 下中放得下的一侧，
  // 都放不下就选空间大的一侧并把高度限制在那一侧（菜单内滚动），内容变高时自动重排（ResizeObserver）。
  function placeMenu(menu, badgeEl) {
    const view = menu.ownerDocument?.defaultView;
    const rect = badgeEl.getBoundingClientRect();
    const chrome = (menu.offsetHeight || 0) - (menu.clientHeight || 0);
    const place = anchoredMenuPlacement({ anchor: rect, contentHeight: (menu.scrollHeight || menu.getBoundingClientRect().height || 0) + Math.max(0, chrome),
      width: menu.getBoundingClientRect().width || 0, viewportWidth: view?.innerWidth || 0, viewportHeight: view?.innerHeight || 0 });
    if (place.maxHeight) menu.style.maxHeight = place.maxHeight + 'px'; else menu.style.removeProperty?.('max-height');
    menu.style.top = place.top + 'px';
    menu.style.left = place.left + 'px';
    menu._placeBadge = badgeEl;
    if (!menu._placeObserver && typeof view?.ResizeObserver === 'function') {
      let last = '';
      menu._placeObserver = new view.ResizeObserver(() => {
        // 菜单关掉后同一个元素可能再次打开（换主题、重开菜单）：断开并清掉，下次 placeMenu 重新挂。
        if (!menu.isConnected) { menu._placeObserver?.disconnect(); menu._placeObserver = null; return; }
        const sig = `${menu.scrollHeight}x${Math.round(menu.getBoundingClientRect().width)}`;
        if (sig !== last && menu._placeBadge) { last = sig; placeMenu(menu, menu._placeBadge); }
      });
    }
    menu._placeObserver?.observe(menu);
    menu.setAttribute?.('role', 'menu');
    for (const item of menu.querySelectorAll?.('.model-picker-item') || []) {
      item.tabIndex = item.classList.contains('disabled') || item.disabled ? -1 : 0;
      item.setAttribute('role', 'menuitem');
      item.setAttribute('aria-disabled', String(item.tabIndex < 0));
    }
    if (!menu._keyboardReady) {
      menu._keyboardReady = true;
      menu.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); closeModelPicker(); badgeEl.focus?.(); return; }
        const items = [...menu.querySelectorAll('.model-picker-item')].filter(item => item.tabIndex === 0);
        const index = items.indexOf(document.activeElement);
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && items.length) {
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next].focus();
        } else if (['Enter',' '].includes(event.key) && index >= 0 && items[index].tagName !== 'BUTTON') {
          event.preventDefault(); items[index].click();
        }
      });
      menu.querySelector?.('.model-picker-item[tabindex="0"]')?.focus?.({ preventScroll:true });
    }
  }

  function menuNote(menu, text, state = 'info') {
    const note = document.createElement('div');
    note.className = 'model-picker-note';
    note.dataset.state = state;
    note.textContent = text;
    menu.appendChild(note);
    return note;
  }

  function codeagentUsageSpan(entry, modelId) {
    if (!entry) return '';
    const usageMenu = require('../core/codeagent-usage-menu.js');
    const model = usageMenu.modelUsage(entry, modelId), hint = usageMenu.usageHint(model);
    return hint ? `<span class="codeagent-model-usage" data-level="${hint.level}" title="${escapeHtml(`读自 CodeAgent /model 菜单 · ${usageMenu.formatAge(Date.now() - (model.at ?? entry.modelsAt ?? entry.at))}`)}">${escapeHtml(hint.text)}</span>` : '';
  }

  // 这个会话的模型下拉里列的那份清单（选择框与「/model 模型名」的核对共用）。
  function sessionModelOptions(session) {
    const kind = session && session.kind ? session.kind : '';
    // CodeAgent：用打开菜单时取回的这个会话所在号的清单（showModelPicker → codeagent:session-models），取不到才用共用列表。
    const ownList = session && Array.isArray(session._codeagentModelOptions) ? session._codeagentModelOptions : null;
    // 公司版自有 API 的清单每项带 route（R49）：会话只能在它实际走的线路里换模型，网关会话只列网关模型，自有接口会话只列它的模型。
    return (session?.companyRoute === 'local' || session?.cliApiProfileId) && Array.isArray(session._localCliModelOptions) && session._localCliModelOptions.length > 0 ? session._localCliModelOptions
      : ownList || require('./launch-model-cards').optionsForSession(getModelOptions(require('../core/chatgpt-web-models').isChatgptWebModel(session?.currentModel?.id) ? 'chatgpt' : kind), session);
  }

  // 结构化会话里「/model 模型名」写入前的核对（真机 A16）：只认下拉清单里可选的模型（按 id 或显示名，不分大小写）
  // 和 Claude Code 自己的别名。这个会话的目录还没真正读到（没打开过模型下拉，只有通用兜底清单）时一律放行（unknown）：
  // 公司反代、自有 API 的自定义名、完整 id、带 [1m] 的全名都不在通用清单里（窄审 P1）。清单外的名字由调用方做「仍要切换」二次确认。
  // 目录按线路区分：订阅、公司反代（companyRoute=local）、自有 API 账号（cliApiProfileId）、不同 Claude 账号各有各的清单。
  // 只有这条线路自己的目录读到过，才按它核对；换了线路或只拿到通用兜底表都算没读到（窄审 P1）。
  const catalogRouteKey = session => [String(session?.kind || '').replace(/-resume$/, ''), session?.companyRoute || '',
    session?.cliApiProfileId || '', session?.claudeProfile || '', session?.claudeConfigDir || ''].join('|');
  const CLAUDE_MODEL_ALIASES = new Set(['default', 'best', 'opus', 'sonnet', 'haiku', 'opusplan', 'opus[1m]', 'sonnet[1m]']);
  function checkModelChoice(sessionId, value) {
    const wanted = String(value || '').trim().toLowerCase();
    if (!wanted) return { ok: false, reason: 'empty' };
    if (CLAUDE_MODEL_ALIASES.has(wanted)) return { ok: true, alias: true };
    const session = sessions.get(sessionId);
    if (!session?._modelCatalogLoadedAt || session._modelCatalogRoute !== catalogRouteKey(session)) return { ok: true, unknown: true };
    const ownRoute = session.companyRoute === 'local' || !!session.cliApiProfileId;
    if (ownRoute && !(Array.isArray(session._localCliModelOptions) && session._localCliModelOptions.length)) return { ok: true, unknown: true };
    let options = [];
    try { options = sessionModelOptions(session) || []; } catch { options = []; }
    if (!options.length) return { ok: true, unknown: true };
    const hit = options.find(opt => String(opt.id || '').toLowerCase() === wanted || String(opt.label || '').toLowerCase() === wanted);
    if (!hit) return { ok: false, reason: 'not-listed' };
    if (hit.unavailable || hit.disabled) return { ok: false, reason: 'unavailable', option: hit };
    return { ok: true, option: hit };
  }

  function renderModelPicker(menu, badgeEl, sessionId, message = null) {
    function routeMenuNote(menu, route) {
      menuNote(menu, route === 'gateway' ? 'API 网关（部门 key）的模型 · 支持会话内切换；换线路请新建会话。'
        : route === 'company' ? '公司模型 · 支持会话内切换；换线路请新建会话。'
          : route === 'api' ? '自有 API 账号的模型 · 支持会话内切换；换线路请新建会话。'
            : route === 'local' ? '本机 CLI 配置里的模型 · 支持会话内切换；换线路请新建会话。' : '自有接口的模型 · 支持会话内切换；换线路请新建会话。');
    }
    if (!menu || menu._removed) return;
    const session = sessions.get(sessionId);
    const kind = session && session.kind ? session.kind : '';
    const options = sessionModelOptions(session);
    const automaticCodeAgent = !!(session && session._codeagentAutomatic && !session.modelConfirmationRequired && !session._codeagentModelRecovery);
    const strategy = automaticCodeAgent ? null : modelSwitchStrategy(kind);
    const currentId = session && session.currentModel ? (session.currentModel.id || '') : '';
    const hasExactCurrent = options.some(option => String(option.id).toLowerCase() === String(currentId).toLowerCase());
    menu.innerHTML = '';
    if (message) menuNote(menu, message.text, message.state);
    if (/^codeagent(?:-resume)?$/.test(kind)) {
      const catalog = session?._codeagentModelCatalog;
      const state = catalog?.state || (options.length ? 'ready' : 'loading');
      if (state === 'loading') menuNote(menu, '正在读取…', 'pending');
      else if (catalog?.error || state === 'failed') {
        menuNote(menu, `读取失败：${catalog.error || '未知错误'}`, 'warning');
        const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'model-picker-item'; retry.textContent = '重新读取';
        retry.addEventListener('click', async () => {
          session._codeagentModelCatalog = { ...catalog, state: 'loading', error: '' };
          renderModelPicker(menu, badgeEl, sessionId);
          try { await ipcRenderer.invoke('codeagent-pool:probe', { id: session.codeagentPoolAccount || 'personal' }); await reloadCodeagentCatalog(sessionId); }
          catch (error) {
            session._codeagentModelCatalog = { ...catalog, state: 'failed', error: error.message };
            renderModelPicker(menu, badgeEl, sessionId);
          }
        });
        menu.appendChild(retry);
      }
    }
    if (options.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'model-picker-empty';
      const route = require('./launch-model-cards').sessionLine(session);
      empty.textContent = /^codeagent(?:-resume)?$/.test(kind) ? '沿用 CLI 当前模型'
        : route ? (route === 'gateway' ? '部门 API key 这边还没有可选的模型。' : route === 'company' ? '公司模型这边还没有可选的模型。'
          : route === 'api' ? '这个 API 账号还没有可选的模型。' : route === 'local' ? '本机 CLI 配置里还没有可选的模型。' : '这个接口还没有可选的模型。')
          : '该会话类型没有可用模型目录';
      menu.appendChild(empty);
      // 拿不到模型时就地给去处（开箱即用）：一键打开「设置 → 自有 API」这个工具的页面。
      if (route && typeof document.defaultView?.__companyApiOpen === 'function') {
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'model-picker-item model-picker-settings';
        go.dataset.r49Settings = '1';
        go.textContent = '去「连接管理」添加模型';
        const base = String(kind).replace(/-resume$/, '');
        go.addEventListener('click', event => {
          event.stopPropagation();
          closeModelPicker();
          void document.defaultView.__companyApiOpen(base, undefined, route === 'gateway' ? { mode: 'gateway' } : {});
        });
        menu.appendChild(go);
      }
      appendBackstageModelHint(menu, session);
      return;
    }
    if (automaticCodeAgent) {
      menu.title = 'Hub 自动创建的会话使用账号自己的模型';
    } else if (!canSwitchInSession(kind)) {
      menuNote(menu, 'ℹ 该 CLI 暂不支持从 Hub 原地切换；请在新建会话时选择', 'warning');
    } else if (require('../core/chatgpt-web-models').isChatgptWebModel(currentId)) {
      menuNote(menu, 'ChatGPT 网页 · 选择档位时同步思考强度，下一轮生效。本地工具由 Codex 执行。');
      const settings = document.createElement('button');
      settings.type = 'button';
      settings.className = 'model-picker-item chatgpt-web-settings-link';
      settings.textContent = '打开专用网页窗口与高级设置';
      settings.title = '进入“浏览器”查看真实网页会话；自动/手动模式及更大上下文在专用设置中调整。';
      settings.addEventListener('click', async event => {
        event.stopPropagation();
        try { await ipcRenderer.invoke('chatgpt-web:settings'); }
        catch (error) { menuNote(menu, error.message, 'warning'); }
      });
      menu.appendChild(settings);
    } else if (strategy === 'acp-native' && /^pi(?:-resume)?$/.test(String(kind || ''))) {
      // pi 的模型来自好几条线路（DeepSeek API、Token Plan、公司模型），每项后面已写线路，这里不再统一说成套餐（r39 审查）。
      menuNote(menu,'模型后面写着线路：DeepSeek API 按量计费，Token Plan 消耗套餐额度 · 选择后由 pi 确认，再更新显示。');
    } else if (strategy === 'acp-native' && /^opencode(?:-resume)?$/.test(String(kind || ''))) {
      menuNote(menu,'模型后面写着线路 · 选择后从下一条消息起生效；在 opencode 终端里 /models 换的也会跟着更新。');
    } else if (strategy === 'acp-native' && /^deepseek-acp(?:-resume)?$/.test(kind)
        && require('./launch-model-cards').sessionLine(session)) {
      routeMenuNote(menu, require('./launch-model-cards').sessionLine(session));
    } else if (strategy === 'acp-native') {
      menuNote(menu,'阿里云套餐模型 · 选择后由原生 Harness 确认，再更新显示。');
    } else if (strategy === 'codeagent-picker') {
      menu.title = session?._codeagentModelCatalog?.message || '';
    } else if (strategy === 'agy-inline') {
      menuNote(menu, '当前 Google 账号的 Antigravity 模型 · 在 CLI 内原地切换，收到“Model set to”回执后更新显示。');
    } else if (strategy === 'codex-picker') {
      const live = options.some(option => option.source === 'codex-app-server');
      menuNote(menu, `${live ? '当前账号实时目录' : 'Codex CLI 本地缓存'} · `
        + (session.runtimeBackend === 'codex-app-server' ? '选择后由 Codex 确认模型和思考档，再更新显示。'
          : '将打开原生模型与推理档位面板；Hub 确认终端回执后再更新徽标。'));
    } else {
      const official = options.some(option => option.source === 'official-catalog');
      const accountCache = options.some(option => option.source === 'claude-cli-cache');
      const sourceName = official ? '官方模型目录'
        : (accountCache ? '当前账号模型缓存' : 'Claude CLI 兼容目录');
      // 公司版自有 API 会话（R49）：清单来自部门 key 网关 / 公司模型 / 自有接口，不说「官方目录、按账号解析」。
      const route = require('./launch-model-cards').sessionLine(session);
      if (route && (route === 'api' || route === 'local' || options.some(option => option.route))) {
        routeMenuNote(menu, route);
      } else menuNote(menu, `${sourceName} · `
        + '支持会话内切换；“最新可用版本”由 CLI 按当前账号解析。');
      // 这条提醒正是 Opus 5.5 那次缺失的东西：既说清有什么新模型，也说清怎么办。
      const blocked = options.filter(option => option.disabled && option.upgradeTo);
      if (blocked.length) {
        const names = [...new Set(blocked.map(option => option.label.replace(/\s*\(1M context\)$/, '')))];
        const target = blocked
          .map(option => option.upgradeTo)
          .sort((a, b) => compareCliVersions(a, b))[0];
        menuNote(menu, `${names.join('、')} 需要 Claude Code ${target}+，先在终端运行 claude update 再重开会话。`, 'warning');
      }
    }

    // CodeAgent：每个模型旁的今日用量、负载、Credit 系数（/model 菜单里读到的，core/codeagent-usage-menu.js）；没数据不显示。
    const usageEntry = /^codeagent/.test(String(kind)) && globalThis.codeagentQuotaBar && typeof globalThis.codeagentQuotaBar.usageFor === 'function'
      ? globalThis.codeagentQuotaBar.usageFor(session.codeagentPoolAccount || 'personal') : null;
    // 这个号用不了的模型（core/codeagent-models.js unavailableModels，2026-11-19 反馈「模型列表只保留能用的」）：
    // 排在最后单列「暂不可用」，画灰，点了只在菜单里说明原因、不切换。
    let greyedHeading = false;
    options.forEach((opt) => {
      if (opt.unavailable) {
        if (!greyedHeading) { greyedHeading = true; const cap = document.createElement('div'); cap.className = 'model-picker-cap'; cap.textContent = '暂不可用 · 点了看原因'; menu.appendChild(cap); }
        const item = document.createElement('div');
        item.className = 'model-picker-item disabled unavailable';
        item.dataset.modelId = opt.id;
        item.title = opt.unavailableReason || '这个号暂时用不了它';
        item.innerHTML = `<span class="model-picker-check"></span><span class="model-picker-label">${escapeHtml(opt.label)}</span>`;
        item.addEventListener('click', (event) => {
          event.stopPropagation();
          menu.querySelector('.model-picker-note[data-unavailable-note]')?.remove();
          const note = menuNote(menu, `${opt.label} 暂时用不了：${opt.unavailableReason || '这个号暂时用不了它'}。`, 'warning');
          note.dataset.unavailableNote = '1';
        });
        menu.appendChild(item);
        return;
      }
      const item = document.createElement('div');
      item.className = 'model-picker-item';
      if (!strategy) item.classList.add('disabled');
      // 官方目录说这个模型要求更高的 CLI 版本：列出来但不让点。隐藏它等于让
      // 用户完全无从知道新模型的存在 —— 那正是要修的毛病。
      if (opt.disabled) item.classList.add('disabled');
      item.dataset.modelId = opt.id;
      const current = (String(currentId).toLowerCase() === String(opt.id).toLowerCase()
        || (!hasExactCurrent && modelSelectionMatches(currentId, opt.id)))
        && (!opt.provider || opt.provider === (session.codeagentModelProvider || session.currentModel?.provider));
      if (current) item.classList.add('current');
      if (session && session._modelSwitchPending) item.classList.add('disabled');
      item.title = opt.disabled && opt.upgradeTo
        ? `${opt.description || opt.id} · 需要 Claude Code ${opt.upgradeTo}+`
        : (opt.description || opt.id);
      if (session.kind?.startsWith('codeagent')) {
        item.title += opt.contextWindow > 0 ? ` · 上下文窗口 ${Number(opt.contextWindow).toLocaleString()} tokens` : ' · 上下文窗口未知';
      }
      const idText = modelPickerIdText(opt);
      const contextText = session.kind?.startsWith('codeagent') && Object.hasOwn(opt, 'contextWindow')
        ? (opt.contextWindow > 0 ? `${formatContextWindow(opt.contextWindow)} ctx` : '上下文未知') : '';
      item.innerHTML = `<span class="model-picker-check">${current ? '✓' : ''}</span>`
        + `<span class="model-picker-label">${escapeHtml(opt.label)}${contextText ? `<small class="model-picker-context">${escapeHtml(contextText)}</small>` : ''}</span>`
        + codeagentUsageSpan(usageEntry, opt.id)
        + (idText ? `<span class="model-picker-id">${escapeHtml(idText)}</span>` : '');
      if (strategy && !opt.disabled && !(session && session._modelSwitchPending)) {
        item.addEventListener('click', (event) => {
          event.stopPropagation();
          if (menu.dataset.crossBusy === '1') return;
          if (current) { closeModelPicker(); return; }
          void switchModel(sessionId, opt, menu, badgeEl);
        });
      }
      menu.appendChild(item);
    });
    appendBackstageModelHint(menu, session);
  }

  // 下拉底部一行（2026-11-21，同事多次问「选不到想要的模型」）：这里列的是 Hub 认得的目录，
  // CLI 自己的 /model 面板里可能还有更多，指一下路。只给终端里能用 /model 的会话显示。
  function appendBackstageModelHint(menu, session) {
    const text = backstageModelHint(session);
    if (!text) return;
    const note = menuNote(menu, text);
    note.classList.add('model-picker-backstage-hint');
  }

  // 换到另一条线路（2026-12-09，Issue #826）：公司模型 ⇄ API 网关，主进程按新线路重启本会话、接着原对话（core/session-route-switch.js）。
  // 点下去当场写「正在换到…」，结束时成功关菜单、失败就地写原因；不让用户对着菜单猜。
  async function appendCrossRoute(menu, badgeEl, sessionId) {
    if (typeof ipcRenderer.invoke !== 'function') return;
    // 只有走公司反代的 Claude 会话能就地换线路（同 core/session-route-switch.js crossRouteTarget 的前置条件），别的会话不多问一次。
    const s = sessions.get(sessionId);
    if (!s || String(s.kind || '').replace(/-resume$/, '') !== 'claude' || s.companyRoute !== 'proxy') return;
    const r = await ipcRenderer.invoke('session:cross-route-models', { sessionId }).catch(() => null);
    const target = r && r.ok && r.target;
    if (!target || !Array.isArray(target.models) || !target.models.length || !openModelPicker || openModelPicker.el !== menu || menu._removed) return;
    // 顶部那句「换线路请新建会话」在能就地换线路时改成指向下面这一组，别和新入口打架。
    menu.querySelectorAll('.model-picker-note').forEach(note => { if (/换线路请新建会话/.test(note.textContent)) note.textContent = note.textContent.replace('换线路请新建会话', `换到${target.label}见下方`); });
    const cap = document.createElement('div');
    cap.className = 'model-picker-cap model-picker-cross-cap';
    cap.textContent = `换到${target.label} · 会重启本会话、接着聊（约 10 秒）`;
    menu.appendChild(cap);
    for (const id of target.models) {
      const item = document.createElement('div');
      item.className = 'model-picker-item model-picker-cross';
      item.dataset.crossRouteModel = id;
      item.title = `换到${target.label}的 ${id}：Hub 会重启这个会话并接着原来的对话`;
      item.innerHTML = `<span class="model-picker-check"></span><span class="model-picker-label">${escapeHtml(id)}</span>`;
      item.addEventListener('click', async event => {
        event.stopPropagation();
        if (menu.dataset.crossBusy === '1') return;
        menu.dataset.crossBusy = '1';
        // 换线路进行中整张菜单都不能点（包括上面同线路的模型），免得并发再切一次（审查 fe217b24 P1-2）。
        menu.querySelectorAll('.model-picker-item').forEach(el => el.classList.add('disabled'));
        menu.querySelector('.model-picker-note[data-cross-note]')?.remove();
        const note = menuNote(menu, `正在换到${target.label} · ${id}：重启会话并接着原对话…`, 'pending');
        note.dataset.crossNote = '1';
        const started = Date.now();
        const timer = setInterval(() => { note.textContent = `正在换到${target.label} · ${id}：重启会话并接着原对话…（已 ${Math.round((Date.now() - started) / 1000)} 秒）`; }, 1000);
        const session = sessions.get(sessionId);
        if (session) { session._modelSwitchPending = { id, label: id }; updateActiveModelChip(); }
        let result;
        const invokeSwitch = () => ipcRenderer.invoke('session:switch-route', { sessionId, modelId: id });
        try { result = typeof globalThis.__hubHoldDuringRestart === 'function' ? await globalThis.__hubHoldDuringRestart(sessionId, invokeSwitch) : await invokeSwitch(); }
        catch (error) { result = { ok: false, message: error && error.message ? error.message : String(error) }; }
        finally {
          clearInterval(timer);
          const live = sessions.get(sessionId);
          if (live && live._modelSwitchPending?.id === id) live._modelSwitchPending = null;
          updateActiveModelChip();
        }
        if (result && result.ok) {
          // 菜单中途被关掉时成功也说一声（审查 fe217b24 P2-2）。
          if ((menu._removed || !menu.isConnected) && typeof globalThis.showToast === 'function') globalThis.showToast(`已换到${target.label} · ${id}`, 'success');
          closeModelPicker(); return;
        }
        const reason = `没换成：${(result && result.message) || '未知原因'}`;
        // 菜单已被关掉（点了别处）：失败原因改用提示条，不能悄悄没了。
        if (menu._removed || !menu.isConnected) { if (typeof globalThis.showToast === 'function') globalThis.showToast(reason, 'warning'); return; }
        delete menu.dataset.crossBusy;
        menu.querySelectorAll('.model-picker-item').forEach(el => el.classList.remove('disabled'));
        note.textContent = reason;
        note.dataset.state = 'warning';
      });
      menu.appendChild(item);
    }
  }

  async function showModelPicker(badgeEl, sessionId) {
    closeModelPicker();
    const recovery = badgeEl.dataset?.modelRecovery === 'true';
    if (badgeEl.dataset) delete badgeEl.dataset.modelRecovery;
    const targetSession = sessions.get(sessionId);
    if (targetSession) targetSession._codeagentModelRecovery = recovery;
    const menu = document.createElement('div');
    menu.className = 'model-picker-menu';
    document.body.appendChild(menu);
    placeMenu(menu, badgeEl);
    openModelPicker = { el: menu, badge: badgeEl, sessionId };
    Object.assign(openModelPicker, armPickerDismiss(menu, badgeEl));
    menuNote(menu, '正在刷新当前账号的模型目录…', 'pending');
    const session = sessions.get(sessionId);
    try {
      if (session && /^codeagent(?:-resume)?$/.test(String(session.kind || '')) && typeof ipcRenderer.invoke === 'function') {
        const own = await ipcRenderer.invoke('codeagent:session-models', { sessionId }).catch(() => null);
        if (own && !own.error) {
          session._codeagentModelOptions = Array.isArray(own.options) ? own.options : [];
          session._codeagentAutomatic = !!own.automatic;
          session._codeagentModelAccount = own.account || '';
          session._codeagentModelCatalog = own.catalog || null;
        }
      }
      const web = require('../core/chatgpt-web-models').isChatgptWebModel(session?.currentModel?.id);
      let catalog;
      if ((session?.companyRoute === 'local' || session?.cliApiProfileId) && /^(?:codex|claude)(?:-resume)?$/.test(session.kind)) {
        catalog = await ipcRenderer.invoke('session:local-models', { sessionId });
        if (!catalog || !catalog.ok) throw new Error(catalog?.error || '本机模型目录读取失败');
        if (Array.isArray(catalog.models) && catalog.models.length > 0) {
          session._localCliModelOptions = catalog.models;
        }
      } else catalog = await refreshModelCatalog(web ? 'chatgpt' : session && session.kind, session);
      // 这个会话的目录已真正读到（不是兜底）：之后「/model 模型名」才按它核对。
      if (session && !(catalog && catalog.refreshError)) { session._modelCatalogLoadedAt = Date.now(); session._modelCatalogRoute = catalogRouteKey(session); }
      if (openModelPicker && openModelPicker.el === menu) {
        renderModelPicker(menu, badgeEl, sessionId, catalog && catalog.refreshError ? {
          text: `实时目录刷新失败，已使用本地兜底：${catalog.refreshError}`,
          state: 'warning',
        } : null);
        await appendCrossRoute(menu, badgeEl, sessionId);
        placeMenu(menu, badgeEl);
      }
    } catch (error) {
      if (openModelPicker && openModelPicker.el === menu) {
        renderModelPicker(menu, badgeEl, sessionId, {
          text: `目录刷新失败，已使用本地兜底：${error && error.message ? error.message : String(error)}`,
          state: 'warning',
        });
      }
    }
  }

  const commandScreens = new Map();
  const commandText = id => commandScreens.get(id)?.text() ?? getTerminalScreenText(id);
  async function beginCommandScreen(sessionId, session) {
    if (!openCommandScreen || !['codex-picker','claude-inline','agy-inline'].includes(modelSwitchStrategy(session.kind))
        || ['codex-app-server','claude-stream-json','acp'].includes(session.runtimeBackend)) return;
    if (isSessionBusy(session)) throw new Error('当前回答仍在运行，请结束后再切换');
    const reader = await openCommandScreen(sessionId);
    commandScreens.set(sessionId, reader);
    return reader;
  }
  function endCommandScreen(sessionId, reader) {
    reader?.dispose();
    if (reader && commandScreens.get(sessionId) === reader) commandScreens.delete(sessionId);
  }

  async function waitForScreen(sessionId, predicate, label) {
    const deadline = now() + switchTimeoutMs;
    let lastScreen = '';
    while (now() < deadline) {
      lastScreen = String(commandText(sessionId) || '');
      const value = predicate(lastScreen);
      if (value) return { value, screen: lastScreen };
      await sleep(60);
    }
    const error = new Error(`${label}超时`);
    error.screen = lastScreen;
    throw error;
  }

  function writeTerminal(sessionId, data) {
    ipcRenderer.send('terminal-input', { sessionId, data });
  }

  function dismissOwnedCodexPicker(sessionId, pending) {
    if (!pending?.ownsCodexPicker) return;
    const screen = commandText(sessionId);
    if (parseCodexModelPicker(screen, pending.codexKnownIds || sessions.get(sessionId)?._localCliModelOptions?.map(option => option.id)) || parseCodexReasoningPicker(screen) || parseCodexAdvancedReasoningPicker(screen)) {
      writeTerminal(sessionId, '\x1b');
    }
  }

  async function submitSlashCommand(sessionId, command, strategy) {
    const result = await ipcRenderer.invoke('session:send-prompt', { sessionId, text: command });
    if (!result?.ok || result.notSent || result.sendStatus === 'stuck') {
      throw new Error(result?.message || 'CLI 尚未确认模型命令，请查看终端');
    }
  }

  async function switchAntigravityModel(sessionId, session, option) {
    if (isSessionBusy(session)) throw new Error('当前回答仍在运行，请结束后再切换模型');
    if (!terminalAcceptsModelCommand(commandText(sessionId), 'agy-inline')) {
      throw new Error('Antigravity 输入框有未发送内容或当前不在主提示符；请先处理后再切换模型');
    }
    // session:send-prompt resolves only after agy printed a fresh "Model set to" line;
    // a rejected model never prints it and comes back as stuck.
    await submitSlashCommand(sessionId, `/model ${option.id}`, 'agy-inline');
    return { modelId: option.id, displayName: option.label };
  }

  async function switchCodexModel(sessionId, session, option, { effortOverride = null } = {}) {
    if(session.deepseekLegacyClaude)throw new Error('这个旧 DeepSeek 会话使用 Claude 引擎，不能切换为 Codex 模型');
    if (session.runtimeBackend === 'codex-app-server') {
      const response = await ipcRenderer.invoke('codex:native-action', {
        sessionId, action:'configure', model:option.id, effort:effortOverride || require('../core/chatgpt-web-models').chatgptWebRoute(option.id)?.effort || session.effort,
      });
      if (!response || !response.ok) throw new Error(response && response.message || 'Codex 未确认模型切换');
      return response.result;
    }
    if (isSessionBusy(session)) throw new Error('当前回答仍在运行，请结束后再切换模型');
    if (!terminalAcceptsModelCommand(commandText(sessionId), 'codex-picker')) {
      throw new Error('Codex 输入框有未发送内容或当前不在主提示符；请先处理后再切换模型');
    }
    await submitSlashCommand(sessionId, '/model', 'codex-picker');
    // 公司模型 / 网关 / 自有接口线路的模型名（GLM-5.2-WX、glm-5.3-flash…）不在 Codex 官方名正则里：按本会话下拉清单认（2026-12-17，以前等满超时）。
    const knownIds = session.companyRoute === 'local' || session.cliApiProfileId ? session._localCliModelOptions?.map(model => model.id)
      : ['proxy', 'api'].includes(session.companyRoute) ? [...new Set([...sessionModelOptions(session).map(model => model.id), option.id].filter(Boolean))] : undefined;
    const modelStep = await waitForScreen(sessionId, screen => parseCodexModelPicker(screen, knownIds), '等待 Codex 模型面板');
    if (session._modelSwitchPending) { session._modelSwitchPending.ownsCodexPicker = true; session._modelSwitchPending.codexKnownIds = knownIds; }
    const target = modelStep.value.entries.find(entry => entry.value.toLowerCase() === option.id.toLowerCase());
    if (!target) {
      throw new Error('Codex 原生面板未列出该模型，目录可能刚刚变化，请重新打开后重试');
    }
    // 从面板真正的光标行数起（当前模型可能不在下拉展示清单里、认不出，highlighted 会落到第一个认出的行，审查 P1）。
    writeTerminal(sessionId, pickerNavigationInput((modelStep.value.cursor || modelStep.value.highlighted).number, target.number) + '\r');
    const effortStep = await waitForScreen(
      sessionId,
      screen => parseCodexReasoningPicker(screen, option.id),
      '等待 Codex 推理档位面板',
    );
    // ── 档位这一步 ─────────────────────────────────────────────────────
    // 两件事在这里同时成立：
    //   1. 方向键必须从**面板真正的光标行**开始数（picker.cursor），不是从
    //      "第一个能认出档位的行"开始 —— 后者在当前档位是 max 时必然错位；
    //   2. max / ultra 不在一级面板上，要先进「More reasoning…」二级菜单。
    const picker = effortStep.value;
    const requestedEffort = String(effortOverride || session.effort || '').trim().toLowerCase();
    const directMatch = picker.entries.find(entry => entry.value === requestedEffort);
    let chosenEffort = null;

    if (!directMatch && requestedEffort && picker.advancedRow) {
      writeTerminal(sessionId, pickerNavigationInput(picker.cursor.number, picker.advancedRow.number) + '\r');
      const advancedStep = await waitForScreen(
        sessionId,
        screen => parseCodexAdvancedReasoningPicker(screen),
        '等待 Codex 高级推理面板',
      );
      const advanced = advancedStep.value;
      const advancedTarget = advanced.entries.find(entry => entry.value === requestedEffort);
      if (advancedTarget) {
        writeTerminal(sessionId, pickerNavigationInput(advanced.cursor.number, advancedTarget.number) + '\r');
        chosenEffort = advancedTarget.value;
      } else {
        // 二级菜单里也没有：退回一级面板（面板自己写着 esc to go back），
        // 换模型时允许回落到最接近的档，用户明确点档时则如实报错。
        writeTerminal(sessionId, '\x1b');
        const backStep = await waitForScreen(
          sessionId,
          screen => parseCodexReasoningPicker(screen, option.id),
          '等待退回 Codex 推理档位面板',
        );
        Object.assign(picker, backStep.value);
      }
    }

    if (!chosenEffort) {
      const effort = compatibleEffort(requestedEffort, picker.entries, picker.highlighted);
      if (effortOverride && effort !== effortOverride) {
        writeTerminal(sessionId, '\x1b');
        throw new Error(`该模型的原生面板没有 ${effortOverride} 这一档`);
      }
      const effortTarget = picker.entries.find(entry => entry.value === effort) || picker.highlighted;
      writeTerminal(sessionId, pickerNavigationInput(picker.cursor.number, effortTarget.number) + '\r');
      chosenEffort = effortTarget.value;
    }

    await waitForScreen(sessionId, screen => {
      const escaped = option.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`Model changed to\\s+${escaped}\\s+${chosenEffort}`, 'i').test(screen)
        && screen.toLowerCase().includes(`${option.id.toLowerCase()} ${chosenEffort}`);
    }, '确认 Codex 模型切换');
    return { modelId: option.id, displayName: option.label, effort: chosenEffort };
  }

  async function switchClaudeModel(sessionId, session, option) {
    if (isSessionBusy(session)) throw new Error('当前回答仍在运行，请结束后再切换模型');
    if (!terminalAcceptsModelCommand(commandText(sessionId), 'claude-inline')) {
      throw new Error('Claude 输入框有未发送内容或当前不在主提示符；请先处理后再切换模型');
    }
    // DeepSeek on Claude Code：终端里要切的是这条接入方式下的真实模型名（官方 API 的 Flash 叫 deepseek-flash）。
    const deepseekClaude = String(session.kind || '').replace(/-resume$/, '') === 'deepseek-claude';
    const commandModel = deepseekClaude
      ? require('../core/deepseek-claude-profile').wireModel(option.id, session.deepseekActiveRoute || session.deepseekRoute)
      : option.id;
    await submitSlashCommand(sessionId, `/model ${commandModel}`, 'claude-inline');
    let acceptedConfirmation=false;
    const confirmation = await waitForScreen(sessionId, screen => {
      const dialog=require('../core/cli-model-command').parseClaudeModelSwitchConfirmation(screen,commandModel);
      if(dialog&&!acceptedConfirmation){
        acceptedConfirmation=true;
        writeTerminal(sessionId,pickerNavigationInput(dialog.cursor,dialog.number)+'\r');
        return null;
      }
      const current = sessions.get(sessionId);
      if (current && current.currentModel && modelSelectionMatches(current.currentModel.id, option.id)) {
        return { modelId: current.currentModel.id, displayName: current.currentModel.displayName || option.label };
      }
      const lower = String(screen || '').toLowerCase();
      const family = String(commandModel).replace(/^claude-/, '').split('-')[0].replace(/\[1m\]$/i, '');
      if (/(invalid model|not available|does not have access|unknown model)/i.test(lower)) {
        const error = new Error('Claude Code 拒绝了该模型或当前账号无权限');
        error.modelRejected = true;
        throw error;
      }
      const commandEcho = `/model ${String(commandModel).toLowerCase()}`;
      return lower.includes(commandEcho) && lower.includes(family.toLowerCase())
        && /(set model to|model changed|model switched|now using)/i.test(lower)
        ? { modelId: option.id, displayName: option.label }
        : null;
    }, '确认 Claude 模型切换');
    return confirmation.value;
  }

  async function confirmSwitch(sessionId, result) {
    if (typeof ipcRenderer.invoke !== 'function') return { ok: true, model: result };
    const response = await ipcRenderer.invoke('confirm-session-model-switch', {
      sessionId,
      modelId: result.modelId,
      displayName: result.displayName,
      effort: result.effort,
    });
    if (!response || response.ok !== true) {
      throw new Error(response && response.message || 'Hub 未能保存已确认的模型切换');
    }
    return response;
  }

  // 后台手动 /model 不经过 switchCodexModel。只跟随同一终端里用户亲手确认的两层
  // 选择，且必须看到新的、逐项相符的 CLI 回执。普通输出和共享配置文件都不能单独作证。
  const manualPicks = new WeakMap();
  function trackManualCodexPick(sessionId, terminal, data) {
    const pick = manualPicks.get(terminal);
    const enter = /^(?:\r\n?|\n)$/.test(data);
    const digit = /^[1-9]$/.test(data);
    if (!enter && !digit) {
      if (pick && !/^\x1b(?:\[|O)[AB]$/.test(data)) {
        pick.dispose?.();
        manualPicks.delete(terminal);
      }
      return;
    }
    const session = sessions.get(sessionId);
    // 菜单刷屏也可能触发字节活动。只在跟随原生两层选择时放过这一种弱信号，
    // 仍需新回执和主进程核准。普通模型切换继续沿用原来的繁忙判定。
    const busy = () => {
      if (!isSessionBusy(session)) return false;
      const truth = require('../core/session-runtime-truth').getSessionRuntimeTruth(session);
      return !(truth.state === 'running' && truth.source === 'pty-byte-burst' && truth.confidence === 'fallback');
    };
    const available = () => isLiveTerminal(sessionId, terminal) && getActiveSessionId() === sessionId && sessions.get(sessionId) === session
      && !session._modelSwitchPending && session.status !== 'dormant' && !busy()
      && (!session.runtimeBackend || session.runtimeBackend === 'pty');
    if (!/^codex(?:-resume)?$/.test(session?.kind) || !available()) {
      pick?.dispose?.();
      manualPicks.delete(terminal);
      return;
    }
    const screen = getTerminalScreenText(sessionId);
    const frame = require('./command-screen-frame').groupInputTuningFrame(screen);
    if (!/^\s*(?:Select Model and Effort|Select Reasoning Level|Advanced Reasoning)\b/i.test(frame)) return;
    const rows = pickerRows(frame);
    const selected = rows.find(row => digit ? row.number === Number(data) : row.highlighted);
    if (!selected) return;
    if (/^\s*Select Model and Effort\b/i.test(frame)) {
      pick?.dispose?.();
      manualPicks.delete(terminal);
      const id = selected.text.split(/\s/)[0];
      if (/^[\w][\w./:+-]{0,119}$/.test(id)) {
        manualPicks.set(terminal, { id, session, route: catalogRouteKey(session), at: now() });
        return true;
      }
      return;
    }
    const current = () => pick && manualPicks.get(terminal) === pick && pick.session === session
      && catalogRouteKey(session) === pick.route && now() - pick.at < 120000 && available();
    if (!current() || pick.dispose) return;
    const forModel = frame.match(/^\s*Select Reasoning Level for\s+(\S+)/i)?.[1];
    if (forModel !== pick.id && !(pick.advanced && /^\s*Advanced Reasoning\b/i.test(frame))) return;
    if (/^more reasoning\b/i.test(selected.text)) { pick.advanced = true; return true; }
    const effort = reasoningLabelToEffort(selected.text);
    if (!effort) return;

    const confirmations = text => String(text).split('\n').map(line =>
      line.trim().match(/^[•·]?\s*Model changed to\s+(\S+)\s+(\w+)(?: for this conversation)?$/i)
    ).filter(Boolean);
    const matches = m => m[1] === pick.id && m[2].toLowerCase() === effort;
    const before = confirmations(screen).filter(matches).length;
    const previous = session.currentModel?.id, oldEffort = session.effort;
    const unchanged = () => session.currentModel?.id === previous && session.effort === oldEffort;
    const dispose = () => {
      clearTimeout(timer);
      watcher.dispose();
      if (manualPicks.get(terminal) === pick) manualPicks.delete(terminal);
    };
    const watcher = terminal.onWriteParsed(() => {
      if (!current() || !unchanged()) return dispose();
      const updated = getTerminalScreenText(sessionId);
      if (!/^[ \t]*[›»](?![ \t]*\d+\.)/m.test(updated.slice(updated.lastIndexOf('Model changed to')))) return;
      const receipts = confirmations(updated);
      if (!receipts.length || !matches(receipts.at(-1)) || receipts.filter(matches).length <= before) return;
      dispose();
      // 复用前台选择器的主进程核对（当前会话、线路、可用模型）；不发送任何按键或消息。
      confirmSwitch(sessionId, { modelId: pick.id, displayName: pick.id, effort }).then(result => {
        if (!available() || catalogRouteKey(session) !== pick.route || result.model?.id !== pick.id || result.effort !== effort) return;
        // 广播先到时已由 session-updated 刷新并保存。应答先到也只处理一次，不能盖掉新选择。
        if (!unchanged() || (previous === pick.id && oldEffort === effort)) return;
        session.currentModel = result.model;
        session.effort = effort;
        updateActiveModelChip();
        schedulePersist();
      }).catch(() => { /* 未经主进程确认，保留原来的显示 */ });
    });
    const timer = setTimeoutFn(dispose, switchTimeoutMs);
    pick.dispose = dispose;
    return true;
  }

  async function switchModel(sessionId, option, menu, badgeEl) {
    const session = sessions.get(sessionId);
    if (!session || !option || session._modelSwitchPending) return null;
    const strategy = modelSwitchStrategy(session.kind);
    if (!strategy) return null;
    session._modelSwitchPending = { id: option.id, label: option.label };
    updateActiveModelChip();
    renderModelPicker(menu, badgeEl, sessionId, { text: `正在切换到 ${option.label}…`, state: 'pending' });
    let preferencePrepared = false;
    let commandScreen;
    try {
      commandScreen = await beginCommandScreen(sessionId, session);
      if (strategy === 'codeagent-picker') {
        if (isSessionBusy(session) && !session.modelConfirmationRequired && !session._codeagentModelRecovery) throw new Error('当前回答仍在运行，请结束后再切换');
        const result = await ipcRenderer.invoke('codeagent:switch-model', { sessionId, modelId: option.id,
          ...(session._codeagentModelRecovery ? { recovery: true } : {}),
          ...(option.provider ? { provider: option.provider, providerLabel: option.providerLabel, menuLabel: option.menuLabel } : {}) });
        if (!result || result.ok !== true) throw Object.assign(new Error(result && result.message || 'CodeAgent 没能切换模型'), { pickFailure: result && result.pickFailure || '' });
        const current = sessions.get(sessionId) || session;
        current.currentModel = { ...result.model };
        if (option.provider) { current.codeagentModelProvider = option.provider; current.codeagentModelProviderLabel = option.providerLabel || option.provider; }
        delete session._modelSwitchPending;
        delete current._modelSwitchPending;
        updateActiveModelChip();
        // settings-only：菜单里没选上、只改了这个会话的设置文件，还不能算「已切换」（2026-11-29 黄区 A/B：接口报成功、回答仍是原模型）。
        // 按「三层轻提示」（11-29 定）：不弹要手动关的提示；下拉里一句话说明后照常收起，之后由模型标签「（待核对）」
        // 和状态行「已改设置，下一条回答时核对实际模型」承接，原因在状态行的悬停说明里；下一条回答核对后自动复原。
        const settingsOnly = result.mode === 'settings-only';
        renderModelPicker(menu, badgeEl, sessionId, settingsOnly
          ? { text: '已改设置，下一条回答时核对实际模型', state: 'pending' }
          : { text: `✓ 已在 CodeAgent 里换成 ${result.model.displayName}，下一条回答起生效（回答后会核对实际模型）`, state: 'success' });
        await sleep(900);
        if (openModelPicker && openModelPicker.el === menu) closeModelPicker();
        return { ok: true, model: current.currentModel };
      }
      if (session.runtimeBackend === 'claude-stream-json') {
        const result = await ipcRenderer.invoke('claude-native:set-model', { sessionId, modelId: option.id });
        if (!result?.ok) throw new Error(result?.error || '模型切换未确认');
        session.currentModel = result.model;
        delete session._modelSwitchPending;
        updateActiveModelChip();
        closeModelPicker();
        return result;
      }
      // 「保护全局默认模型」只针对 Claude 账号的 ~/.claude；DeepSeek 的独立配置目录不需要。
      if (strategy === 'claude-inline' && typeof ipcRenderer.invoke === 'function'
          && String(session.kind || '').replace(/-resume$/, '') !== 'deepseek-claude') {
        const prepared = await ipcRenderer.invoke('prepare-session-model-switch', {
          sessionId,
          modelId: option.id,
        });
        if (!prepared || prepared.ok !== true) {
          throw new Error(prepared && prepared.message || '无法保护 Claude 的全局默认模型');
        }
        preferencePrepared = true;
      }
      // Qwen Code / ZCode 的终端方式（关了卡片）：没有可接管的原生会话，Hub 切不了；直说去终端里 /model，不再报「该 Codex 会话尚未接管」（2026-12-17）。
      if (strategy === 'acp-native' && /^(?:qwen|glm)(?:-resume)?$/.test(String(session.kind || '')) && session.agentRuntime === 'pty' && !session.runtimeBackend && !session.cliRuntime) {
        throw new Error('终端方式的会话请在终端里输入 /model 切换模型（或在设置里打开卡片方式后在这里切）');
      }
      const switched = strategy === 'acp-native'
        ? await (async()=>{const r=await ipcRenderer.invoke('codex:native-action',{sessionId,action:'configure',model:option.id});
          if(!r?.ok)throw new Error(r?.message || '原生 Harness 未确认模型');return r.result;})()
        : strategy === 'codex-picker'
        ? await switchCodexModel(sessionId, session, option)
        : strategy === 'agy-inline'
        ? await switchAntigravityModel(sessionId, session, option)
        : await switchClaudeModel(sessionId, session, option);
      const confirmed = await confirmSwitch(sessionId, switched);
      const model = confirmed.model || { id: switched.modelId, displayName: switched.displayName };
      session.currentModel = { id: model.id || switched.modelId, displayName: model.displayName || switched.displayName };
      if (switched.effort) session.effort = switched.effort;
      delete session._modelSwitchPending;
      updateActiveModelChip();
      const preferenceWarning = confirmed.preference && confirmed.preference.restored !== true
        && confirmed.preference.status !== 'missing-snapshot';
      renderModelPicker(menu, badgeEl, sessionId, {
        text: preferenceWarning
          ? `已切换到 ${session.currentModel.displayName}，但恢复 Claude 默认模型失败：${confirmed.preference.status}`
          : switched.appliesOn === 'next-turn' ? `✓ 已选择 ${session.currentModel.displayName}；下次发送生效`
          : `✓ 已切换到 ${session.currentModel.displayName}${confirmed.preference ? '；全局默认未改变' : ''}`,
        state: preferenceWarning ? 'warning' : 'success',
      });
      await sleep(650);
      if (openModelPicker && openModelPicker.el === menu) closeModelPicker();
      return { ok: true, model: session.currentModel, effort: switched.effort || null };
    } catch (error) {
      let cleanupWarning = '';
      if (preferencePrepared && typeof ipcRenderer.invoke === 'function') {
        try {
          const cleanup = await ipcRenderer.invoke('cancel-session-model-switch', { sessionId });
          if (cleanup && cleanup.preference && cleanup.preference.status === 'restore-failed') {
            cleanupWarning = `；同时恢复 Claude 默认模型失败：${cleanup.preference.error || 'unknown error'}`;
          }
        }
        catch (restoreError) {
          cleanupWarning = `；同时恢复 Claude 默认模型失败：${restoreError && restoreError.message ? restoreError.message : String(restoreError)}`;
          console.warn('[model-switch] Claude preference cleanup failed:', restoreError && restoreError.message);
        }
      }
      const codexPickerPending = session._modelSwitchPending;
      delete session._modelSwitchPending;
      updateActiveModelChip();
      console.warn('[model-switch] failed:', error && (error.stack || error.message));
      // Only dismiss a picker this operation actually opened. A busy/draft
      // rejection must never send Escape to the user's running turn.
      if (strategy === 'codex-picker') dismissOwnedCodexPicker(sessionId, codexPickerPending);
      if (openModelPicker && openModelPicker.el === menu) {
        renderModelPicker(menu, badgeEl, sessionId, {
          text: `切换失败：${error && error.message ? error.message : String(error)}${cleanupWarning}`,
          state: 'error',
        });
        // CodeAgent 菜单没对上、或选了没确认（R53）：失败说明下面就地给一步「打开后台」，到终端里手动选；
        // 菜单里确实没有这个模型时，列表就在下面，直接换一个。
        if (error && (error.pickFailure === 'mismatch' || error.pickFailure === 'unconfirmed') && typeof openBackstage === 'function') {
          const note = menu.querySelector('.model-picker-note[data-state="error"]');
          const go = document.createElement('button');
          go.type = 'button'; go.className = 'model-picker-item model-picker-backstage'; go.textContent = '打开后台手动选';
          go.addEventListener('click', async event => {
            event.stopPropagation();
            closeModelPicker();
            try { await openBackstage(sessionId); } catch (openError) { console.warn('[model-switch] open backstage failed:', openError && openError.message); }
          });
          if (note && note.nextSibling) menu.insertBefore(go, note.nextSibling); else menu.appendChild(go);
        }
      }
      return { ok: false, error: error && error.message ? error.message : String(error) };
    } finally { endCommandScreen(sessionId, commandScreen); }
  }
  
  // ── 思考档切换（T1）─────────────────────────────────────────────────
  // Codex 的档位本来就和模型在同一个原生面板里选（/model → 选模型 → 选 reasoning
  // level）。所以「只改档位」不需要任何新通路：把模型这一步停在当前模型上，
  // 只在第二步换档，其余（等回执、写回 Hub 元数据）与换模型完全同一条路径。
  // Claude 没有会话内改档的机制，这个入口对它不开放（chip 侧已经不可点）。
  function renderEffortPicker(menu, anchorEl, sessionId, efforts, message = null) {
    if (!menu || menu._removed) return;
    const session = sessions.get(sessionId);
    const nativeThought = require('../core/acp-model-catalog').acpThoughtOption(session);
    const current = nativeThought?.currentValue || String(session && session.effort || '').trim().toLowerCase();
    menu.innerHTML = '';
    if (message) menuNote(menu, message.text, message.state);
    const modelLabel = session && session.currentModel
      ? (session.currentModel.displayName || session.currentModel.id)
      : '当前模型';
    if (!message) {
      menuNote(menu, `${modelLabel} 支持的思考档 · `+(session?.runtimeBackend==='acp' || session?.agentRuntime==='pty' && /^(?:deepseek-acp|pi)(?:-resume)?$/.test(session.kind) ? '由原生 Harness 确认后生效。' : session?.runtimeBackend==='codex-app-server'
        ? '选择后由 Codex 确认，再更新显示。' : '将打开 Codex 原生面板，Hub 确认终端回执后再更新档位。'));
    }
    for (const effort of efforts) {
      const nativeChoice = require('../core/acp-model-catalog').acpThoughtChoices(session).find(o=>o.value===effort);
      const description = nativeChoice ? (nativeChoice.description || '') : (EFFORT_DESCRIPTIONS[effort] || '');
      const item = document.createElement('div');
      item.className = 'model-picker-item';
      item.dataset.effort = effort;
      const isCurrent = effort === current;
      if (isCurrent) item.classList.add('current');
      if (session && session._modelSwitchPending) item.classList.add('disabled');
      item.title = description || effort;
      item.innerHTML = `<span class="model-picker-check">${isCurrent ? '✓' : ''}</span>`
        + `<span class="model-picker-label">${escapeHtml(nativeChoice?.name || require('./ui-labels').effortLabel(effort))}</span>`
        + `<span class="model-picker-id">${escapeHtml(description)}</span>`;
      if (!isCurrent && !(session && session._modelSwitchPending)) {
        item.addEventListener('click', (event) => {
          event.stopPropagation();
          void switchEffort(sessionId, effort, menu, anchorEl);
        });
      }
      menu.appendChild(item);
    }
  }

  function showEffortPicker(anchorEl, sessionId, { efforts = [] } = {}) {
    closeModelPicker();
    const list = (Array.isArray(efforts) ? efforts : [])
      .map(value => String(value || '').trim())
      .filter(Boolean);
    if (!list.length) return null;
    const menu = document.createElement('div');
    menu.className = 'model-picker-menu effort-picker-menu';
    document.body.appendChild(menu);
    renderEffortPicker(menu, anchorEl, sessionId, list);
    placeMenu(menu, anchorEl);
    openModelPicker = { el: menu, badge: anchorEl, kind: 'effort', efforts: list };
    Object.assign(openModelPicker, armPickerDismiss(menu, anchorEl));
    return menu;
  }

  async function switchEffort(sessionId, effort, menu, anchorEl) {
    const session = sessions.get(sessionId);
    if (!session || session._modelSwitchPending) return null;
    if (session.runtimeBackend === 'claude-stream-json') {
      session._modelSwitchPending = { id: session.currentModel?.id, label: effort };
      updateActiveModelChip();
      renderEffortPicker(menu, anchorEl, sessionId, (openModelPicker && openModelPicker.efforts) || [effort],
        { text: `正在切换到 ${effort}…`, state: 'pending' });
      try {
        const result = await ipcRenderer.invoke('claude-native:set-effort', { sessionId, effort });
        if (!result?.ok) throw new Error(result?.error || '引擎未确认思考档');
        session.effort = result.result.effort;
        delete session._modelSwitchPending;
        updateActiveModelChip();
        closeModelPicker();
        return result.result;
      } catch (error) {
        delete session._modelSwitchPending;
        updateActiveModelChip();
        renderEffortPicker(menu, anchorEl, sessionId, (openModelPicker && openModelPicker.efforts) || [effort],
          { text: '切换失败：' + error.message, state: 'error' });
        return null;
      }
    }
    // PTY Claude（2026-10-24）：主进程发 /effort 并以会话记录确认，失败不改 chip。
    if (/^claude(?:-resume)?$/.test(session.kind || '') && session.agentRuntime === 'pty' && !session.runtimeBackend) {
      const efforts = (openModelPicker && openModelPicker.efforts) || [effort];
      if (isSessionBusy(session)) {
        renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: '当前回答仍在运行，请结束后再切换', state: 'error' });
        return null;
      }
      if (!terminalAcceptsModelCommand(commandText(sessionId), 'claude-inline')) {
        renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: 'Claude 输入框有未发送内容；请先发送或清空后再切换', state: 'error' });
        return null;
      }
      session._modelSwitchPending = { id: session.currentModel?.id, label: effort };
      updateActiveModelChip();
      renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: `正在切换到 ${effort}…`, state: 'pending' });
      try {
        const result = await ipcRenderer.invoke('claude-pty:set-effort', { sessionId, effort });
        if (!result?.ok) throw new Error(result?.message || 'Claude 未确认思考档');
        session.effort = result.result.effort;
        delete session._modelSwitchPending;
        updateActiveModelChip();
        closeModelPicker();
        return result.result;
      } catch (error) {
        delete session._modelSwitchPending;
        updateActiveModelChip();
        renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: '切换失败：' + error.message, state: 'error' });
        return null;
      }
    }
    // CodeAgent-Lite：思考强度随每条消息传给 serve，直接改会话档位即可，不走模型切换确认（审查 P1-2：以前这里直接 return，点了没反应）。
    if (session.runtimeBackend === 'acp' && session.codeagentRunMode === 'serve') {
      session._modelSwitchPending = { id: session.currentModel?.id || '', label: effort };
      updateActiveModelChip();
      const efforts = (openModelPicker && openModelPicker.efforts) || [effort];
      renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: `正在切换到 ${effort}…`, state: 'pending' });
      try {
        const response = await ipcRenderer.invoke('codex:native-action', { sessionId, action: 'configure', effort });
        if (!response?.ok) throw new Error(response?.message || '卡片模式未确认思考强度');
        session.effort = response.result?.effort || effort;
        delete session._modelSwitchPending;
        updateActiveModelChip();
        closeModelPicker();
        return response.result;
      } catch (error) {
        delete session._modelSwitchPending;
        updateActiveModelChip();
        renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: '切换失败：' + error.message, state: 'error' });
        return null;
      }
    }
    if (!['codex-picker','acp-native'].includes(modelSwitchStrategy(session.kind))) return null;
    const modelId = String(session.currentModel && session.currentModel.id || '').trim();
    if (!modelId) return null;
    const option = {
      id: modelId,
      label: session.currentModel.displayName || modelId,
    };
    const efforts = (openModelPicker && openModelPicker.efforts) || [effort];
    session._modelSwitchPending = { id: modelId, label: effort };
    updateActiveModelChip();
    renderEffortPicker(menu, anchorEl, sessionId, efforts, { text: `正在切换到 ${effort}…`, state: 'pending' });
    let commandScreen;
    try {
      commandScreen = await beginCommandScreen(sessionId, session);
      const switched = session.runtimeBackend === 'acp' || session.agentRuntime === 'pty' && /^(?:deepseek-acp|pi)(?:-resume)?$/.test(session.kind)
        ? await (async () => {
          const response = await ipcRenderer.invoke('codex:native-action', {sessionId, action:'configure', effort});
          if (!response?.ok) throw new Error(response?.message || '原生 Harness 未确认思考深度');
          return response.result;
        })()
        : await switchCodexModel(sessionId, session, option, { effortOverride: effort });
      const confirmed = await confirmSwitch(sessionId, switched);
      const model = confirmed.model || { id: switched.modelId, displayName: switched.displayName };
      session.currentModel = {
        id: model.id || switched.modelId,
        displayName: model.displayName || switched.displayName,
      };
      if (switched.effort) session.effort = switched.effort;
      delete session._modelSwitchPending;
      updateActiveModelChip();
      if (openModelPicker && openModelPicker.el === menu) {
        renderEffortPicker(menu, anchorEl, sessionId, efforts, {
          text: switched.appliesOn === 'next-turn' ? `✓ 已选择 ${session.effort}；下次发送生效` : `✓ 思考档已切到 ${session.effort}`,
          state: 'success',
        });
      }
      await sleep(650);
      if (openModelPicker && openModelPicker.el === menu) closeModelPicker();
      return { ok: true, effort: session.effort };
    } catch (error) {
      const codexPickerPending = session._modelSwitchPending;
      delete session._modelSwitchPending;
      updateActiveModelChip();
      console.warn('[effort-switch] failed:', error && (error.stack || error.message));
      dismissOwnedCodexPicker(sessionId, codexPickerPending);
      if (openModelPicker && openModelPicker.el === menu) {
        renderEffortPicker(menu, anchorEl, sessionId, efforts, {
          text: `切换失败：${error && error.message ? error.message : String(error)}`,
          state: 'error',
        });
      }
      return { ok: false, error: error && error.message ? error.message : String(error) };
    } finally { endCommandScreen(sessionId, commandScreen); }
  }

  async function reloadCodeagentCatalog(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return;
    const own = await ipcRenderer.invoke('codeagent:session-models', { sessionId });
    if (!own || own.error) throw new Error(own?.error || '模型清单读取失败');
    session._codeagentModelOptions = Array.isArray(own.options) ? own.options : [];
    session._codeagentModelCatalog = own.catalog || null;
    if (openModelPicker?.sessionId === sessionId) {
      renderModelPicker(openModelPicker.el, openModelPicker.badge, sessionId);
      placeMenu(openModelPicker.el, openModelPicker.badge);
    }
  }

  function closeModelPicker() {
    if (!openModelPicker) return;
    const session = sessions.get(openModelPicker.sessionId);
    if (session) delete session._codeagentModelRecovery;
    document.removeEventListener('pointerdown', openModelPicker.onDocClick, true);
    document.removeEventListener('keydown', openModelPicker.onKey, true);
    openModelPicker.el._placeObserver?.disconnect();
    openModelPicker.el._placeObserver = null;
    openModelPicker.el.remove();
    openModelPicker = null;
  }

  async function showSpeedPicker(anchorEl, sessionId) {
    closeModelPicker();
    let catalogLoading = true;
    const menu = document.createElement('div');
    menu.className = 'model-picker-menu speed-picker-menu';
    document.body.appendChild(menu);
    openModelPicker = {el:menu,badge:anchorEl};
    Object.assign(openModelPicker, armPickerDismiss(menu, anchorEl));
    const paint = (note, state) => {
      menu.replaceChildren();
      const session = sessions.get(sessionId);
      const tuning = document.defaultView?.WorkspaceController?.codexModelTuning(session?.currentModel?.id);
      const control = speedControl(session,tuning);
      for (const [tier,label] of [['standard','标准'],['fast','快速 · 增加用量 / 费用']]) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'model-picker-item'; button.dataset.speed = tier;
        button.textContent = `${control.tier === tier ? '✓ ' : ''}${label}`;
        button.disabled = catalogLoading || !!session?._modelSwitchPending || (tier === 'fast' && !control.interactive);
        button.addEventListener('click',()=>void select(tier));
        menu.appendChild(button);
      }
      menuNote(menu,note || (control.interactive ? '仅调整当前会话速度，不改变模型或思考深度' : '当前目录尚未确认 Fast 支持；可选择标准'),state || 'pending');
      placeMenu(menu,anchorEl);
      const width = document.defaultView?.innerWidth;
      if (width) menu.style.left = Math.max(8,Math.min(anchorEl.getBoundingClientRect().left,width-menu.getBoundingClientRect().width-8))+'px';
    };
    const select = async tier => {
      const session = sessions.get(sessionId);
      if (!session || session._modelSwitchPending) return;
      session._modelSwitchPending = {id:session.currentModel?.id,label:tier};
      paint('正在确认速度设置…','pending'); updateActiveModelChip();
      let commandScreen;
      try {
        if (isSessionBusy(session)) throw new Error('请等当前回答结束后再切换速度');
        const native = session.runtimeBackend === 'codex-app-server';
        const codexPty = String(session.kind).replace(/-resume$/,'') === 'codex' && !native;
        // Native Claude answers over the protocol; there is no terminal prompt
        // to inspect, and the old screen check would reject every switch.
        const nativeClaude = session.runtimeBackend === 'claude-stream-json';
        if (!native && !nativeClaude && !codexPty) commandScreen = await beginCommandScreen(sessionId, session);
        // Codex's IPC checks the authoritative PTY snapshot and waits for the
        // CLI acknowledgement. The hidden renderer frame can be empty/stale
        // in card view; it must not veto that independent readiness check.
        if (!native && !nativeClaude && !codexPty && !terminalAcceptsModelCommand(commandText(sessionId),'claude-inline')) {
          throw new Error('终端输入框有草稿或不在主提示符，请先处理后再切换');
        }
        const response = await ipcRenderer.invoke(native ? 'codex:native-action' : codexPty ? 'codex:set-speed' : 'session:set-fast', native
          ? {sessionId,action:'configure',codexSpeedTier:tier}
          : codexPty ? {sessionId,tier} : {sessionId,enabled:tier === 'fast'});
        if (!response?.ok) throw new Error(response?.message || '未收到速度切换确认');
        if (native || codexPty) session.codexSpeedTier = response.result.codexSpeedTier;
        else session.fastMode = response.result.fastMode;
        delete session._modelSwitchPending;
        updateActiveModelChip();
        if (openModelPicker?.el === menu) paint(native ? '✓ 已选择，下次发送生效'
          : response.warning ? '✓ 已切换 · ' + response.warning : `✓ ${codexPty ? 'Codex' : 'Claude'} 已确认速度设置`,'success');
        await sleep(650);
        if (openModelPicker?.el === menu) closeModelPicker();
      } catch (error) {
        delete session._modelSwitchPending;
        updateActiveModelChip();
        if (openModelPicker?.el === menu) paint('切换失败：'+error.message,'error');
      } finally { endCommandScreen(sessionId, commandScreen); }
    };
    paint('正在核对当前模型支持的速度…','pending');
    const session = sessions.get(sessionId);
    try {
      await refreshModelCatalog(session?.kind,session);
      catalogLoading = false;
      if (openModelPicker?.el === menu) paint();
    } catch (error) {
      catalogLoading = false;
      if (openModelPicker?.el === menu) paint('目录刷新失败：'+error.message,'error');
    }
  }

  ipcRenderer.on?.('codeagent-pool:changed', (_event, change) => {
    if (change?.probing || !openModelPicker?.sessionId) return;
    const session = sessions.get(openModelPicker.sessionId);
    if (/^codeagent(?:-resume)?$/.test(String(session?.kind || ''))) {
      void reloadCodeagentCatalog(openModelPicker.sessionId).catch(error => console.warn('[codeagent-models]', error.message));
    }
  });

  return {
    attachModelPickerHandler,
    updateActiveModelChip,
    closeModelPicker,
    showEffortPicker,
    showSpeedPicker,
    showModelPicker,
    switchEffort,
    switchModel,
    checkModelChoice,
    trackManualCodexPick,
  };
}

// 哪些会话在下拉底部提示「更多模型在后台用 /model 切」：终端（PTY）里跑的 Claude Code、Codex、CodeAgent。
// 原生接入（Claude 流式、Codex app-server、DSH/pi 的 ACP）没有 /model 终端面板，Hub 自动建的 CodeAgent 会话不让换模型，都不显示。
const BACKSTAGE_MODEL_KINDS = new Set(['claude', 'deepseek-claude', 'deepseek-legacy', 'codex', 'codeagent']);
const NATIVE_BACKENDS = new Set(['claude-stream-json', 'codex-app-server', 'acp']);
function backstageModelHint(session) {
  if (!session) return '';
  const kind = String(session.kind || '').replace(/-resume$/, '');
  if (!BACKSTAGE_MODEL_KINDS.has(kind)) return '';
  if (session.agentRuntime && session.agentRuntime !== 'pty') return '';
  if (NATIVE_BACKENDS.has(String(session.runtimeBackend || ''))) return '';
  if (session._codeagentAutomatic && !session.modelConfirmationRequired && !session._codeagentModelRecovery) return '';
  return '更多模型：点顶栏「后台」，在终端里输入 /model 切换';
}

// 锚在 chip 上的下拉菜单放哪（纯函数，单测用）：先下后上，放得下就用内容高度；都放不下选空间大的一侧并限高（菜单内滚动）。
// 菜单永远在窗口内、不盖住锚点；CSS 的上限 620px 照旧。
const MENU_EDGE = 8, MENU_GAP_BELOW = 4, MENU_GAP_ABOVE = 8, MENU_CAP = 620;
function anchoredMenuPlacement({ anchor, contentHeight, width = 0, viewportWidth = 0, viewportHeight = 0 }) {
  const natural = Math.min(Math.max(0, contentHeight || 0), MENU_CAP);
  const left = viewportWidth > 0 ? Math.max(MENU_EDGE, Math.min(anchor.left, viewportWidth - width - MENU_EDGE)) : anchor.left;
  if (!(viewportHeight > 0)) return { top: anchor.bottom + MENU_GAP_BELOW, left, maxHeight: 0, side: 'below' };
  const below = viewportHeight - anchor.bottom - MENU_GAP_BELOW - MENU_EDGE;
  const above = anchor.top - MENU_GAP_ABOVE - MENU_EDGE;
  const side = natural <= below ? 'below' : natural <= above ? 'above' : above > below ? 'above' : 'below';
  const room = Math.max(0, Math.floor(side === 'above' ? above : below));
  const height = Math.min(natural, room);
  const top = side === 'above' ? anchor.top - MENU_GAP_ABOVE - height : anchor.bottom + MENU_GAP_BELOW;
  return { top: Math.round(top), left: Math.round(left), maxHeight: natural > room ? room : 0, side };
}

module.exports = {
  anchoredMenuPlacement,
  formatContextWindow,
  backstageModelHint,
  compatibleEffort,
  createModelUiController,
  modelClass,
  modelPickerIdText,
  modelSelectionMatches,
  modelShort,
  parseCodexAdvancedReasoningPicker,
  parseCodexModelPicker,
  parseCodexReasoningPicker,
  pickerNavigationInput,
  reasoningLabelToEffort,
  terminalAcceptsModelCommand,
};
