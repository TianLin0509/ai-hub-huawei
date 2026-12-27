'use strict';
const { ipcRenderer } = require('electron');
ipcRenderer.once('hub-decision:render', (_e, opts, theme) => {
  const byId = id => document.getElementById(id);
  const dialog = byId('decision');
  document.documentElement.dataset.theme = theme || 'codex';
  document.title = opts.title;
  byId('title').textContent = opts.message;
  byId('detail').textContent = opts.detail || '';
  byId('label').textContent = opts.checkboxLabel || '';
  byId('option').hidden = !opts.checkboxLabel;
  byId('check').checked = !!opts.checkboxChecked;
  const warn = ['warning', 'error'].includes(opts.type);
  if (warn) dialog.classList.add('hub-decision-danger');
  byId('symbol').textContent = warn ? '!' : '?';
  const close = () => ipcRenderer.send('hub-decision:answer', opts.cancelId, false);
  byId('dismiss').onclick = close;
  byId('dismiss').setAttribute('aria-label', opts.buttons[opts.cancelId]);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  });
  const actions = byId('actions');
  let initial = null;
  const indices = opts.buttons.map((_, i) => i);
  if (indices.length === 2) indices.reverse();
  for (const i of indices) {
    const b = document.createElement('button');
    b.textContent = opts.buttons[i];
    b.className = 'hub-button';
    b.dataset.index = String(i);
    if (i === opts.defaultId) initial = b;
    if (i === opts.dangerId) b.classList.add('hub-button-danger');
    else if (i !== opts.cancelId && (i === opts.defaultId || indices.length === 2)) b.classList.add('hub-button-primary');
    b.onclick = () => ipcRenderer.send('hub-decision:answer', i, byId('check').checked);
    actions.append(b);
  }
  initial?.focus({ preventScroll: true });
  ipcRenderer.send('hub-decision:ready', dialog.getBoundingClientRect().height);
});
