'use strict';
const { AGENTS, INVALID, display, parse } = require('../core/agent-context-windows');
const ids = Object.keys(AGENTS);
const inputFor = (doc, k) => doc.getElementById('cfg-window-' + k);

function refresh(doc) {
  const panel = doc.getElementById('cfg-context-windows');
  if (!panel) return;
  let invalid = false;
  for (const k of ids) {
    const input = inputFor(doc, k);
    if (!input) continue;
    let selected;
    try { selected = display(parse(input.value.trim() || null)); input.removeAttribute('aria-invalid'); }
    catch { invalid = true; input.setAttribute('aria-invalid', 'true'); }
    for (const b of input.parentElement.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.windowSize === selected));
  }
  doc.getElementById('cfg-window-error').hidden = !invalid;
}

function paint(doc, config) {
  const panel = doc.getElementById('cfg-context-windows');
  if (!panel) return;
  if (!inputFor(doc, 'claude')) {
    panel.querySelector('.cfg-window-grid').innerHTML = Object.entries(AGENTS).map(([k, name]) =>
      `<div data-window-kind="${k}" role="group" aria-label="${name}">
        <label for="cfg-window-${k}">${name}</label>
        <button type="button" data-window-size="">自动</button>
        ${['200K','400K','1M'].map(v => `<button type="button" data-window-size="${v}">${v}</button>`).join('')}
        <input id="cfg-window-${k}" type="text" spellcheck="false" autocomplete="off" placeholder="自定义" aria-describedby="cfg-window-hint cfg-window-error">
      </div>`).join('');
    doc.getElementById('cfg-window-error').textContent = INVALID;
    panel.addEventListener('click', event => {
      const button = event.target.closest('button[data-window-size]');
      if (!button) return;
      const input = button.parentElement.querySelector('input');
      input.value = button.dataset.windowSize;
      input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
    });
    panel.addEventListener('input', () => refresh(doc));
  }
  for (const k of ids) inputFor(doc, k).value = display(config.agentContextWindows?.[k]);
  refresh(doc);
}
function read(doc) {
  const out = {};
  for (const k of ids) {
    const input = inputFor(doc, k);
    if (!input) continue;
    try { out[k] = parse(input.value.trim() || null); }
    catch {
      refresh(doc);
      doc.defaultView?.__hubSettingsTabs?.reveal(input);
      input.focus();
      return null;
    }
  }
  return out;
}
module.exports = { paint, read, refresh };
