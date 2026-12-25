'use strict';
// PPT 页「做页」Tab（v3.1 定版）：
// 专注高成功率核心能力：内置精选框架单页、边出边显 AI 出 3 版、参考原页可视化带入、模块级点图批注局部修改、待贴图位填图/撤回、真实成品历史持久化。
function createPptMake({ root, ipcRenderer, notice, openSession = null, hasSession = () => true }) {
  const { pathToFileURL } = require('node:url');
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fileUrl = file => { try { return file && require('node:path').isAbsolute(file) ? pathToFileURL(file).href : ''; } catch { return ''; } };
  const ACTIVE = ['waiting_agent', 'revising'];
  const STEP = { waiting_agent: '正在让助理写页面内容…', revising: '助理正在按你的要求修改…' };
  const SHOW_MAX = 5, PREVIEW_MAX = 120, CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫';
  let skeletons = [], selected = '', category = '', listPage = 0, listSize = 6;
  let job = null, svg = '', svgKey = '', lastScene = null, busy = null, failure = null, editing = false, shown = false, pollTimer = null, clock = null;
  let group = [], userPickedVariant = false;
  let previewPage = 1;
  // 带入的参考原页：{ label, refId, thumbnail, previewChannel, svg }
  let sourceRef = null;
  let skills = [], activeSkill = 'default', otherLocalSkills = [], scannedSkillDirs = [], previewSkillId = '', history = [], pop = '';
  const LEGACY_SKILL_IDS = new Set(['classic', 'executive', 'tech-review', 'retrospective']);
  const normSkillId = id => (!id || LEGACY_SKILL_IDS.has(id) ? 'default' : String(id));
  // 模块级点图批注 + 已填本机图片槽位（支持换图与撤回）+ AI 提取框架弹窗态 + 修改框草稿保留
  let annotating = false, annos = [], annoDraft = null, attachments = [], extractDraft = null, lastSavedSkId = '', reviseDraft = '';
  let filledSlots = new Map(); // slotKey -> { label, name, path }
  const submitting = new Set(), previews = new Map(); // key -> { svg, scene }
  const feat = { history: true, revise: true, cancel: true, skills: true, attach: true };
  const MISSING = /No handler registered/i;
  // 降级提示一行：已改用 X，原因 Y，旁边「改回」（下一次先用接口 + 工具）。
  const runtimeLine = j => (j?.runtimeNotice ? `<p class="pptk-runtime"><small>${esc(j.runtimeNotice)}</small> <button type="button" class="pptw-btn ghost sm" data-pptk="revert-runtime">改回接口 + 工具</button></p>` : '');
  const call = async (action, args) => {
    const r = await ipcRenderer.invoke('company-assistant:' + action, args);
    if (r?.ok === false) throw new Error(r.error || '这一步没有完成');
    return r;
  };
  const soft = async (action, args, key) => {
    try { return await call(action, args); }
    catch (error) { if (MISSING.test(error.message)) { if (key) feat[key] = false; return null; } throw error; }
  };
  const groupRunning = () => group.some(j => ACTIVE.includes(j.state));
  const currentRunning = () => Boolean(busy) || Boolean(job && ACTIVE.includes(job.state));
  const busyNow = () => currentRunning() || groupRunning();
  const dis = name => (submitting.has(name) ? ' disabled' : '');
  // 模板库与「帮我挑模板」（12-12）：逻辑和样式都在 company-ppt-templates.js，这里只接入。revealSelected：下次画列表时翻到选中项所在页。
  let revealSelected = false, shownIds = [];
  const tpl = require('./company-ppt-templates').createTemplateLib({ ipcRenderer, esc, fileUrl, redraw: what => { if (!shown) return; if (what === 'pop') { if (pop === 'tpl-pick') drawPop(); drawAtt(); } else drawList(); } });

  root.innerHTML = `<aside class="pptk-left" data-pptk-left aria-label="框架与内容">
      <div class="pptk-pane" data-pptk-single>
        <div class="pptk-head"><select id="company-ppt-make-cat" class="pptk-cat" data-pptk-cat aria-label="按分类筛选框架"></select><button type="button" class="pptw-btn ghost sm pptk-extract-btn" data-pptk="extract-pick" title="选择本机任意 PPT 的某一页，让 AI 提取可复用框架并保存到「我的」分类">+ 提取框架</button></div>
        <div class="pptk-fillrow"><button type="button" class="pptw-btn ghost sm pptk-fill-btn" data-pptk="fill-open" title="单位给的原版模板：勾选要填的页、贴上材料，Hub 另存一份填好的新文件，原稿和其余页不动">按模板填</button></div>
        <div class="pptk-list" data-pptk-list></div><div class="pptk-pager" data-pptk-pager></div>
        <div class="pptk-brieflab"><label class="pptk-title" for="company-ppt-make-brief">这页要讲什么</label><span data-pptk-addimg></span></div>
        <textarea id="company-ppt-make-brief" data-pptk-brief placeholder="写一句结论、要点或直接粘贴材料；截图可直接 Ctrl+V 粘进来"></textarea>
        <div class="pptk-att" data-pptk-att></div>
        <div class="pptt-pickrow" data-pptt-pickslot></div>
        <div class="pptk-actions"><button type="button" class="pptw-btn pri" data-pptk="start">生成这一页</button><button type="button" class="pptw-btn sec" data-pptk="auto" title="不选框架：让 AI 自动挑 3 种讲法各出一版，写好一版立刻先看">AI 出 3 版</button></div>
      </div>
    </aside>
    <div class="pptk-main"><div class="pptk-cap" data-pptk-cap></div><div class="pptk-tools" data-pptk-tools></div><div class="pptk-ref" data-pptk-ref hidden></div><div class="pptk-gbanner" data-pptk-gbanner hidden></div><div class="pptk-stage" data-pptk-stage></div><p class="pptk-chain" data-pptk-chain></p><div class="pptk-ask" data-pptk-ask></div></div>
    <aside class="pptk-side" data-pptk-side aria-label="槽位、批注与操作"><div class="pptk-side-body" data-pptk-side-body></div><div class="pptk-ops" data-pptk-ops></div></aside>
    <div class="pptk-pop" data-pptk-pop hidden></div>`;
  const $ = sel => root.querySelector(sel);
  // 按模板填（2026-12-12）：独立弹窗，结果进同一份历史记录
  const fill = require('./company-ppt-fill').createPptFill({ root, ipcRenderer, notice, openSession,
    onState: () => { const btn = $('[data-pptk="fill-open"]'); if (btn && fill) btn.textContent = fill.label(); },
    onDone: () => { if (pop === 'history') void loadHistory().then(drawPop).catch(() => {}); } });
  const skeleton = () => skeletons.find(s => s.id === selected);
  const formatElapsed = from => {
    const s = Math.max(0, Math.round((Date.now() - from) / 1000));
    return s < 60 ? `已用 ${s} 秒` : `已用 ${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  };
  const sessionId = j => j?.sessionId || '';

  function ownSceneItems(scene) {
    const all = Array.isArray(scene?.items) ? scene.items : [];
    const ownCount = Number(scene?.slideItems);
    if (Number.isInteger(ownCount) && ownCount >= 0 && ownCount <= all.length) {
      return all.slice(all.length - ownCount);
    }
    return all.filter(it => !it.fromMaster);
  }
  const isImageSceneItem = it => it && (it.t === 'image' || it.t === 'img' || it.t === 'ph');

  // 从当前预览场景计算真实「模块级」交互边界框（供点图批注悬停高亮）
  function computeModules(scene) {
    if (!scene || !Array.isArray(scene.items) || !scene.w || !scene.h) return [];
    const W = scene.w, H = scene.h;
    const raw = [];
    for (const it of ownSceneItems(scene)) {
      const x = Number(it.x) || 0, y = Number(it.y) || 0, w = Number(it.w) || 0, h = Number(it.h) || 0;
      if (w < 40 || h < 18 || (w > W * 0.94 && h > H * 0.85)) continue;
      let text = '';
      if (Array.isArray(it.paras)) text = it.paras.map(p => (p.runs || []).map(r => r.text || '').join('')).join(' ').trim();
      else if (it.t === 'table') text = '数据表格';
      else if (isImageSceneItem(it)) text = it.label ? `图片区 · ${it.label}` : '图片区';
      if (!text && it.t === 'box') continue;
      raw.push({ x, y, w, h, t: it.t, text: text.slice(0, 50) });
    }
    const mods = [];
    for (const b of raw.sort((a, c) => (c.w * c.h) - (a.w * a.h))) {
      const contained = mods.find(m => b.x >= m.x - 8 && b.y >= m.y - 8 && b.x + b.w <= m.x + m.w + 8 && b.y + b.h <= m.y + m.h + 8);
      if (contained) {
        if (b.text && !contained.text.includes(b.text.slice(0, 12))) contained.text = (contained.text + ' ' + b.text).trim().slice(0, 70);
        continue;
      }
      mods.push({ ...b });
      if (mods.length >= 10) break;
    }
    return mods.map((m, idx) => {
      const cx = (m.x + m.w / 2) / W, cy = (m.y + m.h / 2) / H;
      let label = m.t === 'table' ? '数据表格' : isImageSceneItem(m) ? '图片区' : '';
      if (!label) {
        if (cy < 0.16) label = '顶部主标题';
        else if (cy > 0.86) label = '底部总结条';
        else label = (cx < 0.36 ? '左栏' : cx > 0.64 ? '右栏' : '中区') + '模块';
      }
      if (m.text && m.text.length >= 2 && m.t !== 'table') {
        const briefLbl = m.text.split(/[：:。\s]/)[0].slice(0, 10);
        if (briefLbl.length >= 2 && !label.includes(briefLbl)) label = `${label} · ${briefLbl}`;
      }
      return {
        id: `mod_${idx + 1}`,
        label,
        excerpt: m.text || '',
        xPct: Math.max(0, Math.min(96, Math.round((m.x / W) * 1000) / 10)),
        yPct: Math.max(0, Math.min(96, Math.round((m.y / H) * 1000) / 10)),
        wPct: Math.max(5, Math.min(100, Math.round((m.w / W) * 1000) / 10)),
        hPct: Math.max(4, Math.min(100, Math.round((m.h / H) * 1000) / 10)),
      };
    });
  }

  function drawCats() {
    const counts = new Map();
    for (const s of skeletons) counts.set(s.category, (counts.get(s.category) || 0) + 1);
    $('[data-pptk-cat]').innerHTML = tpl.catOptions(skeletons, category); // 内置组照旧 + 「模板库」组
  }
  function drawList() {
    const list = $('[data-pptk-list]'), visible = tpl.visible(skeletons, category);
    if (list.clientHeight) listSize = Math.max(1, Math.floor((list.clientHeight + 4) / 54));
    if (tpl.needsDownload(skeletons, category) || (tpl.isLib(category) && tpl.downloading())) { list.innerHTML = tpl.downloadCard(); $('[data-pptk-pager]').innerHTML = ''; drawTools(); return; }
    let pages = Math.max(1, Math.ceil(visible.length / listSize));
    listPage = Math.min(listPage, pages - 1);
    // 选中项在当前页（或刚由「帮我挑模板」选中）时，行数因缩略图变少后仍翻到它所在的页。
    const selAt = visible.findIndex(s => s.id === selected);
    const keepSel = selAt >= 0 && (revealSelected || shownIds.includes(selected));
    revealSelected = false;
    const rows = () => visible.slice(listPage * listSize, listPage * listSize + listSize).map(s => `<div class="pptk-sk-row${s.custom ? ' is-custom' : ''}"><button type="button" class="pptk-sk${s.id === selected ? ' on' : ''}${s.library ? ' is-lib' : ''}" data-pptk="pick" data-id="${esc(s.id)}" aria-pressed="${s.id === selected}" title="${esc(s.fit)}">${tpl.rowInner(s)}<b>${esc(s.name)}</b><span>${esc(s.fit)}</span></button>${s.custom ? `<button type="button" class="pptk-sk-del" data-pptk="del-sk" data-id="${esc(s.id)}" aria-label="删除自定义框架" title="删除这个自定义框架">×</button>` : ''}</div>`).join('');
    const bar = tpl.isLib(category) ? tpl.updateBar() : ''; // 模板库有新版或安装记录损坏时，列表顶上一行人话
    list.innerHTML = bar + rows();
    while (list.clientHeight && list.scrollHeight > list.clientHeight + 1 && listSize > 1) { listSize--; pages = Math.max(1, Math.ceil(visible.length / listSize)); list.innerHTML = bar + rows(); }
    if (keepSel && Math.floor(selAt / listSize) !== listPage) { listPage = Math.floor(selAt / listSize); list.innerHTML = bar + rows(); }
    shownIds = visible.slice(listPage * listSize, listPage * listSize + listSize).map(s => s.id);
    $('[data-pptk-pager]').innerHTML = pages > 1 ? `<button type="button" class="pptw-btn ghost sm" data-pptk="prev"${listPage ? '' : ' disabled'} aria-label="上一页">‹</button><span>${listPage + 1} / ${pages}</span><button type="button" class="pptw-btn ghost sm" data-pptk="next"${listPage < pages - 1 ? '' : ' disabled'} aria-label="下一页">›</button>` : '';
    $('[data-pptk-chain]').textContent = skeleton() ? '结构说明：' + skeleton().chain : '';
    drawTools();
  }
  function refThumbHtml(ref) {
    const img = fileUrl(ref?.thumbnail);
    if (img) return `<img src="${esc(img)}" alt="参考原页缩略图">`;
    if (ref?.svg) return ref.svg;
    if (ref?.failed || !ref?.refId) return '<span class="pptm-pv-err">参考原页</span>';
    return '<span class="pptw-pv-loading" aria-label="正在画参考页预览"></span>';
  }
  function summarizeSourceScene(scene, label = '') {
    const parts = [];
    if (label) parts.push(`参考来源：${label}`);
    if (scene && Array.isArray(scene.items) && scene.w && scene.h) {
      const own = ownSceneItems(scene);
      const mods = computeModules(scene);
      const tables = own.filter(it => it.t === 'table').length;
      const images = own.filter(isImageSceneItem).length;
      const areas = mods.map(m => m.label).slice(0, 6);
      const counts = [`约 ${mods.length || scene.items.length} 个主要内容区`, tables ? `含 ${tables} 张表格` : '', images ? `含 ${images} 处图示` : ''].filter(Boolean).join('、');
      if (counts) parts.push(`原页版面组成：${counts}`);
      if (areas.length) parts.push(`模块分布：${areas.join(' / ')}`);
    }
    return parts.join('；');
  }
  function drawSrc() {
    const box = $('[data-pptk-ref]');
    if (!box) return;
    if (!sourceRef) { box.hidden = true; box.innerHTML = ''; return; }
    const cleanFrom = String(sourceRef.label || '').replace(/^来自/, '');
    box.hidden = false;
    box.innerHTML = `<button type="button" class="pptk-ref-thumb" data-pptk="ref-zoom" title="点击放大查看参考原页">${refThumbHtml(sourceRef)}</button>`
      + `<div class="pptk-ref-meta"><b>参考原页</b><span title="${esc(cleanFrom)}">${esc(cleanFrom)}</span><small>已提取要点并附带原页结构参考；选框架按所选重排，点「AI 出 3 版」自动选 3 种框架</small></div>`
      + `<div class="pptk-ref-acts"><button type="button" class="pptw-btn ghost sm" data-pptk="ref-zoom">放大对照</button><button type="button" class="pptk-x" data-pptk="src-clear" aria-label="移出参考原页" title="移出参考原页">×</button></div>`;
  }
  async function loadSourceRefSvg(ref) {
    if (!ref || !ref.refId) return;
    if (ref.svg && ref.scene) return;
    try {
      const ch = ref.previewChannel || 'ppt-preview';
      const r = await ipcRenderer.invoke('company-assistant:' + ch, { id: ref.refId });
      if (sourceRef !== ref) return;
      if (r?.ok && r.scene) {
        ref.scene = r.scene;
        ref.referenceNote = summarizeSourceScene(r.scene, ref.label);
        if (!ref.thumbnail && !ref.svg) ref.svg = require('./ppt-slide-svg').sceneSvg(r.scene, { title: '参考原页预览' });
      } else if (!ref.thumbnail && !ref.svg) {
        ref.failed = true;
      }
      drawSrc();
      if (pop === 'ref-zoom') drawPop();
    } catch {
      if (sourceRef === ref && !ref.thumbnail && !ref.svg) { ref.failed = true; drawSrc(); if (pop === 'ref-zoom') drawPop(); }
    }
  }
  function drawAtt() {
    const box = $('[data-pptk-att]'), slot = $('[data-pptk-addimg]'), pickSlot = $('[data-pptt-pickslot]');
    if (pickSlot) pickSlot.innerHTML = tpl.pickButton();
    if (slot) slot.innerHTML = feat.attach ? `<button type="button" class="pptw-btn ghost sm" data-pptk="attach"${dis('attach')} title="附带本机截图补充本页内容上下文；也可以直接 Ctrl+V 粘贴">+ 图片</button>` : '';
    if (!box) return;
    box.innerHTML = attachments.map((a, i) => `<span class="pptk-chip" title="${esc(a.name || a.path)}">${esc((a.name || a.path).split(/[\\/]/).pop())}<button type="button" class="pptk-x" data-pptk="att-del" data-i="${i}" aria-label="去掉这张图">×</button></span>`).join('');
    box.hidden = !box.innerHTML;
  }

  // 是否是「可修改的成品页」（区别于空白框架示意页）：只有真实生成过的成品才显示「点图批注」和「让 AI 修改」
  const isEditableOutput = () => Boolean(job?.path && job.kind !== 'example' && job.kind !== 'extract_skeleton' && !editing && !currentRunning());
  const styleChanged = () => Boolean(isEditableOutput() && feat.skills && normSkillId(activeSkill) !== normSkillId(job?.skillId));
  const activeSkillLabel = () => String(skills.find(s => s.id === activeSkill)?.name || '').replace(/（.*?）|\(.*?\)/g, '').trim() || '当前 Skill';

  function pinsHtml() {
    if (!isEditableOutput()) return '';
    if (!annotating && !annos.length) return '';
    const mods = annotating ? computeModules(lastScene) : [];
    const modBoxes = mods.map(m => `<button type="button" class="pptk-modbox" data-pptk-mod="${esc(m.id)}" data-label="${esc(m.label)}" data-excerpt="${esc(m.excerpt)}" style="left:${m.xPct}%;top:${m.yPct}%;width:${m.wPct}%;height:${m.hPct}%" title="点击批注：${esc(m.label)}"><span>${esc(m.label)}</span></button>`).join('');
    const marks = annos.map((a, i) => `<button type="button" class="pptk-pin" data-pptk="pin" data-i="${i}" style="left:${a.xPct}%;top:${a.yPct}%" title="${esc((a.regionLabel ? a.regionLabel + '：' : '') + a.comment)}（点一下删掉）">${CIRCLED[i] || i + 1}</button>`).join('');
    let d = '';
    if (annoDraft) {
      const lx = Math.max(18, Math.min(82, Number(annoDraft.xPct) || 50));
      const up = (Number(annoDraft.yPct) || 0) > 64;
      const ly = Math.max(8, Math.min(92, Number(annoDraft.yPct) || 50));
      d = `<div class="pptk-pinbox${up ? ' flip-up' : ''}" style="left:${lx}%;top:${ly}%">${annoDraft.regionLabel ? `<div class="pptk-pinbox-tag">模块：${esc(annoDraft.regionLabel)}</div>` : ''}<textarea data-pptk-anno rows="2" placeholder="这个模块怎么改？例如：精简成 3 条要点 / 把数字改成 1.8X" aria-label="这一块的修改要求"></textarea><div class="pptk-actions"><button type="button" class="pptw-btn pri sm" data-pptk="anno-ok">记下</button><button type="button" class="pptw-btn ghost sm" data-pptk="anno-cancel">取消</button></div></div>`;
    }
    return `<div class="pptk-pins${annotating ? ' on' : ''}" data-pptk-pins>${modBoxes}${marks}${d}</div>`;
  }

  function makeStepsHtml(curJob) {
    if (!curJob || !ACTIVE.includes(curJob.state)) return '';
    const ev = Array.isArray(curJob.trace?.events) ? curJob.trace.events : [];
    const skCount = ev.filter(e => e.kind === 'make_skeleton').length;
    const matCount = ev.filter(e => e.kind === 'make_materials').length;
    const subCount = ev.filter(e => e.kind === 'make_submit').length;
    const ready = Boolean(curJob.sessionId || ev.length || /已开始写|正在读取|正在挑选|已提交/.test(curJob.waiting || ''));
    const stage = subCount > 0 || curJob.state === 'revising' ? 2 : (skCount > 0 || matCount > 0) ? 1 : ready ? 1 : 0;
    const steps = [
      ['唤起助理', ready ? '已连接' : '连接会话中'],
      ['构思内容与结构', skCount || matCount ? `已读 ${skCount} 框架${matCount ? ` · ${matCount} 次查素材` : ''}` : '整理观点与版式'],
      ['生成并自查版式', subCount ? `已提交 ${subCount} 版` : '输出可编辑 PPT'],
    ];
    return `<ol class="pptk-steps">${steps.map(([t, d], idx) => `<li class="${idx < stage ? 'done' : idx === stage ? 'now' : ''}"><b>${t}</b><small>${esc(d)}</small></li>`).join('')}</ol>`;
  }

  function drawGroupBanner() {
    const bar = $('[data-pptk-gbanner]');
    if (!bar) return;
    const waitingVars = group.filter(j => ACTIVE.includes(j.state));
    const doneVars = group.filter(j => !ACTIVE.includes(j.state) && j.path);
    if (!group.length || currentRunning() || !waitingVars.length || !doneVars.length) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    const sid = sessionId(waitingVars[0]) || sessionId(job);
    bar.hidden = false;
    bar.innerHTML = `<span class="pptk-gb-copy"><i class="pptk-spin sm" aria-hidden="true"></i><b>${esc(doneVars.map(x => x.variant).join('、'))} 已出稿可先看</b><span>助理正在继续写 ${esc(waitingVars.map(x => x.variant).join('、'))}…</span></span><div class="pptk-gb-acts">${openSession && sid ? '<button type="button" class="pptw-btn ghost sm" data-pptk="session">查看会话</button>' : ''}${feat.cancel ? `<button type="button" class="pptw-btn sec sm" data-pptk="stop"${dis('stop')}>停止剩余</button>` : ''}</div>`;
  }

  function drawCap() {
    const capType = job?.kind === 'example' ? '框架示意' : job?.kind === 'extract_skeleton' ? '提取的框架' : job?.kind === 'deck' ? '多页成品' : '生成成品';
    $('[data-pptk-cap]').innerHTML = job?.path ? `<b>${capType}</b><span>${esc(job.skeleton)}</span><i title="${esc(job.path)}">${esc(job.path.split(/[\\/]/).pop())}</i>` : '<b>版式预览</b>';
    if (group.length) {
      $('[data-pptk-cap]').insertAdjacentHTML('afterbegin', `<span class="pptk-vars" role="tablist" aria-label="方案">${group.map(j => {
        const mark = ACTIVE.includes(j.state) ? ' …' : j.state === 'error' ? ' ✕' : j.path ? ' ✓' : '';
        return `<button type="button" role="tab" class="pptk-var${j.id === job?.id ? ' on' : ''}${!ACTIVE.includes(j.state) && j.path ? ' is-ready' : ''}" data-pptk="variant" data-id="${esc(j.id)}" aria-selected="${j.id === job?.id}" title="${esc(j.skeleton)}">${esc(j.variant)}${mark}</button>`;
      }).join('')}</span>`);
    }
  }
  function drawStage() {
    const stage = $('[data-pptk-stage]');
    const runLabel = job?.kind === 'extract_skeleton' ? 'AI 正在提取这页的版面框架…' : (STEP[job?.state] || '正在处理…');
    const running = busy || (job && ACTIVE.includes(job.state) ? { text: runLabel, from: job.turnStartedAt || job.startedAt } : null);
    drawCap();
    drawTools();
    drawGroupBanner();
    if (editing) {
      const paste = editing === 'paste';
      stage.innerHTML = `<div class="pptk-edit"><textarea data-pptk-spec spellcheck="false" aria-label="页面源码" placeholder="${paste ? '把别的 AI 写好的页面说明（JSON）粘到这里。' : ''}"></textarea><p class="pptk-err" data-pptk-err role="alert" hidden></p><div class="pptk-actions"><button type="button" class="pptw-btn pri" data-pptk="${paste ? 'paste-go' : 'rerender'}">${paste ? '生成' : '重新生成'}</button><button type="button" class="pptw-btn sec" data-pptk="edit-cancel">取消</button><span class="pptw-hint">${paste ? '直接生成，不经过助理。' : '直接改文字和数字；结构不熟时只改引号里的内容。'}</span></div></div>`;
      if (!paste) {
        const editable = job?.kind === 'deck' && Array.isArray(job.specs) ? { pages: job.specs } : (job?.spec ?? {});
        stage.querySelector('[data-pptk-spec]').value = JSON.stringify(editable, null, 2);
      }
      drawAsk();
      return;
    }
    const slide = svg ? `<div class="pptk-slide${running ? ' dim' : ''}">${svg}${pinsHtml()}</div>` : '';
    const sid = sessionId(job);
    const blk = job?.blocking;
    const blockingActs = running && blk?.chatId ? `<div class="pptk-actions pptk-blocking-acts">${openSession && blk.sessionId ? `<button type="button" class="pptw-btn ghost sm" data-pptk="blocking-session" data-sid="${esc(blk.sessionId)}">查看前面任务</button>` : ''}<button type="button" class="pptw-btn sec sm" data-pptk="stop-blocking" data-chat-id="${esc(blk.chatId)}">停止前面任务</button></div>` : '';
    const stop = running && job && feat.cancel ? `<div class="pptk-actions">${require('./backstage-jump').backstageButtonHtml({ sessionId: sid || '', from: 'ppt-make' })}<button type="button" class="pptw-btn sec sm" data-pptk="stop"${dis('stop')}>停止生成</button>${openSession && sid ? '<button type="button" class="pptw-btn ghost sm" data-pptk="session">查看会话</button>' : ''}</div>` : '';
    const stepsHtml = running && job ? makeStepsHtml(job) : '';
    const wait = running ? `<div class="pptk-busy" role="status"><i class="pptk-spin" aria-hidden="true"></i><b>${esc(running.text)}</b><span data-pptk-clock>${formatElapsed(running.from)}</span>${stepsHtml}${job?.toolStep ? `<small>${esc(job.toolStep)}</small>` : ''}${job?.waiting ? `<small>${esc(job.waiting)}</small>` : ''}${runtimeLine(job)}${blockingActs}${job?.state === 'waiting_agent' ? `<small>${job.groupId ? '三版一起写，通常 3–6 分钟；第一版写好立即展示预览，不用等三版全完。' : '通常 1–3 分钟，可以先去做别的，回来还在这里。'}</small>` : ''}${stop}</div>` : '';
    const hasPrevOutput = Boolean(job?.path && job.kind !== 'example' && job.kind !== 'extract_skeleton');
    const errCard = failure && typeof window !== 'undefined' ? window.HubErrorCard : null;
    const errKnown = errCard ? (errCard.knownHtml?.({ area: 'codeagent', title: failure, details: failure }) || '') + (errCard.assistHtml?.({ area: 'codeagent', title: failure, details: failure }) || '') : '';
    const failed = failure ? `<div class="pptk-fail" role="alert"><strong>这一页没有生成出来</strong><p>${esc(failure)}</p>${errKnown}<p>下一步：点「重试」再生成一次；${hasPrevOutput ? '也可以先回到上一版成品继续看。' : '或点左侧其他框架先看预览。'}</p><div class="pptk-actions"><button type="button" class="pptw-btn pri" data-pptk="start">重试</button>${hasPrevOutput ? '<button type="button" class="pptw-btn sec" data-pptk="dismiss-fail">回到上一版成品</button>' : ''}<button type="button" class="pptw-btn ${hasPrevOutput ? 'ghost' : 'sec'}" data-pptk="example">恢复框架预览</button></div></div>` : '';
    stage.innerHTML = (failed ? failed + runtimeLine(job) : '') || (slide + wait + (running ? '' : runtimeLine(job))) || '<p class="pptw-empty">在左侧选一个框架，写一句这页要讲什么，点击「生成这一页」或「AI 出 3 版」。</p>';
    clearInterval(clock); clock = null;
    if (running && shown) clock = setInterval(() => { const el = root.querySelector('[data-pptk-clock]'); if (el) el.textContent = formatElapsed(running.from); }, 1000);
    if (annoDraft) { const t = root.querySelector('[data-pptk-anno]'); if (t) t.focus(); }
    drawAsk();
  }

  // 中栏工具条：翻页 + 写页风格 + 点图批注（仅成品页）+ 历史记录 + 角落「⋯」小菜单
  function drawTools() {
    const tools = $('[data-pptk-tools]'), total = Number(job?.pages) || 1;
    const pager = total > 1 ? `<span class="pptk-dpage"><button type="button" class="pptw-btn ghost sm" data-pptk="pg-prev"${previewPage > 1 ? '' : ' disabled'} aria-label="上一页">‹</button><b>${previewPage} / ${total} 页</b><button type="button" class="pptw-btn ghost sm" data-pptk="pg-next"${previewPage < total ? '' : ' disabled'} aria-label="下一页">›</button></span>` : '';
    const curSkillObj = skills.find(s => s.id === activeSkill) || skills[0];
    const skillTip = curSkillObj ? `${curSkillObj.name}：${curSkillObj.desc || '挂载本机或导入的 PPT Skill 指导做页'}` : '挂载本机或导入的 PPT Skill 指导做页';
    const optLabel = s => (s.id === 'default' || s.source === 'imported' || !s.sourceLabel ? s.name : `${s.name} · ${s.sourceLabel}`);
    const pick = feat.skills && skills.length
      ? `<label class="pptw-sr" for="company-ppt-make-skill">PPT Skill</label><select id="company-ppt-make-skill" class="pptk-cat pptk-skill-sel" data-pptk-skill title="${esc(skillTip)}">${skills.filter(s => s.id).map(s => `<option value="${esc(s.id)}"${s.id === activeSkill ? ' selected' : ''} title="${esc(s.desc || '')}">${esc(optLabel(s))}</option>`).join('')}</select><button type="button" class="pptw-btn ghost sm pptk-skill-help" data-pptk="skill-guide" title="自动识别本机已装 PPT Skill，或导入本地 SKILL.md">管理 Skill${skills.length > 1 ? ` · ${skills.length - 1}` : ''}</button>`
      : '';
    const spacer = '<span class="pptk-tools-spacer"></span>';
    const pin = isEditableOutput() && feat.revise ? `<button type="button" class="pptw-btn ${annotating ? 'pri' : 'sec'} sm" data-pptk="anno-mode" aria-pressed="${annotating}" title="开启后悬停画布高亮对应模块，点击即可精准批注修改">点图批注${annos.length ? ` · ${annos.length}` : ''}</button>` : '';
    const his = feat.history ? `<button type="button" class="pptw-btn ghost sm" data-pptk="history"${dis('history')} title="只记录真正生成出来的 PPT 成品，重启 Hub 不丢失">历史记录</button>` : '';
    const moreMenu = `<details class="pptk-more-menu" data-pptk-more><summary class="pptw-btn ghost sm" title="更多工具（外部 AI 协作 / 导出模板包）">⋯</summary><div class="pptk-more-pop"><button type="button" class="pptw-btn ghost sm" data-pptk="guide">复制写法说明（给外部 AI）</button><button type="button" class="pptw-btn ghost sm" data-pptk="paste">粘贴外部 AI 页面说明</button><button type="button" class="pptw-btn ghost sm" data-pptk="pack">导出全部内置模板 (.pptx)</button>${job?.spec ? '<button type="button" class="pptw-btn ghost sm" data-pptk="edit">高级：编辑页面源码</button>' : ''}</div></details>`;
    const nextHtml = pager + pick + spacer + pin + his + moreMenu;
    if (tools.dataset.lastHtml !== nextHtml) {
      const wasMoreOpen = Boolean(tools.querySelector('[data-pptk-more]')?.open);
      tools.innerHTML = nextHtml;
      tools.dataset.lastHtml = nextHtml;
      if (wasMoreOpen) { const m = tools.querySelector('[data-pptk-more]'); if (m) m.open = true; }
    }
    tools.hidden = false;
  }

  // 底部修改条：只在真正生成的成品页显示「让 AI 修改」（切换 Skill / 增删批注时保留用户输入草稿）
  function drawAsk() {
    const ask = $('[data-pptk-ask]');
    const prevEl = ask.querySelector('[data-pptk-instr]');
    const hadFocus = Boolean(prevEl && document.activeElement === prevEl);
    const prevSelStart = hadFocus ? prevEl.selectionStart : null;
    const prevSelEnd = hadFocus ? prevEl.selectionEnd : null;
    if (!feat.revise || !job?.path || editing) { ask.hidden = true; ask.innerHTML = ''; return; }
    if (job.kind === 'example' || job.kind === 'extract_skeleton') {
      ask.hidden = false;
      const savedCat = job.savedSkeletonCategory || '我的';
      ask.innerHTML = `<span class="pptw-hint">${job.kind === 'extract_skeleton' ? `框架已保存到左侧「${esc(savedCat)}」分类：在左侧写好这页要讲的内容，点「生成这一页」即可直接套用。` : '当前是框架示意：在左侧写好要讲的内容点「生成这一页」或「AI 出 3 版」后，可开启点图批注并让 AI 局部修改。'}</span>`;
      return;
    }
    ask.hidden = false;
    if (busyNow()) {
      if (!currentRunning()) {
        ask.innerHTML = '<span class="pptw-hint">其他方案仍在生成中，完成后可切换对比或追改；当前方案可直接用右侧按钮打开或插入。</span>';
        return;
      }
      const sid = sessionId(job);
      ask.innerHTML = `<span class="pptw-hint">助理正在写，这期间可以先去做别的。</span><button type="button" class="pptw-btn sec sm" data-pptk="stop"${dis('stop')}>停止生成</button>${openSession && sid ? '<button type="button" class="pptw-btn ghost sm" data-pptk="session">查看会话</button>' : ''}`;
      return;
    }
    const n = annos.length, changedStyle = styleChanged(), styleName = activeSkillLabel();
    const ph = n
      ? (changedStyle ? `已切换 Skill「${styleName}」，可补充整体要求或直接按批注与新 Skill 修改` : '可补充一句整体要求（不写也行，点右侧按钮直接按红点批注修改）')
      : (changedStyle ? `已切换 Skill「${styleName}」：可直接点右侧按钮按新 Skill 重写，也可补充额外要求` : '告诉 AI 怎么改这页，或点上方「点图批注」选中具体模块修改');
    const btnText = changedStyle
      ? (n ? `按「${styleName}」修改（含 ${n} 处批注）` : `按「${styleName}」重写`)
      : (n ? `让 AI 修改（含 ${n} 处批注）` : '让 AI 修改');
    ask.innerHTML = `<label class="pptw-sr" for="company-ppt-make-instr">告诉 AI 怎么改这页</label><input id="company-ppt-make-instr" class="pptk-instr" data-pptk-instr placeholder="${esc(ph)}"><button type="button" class="pptw-btn pri sm" data-pptk="revise"${dis('revise')}>${esc(btnText)}</button>${openSession && sessionId(job) ? '<button type="button" class="pptw-btn ghost sm" data-pptk="session">查看会话</button>' : ''}`;
    const nextEl = ask.querySelector('[data-pptk-instr]');
    if (nextEl) {
      nextEl.value = reviseDraft;
      if (hadFocus) {
        nextEl.focus();
        if (prevSelStart != null && prevSelEnd != null) {
          try { nextEl.setSelectionRange(prevSelStart, prevSelEnd); } catch { /* ignore */ }
        }
      }
    }
  }

  const more = (items, unit) => items.length > SHOW_MAX ? `<li class="more">另有 ${items.length - SHOW_MAX} ${unit}，打开 PPT 后查看</li>` : '';
  function drawSide() {
    const body = $('[data-pptk-side-body]'), ops = $('[data-pptk-ops]'), r = job?.report;
    const annoList = annos.length ? `<section><h3>模块批注<i>${annos.length}</i></h3><ul class="pptk-annos">${annos.map((a, i) => `<li><b>${CIRCLED[i] || i + 1}</b><span title="${esc(a.comment)}">${a.regionLabel ? `<em>${esc(a.regionLabel)}</em> ` : ''}${esc(a.comment)}</span><button type="button" class="pptk-x" data-pptk="anno-del" data-i="${i}" aria-label="删掉第 ${i + 1} 处批注">×</button></li>`).join('')}</ul></section>` : '';
    if (!r) { body.innerHTML = annoList || '<p class="pptw-empty">生成后，这里列出自查提醒、待贴图位与操作。</p>'; ops.innerHTML = job?.path ? opsHtml() : ''; return; }
    const warnings = r.warnings || [], unfilledSlots = r.imageSlots || [];
    const filledEntries = [...filledSlots.entries()];
    const totalSlotCount = unfilledSlots.length + filledEntries.length;
    const unfilledHtml = unfilledSlots.slice(0, SHOW_MAX).map((s, idx) => {
      const isMaterial = /^素材[:：]/.test(String(s || ''));
      const btn = !isMaterial && feat.attach && job?.spec
        ? `<button type="button" class="pptw-btn ghost sm" data-pptk="fill-slot" data-slot-i="${idx}" data-slot-label="${esc(s)}"${dis('fill-slot')} title="选一张本机截图直接嵌进这个图位">填入本机图片</button>`
        : '';
      return `<li title="${esc(s)}"><span>${esc(s)}</span>${btn}</li>`;
    }).join('');
    const filledHtml = filledEntries.map(([key, info]) => `<li class="is-filled" title="${esc(info.label)} · 已填入 ${esc(info.name)}"><span><b>已填</b> ${esc(info.name)}</span><span class="pptk-slot-acts"><button type="button" class="pptw-btn ghost sm" data-pptk="replace-slot" data-slot-key="${esc(key)}"${dis('fill-slot')}>换图</button><button type="button" class="pptw-btn ghost sm" data-pptk="revert-slot" data-slot-key="${esc(key)}"${dis('fill-slot')}>撤回</button></span></li>`).join('');

    const slotHint = job?.kind === 'example'
      ? '提前填图会在点「生成这一页」时连同图位一起带给 AI；也可以生成成品后再一键换图。'
      : '可随时填入本机截图、更换或撤回。';
    const fixWarnBtn = warnings.length && isEditableOutput() && feat.revise && !busyNow()
      ? `<button type="button" class="pptw-btn sec sm pptk-fix-warn" data-pptk="fix-warnings"${dis('revise')} title="把上面的自查提醒发给 AI，自动精简或微调版式">让 AI 自动修掉提醒</button>`
      : '';
    body.innerHTML = `${annoList}
      <section><h3>待贴图位${totalSlotCount ? `<i>${totalSlotCount}</i>` : ''}</h3>${totalSlotCount ? `<p class="pptw-hint" style="margin:0 0 6px">${slotHint}</p><ul class="pptk-slots">${filledHtml}${unfilledHtml}${more(unfilledSlots, '处')}</ul>` : '<p class="pptk-none">这一页没有留图位</p>'}</section>
      <section><h3>自查提醒${warnings.length ? `<i>${warnings.length}</i>` : ''}</h3>${warnings.length ? `<ul class="pptk-warn">${warnings.slice(0, SHOW_MAX).map(w => `<li title="${esc(w)}">${esc(w)}</li>`).join('')}${more(warnings, '条')}</ul>${fixWarnBtn}` : '<p class="pptk-ok">没有发现问题</p>'}</section>
      <section><h3>统计</h3><dl class="pptk-stat"><dt>字数</dt><dd>${Number(r.chars ?? r.charCount) || 0}</dd><dt>最小字号</dt><dd>${r.minFont ? r.minFont + ' pt' : '—'}</dd></dl></section>`;
    ops.innerHTML = opsHtml();
  }
  function opsHtml() {
    const pages = Number(job?.pages) || 1;
    const insertLabel = pages > 1 ? `插入第 ${previewPage} 页到当前文稿` : '插入到当前文稿';
    return `<button type="button" class="pptw-btn pri" data-pptk="open">用 PowerPoint 打开${pages > 1 ? `整份（${pages} 页）` : ''}</button><button type="button" class="pptw-btn sec" data-pptk="insert">${insertLabel}</button><button type="button" class="pptw-btn sec" data-pptk="folder">打开所在文件夹</button>`;
  }
  function draw() { drawList(); drawSrc(); drawAtt(); drawStage(); drawSide(); }

  // ---- 弹层：历史记录 / 参考原页大图对照
  function drawPop() {
    const box = $('[data-pptk-pop]');
    box.hidden = !pop;
    if (!pop) { box.innerHTML = ''; return; }
    if (pop === 'tpl-pick') { box.innerHTML = tpl.pickHtml(); if (!box.innerHTML) box.hidden = true; return; }
    if (pop === 'history') {
      const when = t => t ? new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      box.innerHTML = `<div class="pptk-pop-card"><header><b>已生成的 PPT 成品（最近 30 份）</b><button type="button" class="pptk-x" data-pptk="pop-close" aria-label="关闭">×</button></header><p class="pptw-hint">只记录真正生成的成品，浏览框架示意不会记入历史。</p>${history.length ? `<ul class="pptk-his">${history.map(h => `<li><button type="button" class="pptk-his-i${h.id === job?.id ? ' on' : ''}" data-pptk="his-load" data-id="${esc(h.id)}"><b>${esc(h.title || '（未命名成品）')}</b><small>${esc(h.kind === 'deck' ? `整套 ${h.pages} 页` : h.skeleton || '单页')} · ${esc(when(h.createdAt))}</small></button></li>`).join('')}</ul>` : '<p class="pptw-empty">还没有已生成的成品。在左侧写好内容点「生成这一页」后，成品会自动保存在这里。</p>'}</div>`;
      return;
    }
    if (pop === 'ref-zoom' && sourceRef) {
      box.innerHTML = `<div class="pptk-pop-card pptk-ref-modal" role="dialog" aria-modal="true" aria-label="参考原页大图"><header><b>参考原页 · ${esc(sourceRef.label)}</b><button type="button" class="pptk-x" data-pptk="pop-close" aria-label="关闭">×</button></header><div class="pptk-ref-big">${refThumbHtml(sourceRef)}</div><p class="pptw-hint">仅供对照内容结构，左侧文字可自由增删后点「生成这一页」。</p></div>`;
      return;
    }
    if (pop === 'skill-guide') {
      const hasExternal = skills.some(s => s.id && s.id !== 'default');
      const cards = skills.filter(s => s.id).map(s => {
        const isOn = s.id === activeSkill;
        const isDefault = s.id === 'default';
        const showPreview = previewSkillId === s.id && s.content;
        const badges = [
          isOn ? '<em class="pptk-sg-cur">当前使用</em>' : '',
          !isDefault && s.source !== 'imported' && s.sourceLabel ? `<span class="pptk-sg-badge"${s.file ? ` title="${esc(s.file)}"` : ''}>${esc(s.sourceLabel)}</span>` : '',
        ].filter(Boolean).join('');
        const acts = [
          `<button type="button" class="pptw-btn ${isOn ? 'ghost' : 'pri'} sm" data-pptk="skill-pick" data-id="${esc(s.id)}"${isOn ? ' disabled' : ''}>${isOn ? '已选用' : '选用'}</button>`,
          s.content ? `<button type="button" class="pptw-btn ghost sm" data-pptk="skill-preview" data-id="${esc(s.id)}">${showPreview ? '收起内容' : '查看 SKILL.md'}</button>` : '',
          s.removable ? `<button type="button" class="pptw-btn ghost sm pptm-detail-del" data-pptk="skill-delete" data-id="${esc(s.id)}">移除</button>` : '',
          s.pinned ? `<button type="button" class="pptw-btn ghost sm" data-pptk="skill-unpin" data-id="${esc(s.id)}">取消加入</button>` : '',
        ].filter(Boolean).join('');
        return `<div class="pptk-sg-card${isOn ? ' on' : ''}">
          <div class="pptk-sg-head"><b>${esc(s.name)}</b><span class="pptk-sg-badges">${badges}</span></div>
          <p class="pptk-sg-desc">${esc(s.desc || '')}</p>
          ${showPreview ? `<pre class="pptk-sg-pre">${esc(s.content.slice(0, 1600))}${s.content.length > 1600 ? '\n…（后续内容完整注入）' : ''}</pre>` : ''}
          <div class="pptk-sg-acts">${acts}</div>
        </div>`;
      }).join('');
      const emptyTip = !hasExternal
        ? '<div class="pptk-sg-empty"><b>暂未在常见技能目录里自动发现 PPT Skill</b><p>你可以直接点上方「+ 导入 SKILL.md」导入本地 <code>SKILL.md</code> 文件。</p></div>'
        : '';
      const otherSection = otherLocalSkills.length
        ? `<details class="pptk-sg-others"><summary>本机其他已装技能（${otherLocalSkills.length} 个，可手动加入 PPT）</summary><ul class="pptk-sg-other-list">${otherLocalSkills.map(s => `<li><div><b>${esc(s.name)}</b><span class="pptk-sg-badge">${esc(s.sourceLabel || '本机')}</span><small>${esc(s.desc || '')}</small></div><button type="button" class="pptw-btn sec sm" data-pptk="skill-pin" data-id="${esc(s.id)}">+ 加入 PPT</button></li>`).join('')}</ul></details>`
        : '';
      box.innerHTML = `<div class="pptk-pop-card pptk-skill-modal" role="dialog" aria-modal="true" aria-label="PPT Skill 管理与导入">
        <header><b>PPT Skill 识别与导入</b><button type="button" class="pptk-x" data-pptk="pop-close" aria-label="关闭">×</button></header>
        <p class="pptw-hint">自动识别本机已装的 PPT 相关 <code>SKILL.md</code>，也支持导入外部 <code>SKILL.md</code> 文件；选中后会在「生成这一页」「AI 出 3 版」和「让 AI 修改」中统一生效。</p>
        <div class="pptk-sg-toolbar">
          <button type="button" class="pptw-btn pri sm" data-pptk="skill-import-file"${dis('skill-import')}>+ 导入 SKILL.md</button>
          <button type="button" class="pptw-btn ghost sm" data-pptk="skill-refresh"${dis('skill-refresh')}>重新扫描</button>
        </div>
        ${emptyTip}
        <div class="pptk-sg-grid">${cards}</div>
        ${otherSection}
        <div class="pptk-sg-foot"><button type="button" class="pptw-btn sec sm" data-pptk="pop-close">关闭</button></div>
      </div>`;
      return;
    }
    if (pop === 'extract' && extractDraft) {
      const pageOpts = (extractDraft.pages || []).map(p => `<option value="${p.page}"${p.page === extractDraft.page ? ' selected' : ''}>第 ${p.page} 页 · ${esc(p.title)}</option>`).join('');
      const knownCats = [...new Set(['我的', ...skeletons.map(s => s.category).filter(Boolean)])];
      const curCat = extractDraft.category || '我的';
      const isCustomNew = curCat === '__new__';
      const catOpts = knownCats.map(c => `<option value="${esc(c)}"${curCat === c ? ' selected' : ''}>${esc(c)}</option>`).join('')
        + `<option value="__new__"${isCustomNew ? ' selected' : ''}>+ 新建分类…</option>`;
      box.innerHTML = `<div class="pptk-pop-card pptk-extract-modal" role="dialog" aria-modal="true" aria-label="AI 提取页面框架"><header><b>AI 提取可复用框架</b><button type="button" class="pptk-x" data-pptk="pop-close" aria-label="关闭">×</button></header><p class="pptw-hint">来源：<b>${esc(extractDraft.fileName)}</b>（共 ${extractDraft.totalPages} 页）。AI 会提取该页的栏位、模块和图位结构，保存到你指定的分类供反复套用。</p><div class="pptk-ext-field"><label for="pptk-ext-page">选择要提取哪一页</label><select id="pptk-ext-page" class="pptk-cat" data-pptk-ext-page>${pageOpts}</select></div><div class="pptk-ext-field"><label for="pptk-ext-name">框架名称</label><input id="pptk-ext-name" type="text" class="pptk-instr" data-pptk-ext-name maxlength="32" value="${esc(extractDraft.name)}" placeholder="例如：三栏架构对比页"></div><div class="pptk-ext-field"><label for="pptk-ext-cat">保存到分类</label><select id="pptk-ext-cat" class="pptk-cat" data-pptk-ext-cat>${catOpts}</select>${isCustomNew ? `<input id="pptk-ext-cat-custom" type="text" class="pptk-instr pptk-ext-cat-custom" data-pptk-ext-cat-custom maxlength="20" value="${esc(extractDraft.customCategory || '')}" placeholder="输入新分类名称，例如：季度述职">` : ''}</div><div class="pptk-actions" style="margin-top:12px"><button type="button" class="pptw-btn pri" data-pptk="extract-go"${dis('extract-go')}>开始 AI 提取</button><button type="button" class="pptw-btn sec" data-pptk="pop-close">取消</button></div></div>`;
    }
  }

  const editorError = message => { const el = root.querySelector('[data-pptk-err]'); if (el) { el.textContent = message; el.hidden = false; } return null; };
  function readSpec() {
    const text = root.querySelector('[data-pptk-spec]').value, start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start < 0 || end < start) return editorError('没有找到页面说明：应是一个以 { 开头、以 } 结尾的内容。');
    try { return JSON.parse(text.slice(start, end + 1)); }
    catch (error) {
      const pos = /position (\d+)/.exec(error.message);
      return editorError(pos ? `第 ${text.slice(0, start + Number(pos[1])).split('\n').length} 行附近有错：${error.message}` : `内容不完整或有错：${error.message}`);
    }
  }
  async function loadPreview() {
    if (!job?.path) return;
    const total = Number(job.pages) || 1;
    if (previewPage > total) previewPage = total;
    if (previewPage < 1) previewPage = 1;
    const key = `${job.id}:${job.rev}:${previewPage}`;
    if (key === svgKey) return;
    const hit = previews.get(key);
    if (hit) { previews.delete(key); previews.set(key, hit); svg = hit.svg; lastScene = hit.scene; svgKey = key; return; }
    try {
      const r = await call('ppt-make-preview', { jobId: job.id, page: previewPage });
      if (key !== `${job.id}:${job.rev}:${previewPage}`) return;
      const nextSvg = require('./ppt-slide-svg').sceneSvg(r.scene, { title: '这一页的版式预览' });
      const entry = { svg: nextSvg, scene: r.scene };
      previews.set(key, entry);
      while (previews.size > PREVIEW_MAX) previews.delete(previews.keys().next().value);
      svg = nextSvg; lastScene = r.scene; svgKey = key;
    } catch (error) { if (!svg) notice('这一页的预览画不出来：' + error.message); }
  }
  async function take(next, { keepEditing = false, keepFilled = false } = {}) {
    const changedJob = !job || job.id !== next?.id;
    job = next; failure = job.state === 'error' ? job.error : null; if (!keepEditing) editing = false;
    if (changedJob) { annos = []; annotating = false; annoDraft = null; reviseDraft = ''; if (!keepFilled) filledSlots.clear(); }
    if (job.groupId) group = group.map(j => (j.id === job.id ? job : j)); else group = [];
    if (job.kind === 'extract_skeleton' && job.state === 'done' && job.savedSkeletonId && job.savedSkeletonId !== lastSavedSkId) {
      lastSavedSkId = job.savedSkeletonId;
      try {
        skeletons = (await call('ppt-make-skeletons')).skeletons || skeletons;
        const savedCat = job.savedSkeletonCategory || '我的';
        category = savedCat;
        selected = job.savedSkeletonId;
        listPage = 0;
        drawCats();
        drawList();
        notice(`已把「${job.skeleton || '新框架'}」保存到左侧「${savedCat}」分类，现在可以直接写内容套用。`);
      } catch { /* 刷新列表失败不阻断预览 */ }
    }
    await loadPreview();
    draw();
    clearTimeout(pollTimer);
    if (ACTIVE.includes(job.state) && shown) pollTimer = setTimeout(() => { void poll(); }, 1500);
    else if (group.some(j => ACTIVE.includes(j.state)) && shown) pollTimer = setTimeout(() => { void refreshGroup(); }, 2000);
    else if (job.kind === 'make' && job.chatId && shown) pollTimer = setTimeout(() => { void watchFollowUp(); }, 5000);
  }
  async function watchFollowUp() {
    if (!job || !shown) return;
    const seen = job;
    let next; try { next = (await call('ppt-make-status', { jobId: seen.id })).job; } catch { return; }
    if (job !== seen || !shown || next.id !== seen.id) return;
    if (next.rev !== seen.rev || next.state !== seen.state) { if (!editing) await take(next); else pollTimer = setTimeout(() => { void watchFollowUp(); }, 5000); }
    else pollTimer = setTimeout(() => { void watchFollowUp(); }, 5000);
  }
  async function refreshGroup() {
    if (!shown || !group.length) return;
    const mine = group, ids = mine.map(j => j.id).join(',');
    const prevSig = mine.map(j => `${j.id}:${j.state}:${j.rev || 0}:${j.path ? 1 : 0}`).join('|');
    const prevWasBusy = mine.some(j => ACTIVE.includes(j.state));
    const prevJob = job;
    const next = await Promise.all(mine.map(j => (ACTIVE.includes(j.state) ? call('ppt-make-status', { jobId: j.id }).then(r => (r.job?.id === j.id ? r.job : j), () => j) : j)));
    if (!shown || group !== mine || group.map(j => j.id).join(',') !== ids) return;
    group = next;
    const nextSig = next.map(j => `${j.id}:${j.state}:${j.rev || 0}:${j.path ? 1 : 0}`).join('|');
    const curUpdated = group.find(j => j.id === job?.id);
    const curChanged = Boolean(curUpdated && prevJob && (curUpdated.state !== prevJob.state || curUpdated.rev !== prevJob.rev || curUpdated.path !== prevJob.path));
    if (curChanged) {
      await take(curUpdated, { keepEditing: editing === 'edit' && !ACTIVE.includes(curUpdated.state) });
      return;
    }
    if (curUpdated) job = curUpdated;
    // 仅在同组方案状态变化时局部刷新顶栏/横幅，绝不无条件重绘舞台冲掉正在输入的点图批注或收起工具菜单
    if (!editing && nextSig !== prevSig) {
      drawCap();
      drawGroupBanner();
      if (prevWasBusy && !group.some(j => ACTIVE.includes(j.state))) drawAsk();
    }
    clearTimeout(pollTimer);
    if (group.some(j => ACTIVE.includes(j.state)) && shown) pollTimer = setTimeout(() => { void refreshGroup(); }, 2000);
    else if (job?.kind === 'make' && job.chatId && shown) pollTimer = setTimeout(() => { void watchFollowUp(); }, 5000);
  }
  async function poll() {
    if (!job || !shown) return;
    const mine = job;
    try {
      if (group.length > 1) {
        const snap = group, ids = snap.map(j => j.id).join(',');
        const nextList = await Promise.all(snap.map(j => (ACTIVE.includes(j.state) ? call('ppt-make-status', { jobId: j.id }).then(r => (r.job?.id === j.id ? r.job : j), () => j) : j)));
        if (job !== mine || !shown || group !== snap || group.map(j => j.id).join(',') !== ids) return;
        group = nextList;
        let target = nextList.find(j => j.id === mine.id) || mine;
        // 边出边显：只要任意一版先完成，若当前正停在等待页且用户未手动点选其他页，立即切过去预览
        if (ACTIVE.includes(target.state) && !userPickedVariant) {
          const firstReady = nextList.find(j => !ACTIVE.includes(j.state) && j.path);
          if (firstReady) {
            target = firstReady;
            svg = ''; svgKey = ''; lastScene = null;
          }
        }
        await take(target, { keepEditing: editing === 'edit' && !ACTIVE.includes(target.state) });
        return;
      }
      const r = await call('ppt-make-status', { jobId: mine.id });
      if (job !== mine || !shown || r.job?.id !== mine.id) return;
      await take(r.job, { keepEditing: editing === 'edit' && !ACTIVE.includes(r.job.state) });
    } catch (error) { if (job !== mine) return; failure = error.message; job = null; draw(); }
  }
  let genSeq = 0;
  async function generating(work, label = '正在加载预览…') {
    const mine = ++genSeq;
    busy = { text: label, from: Date.now() }; failure = null; editing = false; drawStage();
    try { const r = await work(); if (mine !== genSeq) return; busy = null; await take(r.job); }
    catch (error) { if (mine !== genSeq) return; busy = null; failure = error.message; drawStage(); }
  }
  async function guarded(name, work) {
    if (submitting.has(name)) return;
    submitting.add(name);
    try { await work(); } finally { submitting.delete(name); if (shown) { drawStage(); drawSide(); drawAtt(); drawPop(); } }
  }
  const brief = () => $('[data-pptk-brief]').value.trim();
  const payload = ({ includeFilledSlots = false } = {}) => {
    const refNote = sourceRef ? (sourceRef.referenceNote || summarizeSourceScene(sourceRef.scene, sourceRef.label)) : '';
    const mergedAtts = attachments.map(a => ({ path: a.path, name: a.name }));
    if (includeFilledSlots && filledSlots.size) {
      for (const info of filledSlots.values()) {
        if (!info?.path || mergedAtts.some(a => a.path === info.path)) continue;
        mergedAtts.push({ path: info.path, name: info.name, note: `用户已在框架图位「${info.label || '图位'}」提前填入此图，请保留在对应图位` });
      }
    }
    return {
      ...(feat.skills && activeSkill ? { skillId: activeSkill } : {}),
      ...(mergedAtts.length ? { attachments: mergedAtts } : {}),
      ...(refNote ? { referenceNote: refNote } : {}),
    };
  };

  async function loadHistory() {
    const r = await soft('ppt-make-history', { limit: 30 }, 'history');
    history = r?.items || [];
    return r;
  }
  function applySkillsResult(r) {
    if (!r) return;
    skills = r.skills || [];
    activeSkill = r.activeId || skills[0]?.id || 'default';
    otherLocalSkills = r.otherLocalSkills || [];
    scannedSkillDirs = r.scannedDirs || [];
  }
  async function loadSkills() {
    const r = await soft('ppt-make-skills-list', undefined, 'skills');
    if (r) applySkillsResult(r);
  }

  // 查找并替换/撤回 spec 里的图片节点
  function walkImageNodes(node, out) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) walkImageNodes(x, out); return; }
    if (node.type === 'image') out.push(node);
    for (const v of Object.values(node)) if (v && typeof v === 'object') walkImageNodes(v, out);
  }

  // 模板库：一键下载 / 取消 / 帮我挑模板 / 选用候选。
  async function tplAct(name, b) {
    if (name === 'tpl-install') {
      return tpl.install({ notice, reload: async () => { skeletons = (await call('ppt-make-skeletons')).skeletons || skeletons; listPage = 0; drawCats(); drawList(); } });
    }
    if (name === 'tpl-cancel') { b.disabled = true; await tpl.cancel(); return; }
    if (name === 'tpl-pick' || name === 'tpl-pick-retry') {
      const text = brief(), last = tpl.lastPick();
      // 正在挑、或同一段内容已经挑过：直接打开结果，不重复问模型。
      if (name === 'tpl-pick' && last && (tpl.pickRunning() || (last.phase === 'done' && last.brief === text))) { pop = 'tpl-pick'; drawPop(); return; }
      if (!text) { notice('先在「这页要讲什么」里写一句话或贴上材料，再点「帮我挑模板」。'); $('[data-pptk-brief]').focus(); return; }
      pop = 'tpl-pick';
      await tpl.pick({ brief: text, skeletons });
      if (pop !== 'tpl-pick' && tpl.lastPick()?.phase === 'done') notice('模板挑好了：点「帮我挑模板」查看 3 个候选。');
      if (pop !== 'tpl-pick' && tpl.lastPick()?.phase === 'error') notice(`模板没挑成（${tpl.pickError()}），点「帮我挑模板」重试。`);
      return;
    }
    if (name === 'tpl-choose') {
      if (busyNow()) { notice('当前正在生成中，请等完成或点「停止生成」后再换版式。'); return; }
      const s = skeletons.find(x => x.id === b.dataset.id);
      if (!s) { notice('这个版式已不在列表里，请重新打开做页后再试。'); return; }
      pop = ''; drawPop();
      category = tpl.groupOf(s);
      selected = s.id; revealSelected = true;
      annos = []; annotating = false; annoDraft = null; filledSlots.clear();
      group = []; userPickedVariant = false; previewPage = 1;
      drawCats(); drawList();
      notice(`已选中「${s.name}」：内容已在左侧，点「生成这一页」即可按这个版式出稿。`);
      await generating(() => call('ppt-make-example', { skeletonId: selected }), '正在加载框架预览…');
    }
  }
  async function act(name, b) {
    const moreMenu = $('[data-pptk-more]');
    if (moreMenu?.open && !b.closest('.pptk-more-menu')) moreMenu.open = false;
    if (b.closest('.pptk-more-pop') && moreMenu) moreMenu.open = false;
    if (name.startsWith('tpl-')) return tplAct(name, b);

    if (name === 'pick') {
      if (busyNow()) { notice('当前正在生成中，请等完成或点「停止生成」后再切换。'); return; }
      selected = b.dataset.id;
      annos = []; annotating = false; annoDraft = null; filledSlots.clear();
      group = []; userPickedVariant = false; previewPage = 1;
      drawList();
      await generating(() => call('ppt-make-example', { skeletonId: selected }), '正在加载框架预览…');
      return;
    }
    if (name === 'prev' || name === 'next') { listPage += name === 'next' ? 1 : -1; shownIds = []; drawList(); return; } // 用户主动翻页：不再跳回选中项所在页
    if (name === 'example') {
      if (busyNow()) { notice('当前正在生成中，请等完成或点「停止生成」。'); return; }
      group = []; userPickedVariant = false; previewPage = 1; annos = []; annotating = false; annoDraft = null; filledSlots.clear();
      await generating(() => call('ppt-make-example', { skeletonId: selected }), '正在恢复框架预览…');
      return;
    }
    if (name === 'pack') {
      return guarded('pack', async () => {
        notice('正在生成全部内置模板并打开 PowerPoint…');
        const r = await call('ppt-make-pack');
        await call('ppt-make-open', { jobId: r.job.id });
        notice(`已生成 ${r.job.pages} 页模板包并用 PowerPoint 打开：${r.job.path}`);
      });
    }
    if (name === 'start') {
      if (busyNow()) { notice('上一页还在生成，可点「停止生成」中断。'); return; }
      if (!brief()) { notice('先写一句这页要讲什么，或粘贴材料。'); $('[data-pptk-brief]').focus(); return; }
      const reqPayload = payload({ includeFilledSlots: job?.kind === 'example' && filledSlots.size > 0 });
      group = []; userPickedVariant = false; failure = null; svg = ''; svgKey = ''; lastScene = null; previewPage = 1; annos = []; annotating = false; annoDraft = null; filledSlots.clear();
      return guarded('start', async () => {
        notice('');
        try { await take((await call('ppt-make-start', { skeletonId: selected, brief: brief(), ...reqPayload })).job); }
        catch (error) { failure = error.message; job = null; draw(); }
      });
    }
    if (name === 'auto') {
      if (busyNow()) { notice('上一组还在生成，可点「停止生成」中断。'); return; }
      if (!brief()) { notice('先写一句这页要讲什么，助理会按这段内容挑 3 种讲法。'); $('[data-pptk-brief]').focus(); return; }
      const reqPayload = payload({ includeFilledSlots: job?.kind === 'example' && filledSlots.size > 0 });
      group = []; userPickedVariant = false; failure = null; svg = ''; svgKey = ''; lastScene = null; previewPage = 1; annos = []; annotating = false; annoDraft = null; filledSlots.clear();
      return guarded('auto', async () => {
        notice('助理会挑 3 个框架逐版出稿，第一版完成就会立刻展示预览。');
        try { const r = await call('ppt-make-auto', { brief: brief(), ...reqPayload }); group = r.jobs; await take(r.jobs[0]); }
        catch (error) { failure = error.message; job = null; draw(); }
      });
    }
    if (name === 'dismiss-fail') {
      failure = null;
      if (job && job.state === 'error' && job.path) {
        const res = await soft('ppt-make-dismiss-error', { jobId: job.id }).catch(() => null);
        if (res?.job) await take(res.job);
        else { job = { ...job, state: 'done', error: '' }; draw(); }
      } else {
        draw();
      }
      return;
    }
    if (name === 'skill-guide') {
      pop = 'skill-guide';
      previewSkillId = '';
      await loadSkills().catch(() => {});
      drawTools();
      drawPop();
      return;
    }
    if (name === 'skill-refresh') {
      return guarded('skill-refresh', async () => {
        await loadSkills();
        drawTools();
        drawPop();
        const extCnt = skills.filter(s => s.id && s.id !== 'default').length;
        notice(extCnt ? `已重新扫描，当前可用 ${extCnt} 个 PPT Skill。` : '已重新扫描，暂未自动发现 PPT Skill，可直接点上方按钮导入。');
      });
    }
    if (name === 'skill-preview') {
      const id = b.dataset.id || '';
      previewSkillId = previewSkillId === id ? '' : id;
      drawPop();
      return;
    }
    if (name === 'skill-pick') {
      const nextId = b.dataset.id;
      const pickedSkill = skills.find(s => s.id === nextId);
      if (!pickedSkill) return;
      activeSkill = nextId;
      const res = await soft('ppt-make-skills-activate', { id: activeSkill }, 'skills').catch(() => null);
      if (res) applySkillsResult(res);
      drawPop();
      drawTools();
      drawAsk();
      notice(activeSkill === 'default' ? '已切回默认模式（不挂载额外 Skill）。' : `已选用 PPT Skill「${pickedSkill.name}」。`);
      return;
    }
    if (name === 'skill-import-file') {
      return guarded('skill-import', async () => {
        const r = await call('ppt-make-skills-import', { activate: true });
        if (!r || r.canceled) return;
        applySkillsResult(r);
        previewSkillId = r.skill?.id || '';
        drawTools();
        drawAsk();
        drawPop();
        notice(`已导入并启用 PPT Skill「${r.imported?.name || r.skill?.name || '新技能'}」。`);
      });
    }
    if (name === 'skill-delete') {
      const id = b.dataset.id;
      if (!id) return;
      b.disabled = true;
      try {
        const r = await call('ppt-make-skills-delete', { id });
        applySkillsResult(r);
        if (previewSkillId === id) previewSkillId = '';
        drawTools();
        drawAsk();
        drawPop();
        notice('已移除该导入的 PPT Skill。');
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'skill-pin' || name === 'skill-unpin') {
      const id = b.dataset.id;
      if (!id) return;
      b.disabled = true;
      try {
        const r = await call('ppt-make-skills-pin', { id, pinned: name === 'skill-pin' });
        applySkillsResult(r);
        drawTools();
        drawAsk();
        drawPop();
        notice(name === 'skill-pin' ? '已将该本机技能加入 PPT 可用列表。' : '已从 PPT 可用列表中取消加入（未删除原技能文件）。');
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'fill-open') {
      b.disabled = true;
      try { await fill.open(); } finally { b.disabled = false; b.textContent = fill.label(); }
      return;
    }
    if (name === 'extract-pick') {
      if (busyNow()) { notice('当前正在生成中，请等完成或点「停止生成」后再提取框架。'); return; }
      return guarded('extract-pick', async () => {
        const r = await call('ppt-make-pick-pptx-pages');
        if (!r || r.canceled) return;
        extractDraft = {
          filePath: r.filePath,
          fileName: r.fileName,
          baseName: r.baseName,
          totalPages: r.totalPages,
          pages: r.pages || [{ page: 1, title: '第 1 页' }],
          page: 1,
          name: `${r.baseName}-P1`.slice(0, 32),
          category: category || '我的',
          customCategory: '',
        };
        pop = 'extract';
        drawPop();
      });
    }
    if (name === 'extract-go' && extractDraft) {
      if (busyNow()) { notice('当前正在生成中，请先等待完成。'); return; }
      const pageSel = root.querySelector('[data-pptk-ext-page]');
      const nameIn = root.querySelector('[data-pptk-ext-name]');
      const catSel = root.querySelector('[data-pptk-ext-cat]');
      const catCustomIn = root.querySelector('[data-pptk-ext-cat-custom]');
      const pageNo = Number(pageSel?.value || extractDraft.page) || 1;
      const skName = String(nameIn?.value || extractDraft.name || '').trim().slice(0, 32) || `${extractDraft.baseName}-P${pageNo}`;
      const rawCat = catSel?.value || extractDraft.category || '我的';
      const skCat = rawCat === '__new__'
        ? String(catCustomIn?.value || extractDraft.customCategory || '').trim().slice(0, 20)
        : String(rawCat).trim().slice(0, 20);
      if (rawCat === '__new__' && !skCat) {
        notice('请输入要新建的分类名称。');
        catCustomIn?.focus();
        return;
      }
      const targetCat = skCat || '我的';
      const filePath = extractDraft.filePath;
      return guarded('extract-go', async () => {
        pop = ''; extractDraft = null; drawPop();
        group = []; userPickedVariant = false; failure = null; svg = ''; svgKey = ''; lastScene = null; previewPage = 1; annos = []; annotating = false; annoDraft = null; filledSlots.clear();
        notice(`正在让 AI 提取该页框架，提取好会自动存进左侧「${targetCat}」分类…`);
        try { await take((await call('ppt-make-extract-skeleton', { filePath, page: pageNo, name: skName, category: targetCat })).job); }
        catch (error) { failure = error.message; drawStage(); }
      });
    }
    if (name === 'del-sk') {
      if (busyNow()) { notice('当前正在生成中，请稍后再删除框架。'); return; }
      const id = b.dataset.id;
      const sk = skeletons.find(s => s.id === id);
      if (!sk?.custom) return;
      b.disabled = true;
      try {
        await call('ppt-make-delete-skeleton', { id });
        skeletons = (await call('ppt-make-skeletons')).skeletons || [];
        if (category && !skeletons.some(s => s.category === category)) category = '';
        if (selected === id) selected = skeletons.find(s => !category || s.category === category)?.id || skeletons[0]?.id || '';
        drawCats(); drawList();
        if (selected) await generating(() => call('ppt-make-example', { skeletonId: selected }), '正在加载框架预览…');
        notice(`已删除自定义框架「${sk.name}」。`);
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'variant') {
      const target = group.find(j => j.id === b.dataset.id); if (!target || target.id === job?.id) return;
      userPickedVariant = true;
      svg = ''; svgKey = ''; lastScene = null; previewPage = 1;
      await take(target); return;
    }
    if (name === 'revert-runtime') { try { await call('revert-runtime', { feature: job?.runtimeFeature || 'pptMake' }); notice('已改回：下次先用接口 + 工具'); } catch (error) { notice(error.message); } return; }
    if (name === 'edit') { editing = 'edit'; drawStage(); return; }
    if (name === 'edit-cancel') { editing = false; drawStage(); return; }
    if (name === 'paste') {
      if (busyNow()) { notice('助理还在写上一页，请等它完成。'); return; }
      editing = 'paste'; failure = null; drawStage(); root.querySelector('[data-pptk-spec]')?.focus(); return;
    }
    if (name === 'guide') {
      const r = await call('ppt-make-guide', { skeletonId: selected });
      require('electron').clipboard.writeText(r.text);
      notice(`已复制「${skeleton()?.name || '当前框架'}」的写法说明，贴给其他 AI 写完后可从「⋯ → 粘贴外部 AI 页面说明」直接生成。`); return;
    }
    if (name === 'rerender' || name === 'paste-go') {
      const spec = readSpec(); if (!spec) return;
      b.disabled = true;
      try { previewPage = 1; await take((await call(...(name === 'rerender' ? ['ppt-make-rerender', { jobId: job.id, spec }] : ['ppt-make-render', { spec, skeletonId: selected }]))).job); }
      catch (error) { editorError(error.message); b.disabled = false; }
      return;
    }
    if (name === 'stop') return guarded('stop', async () => {
      const targetJob = group.find(j => ACTIVE.includes(j.state)) || job;
      if (!targetJob) return;
      const r = await soft('ppt-make-cancel', { jobId: targetJob.id }, 'cancel');
      if (!r) { notice('当前版本不支持中途停止。'); return; }
      clearTimeout(pollTimer);
      if (r.groupJobs?.length) group = r.groupJobs;
      else if (group.length && r.job?.id) group = group.map(j => (j.id === r.job.id ? r.job : j));
      const refreshed = group.find(j => j.id === job?.id) || r.job;
      if (refreshed) await take(refreshed); else { busy = null; drawStage(); drawSide(); }
      notice('已停止本次生成。');
    });
    if (name === 'session') {
      const waitingJob = group.find(j => ACTIVE.includes(j.state)) || job;
      const id = sessionId(waitingJob) || sessionId(job);
      if (!id || !openSession) { notice('这次还没有可回看的会话。'); return; }
      if (!hasSession(id)) { notice('这次做页的会话已经关闭；重新生成会开新的会话。'); return; }
      openSession(id);
      return;
    }
    if (name === 'blocking-session') {
      const id = b.dataset.sid || job?.blocking?.sessionId || '';
      if (!id || !openSession) { notice('前面任务的会话暂不可查看。'); return; }
      if (!hasSession(id)) { notice('前面任务的会话已经关闭。'); return; }
      openSession(id);
      return;
    }
    if (name === 'stop-blocking') {
      const cid = b.dataset.chatId || job?.blocking?.chatId || '';
      if (!cid) return;
      b.disabled = true;
      try {
        await call('ppt-stop-blocking-task', { chatId: cid });
        notice('已请求停止前面排队的任务，马上轮到这一页。');
        void poll();
      } finally { b.disabled = false; }
      return;
    }

    if (name === 'fix-warnings') return guarded('revise', async () => {
      if (!job?.id || !isEditableOutput()) return;
      const ws = (job?.report?.warnings || []).slice(0, 6);
      if (!ws.length) { notice('当前页面没有需要修复的自查提醒。'); return; }
      const instruction = `请专门修复以下版式自查提醒，在不丢关键结论的前提下精简过长文字或微调结构，确保 0 提醒：\n${ws.map((w, i) => `${i + 1}. ${w}`).join('\n')}`;
      const args = { jobId: job.id, instruction, ...payload(), ...(Number(job.pages) > 1 ? { page: previewPage } : {}) };
      const r = await soft('ppt-make-revise', args, 'revise');
      if (!r) { notice('当前版本不支持自动修复。'); drawAsk(); return; }
      notice('已把自查提醒发给助理自动精简和调版，完成后自动更新预览。');
      await take(r.job);
    });

    // 统一修改入口：自动合并输入框要求 + 模块级红点批注 + 切换写页风格直接重写
    if (name === 'revise') return guarded('revise', async () => {
      if (!job?.id || job.kind === 'example' || job.kind === 'extract_skeleton') { notice('请先点「生成这一页」出成品后再修改。'); return; }
      const input = root.querySelector('[data-pptk-instr]');
      const hasAnnos = annos.length > 0;
      const changedStyle = styleChanged();
      const rawText = (input?.value || '').trim();
      const instruction = rawText
        || (hasAnnos ? '严格按标注模块逐处修改，其余模块保持原样。' : '')
        || (changedStyle ? (activeSkill === 'default' ? '取消附加 Skill，按当前框架默认方式重新整理这一页。' : `请按 PPT Skill「${activeSkillLabel()}」规范重写这一页。`) : '');
      if (!instruction) { notice('写一句怎么改，或先点「点图批注」选中要改的模块，或切换 PPT Skill 后直接点修改。'); input?.focus(); return; }
      const args = { jobId: job.id, instruction, ...payload(), ...(Number(job.pages) > 1 ? { page: previewPage } : {}) };
      if (hasAnnos) args.annotations = annos.map((a, i) => ({ index: i + 1, xPct: a.xPct, yPct: a.yPct, regionLabel: a.regionLabel || '', excerpt: a.excerpt || '', comment: a.comment }));
      const r = await soft('ppt-make-revise', args, 'revise');
      if (!r) { notice('当前版本不支持追改。'); drawAsk(); return; }
      reviseDraft = '';
      if (input) input.value = '';
      if (hasAnnos) { annos = []; annotating = false; }
      notice(changedStyle && !rawText && !hasAnnos ? `已按「${activeSkillLabel()}」提交重写，完成后自动更新预览。` : hasAnnos ? '已把模块批注发给助理，完成后自动更新预览。' : '已把修改要求发给助理，完成后自动更新预览。');
      await take(r.job);
    });

    // 模块级点图批注
    if (name === 'anno-mode') {
      if (!isEditableOutput()) { notice('先在左侧生成成品页，再点图批注修改。'); return; }
      annotating = !annotating; annoDraft = null; drawStage(); drawSide(); return;
    }
    if (name === 'anno-ok') {
      const t = root.querySelector('[data-pptk-anno]'), comment = (t?.value || '').trim();
      if (!comment) { notice('写一句这个模块要怎么改。'); t?.focus(); return; }
      annos.push({ ...annoDraft, comment }); annoDraft = null; drawStage(); drawSide(); return;
    }
    if (name === 'anno-cancel') { annoDraft = null; drawStage(); return; }
    if (name === 'pin' || name === 'anno-del') { annos.splice(Number(b.dataset.i), 1); annoDraft = null; drawStage(); drawSide(); return; }

    // 待贴图位：填入本机图片 / 换图 / 撤回（对示意页保持 keepExample 不污染历史记录）
    if (name === 'fill-slot' || name === 'replace-slot') return guarded('fill-slot', async () => {
      if (!job?.id || !job?.spec) { notice('当前页不支持直接填图，请打开 PowerPoint 后粘贴。'); return; }
      const r = await soft('ppt-make-attach-image', {}, 'attach');
      if (!r || r.canceled || !r.attachment?.path) return;
      const isDeck = job.kind === 'deck' && Array.isArray(job.specs);
      const cloneSpec = JSON.parse(JSON.stringify(isDeck ? { pages: job.specs } : job.spec));
      const targetRoot = isDeck ? cloneSpec.pages[Math.max(0, previewPage - 1)] : cloneSpec;
      const allImgs = []; walkImageNodes(targetRoot, allImgs);
      let picked = null, slotKey = '';
      if (name === 'replace-slot') {
        slotKey = b.dataset.slotKey;
        const idx = Number(slotKey.split(':')[1]);
        picked = allImgs[idx];
      } else {
        const slotIdx = Number(b.dataset.slotI) || 0;
        const slotLabel = String(b.dataset.slotLabel || '');
        const unfilled = allImgs.map((node, idx) => ({ node, idx })).filter(x => !x.node.path);
        const hit = unfilled.find(x => (x.node.placeholder || x.node.desc || '贴图') === slotLabel) || unfilled[slotIdx] || unfilled[0];
        if (hit) { picked = hit.node; slotKey = `${previewPage}:${hit.idx}`; }
      }
      if (!picked) { notice('没找到对应的图位，请打开 PowerPoint 后插入。'); return; }
      picked.path = r.attachment.path;
      filledSlots.set(slotKey, { label: picked.placeholder || picked.desc || '图位', name: r.attachment.name || '已选图片', path: r.attachment.path });
      const rer = await call('ppt-make-rerender', { jobId: job.id, spec: cloneSpec, keepExample: job.kind === 'example' });
      await take(rer.job, { keepFilled: true });
      notice(`已把「${r.attachment.name || '图片'}」嵌入图位；如需反悔可点右侧「撤回」。`);
    });
    if (name === 'revert-slot') return guarded('fill-slot', async () => {
      if (!job?.id || !job?.spec) return;
      const slotKey = b.dataset.slotKey;
      const idx = Number(slotKey.split(':')[1]);
      const isDeck = job.kind === 'deck' && Array.isArray(job.specs);
      const cloneSpec = JSON.parse(JSON.stringify(isDeck ? { pages: job.specs } : job.spec));
      const targetRoot = isDeck ? cloneSpec.pages[Math.max(0, previewPage - 1)] : cloneSpec;
      const allImgs = []; walkImageNodes(targetRoot, allImgs);
      if (allImgs[idx]) delete allImgs[idx].path;
      filledSlots.delete(slotKey);
      const rer = await call('ppt-make-rerender', { jobId: job.id, spec: cloneSpec, keepExample: job.kind === 'example' });
      await take(rer.job, { keepFilled: true });
      notice('已撤回该图位图片，恢复为占位框。');
    });

    // 历史记录与参考原页大图
    if (name === 'history') return guarded('history', async () => {
      if (pop === 'history') { pop = ''; drawPop(); return; }
      const r = await loadHistory();
      if (!r) { notice('当前版本不支持历史记录。'); return; }
      pop = 'history'; drawPop();
    });
    if (name === 'ref-zoom' && sourceRef) { pop = 'ref-zoom'; drawPop(); return; }
    if (name === 'pop-close') { pop = ''; extractDraft = null; drawPop(); return; }
    if (name === 'his-load') return guarded('his-load', async () => {
      const r = await soft('ppt-make-load', { jobId: b.dataset.id }, 'history');
      if (!r) { notice('这条历史对应的文件可能已被移走。'); return; }
      if (r.job?.kind === 'fill') { pop = ''; drawPop(); fill.showJob(r.job); return; }
      pop = ''; svg = ''; svgKey = ''; lastScene = null; previewPage = 1; group = []; userPickedVariant = false; failure = null;
      await take(r.job); drawPop();
    });

    // 附件与翻页
    if (name === 'attach') return guarded('attach', async () => {
      const r = await soft('ppt-make-attach-image', {}, 'attach');
      if (!r || r.canceled || !r.attachment) return;
      attachments.push(r.attachment); notice(`已附上「${r.attachment.name || '图片'}」。`);
    });
    if (name === 'att-del') { attachments.splice(Number(b.dataset.i), 1); drawAtt(); return; }
    if (name === 'pg-prev' || name === 'pg-next') {
      previewPage += name === 'pg-next' ? 1 : -1;
      annos = []; annoDraft = null;
      await loadPreview(); drawStage(); drawSide(); return;
    }

    // 后续打开/插入/文件夹/清除参考
    if (name === 'src-clear') { sourceRef = null; if (pop === 'ref-zoom') { pop = ''; drawPop(); } drawSrc(); return; }
    b.disabled = true;
    try {
      if (name === 'open') { await call('ppt-make-open', { jobId: job.id }); notice('已用 PowerPoint 打开，可直接编辑。'); }
      if (name === 'folder') await call('ppt-make-folder', { jobId: job.id });
      if (name === 'insert') { notice('正在插入到当前文稿…'); const r = await call('ppt-make-insert', { jobId: job.id, ...(Number(job.pages) > 1 ? { page: previewPage } : {}) }); notice(`已插入到「${r.target}」第 ${r.page} 页，请在 PowerPoint 里检查并保存。`); }
    } finally { b.disabled = false; }
  }

  $('[data-pptk-cat]')?.addEventListener('change', e => { category = e.target.value; listPage = 0; drawList(); });
  root.addEventListener('input', e => {
    const instr = e.target.closest?.('[data-pptk-instr]');
    if (instr) reviseDraft = instr.value;
  });
  root.addEventListener('change', e => {
    const skill = e.target.closest('[data-pptk-skill]');
    if (skill) {
      activeSkill = skill.value;
      drawTools();
      drawAsk();
      void soft('ppt-make-skills-activate', { id: activeSkill }, 'skills').catch(() => {});
      return;
    }
    const extCat = e.target.closest('[data-pptk-ext-cat]');
    if (extCat && extractDraft) {
      const nameIn = root.querySelector('[data-pptk-ext-name]');
      if (nameIn) extractDraft.name = nameIn.value;
      const pageSel = root.querySelector('[data-pptk-ext-page]');
      if (pageSel) extractDraft.page = Number(pageSel.value) || extractDraft.page;
      extractDraft.category = extCat.value || '我的';
      drawPop();
      if (extractDraft.category === '__new__') root.querySelector('[data-pptk-ext-cat-custom]')?.focus();
      return;
    }
    const extPage = e.target.closest('[data-pptk-ext-page]');
    if (extPage && extractDraft) {
      const prevDefault = `${extractDraft.baseName}-P${extractDraft.page}`.slice(0, 32);
      extractDraft.page = Number(extPage.value) || 1;
      const nameIn = root.querySelector('[data-pptk-ext-name]');
      if (nameIn && (!nameIn.value.trim() || nameIn.value.trim() === prevDefault)) {
        extractDraft.name = `${extractDraft.baseName}-P${extractDraft.page}`.slice(0, 32);
        nameIn.value = extractDraft.name;
      }
    }
  });
  root.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && e.target.closest('[data-pptk-instr]')) { e.preventDefault(); void act('revise', root.querySelector('[data-pptk="revise"]') || e.target).catch(err => notice(err.message)); return; }
    if (e.key === 'Escape' && e.target.closest('[data-pptk-anno]')) { e.preventDefault(); annoDraft = null; drawStage(); return; }
    if (e.key === 'Escape' && pop) { pop = ''; drawPop(); }
  });
  root.addEventListener('paste', e => {
    if (!feat.attach || !e.target.closest('[data-pptk-brief]')) return;
    const item = [...(e.clipboardData?.items || [])].find(i => i.kind === 'file' && /^image\//.test(i.type));
    if (!item) return;
    const file = item.getAsFile(); if (!file) return;
    e.preventDefault();
    const reader = new FileReader();
    reader.onload = () => { void soft('ppt-make-attach-image', { dataUrl: String(reader.result), name: file.name || '粘贴的截图.png' }, 'attach').then(r => { if (r?.attachment) { attachments.push(r.attachment); drawAtt(); notice('已附上截图。'); } }).catch(err => notice(err.message)); };
    reader.readAsDataURL(file);
  });
  root.addEventListener('click', e => {
    if (pop && e.target === $('[data-pptk-pop]')) { pop = ''; drawPop(); return; }
    const modBtn = e.target.closest?.('[data-pptk-mod]');
    if (annotating && modBtn) {
      e.preventDefault(); e.stopPropagation();
      const layer = $('[data-pptk-pins]');
      const box = layer.getBoundingClientRect();
      const mb = modBtn.getBoundingClientRect();
      const xPct = Math.round(((mb.left + mb.width * 0.5 - box.left) / Math.max(1, box.width)) * 1000) / 10;
      const yPct = Math.round(((mb.top + Math.min(24, mb.height * 0.4) - box.top) / Math.max(1, box.height)) * 1000) / 10;
      annoDraft = { xPct, yPct, regionLabel: modBtn.dataset.label || '', excerpt: modBtn.dataset.excerpt || '' };
      drawStage();
      return;
    }
    const layer = e.target.closest?.('[data-pptk-pins]');
    if (annotating && layer && e.target === layer) {
      const box = layer.getBoundingClientRect();
      if (box.width && box.height) {
        annoDraft = { xPct: Math.round((e.clientX - box.left) / box.width * 1000) / 10, yPct: Math.round((e.clientY - box.top) / box.height * 1000) / 10, regionLabel: '', excerpt: '' };
        drawStage();
      }
      return;
    }
    const b = e.target.closest('[data-pptk]'); if (!b || b.disabled) return;
    if (b.tagName === 'SUMMARY') return;
    e.preventDefault(); e.stopPropagation();
    void act(b.dataset.pptk, b).catch(err => notice(err.message));
  });
  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (shown) drawList(); }, 120); };
  return {
    async show() {
      shown = true; window.addEventListener('resize', onResize);
      try {
        tpl.resume();
        if (!skeletons.length) { await tpl.refresh(); skeletons = (await call('ppt-make-skeletons')).skeletons; selected = skeletons[0]?.id || ''; drawCats(); }
        if (!skills.length && feat.skills) await loadSkills();
        if (feat.history && !history.length) void loadHistory().then(() => { if (shown) drawTools(); }).catch(() => {});
        drawList(); drawSrc(); drawAtt();
        if (typeof window?.requestAnimationFrame === 'function') window.requestAnimationFrame(() => { if (shown) drawList(); });
        if (!job && !failure && selected) await generating(() => call('ppt-make-example', { skeletonId: selected }), '正在加载框架预览…');
        else if (job && ACTIVE.includes(job.state)) void poll();
        else if (group.some(j => ACTIVE.includes(j.state))) void refreshGroup();
        else if (job?.kind === 'make' && job.chatId) void watchFollowUp();
        else draw();
      } catch (error) { notice(error.message); }
    },
    isBusy: () => busyNow(),
    async openWithBrief({ brief: text = '', title = '', sourceLabel: from = '', refId = '', thumbnail = '', previewChannel = 'ppt-preview', svg: initSvg = '', scene: initScene = null } = {}) {
      if (busyNow()) {
        notice('AI 做页正在进行中，请等当前页面完成、失败或停止后再「以此页去做页」。');
        return { ok: false, busy: true };
      }
      sourceRef = (from || refId) ? { label: from || title || '原页参考', refId, thumbnail, previewChannel, svg: initSvg, scene: initScene, referenceNote: summarizeSourceScene(initScene, from || title) } : null;
      await this.show();
      const input = $('[data-pptk-brief]');
      if (input) {
        input.value = [title && !String(text).includes(title) ? `标题建议：${title}` : '', text].filter(Boolean).join('\n');
        input.focus();
      }
      drawSrc();
      if (sourceRef && sourceRef.refId && (!sourceRef.scene || (!sourceRef.thumbnail && !sourceRef.svg))) void loadSourceRefSvg(sourceRef);
      if (from) notice(`已带入「${from}」的要点与原页结构参考；选框架按所选重排，点「AI 出 3 版」自动选 3 种框架。`);
    },
    diagnose(sid) {
      if (job?.state === 'error' && sessionId(job) === sid) return { error: job.error || '做页未完成', area: 'codeagent' };
      return {};
    },
    hide() { shown = false; tpl.stop(); clearTimeout(pollTimer); clearInterval(clock); clearTimeout(resizeTimer); clock = null; window.removeEventListener('resize', onResize); },
    onResize,
  };
}
module.exports = { createPptMake };
