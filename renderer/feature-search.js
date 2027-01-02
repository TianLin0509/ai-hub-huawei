'use strict';
// 功能/设置搜索（2026-11-20 体验 1、2）：设置弹窗顶部的搜索框和 Ctrl+K 命令面板共用这一份。
// 索引是 core/help-ask/feature-index.json，由 tools/help-manual/build-help-manual.js 从界面代码生成（与说明书同源），
// 每条带「点哪里、高亮哪里」的步骤；这里负责：匹配（中文子串、拼音首字母、多词）、过滤当前版本没有的入口、执行步骤并高亮。
// 依据：群里考勤地址、OD 考勤页都找不到，「这些设置我也不知道在哪」。

let cachedIndex = null;
function loadFeatureIndex() {
  if (cachedIndex) return cachedIndex;
  try { cachedIndex = require('../core/help-ask/feature-index.json').items || []; }
  catch (error) { console.warn('[feature-search] 功能索引读取失败：', error && error.message); cachedIndex = []; }
  return cachedIndex;
}

// 拼音首字母：靠中文排序规则找每个字落在哪个声母区间（Electron/Node 自带完整 ICU），不带拼音库。多音字按常用读音。
const PINYIN_BOUNDS = '阿八嚓哒妸发旮哈讥咔垃痳拏噢妑七呥扨它穵夕丫帀';
const PINYIN_LETTERS = 'abcdefghjklmnopqrstwxyz';
let collator = null;
function initialOf(ch) {
  if (!/[一-龥]/.test(ch)) return /[a-z0-9]/i.test(ch) ? ch.toLowerCase() : '';
  collator = collator || new Intl.Collator('zh-Hans-CN');
  let letter = '';
  for (let i = 0; i < PINYIN_BOUNDS.length; i++) {
    if (collator.compare(ch, PINYIN_BOUNDS[i]) >= 0) letter = PINYIN_LETTERS[i]; else break;
  }
  return letter;
}
const initialsCache = new Map();
function initials(text) {
  const key = String(text || '');
  if (!initialsCache.has(key)) initialsCache.set(key, [...key].map(initialOf).join(''));
  return initialsCache.get(key);
}

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

// 单个词的得分：名字命中最高，其次位置（「考勤 → 设置」）和说明；纯字母的词再试拼音首字母。0 = 没命中。
function tokenScore(token, item) {
  const name = norm(item.name), where = norm(item.where), desc = norm(item.desc);
  if (name === token) return 100;
  if (name.startsWith(token)) return 80;
  // 别名（如 Token 页的「账号」「登录」）按名字算（2026-12-12 审查 P1-1）。
  for (const a of item.aliases || []) { const al = norm(a); if (al === token) return 90; if (al.startsWith(token)) return 75; }
  // 字母词在名字里也要从词头开始命中（搜「OD」不能命中「CodeAgent」）。
  const ascii = /^[a-z0-9]+$/.test(token);
  if (ascii ? new RegExp(`(^|[^a-z0-9])${token}`).test(name) : name.includes(token)) return 60;
  // 别名包含非纯字母子串（如搜「自动归档」命中别名「关闭自动归档」）
  if (!ascii) {
    for (const a of item.aliases || []) { if (norm(a).includes(token)) return 58; }
  }
  if (/^[a-z]+$/.test(token) && token.length >= 2) {
    const ini = initials(String(item.name || '').replace(/[A-Za-z0-9]+/g, ''));   // 只取中文字的拼音首字母，英文词本身不参与（否则「OD」会命中 CodeAgent）
    if (ini.startsWith(token)) return 55;
    if (ini.includes(token)) return 45;
  }
  // 字母词在位置和说明里要从词头开始命中：搜「OD」命中「OD 考勤页」，不命中「Codex」。
  const hit = /^[a-z0-9]+$/.test(token)
    ? text => new RegExp(`(^|[^a-z0-9])${token}`).test(text)
    : text => text.includes(token);
  if (hit(where)) return 30;
  if (hit(desc)) return 20;
  return 0;
}

