'use strict';
// 2026-12-04 Lite 输入框里打图片路径被拦「图片未发送·未执行」：图片从不拦消息，原文照常作为文字发出。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { planImages, imagePaths, NO_VISION_NOTE } = require('../core/acp-attachments');

const VISION = { promptCapabilities: { image: true } };
function tmpImages(t, names, dirName = 'imgs') {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-acp-noblock-')), dirName);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  return names.map(n => { const f = path.join(dir, n); fs.writeFileSync(f, 'png'); return { type: 'localImage', path: f }; });
}

test('1 模型不读图、手打的图片路径：不附带图片、不拦、不加说明', t => {
  const files = tmpImages(t, ['shot.png']);
  for (const [model, caps] of [['deepseek-v4-pro', VISION], ['claude-opus-5-5', { promptCapabilities: { image: false } }], ['glm-5.2', undefined]]) {
    assert.deepEqual(planImages(files, model, caps), { attach: [], note: '' }, model);
  }
});

test('2 模型读图：照常作为图片附件，不加说明', t => {
  const files = tmpImages(t, ['a.png', 'b.png']);
  assert.deepEqual(planImages(files, 'claude-opus-5-5', VISION), { attach: files, note: '' });
  assert.deepEqual(imagePaths('看下 ' + files[0].path), [files[0]]);
});

test('3 超过张数或体积上限：前面的照常附带，超出的只当文字发，给一行说明', t => {
  const files = tmpImages(t, ['1.png', '2.png', '3.png', '4.png', '5.png', '6.png']);
  const r = planImages(files, 'claude-opus-5-5', { ...VISION, _meta: { imageCapability: { maxImagesPerTurn: 4 } } });
  assert.deepEqual(r.attach, files.slice(0, 4));
  assert.match(r.note, /超出一次 4 张上限的 2 张图片已按路径文字发送/);
  const big = tmpImages(t, ['big.png', 'small.png']);
  fs.writeFileSync(big[0].path, Buffer.alloc(11 * 1024 * 1024));
  const s = planImages(big, 'claude-opus-5-5', VISION);
  assert.deepEqual(s.attach, [big[1]]);
  assert.match(s.note, /10 MB 上限的 1 张图片已按路径文字发送/);
});

test('4 Hub 粘贴、拖入的图片遇到不读图的模型：不拦、不附带，也不加「不读图片」说明（2026-12-11 产品口径：图片只做转发）', t => {
  const pasted = tmpImages(t, ['20261204184200-a1b2c3.png'], 'images');
  assert.deepEqual(planImages(pasted, 'deepseek-v4-pro', VISION), { attach: [], note: '' });
  assert.deepEqual(planImages([{ type: 'image', url: 'data:image/png;base64,AAAA' }], 'deepseek-v4-pro', VISION).note, '');
  assert.equal(NO_VISION_NOTE, '当前模型不读图片，已按路径文字发送', '旧文案只留作旧记录比对');
  const src = fs.readFileSync(path.join(__dirname, '../core/acp-attachments.js'), 'utf8');
  assert.doesNotMatch(src, /\?\s*NO_VISION_NOTE\s*:/, '不读图分支不再返回旧灰字');
});

