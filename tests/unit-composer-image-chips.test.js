'use strict';
// 会话输入框的图片块（2026-12-05）：贴图/拖入/附件选图显示成「🖼 图片 N」，发送、草稿时展开为路径原文。
// 真实界面的悬停缩略图、× 删除由隔离 Hub 的 CDP 实测覆盖；这里锁住插入、编号、删除、展开与草稿往返。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const chips = require('../renderer/composer-paste-chips');
const { insertAttachments } = require('../renderer/file-attachments');
const { imageThumbnail, allowThumbnail } = require('../main/ipc/app-utility-handlers');
const { imagePaths } = require('../core/acp-attachments');
// 后端（core/acp-attachments.js）认路径的同一条规则；不检查文件是否存在。
const parsePaths = text => { const fs = require('node:fs'); const orig = fs.existsSync; fs.existsSync = () => true; try { return imagePaths(text).map(x => x.path); } finally { fs.existsSync = orig; } };

// 最小 DOM：只够 composer-paste-chips 的非聚焦插入路径（Range 为空时 appendChild）与草稿渲染。
function makeDocument() {
  const document = { activeElement: null };
  const node = (nodeType, extra) => Object.assign({ nodeType, parentNode: null, ownerDocument: document }, extra);
  function element(tag) {
    const el = node(1, { tagName: tag.toUpperCase(), children: [], dataset: {}, className: '', _text: '' });
    el.appendChild = child => { child.parentNode = el; el.children.push(child); return child; };
    el.querySelectorAll = selector => {
      const cls = selector.replace(/^\./, '');
      const out = [];
      (function walk(n) { for (const c of n.children || []) { if (c.className === cls) out.push(c); walk(c); } })(el);
      return out;
    };
    el.querySelector = selector => {
      const m = selector.match(/^\.([\w-]+)\[data-paste-id="(.+)"\]$/);
      return m ? el.querySelectorAll('.' + m[1]).find(c => c.dataset.pasteId === m[2]) || null : el.querySelectorAll(selector)[0] || null;
    };
    el.remove = () => { const p = el.parentNode; if (p) p.children.splice(p.children.indexOf(el), 1); el.parentNode = null; };
    Object.defineProperty(el, 'textContent', {
      get() { return el.children.length ? el.children.map(c => c.textContent).join('') : el._text; },
      set(v) { el.children = []; el._text = String(v); },
    });
    return el;
  }
  document.createElement = element;
  document.createTextNode = text => node(3, { textContent: String(text) });
  return document;
}
const raw = input => input.children.map(c => (c.tagName === 'BR' ? '' : c.textContent)).join('');
const labels = input => input.querySelectorAll('.fi-paste-chip').map(c => c.dataset.label);

const SPACED = 'D:\\测试 目录\\截图 2026 (1).png';
const SAVED = 'D:\\hub-data\\images\\20261205-abc.png';

test('贴两张图 + 一个文档：图片成块依次编号，文档仍是路径；展开后含空格的路径加引号，后端逐个认得出', () => {
  const document = makeDocument(), input = document.createElement('div');
  insertAttachments(input, [{ path: SAVED }, { path: SPACED }, { path: 'D:\\docs\\说明.txt' }],
    { document, window: {}, chips: true, imageChips: true });
  assert.deepEqual(labels(input), ['🖼 图片 1', '🖼 图片 2']);
  assert.equal(input.querySelectorAll('.fi-paste-chip')[0].dataset.kind, 'image');
  const sent = chips.expandPasteMarkers(raw(input));
  assert.equal(sent, `${SAVED}\n"${SPACED}"\nD:\\docs\\说明.txt`);
  assert.deepEqual(parsePaths(sent), [SAVED, SPACED]);
  const entry = chips.pasteEntry(input.querySelectorAll('.fi-paste-chip')[1].dataset.pasteId);
  assert.equal(entry.imagePath, SPACED);
  assert.equal(entry.name, '截图 2026 (1).png');
});

test('删掉一张再贴：编号接着最大号往下，不撞号；删掉的块不再出现在发送内容里', () => {
  const document = makeDocument(), input = document.createElement('div');
  insertAttachments(input, [{ path: 'D:\\a.png' }, { path: 'D:\\b.jpg' }], { document, window: {}, chips: true, imageChips: true });
  input.querySelectorAll('.fi-paste-chip')[0].remove();
  insertAttachments(input, [{ path: 'D:\\c.webp' }], { document, window: {}, chips: true, imageChips: true });
  assert.deepEqual(labels(input), ['🖼 图片 2', '🖼 图片 3']);
  // 第三张紧贴第二张插入（中间没有换行）：展开时补空格，不再粘成 b.jpgD:\c.webp
  assert.equal(chips.expandPasteMarkers(raw(input)), '\nD:\\b.jpg D:\\c.webp');
});

