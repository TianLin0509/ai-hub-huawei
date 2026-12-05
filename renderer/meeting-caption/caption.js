'use strict';
// 字幕悬浮窗渲染：按句 id 增量更新，离开的句子先淡出再移除。
(function () {
  const bridge = window.meetingCaption, view = window.CaptionView;
  const lines = document.getElementById('lines'), hint = document.getElementById('hint');
  const dot = document.getElementById('dot'), pause = document.getElementById('pause'), sizeButton = document.getElementById('size');

  function cueNode(cue) {
    let node = lines.querySelector(`.cue[data-id="${CSS.escape(cue.id)}"]`);
    if (!node) {
      node = document.createElement('div'); node.className = 'cue'; node.dataset.id = cue.id;
      node.innerHTML = '<p class="en"></p><p class="zh"></p>';
      lines.append(node);
    }
    const en = node.querySelector('.en'), zh = node.querySelector('.zh');
    en.textContent = cue.en; en.title = cue.en;
    zh.className = 'zh' + (cue.state === 'skip' ? ' skip' : cue.state === 'en' ? ' pending' : '');
    zh.textContent = cue.state === 'zh' ? cue.zh : cue.state === 'skip' ? '—' : '…';
    zh.title = cue.state === 'skip' ? '这句没来得及翻译，已跳过' : cue.zh;
    node.dataset.state = cue.state;
    return node;
  }

  function render(cues) {
    const keep = new Set(cues.map(c => c.id));
    for (const node of lines.querySelectorAll('.cue')) {
      if (!keep.has(node.dataset.id) && !node.classList.contains('leaving')) {
        node.classList.add('leaving');
        setTimeout(() => node.remove(), 420);
      }
    }
    cues.forEach((cue, i) => cueNode(cue).classList.toggle('old', i < cues.length - 1));
    hint.hidden = cues.length > 0 || lines.querySelector('.cue') !== null;
  }

  const list = view.createCueList({ onChange: render });
  bridge.onLine(line => list.apply(line));
  bridge.onStatus(status => {
    const d = view.statusDot(status);
    dot.hidden = d.hidden; dot.dataset.state = d.state; dot.title = d.title;
    const p = view.pauseLine(status);
    pause.hidden = p.hidden; pause.textContent = p.text; pause.title = p.text;
    if (status && status.state === 'off') list.clear();
  });
  bridge.onPrefs(prefs => {
    const size = prefs && prefs.size === 'large' ? 'large' : 'normal';
    document.body.dataset.size = size;
    sizeButton.title = size === 'large' ? '切到小字号' : '切到大字号';
  });
  sizeButton.addEventListener('click', () => bridge.setSize(document.body.dataset.size === 'large' ? 'normal' : 'large'));
  // 测试与排障：读当前显示的句子（不含任何外发）。
  window.__captionSnapshot = () => Array.from(lines.querySelectorAll('.cue')).map(n => ({
    id: n.dataset.id, state: n.dataset.state, en: n.querySelector('.en').textContent, zh: n.querySelector('.zh').textContent,
    old: n.classList.contains('old'), leaving: n.classList.contains('leaving'),
  }));
})();
