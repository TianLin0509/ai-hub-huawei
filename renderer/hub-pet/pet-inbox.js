'use strict';

(() => {
  const api = window.hubPetInbox;
  const label = window.HubPetNotices.label;
  const count = document.getElementById('count');
  const list = document.getElementById('messages');
  const empty = document.getElementById('empty');
  const feedback = document.getElementById('feedback');
  const readAll = document.getElementById('read-all');
  const collapse = document.getElementById('collapse');
  const localTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const fullTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const rows = new Map();
  let readingAll = false;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function showError(message) {
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  async function runAction(button, pending, ids, action) {
    const caption = button.textContent;
    button.textContent = pending;
    button.disabled = true;
    showError('');
    let ok = false;
    try { ok = (await action())?.ok === true; } catch (_) {}
    if (!ok && ids.some(id => rows.has(id))) showError('这次没处理成功，请再试一次。');
    button.textContent = caption;
    button.disabled = false;
  }

  function makeButton(text, className, pending, item, act) {
    const button = element('button', className, text);
    button.type = 'button';
    button.addEventListener('click', () => {
      if (!readingAll) void runAction(button, pending, [item.id], () => act(item.id));
    });
    return button;
  }

  function makeRow(item) {
    const row = element('article', 'message', '');
    const meta = element('div', 'meta', '');
    meta.append(element('span', 'kind', label(item, item.kind === 'chatter' ? '闲聊' : '通知')));
    const date = new Date(item.at);
    if (date.getTime() > 0) {
      const time = element('time', 'time', localTime.format(date));
      time.dateTime = date.toISOString();
      time.title = fullTime.format(date);
      meta.append(time);
    }
    row.append(meta, element('h2', 'title', item.title));
    if (item.text) row.append(element('p', 'body', item.text));
    const actions = element('div', 'actions', '');
    if (item.kind !== 'chatter') actions.append(makeButton('打开', 'open-message', '打开中…', item, api.open));
    actions.append(makeButton('标已读', 'read-message', '处理中…', item, api.read));
    row.append(actions);
    return row;
  }

  api.onState(items => {
    const ids = new Set(items.map(item => item.id));
    for (const [id, row] of rows) {
      if (!ids.has(id)) { row.remove(); rows.delete(id); }
    }
    let at = list.firstChild;
    for (const item of items) {
      let row = rows.get(item.id);
      if (!row) { row = makeRow(item); rows.set(item.id, row); }
      if (row !== at) list.insertBefore(row, at);
      at = row.nextSibling;
    }
    count.textContent = items.length ? `${items.length} 条未读` : '';
    readAll.disabled = readingAll || !items.length;
    list.hidden = !items.length;
    empty.hidden = !!items.length;
    if (!items.length) showError('');
  });

  readAll.addEventListener('click', async () => {
    const ids = [...rows.keys()];
    readingAll = true;
    await runAction(readAll, '处理中…', ids, () => api.readAll(ids));
    readingAll = false;
    readAll.disabled = !rows.size;
  });
  collapse.addEventListener('click', () => { collapse.disabled = true; api.close(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); api.close(); }
  });
})();
