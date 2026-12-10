'use strict';
// 一键反馈附图（2026-12-10，Issue #927）：粘贴、拖拽、「截当前窗口」三种方式加截图，最多 3 张，可预览、可删。
// 每张在本机压成 JPEG（长边 ≤1600，单张 ≤180 KB）后才交给主进程；有图时必须勾选「已检查不含敏感信息」才能发送。
// 主进程按文件头再校验一次（core/hub-feedback-images.js），这里的限制只是为了让体积可控。

const MAX = 3;
const MAX_EDGE = 1600;
const TARGET_BYTES = 180 * 1024;
const b64Bytes = b64 => Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
// 审查 P1-3：读图前先拦原图体积和像素，免得超大文件把渲染进程内存撑爆（readAsDataURL 约占原图 2.6 倍内存，解码后按像素算）。
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 40 * 1000 * 1000;

// 任意图片（dataURL 或 Blob）→ 压缩后的 JPEG base64。先按长边缩放，再逐步降质量；还超就继续缩小。
// 页面 CSP 的 img-src 只放行 'self' file: data:，blob: 地址加载不了：文件 / 剪贴板图片先读成 data: 地址。
const readAsDataUrl = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || ''));
  r.onerror = () => reject(new Error('这张图片读不出来'));
  r.readAsDataURL(blob);
});

async function compressImage(src, { doc = document, maxEdge = MAX_EDGE, target = TARGET_BYTES } = {}) {
  if (typeof src !== 'string' && Number(src && src.size) > MAX_SOURCE_BYTES) {
    throw new Error(`原图 ${Math.round(src.size / 1024 / 1024)} MB，超过 20 MB，请先截一张小些的图`);
  }
  const url = typeof src === 'string' ? src : await readAsDataUrl(src);
  let canvas = null;
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('这张图片读不出来'));
      el.src = url;
    });
    let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('这张图片是空的');
    if (w * h > MAX_PIXELS) throw new Error(`图片 ${w}×${h} 像素太大（超过 4000 万像素），请先缩小或截一部分`);
    const k = Math.min(1, maxEdge / Math.max(w, h));
    w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
    canvas = doc.createElement('canvas');
    const ctx = canvas.getContext('2d');
    let data = '';
    for (let round = 0; round < 6; round++) {
      canvas.width = w; canvas.height = h;
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h); // 透明 PNG 转 JPEG 时垫白底
      ctx.drawImage(img, 0, 0, w, h);
      for (const q of [0.82, 0.7, 0.58, 0.46]) {
        const raw = canvas.toDataURL('image/jpeg', q);
        if (!raw.startsWith('data:image/jpeg;base64,')) throw new Error('这张图片没能转成 JPEG');
        data = raw.slice('data:image/jpeg;base64,'.length);
        if (data.length > 16 && b64Bytes(data) <= target) return { data, bytes: b64Bytes(data), width: w, height: h };
      }
      w = Math.max(1, Math.round(w * 0.75)); h = Math.max(1, Math.round(h * 0.75));
    }
    throw new Error('图片太大，压缩后仍超过上限');
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; } // 及时释放画布内存
  }
}

const css = `
  .hub-feedback-dialog .hf-shots-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; font-size: 12px; color: var(--fg-muted); }
  .hub-feedback-dialog .hf-shots-bar .au-btn { height: 26px; padding: 0 10px; font-size: 12px; }
  .hub-feedback-dialog .hf-shots { display: flex; gap: 8px; margin-top: 8px; }
  .hub-feedback-dialog .hf-shots:empty { display: none; }
  .hub-feedback-dialog .hf-shot { position: relative; width: 96px; height: 64px; border-radius: 6px; border: 1px solid var(--border-subtle); overflow: hidden; background: var(--surface-sunken); }
  .hub-feedback-dialog .hf-shot img { width: 100%; height: 100%; object-fit: cover; cursor: zoom-in; display: block; }
  .hub-feedback-dialog .hf-shot button { position: absolute; top: 2px; right: 2px; width: 20px; height: 20px; padding: 0; border-radius: 10px;
    background: var(--surface-raised); color: var(--fg-default); border: 1px solid var(--border-subtle); font-size: 12px; line-height: 20px; cursor: pointer; }
  .hub-feedback-dialog .hf-shots-warn { margin-top: 6px; }
  .hub-feedback-dialog .hf-shots-warn[hidden] { display: none; }
  .hub-feedback-dialog.hf-dragging .au-body { outline: 2px dashed var(--brand); outline-offset: -4px; }
  .hub-feedback-dialog .hf-shot-view { position: absolute; inset: 0; z-index: 5; display: flex; align-items: center; justify-content: center; background: var(--surface-canvas); cursor: zoom-out; }
  .hub-feedback-dialog .hf-shot-view[hidden] { display: none; }
  .hub-feedback-dialog .hf-shot-view img { max-width: calc(100% - 24px); max-height: calc(100% - 24px); border-radius: 6px; box-shadow: var(--shadow-lg); }`;

