'use strict';
// 统一剥离 CLI 进程输出中夹带的独立调试日志行 [FeatureFlagSDK] ...
// 仅匹配行首独立日志（标记后必须为空白+已知调试事件/级别，或行尾仅空白），
// 绝不误删 Markdown 链接（如 [FeatureFlagSDK](./README.md)）或行首正常正文（如 [FeatureFlagSDK]使用说明）。

const SDK_TAG = '[FeatureFlagSDK]';
const SDK_EVENT = '(?:\\[?(?:initialized|init|initializing|destroyed|destroy|destroying|loaded|load|loading|updated|update|updating|fetched|fetch|fetching|ready|closed|close|shutdown|started|start|stopped|stop|polling|poll|error|err|warn|warning|debug|info|log|trace|failed|fail)\\b\\]?)';
const FEATURE_FLAG_SDK_LINE_RE = new RegExp(`^[ \\t]*\\[FeatureFlagSDK\\](?:[ \\t]*$|[ \\t]+${SDK_EVENT}[^\\n]*)(?:\\n|$)`, 'gim');

// 流式在途尾行前缀检测：仅在行尾尚未换行且正在逐字吐出 [FeatureFlagSDK] 或其英文调试事件前缀时暂缓显示，
// 避免跨分块吐出 [FeatureFlagSDK] destroyed 时短暂闪烁到界面；若后续出现 (、[、中文等正常内容则立刻完整放出。
function isPendingSdkLogTail(tailLine) {
  const trimmed = String(tailLine || '').replace(/^[ \t]+/, '');
  if (!trimmed || trimmed[0] !== '[') return false;
  if (trimmed.length <= SDK_TAG.length) {
    return SDK_TAG.toLowerCase().startsWith(trimmed.toLowerCase());
  }
  if (!trimmed.toLowerCase().startsWith(SDK_TAG.toLowerCase())) return false;
  const rest = trimmed.slice(SDK_TAG.length);
  if (!/^[ \t]+/.test(rest)) return false;
  const afterSpace = rest.replace(/^[ \t]+/, '');
  if (!afterSpace) return true;
  // 正在吐出英文事件名/级别词前缀（含单独 '[' 以及 '[W' / '[WARN]' / 'destro'）时暂缓；一旦出现非事件前缀字符立即放行。
  return /^\[(?:[A-Za-z]{0,16}\]?)?$/.test(afterSpace) || /^[A-Za-z]{1,16}$/.test(afterSpace);
}

function stripFeatureFlagSdkLogs(value) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(FEATURE_FLAG_SDK_LINE_RE, '');
}

function stripStreamingSdkLogs(value) {
  let text = stripFeatureFlagSdkLogs(value);
  const lastNl = text.lastIndexOf('\n');
  const tail = lastNl >= 0 ? text.slice(lastNl + 1) : text;
  if (isPendingSdkLogTail(tail)) {
    text = lastNl >= 0 ? text.slice(0, lastNl) : '';
  }
  return text;
}

module.exports = {
  FEATURE_FLAG_SDK_LINE_RE,
  stripFeatureFlagSdkLogs,
  stripStreamingSdkLogs,
};
