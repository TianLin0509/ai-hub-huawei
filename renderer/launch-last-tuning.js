'use strict';
// 启动中心按 AI 类型记住上次用的模型那一组（模型、思考强度、MCP、fast、速度档、DeepSeek 路线）。
// 2026-12-02 同事需求：启动中心每个可选点都默认沿用上次的选择，不用每次重选。
// 只在会话真正建成后才记；打开面板时读回来当各类型的初始选择。值是否合法由启动中心按当前模型清单再校验，
// 不合法就回落默认，这里只管存取。不碰 config 里的「设为默认」（那份还连带助理等功能的默认模型）。
const STORAGE_KEY = 'hub.launch.lastTuning.v1';
const FIELDS = Object.freeze(['model', 'modelTouchedByUser', 'effort', 'mcpProfile', 'fastMode', 'codexSpeedTier', 'deepseekRoute',
  'codeagentModelProvider', 'codeagentModelProviderLabel', 'codeagentModelMenuLabel']);

function readAll(storage) {
  try {
    const record = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null');
    return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  } catch { return {}; }
}

function writeAll(storage, record) {
  try {
    if (Object.keys(record).length) storage?.setItem(STORAGE_KEY, JSON.stringify(record));
    else storage?.removeItem(STORAGE_KEY);
  } catch { /* 存不了就下次用默认 */ }
}

function clean(value) {
  const result = {};
  if (!value || typeof value !== 'object') return result;
  for (const key of FIELDS) {
    const v = value[key];
    if (typeof v === 'string' || typeof v === 'boolean') result[key] = v;
  }
  return result;
}

// 所有类型的记录：{ [kind]: {...} }。
function recallAll(storage) {
  const result = {};
  for (const [kind, value] of Object.entries(readAll(storage))) {
    const tuning = clean(value);
    if (kind && Object.keys(tuning).length) result[kind] = tuning;
  }
  return result;
}

function remember(storage, kind, tuning) {
  if (!kind) return null;
  const value = clean(tuning);
  const record = readAll(storage);
  if (Object.keys(value).length) record[kind] = value; else delete record[kind];
  writeAll(storage, record);
  return value;
}

function forget(storage, kind) {
  const record = readAll(storage);
  if (!(kind in record)) return;
  delete record[kind];
  writeAll(storage, record);
}

module.exports = { STORAGE_KEY, FIELDS, recallAll, remember, forget };