// root：反馈弹窗（<dialog>）；anchor：附图区插在它后面；ipcRenderer：截当前窗口用。
function createAttachments({ root, anchor, ipcRenderer, doc = document, onChange = () => {}, isBusy = () => false } = {}) {
  const style = doc.createElement('style'); style.textContent = css; doc.head.appendChild(style);
  const wrap = doc.createElement('div');
  wrap.dataset.hf = 'shots-wrap';
  wrap.innerHTML = `
    <div class="hf-shots-bar">
      <button type="button" class="au-btn" data-hf="shot-capture" title="先把弹窗藏起来，截下 Hub 当前窗口，再回到这里">📷 截当前窗口</button>
      <button type="button" class="au-btn" data-hf="shot-pick" title="从电脑里选图片（PNG、JPG 等）">🖼 选图片</button>
      <input type="file" accept="image/*" multiple hidden data-hf="shot-file">
      <span data-hf="shot-hint">也可以直接 Ctrl+V 粘贴截图，或把图片拖进来（最多 3 张）</span>
    </div>
    <div class="hf-shots" data-hf="shots"></div>
    <label class="hf-group hf-shots-warn" data-hf="shots-warn" hidden><input type="checkbox" data-hf="shots-ok"><span data-hf="shots-warn-text"></span></label>`;
  anchor.after(wrap);
  const view = doc.createElement('div');
  view.className = 'hf-shot-view'; view.hidden = true; view.title = '点击关闭';
  view.innerHTML = '<img alt="截图预览">';
  view.addEventListener('click', () => { view.hidden = true; });
  root.appendChild(view);

  const q = name => wrap.querySelector(`[data-hf="${name}"]`);
  let items = []; // { data(base64), bytes }
  let publicMode = false;
  let note = '';
  let captureArmed = false; // 公开模式下「截当前窗口」要点两次：第一次只提示会截整个窗口并公开
  let armTimer = null;
  const disarm = () => { captureArmed = false; clearTimeout(armTimer); armTimer = null; const b = q('shot-capture'); if (b && b.textContent !== '正在截图…') b.textContent = '📷 截当前窗口'; };

  // notify=false：程序清空 / 切换模式时只重画，不当作用户改动（否则会把「已提交」按钮状态提前复位）。
  function paint(notify = true) {
    const box = q('shots');
    box.replaceChildren();
    items.forEach((it, i) => {
      const cell = doc.createElement('div'); cell.className = 'hf-shot';
      const img = doc.createElement('img'); img.src = 'data:image/jpeg;base64,' + it.data; img.alt = `截图${i + 1}`;
      img.title = `截图 ${i + 1}（${Math.round(it.bytes / 1024)} KB），点击放大`;
      img.addEventListener('click', () => { view.querySelector('img').src = img.src; view.hidden = false; });
      const del = doc.createElement('button'); del.type = 'button'; del.textContent = '✕'; del.title = '删掉这张';
      del.addEventListener('click', () => { if (isBusy()) return; items.splice(i, 1); paint(); });
      cell.append(img, del); box.append(cell);
    });
    const full = items.length >= MAX;
    q('shot-capture').disabled = full;
    q('shot-pick').disabled = full;
    q('shot-hint').textContent = note || (full ? '已满 3 张，删掉一张才能再加' : items.length
      ? `已附 ${items.length} 张，还能加 ${MAX - items.length} 张（Ctrl+V 粘贴或拖进来）`
      : '也可以直接 Ctrl+V 粘贴截图，或把图片拖进来（最多 3 张）');
    note = '';
    q('shots-warn').hidden = !items.length;
    if (!items.length) q('shots-ok').checked = false;
    q('shots-warn-text').textContent = publicMode
      ? '我已检查截图：不含密码、客户资料、内部数据等敏感信息（截图会公开在内源 Issue 里）'
      : '我已检查截图：不含密码、客户资料、内部数据等敏感信息';
    if (notify) onChange(items.length);
  }

  async function add(src) {
    if (items.length >= MAX) { note = '最多 3 张，先删掉一张再加'; paint(); return false; }
    try {
      const r = await compressImage(src, { doc });
      if (items.length >= MAX || isBusy()) return false; // 压缩期间已开始发送：这张不再加进去，免得发出去的和界面上的不一致
      items.push({ data: r.data, bytes: r.bytes });
      q('shots-ok').checked = false; // 新加了图要重新确认
      paint();
      return true;
    } catch (error) { note = '没加上：' + ((error && error.message) || '图片读取失败'); paint(); return false; }
  }

  async function addFiles(fileList) {
    const files = [...(fileList || [])].filter(f => f && /^image\//.test(f.type));
    for (const f of files) { if (items.length >= MAX) break; await add(f); }
    return files.length;
  }

  // 截当前窗口：先把弹窗关掉（否则截到的是弹窗），等两帧让界面重绘，截完再打开。
  async function capture() {
    if (isBusy() || items.length >= MAX) return;
    const btn = q('shot-capture');
    // 审查 P1-2：公开模式下先说清会截下整个 Hub 窗口（含左侧会话列表和当前页面）并公开，再点一次才截。
    if (publicMode && !captureArmed) {
      captureArmed = true;
      btn.textContent = '再点一次截整个窗口';
      note = '会截下整个 Hub 窗口（含左侧会话列表和当前页面），并公开在内源 Issue 里；确认没有敏感内容再点一次，或改发维护人 WeLink';
      paint(false);
      armTimer = setTimeout(() => { disarm(); paint(false); }, 10000);
      return;
    }
    disarm();
    btn.disabled = true; btn.textContent = '正在截图…';
    const wasOpen = root.open;
    try {
      if (wasOpen) root.close();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))));
      const r = await ipcRenderer.invoke('hub-feedback:capture-window');
      if (wasOpen && !root.open) root.showModal();
      if (!r || !r.ok || !r.data) throw new Error((r && r.reason) || '截图失败');
      const added = await add('data:image/jpeg;base64,' + r.data);
      // 公开模式截完直接放大给用户看一眼，缩略图太小看不清内容
      if (added && publicMode) { view.querySelector('img').src = 'data:image/jpeg;base64,' + items[items.length - 1].data; view.hidden = false; }
    } catch (error) {
      if (wasOpen && !root.open) root.showModal();
      note = '没截到：' + ((error && error.message) || '未知原因'); paint();
    } finally {
      btn.textContent = '📷 截当前窗口';
      btn.disabled = items.length >= MAX;
    }
  }

  q('shot-capture').addEventListener('click', () => void capture());
  q('shot-pick').addEventListener('click', () => { if (!isBusy() && items.length < MAX) q('shot-file').click(); });
  q('shot-file').addEventListener('change', async () => {
    const input = q('shot-file');
    const files = [...(input.files || [])];
    input.value = '';
    if (!files.length) return;
    const btn = q('shot-pick');
    btn.disabled = true; btn.textContent = '正在处理…';
    try { await addFiles(files); } finally { btn.textContent = '🖼 选图片'; btn.disabled = items.length >= MAX; }
  });
  root.addEventListener('paste', event => {
    const files = [...((event.clipboardData && event.clipboardData.files) || [])].filter(f => /^image\//.test(f.type));
    if (!files.length || isBusy()) return;
    event.preventDefault();
    void addFiles(files);
  });
  root.addEventListener('dragover', event => {
    if (![...((event.dataTransfer && event.dataTransfer.types) || [])].includes('Files')) return;
    event.preventDefault(); root.classList.add('hf-dragging');
  });
  root.addEventListener('dragleave', event => { if (event.target === root || !root.contains(event.relatedTarget)) root.classList.remove('hf-dragging'); });
  root.addEventListener('drop', event => {
    root.classList.remove('hf-dragging');
    const files = event.dataTransfer && event.dataTransfer.files;
    if (!files || !files.length) return;
    event.preventDefault();
    if (!isBusy()) void addFiles(files);
  });
  q('shots-ok').addEventListener('change', () => onChange(items.length));

  return {
    count: () => items.length,
    // 发送前取图：有图但没勾选确认时返回 null（调用方提示并停下）。
    payload: () => (items.length && !q('shots-ok').checked ? null : items.map((it, i) => ({ name: `截图${i + 1}.jpg`, data: it.data }))),
    focusConfirm: () => { q('shots-warn').scrollIntoView?.({ block: 'nearest' }); q('shots-ok').focus(); },
    // 审查 P1-1：从私发切到公开时，之前的「已检查」只对私发有效，清掉让用户按公开再确认一次。
    setPublic: on => { if (on && !publicMode) q('shots-ok').checked = false; publicMode = !!on; disarm(); paint(false); },
    resetConfirm: () => { q('shots-ok').checked = false; disarm(); paint(false); },
    confirmed: () => !!q('shots-ok').checked,
    thumbs: () => items.map(it => 'data:image/jpeg;base64,' + it.data),
    clear: () => { items = []; view.hidden = true; disarm(); paint(false); },
    add, addFiles, capture,
  };
}

module.exports = { createAttachments, compressImage, MAX, TARGET_BYTES };
