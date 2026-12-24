'use strict';

const pasteChips = require('./composer-paste-chips');
const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 20 12-12 4 4L8 24Z" transform="translate(0 -3)"/><path d="m13 8 4 4M5 3v4M3 5h4M19 2v4M17 4h4M20 17v4M18 19h4"/></svg>';

// 按实际路线写的文字（单独导出便于单测）：route = { via:'interface'|'legacy'|'direct', label }。
const polishButtonLabel = route => (route ? `整理 Prompt · ${route.label}` : '整理 Prompt');
const polishWait = route => ({ label: `${route?.label || 'AI'} 整理中`, hint: route?.via === 'interface' ? '通常几秒' : '可在会话列表查看进度' });
// 一次整理完成后的实际路线：接口作答写接口名；本来首选接口、这次却没走接口（自动改用会话）写「已改用 CodeAgent」。
function routeAfter(result, route) {
  if (result?.via === 'interface') return { via: 'interface', label: result.routeLabel || (result.source === 'gateway' ? '部门 API key 接口' : '公司模型接口') };
  return route?.via === 'interface' ? { via: 'legacy', label: '已改用 CodeAgent' } : route;
}

function attachPromptPolish({ input, rail, before, ipcRenderer, getTarget, isActive, writeText }) {
  const doc = input.ownerDocument;
  const tools = doc.createElement('span'); tools.className = 'prompt-polish-tools';
  const makeButton = (label, className) => {
    const el = doc.createElement('button'); el.type = 'button'; el.className = className;
    el.title = label; el.setAttribute('aria-label', label); return el;
  };
  const company = require('../core/company-ai-policy').companyOnly();
  // 公司版按实际路线写（2026-12-06）：路线从主进程运行时取（prompt:polish-route），首选接口时写「公司模型接口」/
  // 「部门 API key 接口」，接口刚失败时写「已改用 CodeAgent」，没有接口时写 CodeAgent。取到之前只写「整理 Prompt」，不先写死某一家。
  let route = company ? null : { via: 'direct', label: 'DeepSeek Flash' };
  const labelOf = () => polishButtonLabel(route);
  let buttonLabel = labelOf();
  const button = makeButton(buttonLabel, 'prompt-polish-button'); button.innerHTML = ICON;
  const undo = makeButton('撤销整理', 'prompt-polish-undo'); undo.textContent = '撤销'; undo.hidden = true;
  const status = doc.createElement('span'); status.className = 'prompt-polish-status'; status.setAttribute('role', 'status'); status.hidden = true;
  tools.append(status, undo, button); rail.insertBefore(tools, before);
  let request = null, previous = null, disposed = false, revision = 0, timer;
  const read = () => pasteChips.expandPasteMarkers(require('./contenteditable-text').contenteditableText(input));
  const targetId = () => getTarget()?.id;
  const active = id => !disposed && !!id && targetId() === id && input.isConnected && input.isContentEditable && isActive(id);
  const setStatus = message => { clearTimeout(timer); status.textContent = message; status.hidden = !message; status.title = message; };
  const notice = message => { setStatus(message); timer = setTimeout(() => setStatus(''), 6000); };
  const refresh = () => { undo.hidden = !previous || !active(previous.target) || read() !== previous.result; };
  const changed = () => { revision++; refresh(); };
  const observer = new MutationObserver(changed);
  observer.observe(input, { subtree: true, childList: true, characterData: true });
  input.addEventListener('input', changed);
  const write = text => {
    writeText(text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  };
  const idle = () => {
    button.innerHTML = ICON; button.title = buttonLabel;
    button.setAttribute('aria-label', button.title); button.setAttribute('aria-busy', 'false');
  };
  const setRoute = next => {
    if (!next?.label) return;
    route = next; buttonLabel = labelOf();
    if (!request) idle();
  };
  const loadRoute = () => { if (company && !request) void Promise.resolve(ipcRenderer.invoke('prompt:polish-route')).then(setRoute, () => {}); };
  loadRoute();
  // 设置里换了方式、接口降级或改回后，下次指到按钮时刷新一次（只读，不发模型请求）
  button.addEventListener('mouseenter', loadRoute);
  button.addEventListener('focus', loadRoute);
  button.addEventListener('click', async event => {
    event.stopPropagation();
    if (request) {
      const old = request; request = null; idle(); notice('已取消，原稿保留');
      void ipcRenderer.invoke('prompt:polish-cancel', old.id).catch(() => {}); return;
    }
    const target = targetId();
    if (!active(target)) return;
    const text = read();
    if (!text.trim()) { notice('请先输入要整理的文字'); input.focus(); return; }
    // Flush pre-existing mutations before capturing the draft revision.
    if (observer.takeRecords().length) revision++;
    const current = { id: globalThis.crypto.randomUUID(), target, text, revision };
    request = current;
    button.textContent = '取消'; button.title = '取消整理'; button.setAttribute('aria-label', '取消整理'); button.setAttribute('aria-busy', 'true');
    // 公司版状态里读秒（2026-11-06 用户：要看到等了多久）；走接口通常几秒，走 CodeAgent 会话要几十秒、可在会话列表看进度。
    const startedAt = Date.now();
    const wait = polishWait(route);
    const waitLine = () => company
      ? require('./wait-progress').waitText({ label: wait.label, from: startedAt, hint: wait.hint })
      : '整理中…';
    setStatus(waitLine());
    const waitTick = company ? setInterval(() => { if (request === current && !disposed) setStatus(waitLine()); }, 1000) : null;
    try {
      const result = await ipcRenderer.invoke('prompt:polish', { id: current.id, text });
      if (request !== current || disposed) return;
      // Edits, sends, voice transcription and switching rooms all win over an
      // outstanding rewrite, including edit-then-restore to the same string.
      if (!active(target) || revision !== current.revision || read() !== text) {
        notice('草稿已变化，已保留当前输入'); return;
      }
      // 这次实际走了哪条路（接口失败自动改用 CodeAgent 时如实改过来）
      if (company && result?.ok) setRoute(routeAfter(result, route));
      if (!result?.ok) { notice(result?.message || '整理失败，原稿已保留'); return; }
      if (typeof result.text !== 'string' || !result.text.trim()) { notice('整理未返回正文，原稿已保留'); return; }
      if (result.text === text) { notice('表达已清楚，保留原稿'); return; }
      previous = { target, original: text, result: result.text };
      write(result.text); refresh(); notice('已整理，请检查后发送');
    } catch { if (request === current && !disposed) notice('整理失败，原稿已保留'); }
    finally { if (waitTick) clearInterval(waitTick); if (request === current) { request = null; idle(); } }
  });
  undo.addEventListener('click', event => {
    event.stopPropagation();
    if (!previous || !active(previous.target) || read() !== previous.result) { refresh(); return; }
    const original = previous.original; previous = null;
    write(original); refresh(); notice('已恢复原稿');
  });
  return { dispose() {
    disposed = true; clearTimeout(timer); observer.disconnect(); input.removeEventListener('input', changed);
    if (request) void ipcRenderer.invoke('prompt:polish-cancel', request.id).catch(() => {});
    request = previous = null; tools.remove();
  } };
}

module.exports = { attachPromptPolish, polishButtonLabel, polishWait, routeAfter };