test('超限图片缩放后：块标出「已自动缩放」，发送的是缩小副本路径，预览带原图尺寸', () => {
  const document = makeDocument(), input = document.createElement('div');
  insertAttachments(input, [{ path: SAVED, originalPath: 'D:\\source\\大图.png', resized: true,
    from: { width: 3840, height: 2160 }, to: { width: 2000, height: 1125 } }], { document, window: {}, chips: true, imageChips: true });
  assert.deepEqual(labels(input), ['🖼 图片 1 · 已自动缩放']);
  const entry = chips.pasteEntry(input.querySelectorAll('.fi-paste-chip')[0].dataset.pasteId);
  assert.equal(entry.name, '大图.png');
  assert.deepEqual(entry.resize.to, { width: 2000, height: 1125 });
  assert.equal(chips.expandPasteMarkers(raw(input)), SAVED);
});

test('连续贴图、块后直接打字、块前紧挨文字：展开时补空格，后端能拆出每个路径', () => {
  const document = makeDocument(), input = document.createElement('div');
  input.appendChild(document.createTextNode('对比'));
  insertAttachments(input, [{ path: 'D:\\a.png' }], { document, window: {}, chips: true, imageChips: true });
  insertAttachments(input, [{ path: 'D:\\b.png' }], { document, window: {}, chips: true, imageChips: true });
  insertAttachments(input, [{ path: SPACED }], { document, window: {}, chips: true, imageChips: true });
  input.appendChild(document.createTextNode('compare these'));
  const sent = chips.expandPasteMarkers(raw(input));
  assert.equal(sent, `对比 D:\\a.png D:\\b.png "${SPACED}" compare these`);
  assert.deepEqual(parsePaths(sent), ['D:\\a.png', 'D:\\b.png', SPACED]);
  // 已有空白分隔的不重复加；普通长文本块之间不受影响
  const id = chips.registerPaste('x'.repeat(10));
  assert.equal(chips.expandPasteMarkers(`a\uE000${id}\uE001b`), 'a' + 'x'.repeat(10) + 'b');
});

test('群聊（不开 imageChips）：普通图片仍插路径文本，缩放图沿用原来的文件名标签', () => {
  const document = makeDocument(), input = document.createElement('div');
  insertAttachments(input, [{ path: 'D:\\a.png' }, { path: SAVED, originalPath: 'D:\\source\\大图.png', resized: true,
    from: { width: 3840, height: 2160 }, to: { width: 2000, height: 1125 } }], { document, window: {}, chips: true });
  assert.equal(input.children[0].nodeType, 3);
  assert.equal(input.children[0].textContent, 'D:\\a.png');
  assert.deepEqual(labels(input), ['大图.png · 已自动缩放']);
});

test('草稿往返：读出含标记的原始文本 → 重新渲染，块、编号与展开结果都还原', () => {
  const document = makeDocument(), input = document.createElement('div');
  input.appendChild(document.createTextNode('看下这两张：\n'));
  insertAttachments(input, [{ path: SPACED }, { path: SAVED }], { document, window: {}, chips: true, imageChips: true });
  input.appendChild(document.createTextNode('\n哪里不对？'));
  const saved = raw(input);
  const expanded = chips.expandPasteMarkers(saved);
  assert.equal(expanded, `看下这两张：\n"${SPACED}"\n${SAVED}\n哪里不对？`);
  const restored = document.createElement('div');
  chips.renderComposerValue(restored, saved, { document });
  assert.deepEqual(labels(restored), ['🖼 图片 1', '🖼 图片 2']);
  assert.equal(chips.expandPasteMarkers(raw(restored)), expanded);
  // 没有原始记录（例如重启后）只剩展开文本：按原文恢复，内容不丢。
  const plain = document.createElement('div');
  chips.renderComposerValue(plain, expanded, { document });
  assert.equal(raw(plain), expanded);
});

test('英文界面：块标签走词典，路径原文不翻译', t => {
  const i18n = require('../core/i18n');
  const prior = i18n.getLanguage(); t.after(() => i18n.setLanguage(prior));
  i18n.setLanguage('en');
  const document = makeDocument(), input = document.createElement('div');
  insertAttachments(input, [{ path: SPACED }], { document, window: {}, chips: true, imageChips: true });
  assert.deepEqual(labels(input), ['🖼 Image 1']);
  assert.equal(chips.expandPasteMarkers(raw(input)), `"${SPACED}"`);
});

