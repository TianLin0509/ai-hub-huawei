'use strict';
// 会议页「低开销」录制开关的默认值、开录前自动选档与记忆（2026-11-30；2026-12-12 加自动选档与来源区分）。
// 规则：
//   - 用户手动改过（source === 'user'；无来源标记的旧记录按自动处理）且全局低开销模式状态没变 → 尊重用户选择；
//   - 全局开关变过，或未手动改过（含无 source 旧记录、上次仅由自动选档选中）：
//       1) 全局低开销模式开着 → 勾上（source: 'global'）；
//       2) 没有显卡编码、或剩余物理内存 < 4 GB、或逻辑核 ≤ 4 → 自动勾上并给出原因（source: 'auto'）；
//       3) 其余 → 不勾（source: 'default'）。
const os = require('node:os');
const { readPhysicalMemory, GB } = require('../core/physical-memory');

const KEY = 'hub.meeting.lowOverhead';
const HINT = '画面 720p、每秒 2 帧，适合看幻灯片的会；声音和转写不受影响';
const MIN_FREE_MEM_GB = 4;
const MIN_FREE_MEM_BYTES = MIN_FREE_MEM_GB * GB;
const LOW_CORE_THRESHOLD = 4;

function evaluateAutoLowOverhead({ hwEncode, freeBytes, totalBytes, usage, cores } = {}) {
  const reasons = [];
  if (hwEncode === 'no') reasons.push('这台电脑没有显卡编码');
  let free = null;
  if (Number.isFinite(totalBytes) && totalBytes > 0 && Number.isFinite(usage) && usage >= 0 && usage <= 1) {
    free = totalBytes * (1 - usage);
  } else if (Number.isFinite(freeBytes) && freeBytes >= 0) {
    free = freeBytes;
  }
  if (free != null && free < MIN_FREE_MEM_BYTES) reasons.push(`当前剩余可用内存不足 ${MIN_FREE_MEM_GB} GB`);
  const n = Number(cores);
  if (Number.isFinite(n) && n > 0 && n <= LOW_CORE_THRESHOLD) reasons.push(`这台电脑只有 ${Math.round(n)} 个逻辑核`);
  const recommend = reasons.length > 0;
  return { recommend, reasons, reasonText: recommend ? `${reasons.join('、')}，已自动选低开销` : '' };
}

function readMachineMetrics({ hwEncode = 'unknown', osApi = os, readMemory = readPhysicalMemory } = {}) {
  let mem = {};
  try { mem = readMemory(osApi) || {}; } catch { mem = {}; }
  let cores = 0;
  try { cores = Array.isArray(osApi.cpus?.()) ? osApi.cpus().length : 0; } catch { cores = 0; }
  return { hwEncode, totalBytes: mem.totalBytes ?? null, freeBytes: mem.freeBytes ?? null, usage: mem.usage ?? null, cores };
}

function resolveLowOverhead(stored, globalOn, machine = null) {
  const global = globalOn === true;
  const auto = machine ? evaluateAutoLowOverhead(machine) : { recommend: false, reasons: [], reasonText: '' };
  const isUserStored = !!(stored && typeof stored === 'object' && typeof stored.on === 'boolean' && stored.global === global && stored.source === 'user');
  if (isUserStored) return { on: stored.on, source: 'user', reason: '', reasons: [] };
  if (global) return { on: true, source: 'global', reason: '', reasons: [] };
  if (auto.recommend) return { on: true, source: 'auto', reason: auto.reasonText, reasons: auto.reasons };
  return { on: false, source: 'default', reason: '', reasons: [] };
}

function initialLowOverhead(stored, globalOn, machine = null) {
  return resolveLowOverhead(stored, globalOn, machine).on;
}
function readChoice(storage) {
  try { const v = JSON.parse(storage?.getItem(KEY) || 'null'); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
function saveChoice(storage, on, globalOn, source = 'user') {
  try { storage?.setItem(KEY, JSON.stringify({ on: !!on, global: globalOn === true, source: source === 'auto' ? 'auto' : 'user' })); } catch { /* 存不下只是下次不记得，不影响录制 */ }
}
module.exports = { KEY, HINT, MIN_FREE_MEM_GB, MIN_FREE_MEM_BYTES, LOW_CORE_THRESHOLD, evaluateAutoLowOverhead, readMachineMetrics, resolveLowOverhead, initialLowOverhead, readChoice, saveChoice };