// 中文无空格分词辅助（#3461）：保留英文/数字按原有空格词头匹配，对未直接命中的连续中文或中英混排词做边界拆分与双字全覆盖匹配。
const CJK_ASCII_RE = /[a-z]盘|[a-z0-9]+|[\u4e00-\u9fff]+/g;
const CN_FILLER_RE = /(?:在哪里|在哪儿|在哪|哪里|怎么看|怎么开|怎么改|怎么设|怎么用|怎么|如何|想要|能否|可以|一下|设置项|设置|功能|开关|选项|按钮|入口|页面|界面|的|吗|呢|呀)/g;
const EDGE_PUNCT_RE = /[？?！!。，,、；;：:（）()【】\[\]「」『』""''·]+/g;
const MAX_CJK_DP_LEN = 24;

function cjkPartitionScore(seg, item) {
  const n = seg.length;
  if (n < 2) return 0;
  const direct = tokenScore(seg, item);
  if (direct > 0) return direct;
  if (n < 4 || n > MAX_CJK_DP_LEN) return 0;
  // 动态规划：按 2..4 字无间隙切分，要求全串每个字均被命中的词块覆盖，防止误报。
  const dp = new Array(n + 1).fill(null);
  dp[0] = { score: 0, count: 0 };
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue;
    for (let len = 2; len <= 4 && i + len <= n; len++) {
      const sub = seg.slice(i, i + len);
      const s = tokenScore(sub, item);
      if (!s) continue;
      const candScore = dp[i].score + s + (len - 2) * 5;
      const candCount = dp[i].count + 1;
      if (!dp[i + len] || candScore / candCount > dp[i + len].score / dp[i + len].count) {
        dp[i + len] = { score: candScore, count: candCount };
      }
    }
  }
  if (dp[n]) return Math.max(1, Math.round((dp[n].score / dp[n].count) * 0.82));
  // 重叠双字覆盖（覆盖奇数长度如 5 字短语，同样要求 100% 字位被命中的双字词覆盖）。
  const covered = new Uint8Array(n);
  let sum = 0, hits = 0;
  for (let i = 0; i <= n - 2; i++) {
    const s = tokenScore(seg.slice(i, i + 2), item);
    if (s > 0) {
      covered[i] = 1; covered[i + 1] = 1;
      sum += s; hits += 1;
    }
  }
  if (hits >= 2 && covered.every(Boolean)) return Math.max(1, Math.round((sum / hits) * 0.72));
  return 0;
}

function smartTokenScore(token, item) {
  const direct = tokenScore(token, item);
  if (direct > 0) return direct;
  const cleaned = token.replace(EDGE_PUNCT_RE, '');
  if (!cleaned) return 0;
  if (cleaned !== token) {
    const cleanDirect = tokenScore(cleaned, item);
    if (cleanDirect > 0) return cleanDirect;
  }
  if (!/[\u4e00-\u9fff]/.test(cleaned)) return 0;
  // 1) 中英边界切分（如「OD考勤」「MCP市场」「工作目录D盘」「MCP市场在哪」）；所有有效子段都必须命中，防止含无关字母串（如 xyz）误报。
  const parts = cleaned.match(CJK_ASCII_RE) || [];
  if (parts.length > 1) {
    let sum = 0;
    let counted = 0;
    for (const part of parts) {
      if (/^[\u4e00-\u9fff]+$/.test(part)) {
        let s = cjkPartitionScore(part, item);
        if (!s) {
          const core = part.replace(CN_FILLER_RE, ' ').trim();
          if (!core) continue; // 纯问句尾巴虚词（如「在哪」「怎么看」）跳过
          const subParts = core.split(/\s+/).filter(p => p.length >= 2);
          if (!subParts.length) return 0;
          let subSum = 0;
          for (const sp of subParts) {
            const ss = cjkPartitionScore(sp, item);
            if (!ss) return 0;
            subSum += ss;
          }
          s = Math.max(1, Math.round((subSum / subParts.length) * 0.8));
        }
        sum += s;
        counted += 1;
      } else {
        const s = tokenScore(part, item);
        if (!s) return 0;
        sum += s;
        counted += 1;
      }
    }
    return counted > 0 ? Math.max(1, Math.round((sum / counted) * 0.85)) : 0;
  }
  // 2) 纯中文连续短语双字/子词全覆盖切分（如「考勤域名」「自动归档」「深色模式」）。
  if (/^[\u4e00-\u9fff]+$/.test(cleaned)) {
    const partScore = cjkPartitionScore(cleaned, item);
    if (partScore > 0) return partScore;
    // 3) 剥离问句/后缀虚词（如「自动归档在哪设置」「深色模式怎么开」）后重试，至少保留 2 个核心汉字。
    const stripped = cleaned.replace(CN_FILLER_RE, ' ').trim();
    if (stripped && stripped !== cleaned) {
      const coreParts = stripped.split(/\s+/).filter(p => p.length >= 2);
      if (coreParts.length) {
        let sum = 0;
        for (const p of coreParts) {
          const s = cjkPartitionScore(p, item);
          if (!s) return 0;
          sum += s;
        }
        return Math.max(1, Math.round((sum / coreParts.length) * 0.68));
      }
    }
  }
  return 0;
}

