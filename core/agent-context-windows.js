'use strict';

// 只登记能向客户端传递窗口的工具。配置只存手动值，单位为 token。
const AGENTS = Object.freeze({
  claude: 'Claude Code', codex: 'Codex', dsh: 'DSH', pi: 'Pi',
  opencode: 'opencode', kimi: 'Kimi Code', qwen: 'Qwen Code', hermes: 'Hermes',
});
const INVALID = '请输入 32K 到 2M 之间的整数 token 数，例如 512K、1M 或 1000000。';
const UNSUPPORTED = '这个工具不支持手动设置上下文窗口。';
function valid(value) {
  return Number.isInteger(value) && value >= 32000 && value <= 2000000;
}

// 空输入在表单层显式转成 null。IPC 不能把拼错的值静默当成自动。
function parse(value) {
  if (value === null || value === 0) return null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^(?:auto|自动|0)$/i.test(s)) return null;
    const m = /^(\d+)(?:\.(\d+))?([km]?)$/i.exec(s);
    if (!m) throw new Error(INVALID);
    const places = { '':0, k:3, m:6 }[m[3].toLowerCase()];
    if ((m[2] || '').length > places) throw new Error(INVALID);
    value = Number(m[1] + (m[2] || '').padEnd(places, '0'));
  }
  if (!valid(value)) throw new Error(INVALID);
  return value;
}
function display(n) {
  if (!valid(n)) return '';
  return n % 1000000 === 0 ? n / 1000000 + 'M' : n % 1000 === 0 ? n / 1000 + 'K' : String(n);
}
function normalized(raw) {
  return Object.fromEntries(Object.keys(AGENTS).filter(k => valid(raw?.[k])).map(k => [k, raw[k]]));
}
function merge(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error(INVALID);
  const next = normalized(current);
  for (const [k, value] of Object.entries(patch)) {
    if (!Object.hasOwn(AGENTS, k)) throw new Error(UNSUPPORTED);
    const n = parse(value);
    if (n) next[k] = n;
    else delete next[k];
  }
  return next;
}
function family(kind) {
  const name = String(kind || '').replace(/-resume$/, '');
  return name === 'deepseek-acp' ? 'dsh' : name;
}
function forLaunch(kind, opts, config) {
  const key = family(kind);
  if (!Object.hasOwn(AGENTS, key)) return null;
  const n = Object.hasOwn(opts, 'contextWindowOverride') ? opts.contextWindowOverride : config?.agentContextWindows?.[key];
  return valid(n) ? n : null;
}
function snapshot(kind, opts, fresh, config) {
  if (valid(opts.contextWindowOverride) && Object.hasOwn(AGENTS, family(kind))) return opts.contextWindowOverride;
  return fresh ? forLaunch(kind, {}, config) : null;
}
module.exports = { AGENTS, INVALID, UNSUPPORTED, valid, parse, display, normalized, merge, family, forLaunch, snapshot };
