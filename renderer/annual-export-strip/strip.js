'use strict';
(() => {
  const $ = id => document.getElementById(id);
  let shown = '';
  function buttons(list) {
    const key = JSON.stringify(list); if (key === shown) return; shown = key; // 按钮没变就不重建，免得点到一半被换掉
    $('row').replaceChildren(...list.map(([act, text, main]) => { const b = document.createElement('button'); b.type = 'button'; b.dataset.act = act; b.textContent = text; if (main) b.className = 'main'; return b; }));
  }
  function steps(list, at) {
    const ol = $('steps'); if (ol.children.length !== (list || []).length) ol.replaceChildren(...(list || []).map(t => { const li = document.createElement('li'); li.textContent = t; return li; }));
    [...ol.children].forEach((li, i) => { li.className = i < at ? 'done' : i === at ? 'on' : ''; });
  }
  window.exportStrip.onView(v => {
    $('strip').classList.toggle('paused', !!v.paused);
    $('title').textContent = v.title; $('title').title = v.title;
    $('bar').value = Math.round((v.ratio || 0) * 100);
    steps(v.live ? v.stages : null, v.stage);
    $('bar').hidden = !v.live || !!v.single;
    $('count').textContent = v.live ? v.count : v.facts || '';
    $('now').textContent = v.live ? v.now : v.why || v.tip || '';
    $('now').title = $('now').textContent;
    if (v.stopping) buttons([]);
    else if (v.live) buttons([...(v.single ? [] : [v.paused ? ['resume', '继续', true] : ['pause', '暂停，我来操作']]), ['stop', '停止']]);
    else buttons([...(v.report ? [['report', '看全年报告', true]] : []),
      ...(!v.report || v.missed?.length ? [['see', v.report ? '看没导的' : '看结果', !v.report]] : []), ['close', '关闭']]);
  });
  $('row').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; b.disabled = true; if (b.dataset.act === 'pause') $('now').textContent = '正在停手，马上就好'; window.exportStrip.act(b.dataset.act); setTimeout(() => { b.disabled = false; }, 1500); });
})();