// 多个词（空格隔开）都要命中；无空格中文自动按中英边界和双字词块匹配；分数相加，同分时页面和设置项排在可选功能说明前面（索引里本来的顺序）。
function searchFeatures(query, items = loadFeatureIndex(), { limit = 8 } = {}) {
  const tokens = norm(query).replace(/([a-z])\s+盘/g, '$1盘').replace(/到\s+([a-z]盘)/g, '到$1').split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const scored = [];
  items.forEach((item, order) => {
    let total = 0;
    for (const t of tokens) { const s = smartTokenScore(t, item); if (!s) return; total += s; }
    scored.push({ item, score: total, order });
  });
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit).map(x => x.item);
}

// ---------- 界面：判断能不能用、执行步骤、高亮 ----------

function findTarget(document, spec) {
  if (!spec) return null;
  if (typeof spec === 'string') return document.querySelector(spec);
  const want = norm(spec.text);
  return [...document.querySelectorAll(spec.selector)].find(el => norm(el.textContent).includes(want)) || null;
}

// 看元素自己是否被隐藏：hidden、内联 display:none，以及样式表规则（可选功能收起左侧入口用的是
// :root[data-of-nav-hidden~=…] 的 display:none !important，审查 P1-4②）。父级收起的分组菜单里的按钮不算隐藏。
// 精简首页（干活 / 办公）把白名单外的左栏入口收进「更多」，用的也是 display:none，但入口照样能用：
// 读计算样式时照 renderer/hub-layout.js 的做法临时打上 data-hub-probe（精简首页那条规则对它不生效），同步读完就去掉，不出帧（第二轮复核 P1-A）。
function shown(el) {
  if (!el || el.hidden || el.style.display === 'none') return false;
  const doc = el.ownerDocument;
  const view = doc && doc.defaultView;
  const root = doc && doc.documentElement;
  const probe = !!(root && typeof root.setAttribute === 'function' && !root.hasAttribute('data-hub-probe'));
  // 用户通过「侧栏模块显隐开关」手动隐藏的入口（data-hub-hidden-modules）在全局搜索里照常可搜可直达（P1-2）。
  const searchProbe = !!(root && typeof root.setAttribute === 'function' && !root.hasAttribute('data-hub-search-probe'));
  if (probe) root.setAttribute('data-hub-probe', '');
  if (searchProbe) root.setAttribute('data-hub-search-probe', '');
  try { if (view && view.getComputedStyle && view.getComputedStyle(el).display === 'none') return false; } catch (_) { /* 非真实 DOM */ }
  finally {
    if (searchProbe) root.removeAttribute('data-hub-search-probe');
    if (probe) root.removeAttribute('data-hub-probe');
  }
  return true;
}

function optionalOff(window, item) {
  if (!item.optional) return false;
  const entry = window && window.__optionalFeatures && window.__optionalFeatures.get(item.optional);
  return !!(entry && entry.on === false);
}

// 这个版本的可选功能清单里根本没有这一项（清单已读到、却找不到它）：不列出（审查 P0-1 同类）。清单还没读到时不下结论。
function optionalMissing(window, item) {
  const api = item.optional && window && window.__optionalFeatures;
  if (!api || typeof api.list !== 'function') return false;
  const list = api.list();
  return Array.isArray(list) && list.length > 0 && !api.get(item.optional);
}