test('发送链路不再拦：渲染进程不在发送前校验图片；主进程按计划附带并把说明挂在用户卡片上', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.doesNotMatch(renderer, /validateImages\(imagePaths\(userText\)/);
  assert.doesNotMatch(renderer, /commandFeedback\.show\('图片未发送'/);
  const session = fs.readFileSync(path.join(__dirname, '../core/acp-session.js'), 'utf8');
  assert.doesNotMatch(session, /不支持图片，未发送消息/);
  assert.match(session, /hubNotice: options\.imageNote/);
  const { nativeTranscriptTurns } = require('../core/codex-native-transcript');
  const cards = nativeTranscriptTurns('th', [{ id: 't1', hubStartedAt: 1, items: [{ id: 'u', type: 'userMessage', clientId: 'c', hubNotice: NO_VISION_NOTE, content: [{ type: 'text', text: '看图 C:/x/images/a.png' }] }] }]);
  assert.equal(cards.find(c => c.role === 'user').hubNotice, NO_VISION_NOTE);
});

test('会话层：不读图的模型发带图片路径的消息照常提交，图片不附带；读图模型照常附带', async t => {
  const { AcpSession } = require('../core/acp-session');
  const [img] = tmpImages(t, ['20261204184200-a1b2c3.png'], 'images');
  const make = (model, caps) => {
    const submitted = [];
    const s = Object.assign(Object.create(AcpSession.prototype), { storageError: null, closed: false, active: null, configuring: false,
      runtime: { connection: 'connected' }, currentModel: model, capabilities: caps, start: async () => {},
      promptQueue: { submit: async (text, options) => { submitted.push({ text, options }); return { ok: true }; } } });
    return { s, submitted };
  };
  const text = '看看这张图 ' + img.path;
  const lite = make('deepseek-v4-pro', VISION);
  assert.deepEqual(await lite.s.send(text), { ok: true });
  assert.equal(lite.submitted[0].text, text, '原文照常发出');
  assert.deepEqual(lite.submitted[0].options.attachments, []);
  assert.equal(lite.submitted[0].options.imageNote, '', '不读图不加说明（2026-12-11）');
  const vision = make('claude-opus-5-5', VISION);
  await vision.s.send(text);
  assert.deepEqual(vision.submitted[0].options.attachments, [img]);
  assert.equal(vision.submitted[0].options.imageNote, '');
});

test('用户卡片把说明渲染成卡片下的一行灰字（不进复制内容）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/turn-card-renderer.js'), 'utf8');
  assert.match(src, /isUser && turn\.hubNotice \? `<div class="turn-user-notice" data-copy-exclude>\$\{escapeHtml\(turn\.hubNotice\)\}<\/div>`/);
  const css = fs.readFileSync(path.join(__dirname, '../renderer/conversation-stream.css'), 'utf8');
  assert.match(css, /\.turn-user-notice \{[^}]*font-size: 12px/);
});

test('r2：普通消息经真实 AcpPromptQueue 排队再发，灰字说明不丢（_send 不重新规划）', async t => {
  const { AcpSession } = require('../core/acp-session');
  const { AcpPromptQueue } = require('../core/acp-prompt-queue');
  // 2026-12-11 起不读图不再有说明；改用「超过一次 4 张上限」的说明验证经队列派发后说明不丢。
  const imgs = tmpImages(t, ['20261204184200-a1b2c1.png', '20261204184200-a1b2c2.png', '20261204184200-a1b2c3.png', '20261204184200-a1b2c4.png', '20261204184200-a1b2c5.png'], 'images');
  const sent = [];
  const s = Object.assign(Object.create(AcpSession.prototype), { storageError: null, closed: false, active: null, configuring: false,
    runtime: { connection: 'connected', revision: 0 }, receipts: new Map(), currentModel: 'claude-opus-5-5', capabilities: VISION,
    start: async () => {}, persist() {}, emit() {} });
  // 与真实 _send 开头一致：先 _planAttachments，再用规划结果写 userMessage.hubNotice。
  s._send = async function (text, options) { const o = this._planAttachments(text, options); options.beforeStart?.(); sent.push({ text, o }); return { ok: true, sendStatus: 'ok' }; };
  s.promptQueue = new AcpPromptQueue(s);
  const text = '看看 ' + imgs.map(i => i.path).join(' ');
  await s.send(text);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, text);
  assert.equal(sent[0].o.attachments.length, 4);
  assert.match(sent[0].o.imageNote, /超出一次 4 张上限的 1 张图片已按路径文字发送/, '经队列派发后说明仍在');
  const src = fs.readFileSync(path.join(__dirname, '../core/acp-session.js'), 'utf8');
  assert.match(src, /async _send\(text, options = \{\}\) \{[\s\S]{0,300}options=this\._planAttachments\(text,options\);/);
  assert.match(src, /if\(options\.imagesPlanned\)return options;/);
});

test('r2：图片文件读不到时只当文字发，不算超 10 MB、不加说明', t => {
  const [ok] = tmpImages(t, ['ok.png']);
  const r = planImages([ok, { type: 'localImage', path: ok.path + '.gone.png' }], 'claude-opus-5-5', VISION);
  assert.deepEqual(r, { attach: [ok], note: '' });
});
