'use strict';

function createCodexCommandFeedback(doc, host) {
  const panel = doc.createElement('section');
  panel.className = 'codex-command-feedback'; panel.hidden = true;
  panel.setAttribute('role', 'status');
  const header = doc.createElement('div'), title = doc.createElement('strong'), close = doc.createElement('button');
  const body = doc.createElement('pre');
  close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', '收起命令结果');
  close.addEventListener('click', () => { panel.hidden = true; });
  const open = doc.createElement('button'); open.type = 'button'; open.className = 'codex-command-feedback-open'; open.hidden = true;
  header.append(title, close); panel.append(header, body, open); host.append(panel);
  return { show(command, text, failed = false, unconfirmed = false, action = null) {
    title.textContent = command.split(/\s/)[0] + (failed ? ' · 未执行' : unconfirmed ? ' · 没确认执行' : ' · 命令结果');
    body.textContent = text;
    open.hidden = !action; open.textContent = action?.label || ''; open.onclick = action?.onClick || null;
    panel.classList.toggle('failed', failed); panel.hidden = false;
  }, clear() { panel.hidden = true; } };
}

module.exports = { createCodexCommandFeedback };