// 「去开启」要能真的走到「可选功能」那一项：第一步的入口得在（审查 P1-4④）。
function canEnable(document, item) {
  const first = item.fallback && item.fallback[0];
  return !!(first && (!first.click || document.querySelector(first.click)));
}

// 这一条在当前界面里怎么走：'go' 直达；'enable' 是可选功能没开、先去可选功能里打开；null 是这个版本没有这项（不显示）。
// 可选功能没开但左侧按钮还在时，页面本身会盖一层「还没开启 · 开启」，直接去页面就行；页面里的设置项则先去开功能。
function availability(document, window, item) {
  if (optionalMissing(window, item)) return null;
  const first = item.steps && item.steps[0];
  const firstShown = !first || !first.click || shown(document.querySelector(first.click));
  if (first?.click === '#options-settings') {
    const selector = item.steps.find(s => s.highlight)?.highlight;
    // Ctrl+K 在设置关闭时也会搜。市场开关按版本显隐，直接看开关自己的容器。
    if (selector === '#cfg-roundtable-gate' && document.getElementById?.('cfg-roundtable-gate-field')?.hidden !== false) return null;
    if (selector === '#cfg-skill-market' && document.getElementById?.('cfg-skill-market-field')?.hidden !== false) return null;
    // 决策 7-A（Codex P1-9）：只对公司版过滤「服务器监控」搜索结果；非公司版不得因设置停在别的页签（display:none）误判为被裁掉。
    const isServerMonitor = (typeof selector === 'string' && selector.startsWith('#cfg-aliyun-'))
      || (selector && typeof selector === 'object' && selector.text === '工作台服务器状态')
      || String(item.where || '').includes('服务器监控');
    if (isServerMonitor) {
      let isCompanyTarget = false;
      try { isCompanyTarget = require('../core/distribution').target === 'company'; } catch { isCompanyTarget = false; }
      const card = document.getElementById?.('config-operations-server-card')
        || document.getElementById?.('cfg-aliyun-enabled')?.closest?.('.config-operations-card');
      if (isCompanyTarget || card?.hidden === true) return null;
    }
    if (typeof selector === 'string' && document.getElementById?.('cfg-sections')?.offsetWidth) {
      const field = document.querySelector(selector);
      if (!field || field.closest('[hidden]') || field.style.display === 'none') return null;
    }
  }
  // 可选功能条目本身就停在「可选功能」那一项：没开时按钮写「去开启」，走的还是同一组步骤；
  // 「可选功能」菜单都没有的版本不列（第二轮复核 P1-B）。
  if (item.kind === 'optional') return firstShown ? (optionalOff(window, item) ? 'enable' : 'go') : null;
  if (optionalOff(window, item) && !(item.kind === 'page' && firstShown)) return item.fallback && canEnable(document, item) ? 'enable' : null;
  if (!firstShown) return item.fallback && canEnable(document, item) ? 'enable' : null;
  return 'go';
}

function availableResults(document, window, results) {
  return results.map(item => ({ item, mode: availability(document, window, item) })).filter(r => r.mode);
}

function waitFor(fn, timeoutMs = 3000) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      const el = fn();
      if (el) return resolve(el);
      if (Date.now() - t0 > timeoutMs) return resolve(null);
      setTimeout(tick, 60);
    };
    tick();
  });
}

const FLASH_CSS = `
.hub-search-flash { outline: 2px solid rgb(var(--rgb-info, 52, 120, 246)); outline-offset: 3px; border-radius: 6px; background-color: rgba(var(--rgb-info, 52, 120, 246), .08); animation: hub-search-flash 0.9s ease-in-out 3; }
:root[data-hw-shell] .hub-search-flash { outline-color: var(--hw-brand, #3478f6); }
@keyframes hub-search-flash { 50% { outline-color: transparent; } }`;

