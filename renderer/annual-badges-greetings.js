'use strict';
const { matchStoryAccount } = require('./annual-badges-story');

const occasions = { newyear: '跨年祝福', spring: '春节拜年' };
const tones = { warm: '走心温暖', witty: '轻松幽默', brief: '简短得体' };
const live = j => j?.state === 'queued' || j?.state === 'running';
const jobs = st => (st.jobs || []).filter(j => j.kind === 'greetings');
const active = st => jobs(st).find(live);

function disclosure({ count, occasion, single, name }) {
  const rounds = Math.ceil(count / 2);
  return [single ? `给${name}换一句${occasions[occasion]}` : `为 ${count} 位伙伴定制${occasions[occasion]}`,
    `向所选模型发送 ${count} 位伙伴的姓名与共同记忆。优先复用已有故事，没有故事时每人抽取约 3,500 字私聊样本。预计 ${rounds * 15}–${rounds * 30} 秒。写好后会替换同一场景、同一口吻的旧稿，绝不自动发消息。`];
}

// 姓名只用于展示。按榜单原顺序取账号，用明确的别名认领旧稿，不按同名或排名认人。
function partners(st, view) {
  const drafts = (st.greetings || []).filter(g => g.occasion === view.occasion && g.tone === view.tone);
  const seen = new Set();
  return (st.top?.result.people || []).slice(0, 10).flatMap((p, i) => {
    const account = String(st.top.accounts?.[i] || '').trim();
    if (!account || seen.has(account.toLowerCase())) return [];
    seen.add(account.toLowerCase());
    const item = drafts.find(g => g.account && g.id && g.at != null && matchStoryAccount(g.account, g.aliases, account));
    return [{ account, name: p.name || item?.name || `伙伴 ${i + 1}`, tag: p.tag, item }];
  });
}

