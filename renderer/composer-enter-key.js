'use strict';
// 输入框回车键的行为（用户反馈：输入时应该支持回车换行）。默认仍是回车发送、Shift+回车换行；
// 设置里可以换成回车换行、Ctrl+回车发送。占位文字写明当前规则，不用猜。存在本机，选择后立即生效。
const STORAGE_KEY = 'hub.composerEnterKey';
const MODES = ['send', 'newline'];

function readMode(storage) {
  try { const value = storage?.getItem(STORAGE_KEY); return MODES.includes(value) ? value : 'send'; } catch { return 'send'; }
}
function writeMode(storage, mode) {
  if (!MODES.includes(mode)) return readMode(storage);
  try { storage?.setItem(STORAGE_KEY, mode); } catch { /* 存不了只影响重启后的选择 */ }
  return mode;
}
function isSendKey(event, mode) {
  if (event.key !== 'Enter') return false;
  return mode === 'newline' ? !!(event.ctrlKey || event.metaKey) : !event.shiftKey;
}
function isNewlineKey(event, mode) {
  return event.key === 'Enter' && mode === 'newline' && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}
// Chromium 在编辑清空后可能留下一个 <br>。不要改动节点，否则 Ctrl+Z 无法还原正文。
function syncEmptyLine(box) {
  // 移除粘贴块或技能时，光标旁可能还有零长度的文本节点。空格和换行仍是正文。
  let singleBreak = false;
  for (const node of box.childNodes) {
    if (node.nodeType === 3 && node.nodeValue === '') continue;
    if (singleBreak || node.nodeName !== 'BR') { singleBreak = false; break; }
    singleBreak = true;
  }
  box.classList.toggle('fi-empty-line', singleBreak);
}
function placeholderFor(mode, base = '输入消息…') {
  const text = `${base}（${mode === 'newline' ? 'Enter 换行，Ctrl+Enter 发送' : 'Enter 发送，Shift+Enter 换行'}）`;
  // 输入框是可编辑区（整页翻译层不进去），占位文字放在 data-placeholder 里：这里按当前语言取词；中文模式原样返回
  return require('../core/i18n').translate(text);
}
// 输入框旁的小提示和悬停说明，同样跟着设置走。
function hintFor(mode) {
  const { translate } = require('../core/i18n');
  return mode === 'newline' ? { text: translate('Ctrl+Enter 发送'), title: translate('Enter 换行，Ctrl+Enter 发送') }
    : { text: translate('Enter 发送'), title: translate('Enter 或 Ctrl+Enter 发送 · Shift+Enter 换行') };
}
function paintHint(el, mode) { const hint = hintFor(mode); el.textContent = hint.text; el.title = hint.title; }
// 发送 / 启动键怎么写：文案里提到按键时都用它，和设置一致。
const sendKeyName = storage => (readMode(storage) === 'newline' ? 'Ctrl+Enter' : 'Enter');
const sendTitle = storage => (readMode(storage) === 'newline' ? '发送 (Ctrl+Enter) · Enter 换行' : '发送 (Enter) · Shift+Enter 换行');
// 换设置时，已打开会话的发送按钮悬停说明当场改：空闲时整句换，「补充消息 (…)」只换键名。
function repaintSendTitle(button, storage) {
  const title = button.title || '';
  if (!/\((?:Ctrl\+)?Enter\)/.test(title)) return;
  button.title = / · (?:Shift\+)?Enter /.test(title) ? sendTitle(storage) : title.replace(/\((?:Ctrl\+)?Enter\)/, `(${sendKeyName(storage)})`);
}
// 设置页的下拉：选了立刻生效，已经打开的输入框也换占位文字。
function bindSetting({ document: doc, storage }) {
  const select = doc.getElementById('cfg-composer-enter');
  if (!select) return;
  select.value = readMode(storage);
  const updatePlaceholders = mode => {
    doc.querySelectorAll('.floating-input-box, #mr-input-box').forEach(box => box.setAttribute('data-placeholder', placeholderFor(mode, box.dataset.placeholderBase || undefined)));
    doc.querySelectorAll('.composer-hint').forEach(el => paintHint(el, mode));
    doc.querySelectorAll('.floating-input-send').forEach(el => repaintSendTitle(el, storage));
  };
  select.addEventListener('change', () => {
    const mode = writeMode(storage, select.value);
    updatePlaceholders(mode);
  });
  const unsubscribe = require('../core/i18n').onLanguageChange(() => updatePlaceholders(readMode(storage)));
  doc.defaultView?.addEventListener('unload', unsubscribe, { once: true });
}
module.exports = { STORAGE_KEY, readMode, writeMode, isSendKey, isNewlineKey, syncEmptyLine, placeholderFor, hintFor, paintHint, sendTitle, sendKeyName, repaintSendTitle, bindSetting };