function highlight(document, el) {
  if (!document.getElementById('hub-search-flash-style')) {
    const style = document.createElement('style'); style.id = 'hub-search-flash-style'; style.textContent = FLASH_CSS; document.head.appendChild(style);
  }
  const box = el.closest('.config-field, .config-toggle-row, .config-section-label, .company-api-settings-entry, .att-field, .att-check, .of-item') || el;
  try { box.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) { try { box.scrollIntoView(); } catch (__) {} }
  box.classList.remove('hub-search-flash');
  void box.offsetWidth;
  box.classList.add('hub-search-flash');
  setTimeout(() => box.classList.remove('hub-search-flash'), 3200);
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && !el.disabled) { try { el.focus({ preventScroll: true }); } catch (_) {} }
  return box;
}

async function runSteps(document, steps) {
  for (const step of steps || []) {
    if (step.click) {
      if (step.unless && document.querySelector(step.unless)) continue;
      const el = await waitFor(() => { const e = document.querySelector(step.click); return shown(e) || step.unless ? e : null; });
      if (!el) return { ok: false, missing: step.click };
      el.click();
    } else if (step.highlight) {
      // 等它真正显示出来（配置弹窗读完配置才打开、可选功能弹窗是异步画的），否则滚动和高亮都落空。
      // 设置弹窗分了页签（renderer/config-settings-tabs.js）：目标在别的页签时先切过去。
      const el = await waitFor(() => { const e = findTarget(document, step.highlight); if (e) document.defaultView?.__hubSettingsTabs?.reveal(e); return e && e.getClientRects().length ? e : null; });
      if (!el) return { ok: false, missing: typeof step.highlight === 'string' ? step.highlight : step.highlight.text };
      highlight(document, el);
    }
  }
  return { ok: true };
}

function closeConfigModal(document) {
  const modal = document.getElementById('config-modal');
  if (modal && !modal.classList.contains('hidden')) document.getElementById('config-close')?.click();
}

// 是不是已经在这一页：左栏按钮标着当前页才算。「主页」按钮在会话、群聊里也可能标着当前页（侧栏外观只看全屏页），
// 所以主页还要看主区真在主页（#terminal-panel 带 home-active，同 renderer.js 工具栏标题的判断，2026-12-12 审查 P1-2）。
function alreadyOn(document, item) {
  const click = item.kind === 'page' && item.steps && item.steps.length === 1 ? item.steps[0].click : null;
  const el = click ? document.querySelector(click) : null;
  if (!el || !(el.getAttribute('aria-current') === 'page' || (el.classList && el.classList.contains('active')))) return false;
  if (click === '#btn-home') { const panel = document.getElementById('terminal-panel'); return !!(panel && panel.classList.contains('home-active')); }
  return true;
}

// 界面上实际叫什么：索引里写了 labelFrom 的，读那个按钮的当前文字（公司版「Token」、其他版本「账号」）。
function displayName(document, item) {
  const el = item && item.labelFrom && document && document.querySelector(item.labelFrom);
  const text = el && String(el.textContent || '').trim();
  return text || (item && item.name) || '';
}