function createGreetings({ document, root, state, esc, took, pickModel, resolveModel, withModelFallback, remember, modal, need, load, copy, postcard, showMessage }) {
  let view = null;
  const layer = () => root().querySelector('[data-ab-greetings]');
  function close() {
    if (!view) return;
    view = null;
    layer().hidden = true;
    layer().replaceChildren();
    root().querySelectorAll('.ab-head,.ab-main,.ab-cli-strip').forEach(el => { el.inert = false; });
    root().querySelector('[data-ab="greetings-open"]')?.focus();
  }
  function open() {
    const st = state();
    if (!st.top || !st.who || view) return;
    const last = active(st) || jobs(st).at(-1) || st.greetings?.[0];
    view = { owner: st.who, occasion: last?.occasion || 'newyear', tone: last?.tone || 'warm' };
    view.selected = new Set(partners(st, view).slice(0, 5).map(p => p.account));
    root().querySelectorAll('.ab-head,.ab-main,.ab-cli-strip').forEach(el => { el.inert = true; });
    layer().hidden = false;
    render();
    layer().querySelector('[data-ab="greetings-close"]')?.focus();
  }

  function progress(j, people) {
    if (!j) return '';
    const failed = (j.failedAccounts || []).map(f => `${f.name || people.find(p => p.account === f.account)?.name || '伙伴'}：${f.reason || '请重试'}`);
    const batchErr = j.error && !failed.some(f => f.includes(j.error)) ? j.error : '';
    const warning = [batchErr, ...failed].filter(Boolean).join('；');
    const error = warning ? `<p class="ab-gr-warn" role="status">${esc(warning)}</p>` : '';
    if (!live(j)) return error;
    const total = j.total || 1, done = j.done || 0;
    const current = j.current?.name || people.find(p => p.account === j.current)?.name || j.current;
    const label = j.state === 'queued' ? '正在排队' : `正在定制第 ${Math.min(done + 1, total)} / ${total} 位${current ? '（' + esc(current) + '）' : ''}`;
    return `<div class="ab-gr-run" role="status"><span>${label} · <span data-ab-elapsed="${Number(j.startedAt) || ''}">已用 ${took(Date.now() - (j.startedAt || Date.now()))}</span></span>
      <progress max="${Number(total)}" value="${Number(done)}"></progress><button type="button" class="ab-link" data-ab="greetings-cancel" data-id="${esc(j.id)}">取消</button></div>${error}`;
  }
  function card({ item, name, tag }, busy) {
    const attrs = `data-id="${esc(item.id)}" data-at="${esc(item.at)}"`;
    if (view?.editingId === item.id) {
      return `<article class="ab-gr-card editing" data-gr-edit="${esc(item.id)}">
        <header><strong>${esc(name)}</strong><small>${esc(tag)}</small></header>
        <div class="ab-edit-form">
          <label>共同记忆<input type="text" data-edit-field="hook" maxlength="48" value="${esc(item.hook || '')}"></label>
          <label>祝福正文<textarea rows="3" data-edit-field="text">${esc(item.text)}</textarea></label>
          <div class="ab-edit-actions"><button type="button" class="ab-btn pine" data-ab="greetings-save-edit" ${attrs}>保存</button>
            <button type="button" class="ab-btn" data-ab="greetings-cancel-edit">取消</button></div>
        </div></article>`;
    }
    return `<article class="ab-gr-card">
      <header><strong>${esc(name)}</strong><small>${esc(tag)}</small>
        <button type="button" data-ab="greetings-remove" ${attrs} aria-label="删除给${esc(name)}的祝福" title="删除这条祝福" ${busy}>×</button></header>
      ${item.hook ? `<p class="ab-gr-hook">共同记忆：${esc(item.hook)}</p>` : ''}
      <blockquote>${esc(item.text)}</blockquote>
      ${item.similar ? '<p class="ab-gr-warn">措辞与另一位略接近，建议换一句</p>' : ''}
      <footer><button type="button" class="ab-btn pine" data-ab="greetings-copy" ${attrs}>复制祝福</button>
        <button type="button" class="ab-btn" data-ab="greetings-card" ${attrs}>做成明信片</button>
        <button type="button" class="ab-link" data-ab="greetings-edit" ${attrs} ${busy}>编辑</button>
        <button type="button" class="ab-link" data-ab="greetings-rewrite" ${attrs} ${busy}>换一句</button></footer>
    </article>`;
  }
  function render() {
    if (!view) return;
    const st = state();
    if (st.who !== view.owner || !st.top || st.ready === false) return close();
    const people = partners(st, view), cards = people.filter(p => p.item);
    const selected = people.filter(p => view.selected.has(p.account));
    const running = active(st), busy = running || view.pending ? 'disabled' : '';
    const job = running || jobs(st).filter(j => j.occasion === view.occasion && j.tone === view.tone).at(-1);
    const pills = (key, label, choices) => `<div class="ab-pair-pills" role="group" aria-label="${label}">${Object.entries(choices).map(([value, text]) =>
      `<button type="button" data-ab="greetings-${key}" data-value="${value}" aria-pressed="${view[key] === value}" ${busy}>${text}</button>`).join('')}</div>`;
    const chips = people.map(p => `<button type="button" data-ab="greetings-toggle" data-account="${esc(p.account)}" aria-pressed="${view.selected.has(p.account)}" title="${esc(p.name)}${p.item ? ' · 已生成' : ''}"><span>${esc(p.name)}</span>${p.item ? '<i aria-label="已生成"></i>' : ''}</button>`).join('');
    const label = selected.some(p => p.item) ? `生成 / 更新选中 ${selected.length} 位` : `生成祝福（已选 ${selected.length} 位）`;
    const host = layer(), list = '.ab-gr-list', scroll = host.querySelector(list)?.scrollTop || 0;
    // 行内编辑期间若被编辑记录仍存在且未变化，跳过被动重绘，防止后台心跳销毁输入框与未保存内容
    if (view.editingId && !running && !view.pending) {
      const editCard = cards.find(p => p.item?.id === view.editingId);
      const editSig = editCard ? `${view.owner}|${view.occasion}|${view.tone}|${editCard.item.id}|${editCard.item.at}` : '';
      if (editSig && view._editRenderedSig === editSig && host.querySelector?.(`[data-gr-edit="${view.editingId}"]`)) return;
      view._editRenderedSig = editSig;
    } else {
      view._editRenderedSig = '';
    }
    const focused = host.contains(document.activeElement) && document.activeElement?.dataset;
    host.innerHTML = `<section class="ab-dialog ab-greetings" role="dialog" aria-modal="true" aria-labelledby="ab-gr-title" tabindex="-1">
      <header><div><h2 id="ab-gr-title">给老搭档们拜个年</h2><p>按真实共同记忆定制，绝不自动替你发消息</p></div>
        ${pills('occasion', '场景', occasions)}${pills('tone', '口吻', tones)}
        <button type="button" class="ab-gr-close" data-ab="greetings-close" aria-label="关闭">×</button></header>
      ${people.length ? `<div class="ab-gr-choose"><div class="ab-gr-chips">${chips}</div>
        <button type="button" class="ab-link" data-ab="greetings-all">${selected.length === people.length ? '清空' : '全选'}</button>
        <button type="button" class="ab-btn gold" data-ab="greetings-start" ${selected.length ? busy : 'disabled'}>${view.pending ? '正在提交…' : label}</button></div>`
      : '<p>这份榜单缺少伙伴账号，请在「更多」里重新统计。</p>'}
      ${progress(job, people)}
      ${cards.length ? `<div class="ab-gr-list">${cards.map(p => card(p, busy)).join('')}</div>` : ''}
      ${cards.length >= 2 ? '<footer><button type="button" class="ab-link" data-ab="greetings-copy-all">复制全部草稿</button></footer>' : ''}
    </section>`;
    if (scroll && cards.length) host.querySelector(list).scrollTop = scroll;
    if (focused) {
      const same = [...host.querySelectorAll('button:enabled')].find(b => ['ab', 'account', 'value', 'id'].every(k => b.dataset[k] === focused[k]));
      (same || host.querySelector('.ab-greetings'))?.focus({ preventScroll: true });
    }
  }

  async function act(action, button) {
    if (action === 'greetings-open') return open();
    if (action === 'greetings-close') return close();
    const v = view, st = state();
    if (!v || st.who !== v.owner) return;
    const { id, at, account, value } = button.dataset;
    const { occasion, tone, owner: who, selected } = v;
    const same = () => view === v && state().who === who && v.occasion === occasion && v.tone === tone;
    const people = partners(st, v), cards = people.filter(p => p.item);
    const row = cards.find(p => p.item.id === id && String(p.item.at) === at);
    const current = rows => {
      if (!same()) return false;
      const latest = partners(state(), v);
      return rows.every(p => latest.some(q => q.account === p.account && q.item?.id === p.item?.id && q.item?.at === p.item?.at));
    };
    if (action === 'greetings-toggle' && people.some(p => p.account === account)) {
      if (selected.has(account)) selected.delete(account); else selected.add(account);
      return render();
    }
    if (action === 'greetings-all') {
      v.selected = new Set(people.every(p => selected.has(p.account)) ? [] : people.map(p => p.account));
      return render();
    }
    if (action === 'greetings-card' && row) return postcard(row);
    if (action === 'greetings-copy' || action === 'greetings-copy-all') {
      const all = action === 'greetings-copy-all', rows = all ? cards : row ? [row] : [];
      if (!rows.length) return;
      for (const { item } of rows) {
        await need('check', { id: item.id, at: item.at });
        if (!current(rows)) return;
      }
      const result = await copy(all ? rows.map(p => `【${p.name}】\n${p.item.text}`).join('\n\n') : row.item.text);
      if (same()) showMessage(result?.ok ? (all ? '全部草稿已复制' : '祝福已复制') : '复制失败，请再试一次');
      return;
    }
    if (action === 'greetings-cancel' && active(st)?.id === id && id) {
      button.disabled = true;
      await need('cancel', { id });
      return load();
    }
    if (active(st) || v.pending) return;
    if (action === 'greetings-occasion' && Object.hasOwn(occasions, value)) { v.occasion = value; v.editingId = ''; return render(); }
    if (action === 'greetings-tone' && Object.hasOwn(tones, value)) { v.tone = value; v.editingId = ''; return render(); }
    if (action === 'greetings-edit' && row) { v.editingId = row.item.id; return render(); }
    if (action === 'greetings-cancel-edit') { v.editingId = ''; return render(); }
    if (action === 'greetings-save-edit' && row) {
      const box = layer().querySelector(`[data-gr-edit="${row.item.id}"]`);
      const hook = box?.querySelector?.('[data-edit-field="hook"]')?.value ?? row.item.hook;
      const text = box?.querySelector?.('[data-edit-field="text"]')?.value ?? row.item.text;
      await need('edit-item', { who, kind: 'greeting', id: row.item.id, account: row.item.account, occasion, tone, patch: { hook, text } });
      if (same()) { v.editingId = ''; showMessage('祝福已保存'); }
      return load();
    }
    if (action === 'greetings-remove' && row) {
      if (!await modal.confirm({ title: '删除这条祝福？', description: `只删除给${row.name}的这条${occasions[occasion]}，其他草稿会保留。`, action: '删除', opener: button })) return;
      if (!current([row]) || active(state())) return;
      await need('greetings-remove', { who, account: row.item.account, occasion, tone });
      return load();
    }
    const single = action === 'greetings-rewrite';
    if (!single && action !== 'greetings-start') return;
    const rows = single ? (row ? [row] : []) : people.filter(p => selected.has(p.account));
    if (!rows.length) return;
    const accounts = rows.map(p => p.account);
    const opts = { count: accounts.length, occasion, single, name: row?.name };
    if (withModelFallback) {
      let abortedByDrift = false;
      const checkValid = () => {
        if (!same()) return false;
        if (!current(rows) || active(state()) || v.pending) { abortedByDrift = true; return false; }
        return true;
      };
      try {
        const out = await withModelFallback({
          kind: 'greetings', opener: button, options: opts,
          valid: checkValid,
          run: async choice => {
            v.pending = true;
            render();
            try { return await need('greetings-start', { who, accounts, occasion, tone, choice, single }); }
            finally { v.pending = false; if (same()) render(); }
          },
        });
        if (abortedByDrift) return showMessage('名单或祝福已经变化，请重新选择');
        if (out.canceled) return;
        await load();
      } finally {
        v.pending = false;
        if (same()) render();
      }
      return;
    }
    const choose = resolveModel || pickModel;
    const choice = await choose('greetings', button, opts);
    if (!choice || !same()) return;
    if (!current(rows) || active(state()) || v.pending) return showMessage('名单或祝福已经变化，请重新选择');
    v.pending = true;
    render();
    try {
      await need('greetings-start', { who, accounts, occasion, tone, choice, single });
      if (same()) remember(choice);
      await load();
    } finally {
      v.pending = false;
      if (same()) render();
    }
  }
  return { act, render, close, isOpen: () => !!view };
}

module.exports = { createGreetings, disclosure };
