'use strict';
const fs = require('node:fs');

// serve 会话不报记录路径（core/codeagent-serve-session.js 的 bound 不带 path），但它和终端方式写的是同一份
// locate(meta) 可注入；找到过的按「会话 + 原生会话号」记住，免得每次扫目录（文件没了就重找，审查 S5）。
// 没找到的也记 MISS_MS（审查 S5）：远程会话、绑了会话号还没发过消息的会话不再每次同步扫目录。
const located = new Map(), missed = new Map();
const MISS_MS = 30_000;
function withTranscript(meta, { locate = null, dataDir = '', now = Date.now } = {}) {
  if (!meta || meta.transcriptPath || meta.codeagentRunMode !== 'serve' || meta.codeagentRemote || !/^codeagent(?:-resume)?$/.test(String(meta.kind || ''))) return meta;
  const native = String(meta.ccSessionId || '');
  if (!native) return meta;
  const key = String(meta.id || meta.hubId || '') + ':' + native;
  let file = located.get(key);
  if (file && !fs.existsSync(file)) { located.delete(key); file = null; }
  if (!file) {
    if (now() - (missed.get(key) || -Infinity) < MISS_MS) return meta;
    try {
      file = locate ? locate(meta) : require('./codeagent-serve-client').locateCodeAgentTranscript(
        require('./codeagent-default-model-guard').sessionConfigDir(meta, { dataDir }), meta.cwd, native);
    } catch { file = null; }
    if (!file) { missed.set(key, now()); if (missed.size > 500) missed.delete(missed.keys().next().value); return meta; }
    missed.delete(key);
    located.set(key, file);
    if (located.size > 500) located.delete(located.keys().next().value);
  }
  return { ...meta, transcriptPath: file };
}

module.exports = { withTranscript, _resetForTest: () => { located.clear(); missed.clear(); } };