// 执行一条：不在配置弹窗里的目标先关掉弹窗；可选功能没开时改去「可选功能」停在那一项并说明。
async function runFeature(item, { document, window, showMessage } = {}) {
  const mode = availability(document, window, item);
  // 导航开关的搜索目标是设置里的开关，选中搜索结果时保留用户原来的值。
  const steps = item.steps?.[0]?.click === '#options-rail-wide'
    ? [{ click:'#options-settings', unless:'#config-modal:not(.hidden) #config-main-view:not(.hidden)' },
       { highlight:'[data-setting-action="options-rail-wide"]' }] : item.steps;
  const inConfig = (steps || []).some(s => s.click === '#options-settings');
  if (!inConfig) closeConfigModal(document);
  if (mode === 'enable') {
    const where = item.where.split(' → ')[0];
    showMessage?.(`「${/^左(侧|下角)/.test(where) || item.kind === 'optional' ? item.name : where}」是可选功能，还没开启：在这里打开后再用`);
    const result = await runSteps(document, item.kind === 'optional' ? item.steps : item.fallback);
    if (!result.ok) showMessage?.(`没找到「${item.name}」的开关，请一键反馈告诉我们`);
    return result;
  }
  // 可选功能页内子入口（如「助理 → 页头右上」的「年度徽章」）：功能还没开启但左侧入口还在时，
  // 直接打开该页面并高亮页内「开启」按钮，避免后续高亮落到被 .of-gate 遮罩盖住的底层按钮上。
  if (optionalOff(window, item) && (steps || []).length > 1) {
    const where = item.where.split(' → ')[0];
    const openRes = await runSteps(document, [steps[0]]);
    if (!openRes.ok) {
      showMessage?.(`没找到「${item.name}」的入口（${item.where}），界面可能刚改过，请一键反馈告诉我们`);
      return openRes;
    }
    const gateSel = item.optional
      ? `.of-gate[data-feature="${item.optional}"]:not([hidden]) [data-of-gate="on"]`
      : '.of-gate:not([hidden]) [data-of-gate="on"]';
    const gateBtn = await waitFor(() => {
      const e = document.querySelector(gateSel);
      return e && (!e.getClientRects || e.getClientRects().length) ? e : null;
    }, 1500);
    if (gateBtn) {
      highlight(document, gateBtn);
      showMessage?.(`「${item.name}」在「${where}」页内，请先开启该功能`);
      return { ok: true };
    }
    // 页面打开时异步刷新了可选功能状态、发现其实已开启：继续高亮目标按钮。
    if (!optionalOff(window, item)) {
      const rest = await runSteps(document, steps.slice(1));
      if (!rest.ok) showMessage?.(`没找到「${item.name}」的入口（${item.where}），界面可能刚改过，请一键反馈告诉我们`);
      return rest;
    }
    // 门禁按钮未出现：回退到「可选功能」弹窗定位开关；仍失败则返回失败并明确提示。
    if (item.fallback && canEnable(document, item)) {
      const fb = await runSteps(document, item.fallback);
      if (fb.ok) {
        showMessage?.(`「${where}」是可选功能，还没开启：在这里打开后再用`);
        return fb;
      }
    }
    showMessage?.(`没找到「${item.name}」的开关，请一键反馈告诉我们`);
    return { ok: false, missing: gateSel };
  }
  // 已经在这一页时（如在主页点「主页」），跳转后界面看不出变化：说一句，免得以为没反应（2026-12-11 审查 P2）。
  const here = alreadyOn(document, item);
  const result = await runSteps(document, steps);
  if (result.ok && here) showMessage?.(`你已经在「${displayName(document, item)}」了`);
  if (!result.ok) showMessage?.(`没找到「${item.name}」的入口（${item.where}），界面可能刚改过，请一键反馈告诉我们`);
  return result;
}

