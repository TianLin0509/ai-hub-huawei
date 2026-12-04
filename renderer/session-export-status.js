'use strict';

// 界面文案经 t() 取当前语言（英文界面直接出整句英文，不靠页面自动翻译拼半句）。
const { t } = require('../core/i18n');

// 导出网页的进度条：点下立刻出现「正在导出…」，超过 2 秒显示已用秒数；成功给「打开所在文件夹」，失败给「重试」。
// 只服务这一个功能，放在顶部工具栏下方居中，不挡输入框和发送按钮；成功 10 秒后自动收起。
function createSessionExportStatus({ document: doc, openFolder, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, setTicker = setInterval, clearTicker = clearInterval }) {
  let el = null, textEl = null, actionsEl = null, hideTimer = null, ticker = null, startedAt = 0, running = false, label = '';
  function ensure() {
    if (el) return el;
    el = doc.createElement('div');
    el.id = 'session-export-status';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    Object.assign(el.style, {
      position: 'fixed', top: '52px', left: '50%', transform: 'translateX(-50%)', zIndex: '100001', display: 'none', alignItems: 'center', gap: '10px',
      maxWidth: 'min(460px, 80vw)', padding: '6px 10px', borderRadius: '6px',
      border: '1px solid var(--border-subtle, rgba(24,36,49,.14))', background: 'var(--hw-surface, #fff)',
      color: 'var(--fg-default, #1f2a37)', font: '12px/1.5 "Microsoft YaHei", "Segoe UI", sans-serif',
      boxShadow: '0 1px 4px rgba(0,0,0,.08)',
    });
    textEl = doc.createElement('span');
    Object.assign(textEl.style, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' });
    actionsEl = doc.createElement('span');
    Object.assign(actionsEl.style, { display: 'inline-flex', gap: '6px', flexShrink: '0' });
    el.append(textEl, actionsEl);
    doc.body.appendChild(el);
    return el;
  }
  function button(text, onClick) {
    const b = doc.createElement('button');
    b.type = 'button'; b.textContent = text;
    Object.assign(b.style, { border: '1px solid var(--border-subtle, rgba(24,36,49,.18))', background: 'transparent', color: 'var(--link, #3478f6)',
      borderRadius: '4px', padding: '1px 8px', font: 'inherit', cursor: 'pointer' });
    b.addEventListener('click', onClick);
    return b;
  }
  function stopTimers() {
    if (hideTimer) { clearTimer(hideTimer); hideTimer = null; }
    if (ticker) { clearTicker(ticker); ticker = null; }
  }
  function render() {
    const seconds = Math.floor((now() - startedAt) / 1000);
    textEl.textContent = seconds >= 2 ? t('{0}（已用 {1} 秒）', label, seconds) : label;
    textEl.title = label;
  }
  function clear() { stopTimers(); running = false; if (el) el.style.display = 'none'; }
  function show(level) {
    ensure();
    el.style.display = 'flex';
    el.style.borderLeft = level === 'error' ? '2px solid var(--hw-red, #cf0a2c)' : '1px solid var(--border-subtle, rgba(24,36,49,.14))';
    actionsEl.textContent = '';
  }
  return {
    get busy() { return running; },
    progress(text) {
      if (!running) { running = true; startedAt = now(); }
      label = String(text || t('正在导出…'));
      show('info');
      if (hideTimer) { clearTimer(hideTimer); hideTimer = null; }
      render();
      if (!ticker) ticker = setTicker(render, 1000);
    },
    done(text, filePath) {
      stopTimers(); running = false; label = String(text || t('已导出'));
      show('info');
      textEl.textContent = label; textEl.title = filePath || label;
      if (filePath) actionsEl.append(button(t('打开所在文件夹'), () => openIn(filePath)));
      actionsEl.append(button(t('关闭'), clear));
      hideTimer = setTimer(clear, 10000);
    },
    fail,
    clear,
  };
  function fail(text, retry) {
    stopTimers(); running = false; label = String(text || t('导出失败'));
    show('error');
    textEl.textContent = label; textEl.title = label;
    if (typeof retry === 'function') actionsEl.append(button(t('重试'), () => { clear(); retry(); }));
    actionsEl.append(button(t('关闭'), clear));
  }
  async function openIn(filePath) {
    let result;
    try { result = await openFolder(filePath); } catch (error) { result = { error: error?.message || String(error) }; }
    if (result?.error) {
      fail(result.error === 'file not found' ? t('打不开文件夹：导出的文件已被移动或删除') : t('打不开文件夹：{0}', result.error));
      return;
    }
    clear();
  }
}

// 用户贴的图：不超过上限的转成内嵌图片，超过的只留文件名；不是普通文件（软链、目录）或读不到就当占位。
// 上限由调用方按「单张 2 MB、全文件剩余额度」逐张给出。
function createImageLoader({ fs, path, maxBytes }) {
  const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif' };
  return async function loadImage(attachment = {}, { maxBytes: limit = maxBytes } = {}) {
    const raw = String(attachment.path || attachment.url || '');
    if (/^data:image\//i.test(raw)) {
      const size = Math.ceil(raw.length * 0.75);
      return size <= limit ? { dataUri: raw } : { tooBig: true, size };
    }
    let file = attachment.path || '';
    if (!file && /^file:/i.test(raw)) { try { file = require('node:url').fileURLToPath(raw); } catch { return null; } }
    if (!file) return null;
    if (!path.isAbsolute(file)) {
      if (!attachment.cwd && !attachment.attachmentCwd) return null;
      file = path.resolve(attachment.cwd || attachment.attachmentCwd, file);
    }
    const mime = MIME[path.extname(file).toLowerCase()];
    if (!mime) return null;
    const stat = await fs.promises.lstat(file).catch(() => null);
    if (!stat?.isFile()) return null;
    if (stat.size > limit) return { tooBig: true, size: stat.size };
    const data = await fs.promises.readFile(file);
    return { dataUri: `data:${mime};base64,${data.toString('base64')}` };
  };
}

module.exports = { createImageLoader, createSessionExportStatus };
