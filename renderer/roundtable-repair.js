'use strict';

// Only the editable text explicitly confirmed here ever enters the round.
function openAnswerEditor(doc, {name, prompt, load, onClose}) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'hub-dialog hub-decision wrt-editor';
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', '补录回答');
  dialog.innerHTML = '<div class="hub-decision-heading"><h2></h2></div>'
    + '<details><summary>核对本轮提问</summary><pre></pre></details>'
    + '<p class="wrt-source" role="status">正在查找网页里的回答，也可以直接粘贴。</p>'
    + '<textarea aria-label="回答正文" spellcheck="false" placeholder="点原网页回答末尾的复制按钮，再到这里按 Ctrl + V 粘贴。"></textarea>'
    + '<div class="wrt-editor-help"><span>只保存到这一轮，不会重新提问。</span><output>0 字</output></div>'
    + '<footer class="hub-dialog-actions"><button type="button" class="hub-button" data-cancel>取消</button>'
    + '<button type="button" class="hub-button hub-button-primary" disabled>采用回答</button></footer>'
    + '<button type="button" class="hub-decision-dismiss" aria-label="关闭">×</button>';
  const find = selector => dialog.querySelector(selector);
  const area = find('textarea'), save = find('.hub-button-primary'), label = find('.wrt-source');
  find('h2').textContent = '补录回答 · ' + name;
  find('pre').textContent = prompt || '本轮提问不可用，请核对原网页。';
  let settled = false, edited = false;
  function count() {
    const length = area.value.trim().length;
    const tooLong = area.value.length > 200000;
    save.disabled = !length || tooLong;
    find('output').textContent = tooLong ? '超过 20 万字，请精简' : length.toLocaleString() + ' 字';
  }
  function finish(text = '') {
    if (settled) return;
    settled = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    onClose(text);
  }
  area.addEventListener('input', () => {
    edited = true;
    label.textContent = '请确认下方是这轮的完整回答。';
    count();
  });
  save.addEventListener('click', () => { if (!save.disabled) finish(area.value.trim()); });
  for (const el of dialog.querySelectorAll('[data-cancel],.hub-decision-dismiss')) el.addEventListener('click',()=>finish());
  dialog.addEventListener('close',()=>finish());
  dialog.addEventListener('cancel',e=>{ e.preventDefault(); finish(); });
  dialog.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); finish(); }
  });
  doc.body.append(dialog);
  try { dialog.showModal(); } catch (error) { dialog.remove(); throw error; }
  area.focus();
  const manual = '请用网页末尾的复制按钮复制回答，粘贴到下方。';
  Promise.resolve().then(load).then(result => {
    if (settled || edited) return;
    const draft = result?.draft || result;
    if (!draft?.text) {
      label.textContent = (draft?.reason === 'busy' ? '网页还在生成。' :
        ['page','changed'].includes(draft?.reason) ? '请先核对是否为同一轮对话。' : '') + manual;
      return;
    }
    label.textContent = ({selection:'已读取网页选区',copy:'已读取复制按钮提供的原文',page:'已读取网页末条回答'}[draft.source] || '已找到回答')
      + '，请核对后再采用。';
    if (draft.question) find('pre').textContent += '\n\n网页末条提问\n' + draft.question;
    if (draft.mismatch) {
      const a = (prompt || '').replace(/\s+/g,''), b = (draft.question || '').replace(/\s+/g,'');
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      const excerpt = text => (i >= text.length ? '（结束）' : text.slice(i,i+42));
      label.textContent = '网页提问和本轮不完全一致，请核对后再采用。';
      find('pre').textContent = '首处差异\n本轮　' + excerpt(a) + '\n网页　' + excerpt(b) + '\n\n本轮提问\n' + find('pre').textContent;
      find('details').open = true;
      save.textContent = '已核对，采用回答';
    }
    area.value = draft.text;
    area.select();
    count();
  }).catch(() => { if (!settled && !edited) label.textContent = '网页未能读取。' + manual; });
  return () => finish();
}

// Fixed outside scrolling strips. Keep the tip above the control so a native
// WebContentsView cannot cover it, and support keyboard focus as well as hover.
function installTips(root) {
  const doc = root.ownerDocument, win = doc.defaultView;
  let tip, current;
  const hide = () => {
    if (!tip) return;
    current?.removeAttribute('aria-describedby');
    tip.remove(); tip = current = null;
    win.removeEventListener('resize',hide);
    doc.removeEventListener('scroll',hide,true);
  };
  const show = e => {
    const el = e.target.closest?.('[data-wrt-tip]');
    if (!el || el.disabled || el === current) return;
    hide();
    current = el;
    tip = doc.createElement('div');
    tip.id = 'wrt-tip-' + (++installTips.nextId);
    tip.className = 'wrt-tooltip';
    tip.setAttribute('role','tooltip');
    tip.textContent = el.dataset.wrtTip;
    el.setAttribute('aria-describedby',tip.id);
    doc.body.append(tip);
    const rect = el.getBoundingClientRect();
    tip.style.left = Math.max(6, Math.min(win.innerWidth - tip.offsetWidth - 6, rect.left + (rect.width-tip.offsetWidth)/2)) + 'px';
    tip.style.top = Math.max(4, rect.top >= tip.offsetHeight+8 ? rect.top-tip.offsetHeight-6 : rect.bottom+5) + 'px';
    win.addEventListener('resize',hide);
    doc.addEventListener('scroll',hide,true);
  };
  root.addEventListener('pointerover',show);
  root.addEventListener('focusin',show);
  root.addEventListener('pointerout',e=>{ if (!current?.contains(e.relatedTarget)) hide(); });
  for (const name of ['focusout','click','keydown']) root.addEventListener(name,hide,true);
  return hide;
}
installTips.nextId = 0;
module.exports = {openAnswerEditor,installTips};