const SEARCH_CSS = `
.hub-feature-search { position: relative; margin: 0 0 12px; }
.hub-feature-search input { box-sizing: border-box; width: 100%; padding: 8px 12px; font: inherit; font-size: 13px; border-radius: 8px; border: 1px solid var(--border-mid, #d6d9e0); background: var(--surface, #fff); color: var(--fg-strong, #1f2329); outline: none; }
.hub-feature-search input:focus { border-color: rgb(var(--rgb-info, 52, 120, 246)); }
.hub-feature-search-list { position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 30; max-height: 320px; overflow-y: auto; padding: 4px; border-radius: 8px; background: var(--surface-overlay, #fff); border: 1px solid var(--border-mid, #d6d9e0); box-shadow: var(--shadow-lg, 0 8px 24px rgba(0,0,0,.12)); }
.hub-feature-search-list[hidden] { display: none; }
.hub-feature-search-item { display: flex; gap: 10px; align-items: baseline; padding: 7px 10px; border-radius: 6px; cursor: pointer; font-size: 13px; color: var(--fg-strong, #1f2329); }
.hub-feature-search-item.sel { background: rgba(var(--rgb-info, 52, 120, 246), .14); }
.hub-feature-search-item .where { margin-left: auto; font-size: 11.5px; color: var(--fg-muted, #6b7080); white-space: nowrap; }
.hub-feature-search-item .desc { font-size: 11.5px; color: var(--fg-muted, #6b7080); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.hub-feature-search-empty { padding: 10px; font-size: 12.5px; color: var(--fg-muted, #6b7080); }
:root[data-hw-shell] .hub-feature-search input { background: var(--hw-surface); border-color: var(--hw-line); color: var(--hw-text-1); }
:root[data-hw-shell] .hub-feature-search input:focus { border-color: var(--hw-brand); }
:root[data-hw-shell] .hub-feature-search-list { background: var(--hw-surface); border-color: var(--hw-line); }
:root[data-hw-shell] .hub-feature-search-item { color: var(--hw-text-1); }
:root[data-hw-shell] .hub-feature-search-item .where, :root[data-hw-shell] .hub-feature-search-item .desc, :root[data-hw-shell] .hub-feature-search-empty { color: var(--hw-text-2); }`;

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 设置弹窗顶部的搜索框：输入即列出匹配项，↑↓ 选、回车跳过去并高亮；弹窗里的项就地滚到并闪一下。
function mountSettingsSearch({ document, window, showMessage }) {
  const view = document.getElementById('config-main-view');
  // renderer.js 在配置弹窗的 HTML 之前执行：页面还没解析完就等 DOMContentLoaded 再挂。
  if (!view && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => mountSettingsSearch({ document, window, showMessage }), { once: true });
    return null;
  }
  if (!view || document.getElementById('hub-feature-search-input')) return null;
  if (!document.getElementById('hub-feature-search-style')) {
    const style = document.createElement('style'); style.id = 'hub-feature-search-style'; style.textContent = SEARCH_CSS; document.head.appendChild(style);
  }
  const wrap = document.createElement('div');
  wrap.className = 'hub-feature-search';
  wrap.innerHTML = '<input type="search" id="hub-feature-search-input" placeholder="搜设置和功能：考勤、回车、工作目录、OD…（任意界面 Ctrl+K 也能搜）" spellcheck="false" autocomplete="off" aria-label="搜索设置和功能"><div class="hub-feature-search-list" role="listbox" hidden></div>';
  view.prepend(wrap);
  const input = wrap.querySelector('input'), list = wrap.querySelector('.hub-feature-search-list');
  let results = [], sel = 0;
  const paint = () => list.querySelectorAll('.hub-feature-search-item').forEach((el, i) => { el.classList.toggle('sel', i === sel); if (i === sel) el.scrollIntoView({ block: 'nearest' }); });
  const render = () => {
    const q = input.value.trim();
    if (!q) { list.hidden = true; results = []; return; }
    results = availableResults(document, window, searchFeatures(q, loadFeatureIndex(), { limit: 10 }));
    sel = 0;
    list.innerHTML = results.length
      ? results.map((r, i) => `<div class="hub-feature-search-item${i === 0 ? ' sel' : ''}" role="option" data-idx="${i}"><span>${esc(displayName(document, r.item))}</span><span class="desc">${esc(r.mode === 'enable' ? '可选功能，未开启' : r.item.desc)}</span><span class="where">${esc(r.item.where)}</span></div>`).join('')
      : '<div class="hub-feature-search-empty">没找到。换个说法试试，或者点底栏「问问 Hub」直接问。</div>';
    list.hidden = false;
  };
  const go = idx => {
    const r = results[idx];
    if (!r) return;
    list.hidden = true;
    void runFeature(r.item, { document, window, showMessage });
  };
  input.addEventListener('input', render);
  input.addEventListener('focus', () => { if (input.value.trim()) render(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' && results.length) { e.preventDefault(); sel = Math.min(results.length - 1, sel + 1); paint(); }
    else if (e.key === 'ArrowUp' && results.length) { e.preventDefault(); sel = Math.max(0, sel - 1); paint(); }
    else if (e.key === 'Enter') { e.preventDefault(); go(sel); }
    else if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); e.stopPropagation(); list.hidden = true; }
  });
  list.addEventListener('mousedown', e => { const it = e.target.closest('.hub-feature-search-item'); if (it) { e.preventDefault(); go(Number(it.dataset.idx)); } });
  list.addEventListener('mousemove', e => { const it = e.target.closest('.hub-feature-search-item'); if (it && Number(it.dataset.idx) !== sel) { sel = Number(it.dataset.idx); paint(); } });
  input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 150));
  return { input, render };
}

module.exports = { loadFeatureIndex, initials, searchFeatures, availability, availableResults, runFeature, mountSettingsSearch, alreadyOn, displayName };
