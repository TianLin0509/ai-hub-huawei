'use strict';

const presets = [
  '今年我最常帮同事解决哪类问题？',
  '今年哪段时间最忙、都在忙哪些关键事？',
  '我和哪位老搭档一起扛过最多紧急排查？',
  '今年有没有差点忘掉的重要决定或约定？',
];
const jobs = st => (st.jobs || []).filter(j => j.kind === 'qa');
const active = st => jobs(st).find(j => j.state === 'running' || j.state === 'queued');

function evidence(point) {
  return [point.months?.length && point.months.join('、') + ' 月', point.peers?.join('、')].filter(Boolean).join(' · ');
}

function createQA({ root, state, esc, took, pickModel, modal, need, load, remember, copy, showMessage }) {
  let view = null;
  const layer = () => root().querySelector('[data-ab-qa]');
  const find = selector => layer().querySelector(selector);
  const input = () => find('[data-ab-question]');
  const current = v => view === v && state().ready && state().who === v.who && state().season.year === v.year;
  const inert = value => root().querySelectorAll('.ab-head,.ab-main,.ab-cli-strip').forEach(el => { el.inert = value; });

  function close() {
    if (!view) return;
    view = null;
    modal.close();
    input().value = '';
    layer().hidden = true;
    layer().replaceChildren();
    inert(false);
    root().querySelector('.ab-right > [data-ab="qa-open"], [data-ab="menu"]')?.focus();
  }

  function open() {
    const { who, ready, season } = state();
    if (view || !who || !ready) return;
    view = { who, year: season.year, pending: '', note: '', revision: 0 };
    inert(true);
    layer().innerHTML = `<section class="ab-dialog ab-qa" role="dialog" aria-modal="true" aria-labelledby="ab-qa-title" tabindex="-1">
      <header><div><h2 id="ab-qa-title">问问我的 ${esc(season.year)} 年</h2>
        <p>仅基于本机私聊抽样回答，仅本人可见、不生成公开图</p></div>
        <button type="button" class="ab-gr-close" data-ab="qa-close" aria-label="关闭">×</button></header>
      <div class="ab-qa-presets">${presets.map((q, i) => `<button type="button" data-ab="qa-preset" data-i="${i}">${q}</button>`).join('')}</div>
      <div class="ab-qa-ask"><input type="text" data-ab-question maxlength="120" autocomplete="off" aria-label="想问这一年的什么事" placeholder="输入问题，或选上面一句再改改">
        <button type="button" class="ab-btn gold" data-ab="qa-ask">先查本机再问 AI</button></div>
      <div class="ab-qa-status" role="status"></div>
      <div class="ab-qa-list"></div>
    </section>`;
    layer().hidden = false;
    render();
    input().focus();
  }

  function progress(j) {
    const label = j.state === 'queued' ? '正在排队' : j.step === 'verify' ? '正在核对依据'
      : j.step === 'model' ? `正在组织回答……（已写 ${Number(j.chars) || 0} 字）` : '正在本机检索相关私聊';
    return `<span>${label}</span><span data-ab-elapsed="${Number(j.startedAt) || ''}">已用 ${took(Date.now() - (j.startedAt || Date.now()))}</span>
      <button type="button" class="ab-link" data-ab="qa-cancel" data-id="${esc(j.id)}">取消</button>`;
  }

  function card(item) {
    const attrs = `data-id="${esc(item.id)}" data-at="${esc(item.at)}"`;
    const points = (item.points || []).map(point => {
      const source = evidence(point);
      return `<li>${esc(point.text)}${source ? ` <small>${esc(source)}</small>` : ''}</li>`;
    });
    return `<article><header><h3>${esc(item.question)}</h3>
      <button type="button" class="ab-link" data-ab="qa-remove" ${attrs}>删除</button></header>
      <p>${esc(item.answer)}</p>${points.length ? `<ul>${points.join('')}</ul>` : ''}
      <footer><p>${esc(item.caveat)}</p><button type="button" class="ab-btn pine" data-ab="qa-copy" ${attrs}>复制回答</button></footer></article>`;
  }

  // 进度刷新只替换状态行。保留输入法组合、选区和旧回答的阅读位置。
  function render() {
    if (!view) return;
    if (!current(view)) return close();
    const st = state(), job = active(st), busy = !!(job || view.pending);
    input().readOnly = busy;
    find('[data-ab="qa-ask"]').disabled = busy;
    const last = jobs(st).at(-1);
    find('.ab-qa-status').innerHTML = job ? progress(job)
      : esc(view.pending || view.note || (last?.state === 'failed' && last.error) || '');
    const rows = st.qa || [], key = JSON.stringify(rows.map(r => [r.id, r.at]));
    if (view.key !== key) {
      view.key = key;
      const list = find('.ab-qa-list');
      list.innerHTML = [...rows].sort((a, b) => b.at - a.at).map(card).join('')
        + (rows.length >= 2 ? '<button type="button" class="ab-link" data-ab="qa-clear">清空问答记录</button>' : '');
      list.scrollTop = 0;
    }
    layer().querySelectorAll('[data-ab="qa-preset"],[data-ab="qa-remove"],[data-ab="qa-clear"]').forEach(b => { b.disabled = busy; });
    layer().querySelectorAll('[data-ab="qa-copy"]').forEach(b => { b.disabled = !!view.removing; });
  }

  async function ask(v, opener) {
    const who = v.who, question = input().value.trim();
    v.note = '';
    if (question.length < 2 || question.length > 120) {
      v.note = '请输入 2 到 120 个字的问题';
      input().focus();
      return render();
    }
    v.pending = '正在本机检索相关私聊';
    input().focus();
    render();
    try {
      const { hitSegs, hitPeers, chars } = await need('qa-preview', { who, question });
      if (!current(v) || active(state())) return;
      if (!(hitSegs > 0)) {
        v.note = '本机记录里暂未找到相关片段，换个关键词或先补齐全年记录后再试';
        return;
      }
      v.pending = '等待确认';
      render();
      const choice = await pickModel('qa', opener, { question, hitSegs, hitPeers, chars });
      if (!choice || !current(v) || active(state())) return;
      v.pending = '正在提交问题…';
      render();
      await need('qa-ask', { who, question, choice });
      if (current(v)) {
        remember(choice);
        input().value = '';
      }
      await load();
    } catch (err) {
      if (current(v)) v.note = err.message;
    } finally {
      v.pending = '';
      if (current(v)) { render(); input().focus(); }
    }
  }

  async function act(action, button) {
    if (action === 'qa-open') return open();
    if (action === 'qa-close') return close();
    const v = view;
    if (!v || !current(v)) return;
    const { who } = v, { id, at, i } = button.dataset, rows = state().qa || [];
    const item = id && rows.find(r => r.id === id && r.at != null && String(r.at) === at);
    const exists = r => state().qa?.some(x => x.id === r.id && x.at === r.at);
    if (action === 'qa-copy' && item && !v.removing) {
      const revision = v.revision;
      await need('check', { id, at: item.at });
      if (!current(v) || !exists(item) || revision !== v.revision) return;
      const points = (item.points || []).map(p => [p.text, evidence(p)].filter(Boolean).join(' · '));
      const result = await copy([item.answer, ...points, item.caveat].filter(Boolean).join('\n'));
      if (current(v)) showMessage(result?.ok ? '回答已复制' : '复制失败，请再试一次');
      return;
    }
    if (action === 'qa-cancel' && id && active(state())?.id === id) {
      input().focus();
      button.disabled = true;
      await need('cancel', { id });
      return load();
    }
    if (active(state()) || v.pending) return;
    if (action === 'qa-preset' && presets[i]) {
      v.note = '';
      input().value = presets[i];
      input().focus();
      return render();
    }
    if (action === 'qa-ask') return ask(v, button);
    const all = action === 'qa-clear';
    if (all ? rows.length < 2 : action !== 'qa-remove' || !item) return;
    if (!await modal.confirm({ title: all ? '清空问答记录？' : '删除这条问答？', action: all ? '清空' : '删除',
      description: all ? '将删除本机保存的所有年度问答，聊天记录会保留。' : '只删除这条问题和回答，聊天记录会保留。', opener: button })) return;
    if (!current(v) || active(state()) || v.pending) return;
    if (all ? rows.length !== state().qa?.length || !rows.every(exists) : !exists(item)) return;
    v.revision++;
    v.removing = true;
    v.pending = '正在删除…';
    // 确认框会把焦点还给删除按钮。禁用或移除前接住焦点，Esc 才能继续关抽屉。
    input().focus();
    render();
    try {
      await need('qa-remove', { who, id: all ? '' : id });
      await load();
    } finally {
      v.removing = false;
      v.pending = '';
      if (current(v)) render();
    }
  }
  return { act, render, close, isOpen: () => !!view };
}

module.exports = { createQA };
