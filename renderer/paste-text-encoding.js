'use strict';

// CP1252 is the Western decoding seen in the supplied screenshot. Use built-in
// decoders; never transcode normal Unicode, output streams or saved history.
const WESTERN = '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
function westernByte(char) {
  const cp = char.codePointAt(0);
  if (cp < 256) return cp;
  const index = WESTERN.indexOf(char);
  return index < 0 ? null : index + 128;
}
// CP1252 把 0x80-0x9F 里 11 个字节映射到通用标点区以外的字母（ˆ˜™ŒœŠšŸŽžƒ），门禁与特征也要认（#1067）。
const chineseCount = text => (text.match(/[\u3400-\u9fff]/g) || []).length;
function recoverRun(run) {
  if (run.length < 12 || !/[\u0080-\u00ff\u2010-\u203f\u20ac\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2122]/.test(run)) return run;
  const bytes = Uint8Array.from(Array.from(run,westernByte));
  for (const encoding of ['utf-8','gbk']) {
    let restored;
    try { restored = new TextDecoder(encoding,{fatal:true}).decode(bytes); }
    catch (_) { continue; }
    // High confidence only. Accented names, math, code, and short snippets
    // remain unchanged. The user must still review any proposed restoration.
    const punctuation = (run.match(/£[¬º¡¿»«]|¡[£¢°±]/g) || []).length;
    const utf8Markers = (run.match(/[äåæçèé][\u0080-\u00bf\u2010-\u203f\u20ac\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2122]/g) || []).length;
    if (chineseCount(restored) >= 6 && (encoding === 'gbk' ? punctuation >= 2 : utf8Markers >= 3)) return restored;
  }
  return run;
}
function inspectPasteText(text) {
  const original = String(text ?? '');
  let restored = '', run = '';
  const flush = () => { restored += recoverRun(run); run = ''; };
  for (const char of original) {
    if (westernByte(char) !== null) run += char;
    else { flush(); restored += char; }
  }
  flush();
  return restored === original ? null : {original,restored};
}

// 2026-12-07：粘贴不再被模态框拦住。照原样粘贴，再在右下角给一张提示卡，
// 由调用方决定能否「恢复中文并替换输入框内容」（只在能准确定位时提供）或「复制恢复后的中文」。
// 「不再检测」持久记在 localStorage（ui-feedback 的 dismissKey）。
const PASTE_NOTICE_KEY = 'paste-encoding';
function pasteDetectionEnabled(storage) {
  try { return !require('./ui-feedback').noticeMuted(PASTE_NOTICE_KEY, storage); } catch (_) { return true; }
}
function offerPasteRecovery(candidate, { document: doc, replace = null, copy = null, storage } = {}) {
  if (!candidate) return null;
  const actions = [];
  if (typeof replace === 'function') actions.push({ label: '恢复中文并替换输入框内容', primary: true, onClick: replace });
  if (typeof copy === 'function') actions.push({ label: '复制恢复后的中文', primary: !actions.length, onClick: copy });
  const preview = candidate.restored.slice(0, 300) + (candidate.restored.length > 300 ? '…' : '');
  return require('./ui-feedback').showHubNotice({
    document: doc, storage, key: PASTE_NOTICE_KEY, title: '这段文字可能有编码乱码', timeoutMs: 30000,
    text: '已按原样粘贴。恢复后的中文预览：\n' + preview,
    actions, dismissKey: PASTE_NOTICE_KEY, dismissLabel: '不再检测',
  });
}
module.exports = {inspectPasteText,offerPasteRecovery,pasteDetectionEnabled,PASTE_NOTICE_KEY};
