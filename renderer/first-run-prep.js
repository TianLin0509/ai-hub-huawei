'use strict';
// 首次启动准备页（主进程见 main/ipc/first-run-handlers.js）。第一次全屏显示进度；CodeAgent 变了只在右下角同步；
// 上次有没处理好的项给一条小提示。任何时候都能进入 Hub，出错就什么都不显示，绝不挡住主界面。
(() => {
  const { ipcRenderer } = require('electron');
  const FINAL = new Set(['ok', 'warn', 'bad', 'off', 'hold']);
  const AUTO_ENTER_MS = 1500;
  // 主进程每项都有超时（最长一条链约 2.5 分钟）；万一 3 分钟还没收到「查完」，界面自己收尾，不让计时一直涨（2026-12-07）。
  const STALL_MS = 180000;
  const RECHECK = { label: '重新检查', act: 'recheck' };
  const REMIND_SEEN_KEY = 'hub.firstRun.remindSeen';
  const fixingRows = new Set(); // 正在处理的行：行状态刷新会重建按钮，处理期间新按钮也保持「处理中…」
  // 决策 2-A：后台静默检查只提示真故障（status === 'bad'），按根因优先级挑主故障放右下角单行条。
  const SILENT_PRIORITY = ['codeagent', 'login', 'proxy', 'zone', 'hello', 'git-bash', 'data-dir', 'node', 'disk', 'app-update'];
  const SILENT_TITLES = {
    codeagent: '没找到 CodeAgent',
    login: 'CodeAgent 还没登录',
    proxy: '公司模型通道未启动',
    zone: '未识别所在区域',
    hello: '模型连接验证未通过',
    'git-bash': '没找到 Git Bash',
  };
  let root = null, strip = null, rows = new Map(), startedAt = 0, ticker = null, enterTimer = null, recheckOnFocus = false, finished = false, silentDismissed = false, silentInstallRun = null, silentInstallCancel = null, silentInstallActive = false;
  function cancelSilentInstall() {
    const cancel = silentInstallCancel;
    silentInstallCancel = null;
    silentInstallRun?.stop?.();
    silentInstallRun = null;
    silentInstallActive = false;
    fixingRows.delete('codeagent');
    if (cancel) cancel();
  }

  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  function injectStyle() {
    if (document.getElementById('first-run-style')) return;
    document.head.append(Object.assign(document.createElement('link'), { id: 'first-run-style', rel: 'stylesheet', href: 'styles/first-run-prep.css' }));
  }
  // 全屏准备页挡住了整个窗口，背后没有在用的输入：焦点在哪里按 ESC 都等于「先进入 Hub」（第 2 轮复审：焦点在 body 时也要能关）。
  const onDocKey = event => {
    if (event.key !== 'Escape' || event.isComposing || !root) return;
    // 准备页里点开了别的对话框（如更新窗）：ESC 只交给那个对话框，不连带关准备页。
    if (document.querySelector?.('dialog[open]')) return;
    event.stopPropagation(); close();
  };
  const close = () => { clearTimeout(enterTimer); clearInterval(ticker); ticker = null; document.removeEventListener?.('keydown', onDocKey, true); root?.remove(); root = null; };
  const startTicker = () => { clearInterval(ticker); ticker = setInterval(paintSummary, 1000); };
  const rerun = () => {
    finished = false; clearTimeout(enterTimer); startedAt = Date.now();
    if (root) startTicker();
    else if (currentMode === 'silent' && strip) setRowFeedback(null, '正在重新检查…');
    void ipcRenderer.invoke('first-run:start', { mode: 'full' });
  };
  // 说明里的完整路径不直接摊在页面上（2026-12-07）：换成文件名，原文放进旁边 ⓘ 的悬停提示。
  // 中间的目录名可以带空格（C:\Program Files\…），最后一段不带，免得把路径后面的说明也吞进去。
  const PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\)(?:[^\s，。；、,;）)」』"\\/]+(?: [^\s，。；、,;）)」』"\\/]+)*[\\/])*[^\s，。；、,;）)」』"\\/]*/g;
  function setDetail(cell, text) {
    if (!cell) return;
    const value = String(text || '');
    let hasPath = false;
    const shown = value.replace(PATH_RE, raw => {
      hasPath = true;
      const name = raw.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || raw;
      return /\.[A-Za-z0-9]{1,5}$/.test(name) ? name : '';
    }).replace(/\s*·\s*$/, '').replace(/^\s*·\s*/, '').trim();
    cell.textContent = hasPath && !shown ? '已找到' : shown;
    if (hasPath) {
      const info = el('span', 'fr-i', 'ⓘ');
      info.title = value; info.setAttribute('data-i18n-skip', ''); info.setAttribute('aria-label', value);
      cell.append(' ', info);
    }
  }
  const detailCell = row => (row ? root?.querySelector(`[data-fr="${row.id}"] .fr-d`) : null);
  function setRowFeedback(row, text) {
    const cell = detailCell(row);
    if (cell) { setDetail(cell, text); return; }
    const msg = strip?.querySelector('.fr-strip-msg');
    if (msg) { msg.hidden = !text; if (text) setDetail(msg, text); else msg.textContent = ''; }
  }

  async function doFix(fix, row) {
    if (fix.act === 'recheck') return rerun();
    // 决策 2-A（Codex P1-1）：静默故障条缺 CodeAgent 时主按钮走一键安装（runOneClick 等待完整终态），而非要求手动挑已装文件。
    // 取消或切去「查看详情」时通过 cancelSilentInstall 同步解除等待 Promise 与 fixingRows，避免详情页按钮锁死；
    // silentInstallActive 防止 codeagent-install:state 监听在同一次 done 上重复触发第二次 rerun。
    if (fix.act === 'codeagent-install') {
      const caMod = require('./codeagent-install-client');
      const client = caMod.sharedClient(ipcRenderer);
      cancelSilentInstall();
      silentInstallActive = true;
      setRowFeedback(row, '正在准备一键安装 CodeAgent…');
      await new Promise(resolve => {
        let resolved = false;
        const finish = () => { if (resolved) return; resolved = true; silentInstallCancel = null; resolve(); };
        silentInstallCancel = finish;
        silentInstallRun = caMod.runOneClick(client, {
          onMessage: msg => { if (!silentDismissed && strip) setRowFeedback(row, msg); },
          onWaiting: msg => { if (!silentDismissed && strip) setRowFeedback(row, msg); },
          onSettled: res => {
            silentInstallRun = null;
            queueMicrotask(() => { silentInstallActive = false; });
            if (silentDismissed || !strip) { finish(); return; }
            if (res?.phase === 'done') { setRowFeedback(row, 'CodeAgent 已装好，正在重新检查…'); rerun(); }
            else { setRowFeedback(row, `${res?.error || res?.message || '安装未完成'}，可重试、点「查看详情」手动选择或点 × 稍后处理`); }
            finish();
          },
        });
      });
      return;
    }
    if (fix.act === 'open-codeagent') {
      // 手动选 CodeAgent 只经定位中心记账（harness:pick-path / set-path），没通过试跑就在这一行说原因、不保存。
      const r = await require('./first-run-codeagent-pick').pickCodeAgent(ipcRenderer, fix);
      if (r.canceled) return;
      if (!r.ok) { setRowFeedback(row, r.error); return; }
      return rerun();
    }
    if (fix.act === 'open-update') { window.__appUpdate?.open?.(); return; }
    if (fix.act === 'codeagent-login') recheckOnFocus = true;
    // DSH 一键补齐（2026-11-17）：默认 Hub 自管；「装到我的全局 npm」才装进用户的 npm 全局目录。
    const dsh = fix.act === 'dsh-install' ? { id: 'dsh' } : fix.act === 'dsh-install-global' ? { id: 'dsh', repair: true, target: 'user-global' } : null;
    // r59：Hub 自管安装（DSH、Git）在这一行下面挂统一进度条。
    const cliId = dsh && !dsh.target ? 'dsh' : fix.act === 'git-install' ? 'git' : '';
    const line = cliId && (root?.querySelector(`[data-fr="${row.id}"]`) || strip);
    const host = line ? line.appendChild(document.createElement('div')) : null;
    const unmount = host ? require('./download-progress-view').mount(host, 'cli:' + cliId, { title: cliId === 'git' ? '安装 Git for Windows' : '安装 DSH 运行环境', ipcRenderer }) : () => {};
    let result;
    try {
      result = await (dsh ? ipcRenderer.invoke('cli-tools:install', dsh)
        : fix.act === 'git-install' ? ipcRenderer.invoke('cli-tools:install', { id: 'git' })
        : fix.act === 'codeagent-login' ? ipcRenderer.invoke('codeagent-pool:personal-login')
        : ipcRenderer.invoke('env-check:fix', { id: row.id, act: fix.act, url: fix.url }));
    } finally { setTimeout(() => { unmount(); host?.remove(); }, 6500); }
    if (currentMode === 'silent' && !root && (silentDismissed || !strip)) { recheckOnFocus = false; return; }
    if (fix.act === 'proxy-restart') return rerun();
    if (result && result.ok === false) {
      const suffix = !root && currentMode === 'silent' ? '，可重试或点 × 稍后处理' : '，可点「重新检查」或「跳过」';
      setRowFeedback(row, `${result.error || '没能完成'}${suffix}`);
      return;
    }
    if (fix.act === 'git-install' || dsh) return rerun();
    // 成功也要在这一行说一句做了什么（如「已找到 welink-cli」「已打开下载页」），不然看起来像没点上。
    if (result?.message) setRowFeedback(row, result.message);
    else if (fix.act === 'codeagent-login' && !root && strip) setRowFeedback(row, '已打开登录，完成后回到 Hub 自动检查');
    recheckOnFocus = true; // 去外面安装、下载的，回到 Hub 时自动重查
  }
  function paintRow(row) {
    const line = root?.querySelector(`[data-fr="${row.id}"]`);
    if (!line) return;
    line.querySelector('.fr-dot').className = `fr-dot ${row.status}`;
    setDetail(line.querySelector('.fr-d'), row.detail || '');
    line.querySelectorAll('.fr-fix, .fr-skip').forEach(b => b.remove());
    if (row.status === 'bad' || row.status === 'warn') (row.fixes || []).slice(0, 2).forEach((fix, i) => {
      const b = el('button', 'fr-fix' + (i ? ' alt' : ''), fix.label); b.type = 'button';
      if (fixingRows.has(row.id)) { b.disabled = true; b.textContent = '处理中…'; }
      b.onclick = async () => {
        if (fixingRows.has(row.id)) return;
        fixingRows.add(row.id);
        b.disabled = true; b.textContent = '处理中…';
        try { await doFix(fix, row); }
        catch (error) { setDetail(detailCell(row), `没能完成：${error.message}，可重试或跳过`); }
        finally {
          fixingRows.delete(row.id);
          root?.querySelectorAll(`[data-fr="${row.id}"] .fr-fix`).forEach((x, k) => { x.disabled = false; x.textContent = (row.fixes || [])[k]?.label || x.textContent; });
          b.disabled = false; b.textContent = fix.label;
        }
      }; line.append(b);
    });
    // 每个要处理的项都能「跳过」：这次先不管，算作已处理，总结论里不再算它（下次启动或功能体检里还能再查）。
    if (row.status === 'bad' || row.status === 'warn') {
      const skip = el('button', 'fr-skip', '跳过'); skip.type = 'button';
      skip.title = '这次先不处理；以后可在设置里的功能体检重新检查';
      skip.onclick = () => {
        if (fixingRows.has(row.id)) return;
        const next = { ...row, status: 'off', detail: '已跳过，以后可在设置里的功能体检重新检查', fixes: [], skipped: true };
        rows.set(row.id, next); paintRow(next); paintSummary();
      };
      line.append(skip);
    }
  }
  // 兜底：太久没收到「查完」，把还在等、还在查的项标成没查完，给出「重新检查」，计时停下。
  function settleStalled() {
    for (const row of [...rows.values()]) {
      if (FINAL.has(row.status)) continue;
      const next = { id: row.id, status: 'warn', detail: '这一项 3 分钟内没查完；可以先进入 Hub，用到前点「重新检查」', fixes: [RECHECK] };
      rows.set(row.id, next); paintRow(next);
    }
    finished = true; clearInterval(ticker); ticker = null;
  }
  function counts() {
    const list = [...rows.values()], done = list.filter(r => FINAL.has(r.status)).length;
    // ok 才算「完成」；点了「跳过」的单独计，不适用（off）的不算完成也不算问题（第 2 轮复审）。
    return { total: list.length, done, bad: list.filter(r => r.status === 'bad').length, hold: list.filter(r => r.status === 'hold').length, warn: list.filter(r => r.status === 'warn').length,
      ok: list.filter(r => r.status === 'ok').length, skipped: list.filter(r => r.skipped).length };
  }
  function paintSummary() {
    if (!root) return;
    if (!finished && startedAt && Date.now() - startedAt > STALL_MS) settleStalled();
    const c = counts(), seconds = Math.round((Date.now() - startedAt) / 1000);
    root.querySelector('.fr-bar i').style.width = c.total ? `${c.done * 100 / c.total}%` : '0';
    // 查的过程中显示进度和用时；查完就给结论，计时停下（2026-12-07：原先有红项时「已用 N 秒」一直涨，像卡死）。
    const sum = root.querySelector('.fr-sum');
    // 每种组合写成一整句（英文界面按整句匹配词典，拼接的后缀和空占位都翻不出来，第 3 轮复核）。
    const need = c.bad + c.hold;
    const doneLine = () => c.warn && c.skipped ? `查完了：${c.ok} 项完成、${need} 项需要处理、${c.warn} 项提醒、跳过 ${c.skipped} 项`
      : c.warn ? `查完了：${c.ok} 项完成、${need} 项需要处理、${c.warn} 项提醒`
      : c.skipped ? `查完了：${c.ok} 项完成、${need} 项需要处理、跳过 ${c.skipped} 项`
      : `查完了：${c.ok} 项完成、${need} 项需要处理`;
    sum.textContent = !finished
      ? (c.bad ? `已完成 ${c.done} / ${c.total} · 已用 ${seconds} 秒，已发现 ${c.bad} 项需要处理` : `已完成 ${c.done} / ${c.total} · 已用 ${seconds} 秒`)
      : need ? doneLine()
      : c.warn ? (c.skipped ? `准备已完成，还有 ${c.warn} 项提醒、跳过 ${c.skipped} 项；可先进入 Hub，用到时再处理。` : `准备已完成，还有 ${c.warn} 项提醒；可先进入 Hub，用到时再处理。`)
      : c.skipped ? `准备已完成，跳过了 ${c.skipped} 项；用到这些功能前可在设置里的功能体检重新检查。` : '全部就绪';
    sum.title = finished && c.hold ? `其中 ${c.hold} 项要等前面的处理好后自动再查` : '';
    const go = root.querySelector('.fr-go');
    if (finished && !c.bad && !c.hold) { go.textContent = '进入 Hub'; go.classList.add('pri'); }
    else go.textContent = c.bad || c.hold ? '先进入 Hub，这些以后再处理' : '先进入 Hub，其余在后台继续';
  }
  function drawFull(groups) {
    injectStyle();
    if (!root) {
      root = el('div', 'fr-mask'); root.id = 'first-run-prep';
      root.innerHTML = '<div class="fr-card" role="dialog" aria-label="首次启动准备"><h3>正在为第一次使用做准备</h3><div class="fr-hint">正在检查工具、登录和模型连接。完成后即可开始，暂时用不到的功能可以以后再准备。</div><div class="fr-bar"><i></i></div><div class="fr-list"></div><div class="fr-foot"><span class="fr-sum"></span><button type="button" class="fr-go">先进入 Hub，其余在后台继续</button></div></div>';
      root.querySelector('.fr-go').onclick = close;
      // 焦点在准备页里时按 ESC 等于「先进入 Hub」。
      document.addEventListener?.('keydown', onDocKey, true);
      document.body.append(root);
      if (!finished) startTicker();
    }
    const list = root.querySelector('.fr-list'); list.textContent = ''; rows = new Map();
    root.querySelector('h3').textContent = '正在为第一次使用做准备';
    root.querySelector('.fr-hint').textContent = '正在检查工具、登录和模型连接。完成后即可开始，暂时用不到的功能可以以后再准备。';
    for (const group of groups) {
      list.append(el('div', 'fr-grp', group.name));
      for (const row of group.rows) {
        rows.set(row.id, { id: row.id, status: 'wait' });
        const line = el('div', 'fr-row'); line.dataset.fr = row.id;
        line.append(el('span', 'fr-dot wait'), el('span', 'fr-n', row.label), el('span', 'fr-d', '等待中'));
        list.append(line);
      }
    }
    paintSummary();
  }
  function showStrip(title, lines) {
    injectStyle(); strip?.remove();
    strip = el('div', 'fr-strip'); strip.append(el('b', '', title));
    for (const [text, action] of lines) { const b = el('button', 'fr-link', text); b.type = 'button'; b.onclick = action; strip.append(b); }
    document.body.append(strip); return strip;
  }
  // CodeAgent 变了在后台静默同步（批 D D27）：全部正常不出条；有问题或提醒才在右下角出一条，列出要处理的项。
  let changedLabels = new Map();
  function onChanged(event) {
    if (event.type === 'start') { rows = new Map(); changedLabels = new Map(); for (const g of event.groups) for (const r of g.rows) changedLabels.set(r.id, r.label); }
    if (event.type === 'row') rows.set(event.row.id, event.row);
    if (event.type === 'done' && (event.problems.length || counts().warn || event.held.length)) {
      showStrip('CodeAgent 有变化，同步后有几项需要留意', []);
      for (const row of rows.values()) {
        if (!['bad', 'warn', 'hold'].includes(row.status)) continue;
        const l = el('div', 'fr-sl'); l.append(el('span', `fr-dot ${row.status}`), el('span', '', `${changedLabels.get(row.id) || row.id}${row.detail ? `：${row.detail}` : ''}`)); strip.append(l);
      }
      strip.append(el('div', 'fr-sl', '有项目需要处理或提醒，可到设置里的功能体检查看'));
      strip.append(Object.assign(el('button', 'fr-link', '关闭'), { type: 'button', onclick: () => strip.remove() }));
    }
  }
  // 决策 2-A（2026-12-21）：选第 3 张「我是老用户 / 想看全部功能」后取消 21 行全屏准备页，改后台静默检查；
  // 仅出现真故障（status === 'bad'）时右下角出一条紧凑可关提示并带主修复按钮，warn / off / hold / 全通过不打扰。
  let silentLabels = new Map();
  const silentRank = id => { const i = SILENT_PRIORITY.indexOf(id); return i < 0 ? 999 : i; };
  function silentHeading(badRows) {
    const primary = badRows[0];
    const base = SILENT_TITLES[primary.id] || `${silentLabels.get(primary.id) || primary.id}需要处理`;
    return badRows.length > 1 ? `${base}（另有 ${badRows.length - 1} 项）` : base;
  }
  function pickSilentFix(row) {
    // 没装 CodeAgent 时主按钮给「一键安装 CodeAgent」，不拿「已装，手动选择」(open-codeagent / harness-pick) 当唯一主动作（Codex P1-1）。
    if (row?.id === 'codeagent') return { label: '一键安装 CodeAgent', act: 'codeagent-install' };
    const fixes = Array.isArray(row?.fixes) ? row.fixes : [];
    return fixes.find(f => f && !['recheck', 'open-codeagent', 'harness-pick'].includes(f.act)) || fixes.find(f => f && f.act !== 'recheck') || fixes[0] || null;
  }
  function showSilentStrip(badRows) {
    injectStyle(); strip?.remove();
    strip = el('div', 'fr-strip fr-strip-silent');
    strip.setAttribute?.('role', 'status');
    if (strip.dataset) strip.dataset.frSilent = '1';
    const primary = badRows[0];
    const rowEl = el('div', 'fr-strip-row');
    rowEl.append(el('span', 'fr-dot bad'), el('span', 'fr-strip-title', silentHeading(badRows)));
    const primaryFix = pickSilentFix(primary);
    if (primaryFix) {
      const b = el('button', 'fr-fix', primaryFix.label); b.type = 'button';
      if (b.dataset) b.dataset.frSilentFix = primaryFix.act || '';
      if (fixingRows.has(primary.id)) { b.disabled = true; b.textContent = '处理中…'; }
      b.onclick = async () => {
        if (fixingRows.has(primary.id)) return;
        fixingRows.add(primary.id);
        b.disabled = true; b.textContent = '处理中…';
        try { await doFix(primaryFix, primary); }
        catch (error) { setRowFeedback(primary, `没能完成：${error.message}，可重试或点 × 稍后处理`); }
        finally {
          fixingRows.delete(primary.id);
          if (b.isConnected !== false) { b.disabled = false; b.textContent = primaryFix.label; }
        }
      };
      rowEl.append(b);
    }
    // 多故障、缺 CodeAgent（需可达手动选择）或无直接修复动作时，提供「查看详情」入口（Codex P1-1）。
    if (badRows.length > 1 || primary.id === 'codeagent' || !primaryFix || primaryFix.act === 'recheck') {
      const detail = el('button', 'fr-link', '查看详情'); detail.type = 'button';
      detail.onclick = () => {
        silentDismissed = false; cancelSilentInstall();
        strip?.remove(); strip = null;
        if (!window.__firstRunPrep?.openSaved?.()) window.__envCheck?.open?.();
      };
      rowEl.append(detail);
    }
    const dismiss = el('button', 'fr-strip-x', '×'); dismiss.type = 'button';
    dismiss.setAttribute?.('aria-label', '关闭提示'); dismiss.title = '关闭';
    dismiss.onclick = () => { silentDismissed = true; recheckOnFocus = false; cancelSilentInstall(); strip?.remove(); strip = null; };
    rowEl.append(dismiss);
    strip.append(rowEl);
    const msg = el('div', 'fr-strip-msg', ''); msg.hidden = true;
    strip.append(msg);
    document.body.append(strip);
    return strip;
  }
  function onSilent(event) {
    if (event.type === 'start') {
      rows = new Map(); finished = false;
      for (const g of event.groups || []) for (const r of g.rows || []) silentLabels.set(r.id, r.label);
      return;
    }
    if (event.type === 'row' && event.row) { rows.set(event.row.id, event.row); return; }
    if (event.type !== 'done') return;
    finished = true;
    const badMap = new Map();
    for (const r of rows.values()) if (r && r.status === 'bad') badMap.set(r.id, r);
    for (const id of Array.isArray(event.problems) ? event.problems : []) {
      if (!badMap.has(id)) badMap.set(id, { id, status: 'bad', detail: '', fixes: id === 'login' ? [{ label: '一键登录', act: 'codeagent-login' }] : [RECHECK] });
    }
    const badRows = [...badMap.values()].sort((a, b) => silentRank(a.id) - silentRank(b.id));
    if (!badRows.length) {
      // 无真故障时同步标记本版首页体检提示已看，避免仅有 warn 时第二次启动再插首页条（Claude 审查建议 #1）。
      try { const ver = String(require('../core/distribution').editionVersion || ''); if (ver) localStorage.setItem('hub:envCheck:hintVersion', ver); } catch {}
      strip?.remove(); strip = null; return;
    }
    if (silentDismissed) return;
    showSilentStrip(badRows);
  }
  let currentMode = 'none';
  window.__firstRunPrep = { openSaved() {
    const prep = require('../core/first-run-prep');
    const state = prep.readState(require('../core/data-dir').getHubDataDir());
    if (prep.pendingCount(state) === null) return false;
    clearTimeout(enterTimer);
    silentDismissed = false; cancelSilentInstall(); strip?.remove(); strip = null;
    const savedRows = { ...Object.fromEntries((state.problems || []).map(id => [id, { id, status: 'bad', detail: '上次未完成，可重新检查', fixes: [{ label: '重新检查', act: 'recheck' }] }])), ...state.rows };
    currentMode = 'full'; startedAt = Date.now(); finished = true;
    drawFull(prep.layout({ isCompany: require('../core/distribution').target === 'company' })
      .map(group => ({ ...group, rows: group.rows.filter(row => savedRows[row.id]) })).filter(group => group.rows.length));
    for (const row of Object.values(savedRows)) { rows.set(row.id, row); paintRow(row); }
    root.querySelector('h3').textContent = '上次准备结果';
    root.querySelector('.fr-hint').textContent = '这里显示已保存的结果；需要时可点对应项目的「重新检查」。';
    paintSummary(); return true;
  }, isSilent: () => currentMode === 'silent' };
  ipcRenderer.on('first-run:event', (_e, event) => {
    if (currentMode === 'changed') return onChanged(event);
    if (currentMode === 'silent') return onSilent(event);
    if (event.type === 'start' && root) drawFull(event.groups);
    if (event.type === 'row') { rows.set(event.row.id, event.row); paintRow(event.row); paintSummary(); }
    if (event.type === 'done') {
      finished = true; clearInterval(ticker); ticker = null; paintSummary();
      clearTimeout(enterTimer);
      const c = counts();
      if (root && !event.problems.length && !event.held.length && !c.warn) enterTimer = setTimeout(close, AUTO_ENTER_MS);
    }
  });
  window.addEventListener('focus', () => { if (recheckOnFocus && (root || (currentMode === 'silent' && strip && !silentDismissed))) { recheckOnFocus = false; rerun(); } });
  // CodeAgent 一键安装 / 升级结束后（无论从哪个弹窗点的）按新版本重查，不让这一页继续显示旧版本（2026-12-02 同事反馈）。
  // 只在刚变成 done 时重查一次：done 之后主进程补发的提示也带着 done，不能每条都整页重查。
  let lastInstallPhase = null;
  ipcRenderer.on('codeagent-install:state', (_e, state) => {
    const phase = state?.phase || null, was = lastInstallPhase; lastInstallPhase = phase;
    if (phase === 'done' && was !== 'done' && !silentInstallActive && (root || (currentMode === 'silent' && strip && !silentDismissed))) rerun();
  });

  async function start() {
    // 新人一道题（renderer/onboarding.js，2026-12-09）：先问用途；新装用户选了干活或办公就由精简准备接手，下面的完整准备不再跑。
    // 选第 3 张「我是老用户 / 想看全部功能」则以静默模式跑完整准备（决策 2-A，2026-12-21），不弹 21 行全屏页。
    let asked = null;
    try { asked = await require('./onboarding').begin({ ipcRenderer, document, window }); if (asked && asked.handled) return; }
    catch (error) { console.warn('[onboarding]', error && error.message); }
    let state;
    try { state = await ipcRenderer.invoke('first-run:state'); } catch { return; }
    if (!state || state.mode === 'none') return;
    if (state.mode === 'full') {
      if (asked && asked.silentPrep) {
        currentMode = 'silent'; silentDismissed = false; rows = new Map(); silentLabels = new Map(); finished = false; startedAt = Date.now();
        for (const g of state.layout || []) for (const r of g.rows || []) silentLabels.set(r.id, r.label);
        void ipcRenderer.invoke('first-run:start', { mode: 'full' });
        return;
      }
      currentMode = 'full'; startedAt = Date.now(); drawFull(state.layout || []); void ipcRenderer.invoke('first-run:start', { mode: 'full' }); return;
    }
    if (state.mode === 'changed') { currentMode = 'changed'; void ipcRenderer.invoke('first-run:start', { mode: 'changed' }); return; }
    // 同一批没准备好的项只提醒一次（批 D D26）；之后靠主页「体检发现 N 项准备未完成」和设置里的功能体检。
    if (state.mode === 'remind') {
      let sig = '';
      try { const prep = require('../core/first-run-prep'); sig = [...new Set(prep.readState(require('../core/data-dir').getHubDataDir())?.problems || [])].sort().join(','); } catch { sig = ''; }
      try { if (sig && localStorage.getItem(REMIND_SEEN_KEY) === sig) return; if (sig) localStorage.setItem(REMIND_SEEN_KEY, sig); } catch { /* 存不下就照常提醒 */ }
    }
    if (state.mode === 'remind') showStrip('上次有几项没准备好', [['重新检查', () => { strip.remove(); currentMode = 'full'; startedAt = Date.now(); drawFull(state.layout || []); void ipcRenderer.invoke('first-run:start', { mode: 'full' }); }], ['先不管', () => strip.remove()]]);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else void start();
})();