test('缩略图：只放行 Hub 图片目录与登记过的附件，拒绝 UNC/非文件；异步读，最长边缩到 360 后转 JPEG', async () => {
  let resized = null, readSync = 0;
  const img = (width, height) => ({ isEmpty: () => false, getSize: () => ({ width, height }),
    resize: size => { resized = size; return img(size.width, size.height); }, toJPEG: q => Buffer.from(`jpeg${q}`) });
  let stat = { size: 123456, isFile: () => true, isSymbolicLink: () => false };
  const deps = { path: path.win32, imageDir: 'D:\\hub-data\\images', nativeImage: { createFromBuffer: () => img(2000, 1000) },
    fs: { readFileSync: () => { readSync += 1; }, promises: { lstat: async () => stat, readFile: async () => Buffer.from('x') } } };
  const inDir = 'D:\\hub-data\\images\\20261205-abc.png';
  assert.deepEqual(await imageThumbnail(deps, inDir),
    { ok: true, dataUrl: 'data:image/jpeg;base64,' + Buffer.from('jpeg82').toString('base64'), width: 2000, height: 1000, bytes: 123456 });
  assert.equal(resized.width, 360); assert.equal(resized.height, 180);
  assert.equal(readSync, 0, 'no synchronous reads in the main process');
  const user = 'E:\\素材 目录\\图.png';
  assert.equal((await imageThumbnail(deps, user)).ok, false, 'unregistered user file is refused');
  allowThumbnail(deps, user);
  assert.equal((await imageThumbnail(deps, user)).ok, true, 'registered attachment is allowed');
  assert.equal((await imageThumbnail(deps, 'D:\\hub-data\\images-evil\\a.png')).ok, false, 'sibling dir with same prefix refused');
  assert.equal((await imageThumbnail(deps, 'D:\\hub-data\\images\\..\\secret.png')).ok, false, 'path traversal refused');
  for (const bad of ['\\\\server\\share\\a.png', '\\\\.\\pipe\\x.png', '//server/share/a.png', 'rel\\a.png', 'D:\\hub-data\\images\\a.txt']) {
    allowThumbnail(deps, bad);
    assert.equal((await imageThumbnail(deps, bad)).ok, false, bad);
  }
  stat = { size: 10, isFile: () => false, isSymbolicLink: () => false };
  assert.match((await imageThumbnail(deps, inDir)).error, /Not a regular file/);
  stat = { size: 10, isFile: () => true, isSymbolicLink: () => true };
  assert.match((await imageThumbnail(deps, inDir)).error, /Not a regular file/, 'symlinks are not followed');
  stat = { size: 31 * 1024 * 1024, isFile: () => true, isSymbolicLink: () => false };
  assert.match((await imageThumbnail(deps, inDir)).error, /too large/);
  deps.fs.promises.lstat = async () => { throw new Error('ENOENT'); };
  assert.deepEqual(await imageThumbnail(deps, inDir), { ok: false, error: 'ENOENT' });
});

test('缩略图缓存按最近使用最多留 40 张，块记录里不挂缩略图', async () => {
  const loads = [];
  chips.setImageThumbnailLoader(async p => { loads.push(p); return { ok: true, dataUrl: 'data:,' + p, width: 1, height: 1, bytes: 1 }; });
  try {
    // 用最小 DOM 驱动 show()：悬停块触发缩略图请求
    const document = makeDocument();
    const listeners = {};
    const input = document.createElement('div');
    input.addEventListener = (type, fn) => { listeners[type] = fn; };
    input.contains = () => true;
    input.dataset = {};
    document.querySelector = () => null;
    document.body = { appendChild() {} };
    const realCreate = document.createElement;
    document.createElement = tag => { const el = realCreate(tag); el.append = () => {}; el.addEventListener = () => {}; el.setAttribute = () => {};
      el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 });
      el.querySelector = () => ({ textContent: '', hidden: false, appendChild() {}, scrollTop: 0, style: {} }); el.style = {}; return el; };
    const window = { innerWidth: 1440, innerHeight: 900 };
    chips.attachPasteChipBehaviors(input, { document, window });
    for (let n = 0; n < 45; n++) {
      const id = chips.registerPaste(`D:\\img${n}.png`, { kind: 'image', imagePath: `D:\\img${n}.png` });
      const chip = { dataset: { pasteId: id, pasteIndex: '1', kind: 'image' }, isConnected: true, ownerDocument: document,
        getClientRects: () => [1], getBoundingClientRect: () => ({ left: 0, top: 500, width: 10, height: 10, right: 10, bottom: 510 }), closest: () => chip, contains: () => false };
      listeners.mouseover({ target: chip });
      await new Promise(r => setTimeout(r, 0));
      assert.equal(chips.pasteEntry(id).thumb, undefined);
    }
    assert.equal(loads.length, 45);
    assert.equal(chips._thumbCacheSize(), 40);
  } finally { chips.setImageThumbnailLoader(null); }
});

test('接线契约：会话输入框的粘贴与拖入/附件打开图片块，群聊不打开', () => {
  const fs = require('node:fs');
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /attachContenteditablePasteImage\(inputBox, \{ collapseLongText: true, imageChips: true \}\)/);
  assert.match(renderer, /insert\(items, \{ chips: true, imageChips: true, prefix/);
  assert.doesNotMatch(read('renderer/meeting-room.js'), /imageChips/);
  assert.doesNotMatch(read('renderer/group-composer-tools.js'), /imageChips/);
  assert.match(read('main/ipc/app-utility-handlers.js'), /ipcMain\.handle\('composer-image-thumbnail'/);
});
