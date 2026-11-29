'use strict';
const fs = require('node:fs');
const API_VERSION = 1;
// 给用户的手动下载入口：公司内源上的项目页。安装包只从内源下（R29/R35），客户端不再读外网清单。
// 2026-11-29：指向 PPT Doctor 的免登录下载页（内源下载页按钮现在点了回 401）。
const OPENX = require('../app-update/openx-config');
const DOWNLOAD_URL = (OPENX.downloadPageByProject && OPENX.downloadPageByProject[8214]) || OPENX.projectPage;
// 在线清单地址：默认没有（只用程序自带的清单快照 + 内源附件）；单测可注入。
const MIRROR_MANIFEST_URLS = Object.freeze([]);
const READ_ONLY = new Set(['status', 'catalog', 'search', 'read', 'report']);
const failure = (code, message, fields = {}) => Object.assign(new Error(message), { code, ...fields });
const retryRead = fn => process.platform === 'win32' ? require('../fs-rename-retry').wrapSync(fn) : fn;
const statResult = retryRead(file => fs.statSync(file));
const readResult = retryRead(file => fs.readFileSync(file, 'utf8'));

function readJson(file, limit = 24 * 1024 * 1024) {
  if (statResult(file).size > limit) throw failure('DOCTOR_RESULT_TOO_LARGE', 'PPT Doctor 结果过大，请减少读取页数；未截断交付');
  try { return JSON.parse(readResult(file).replace(/^\uFEFF/, '')); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw failure('DOCTOR_INVALID_RESPONSE', 'PPT Doctor 返回的结果文件不完整，请重试');
  }
}
function matchEnvelope(result, requestId, action) {
  if (!result || result.apiVersion !== API_VERSION) throw failure('DOCTOR_UPGRADE_REQUIRED', 'Hub 与 PPT Doctor 联动协议不兼容，请更新后重试', { downloadUrl: DOWNLOAD_URL });
  if (result.requestId !== requestId || result.action !== action) throw failure('DOCTOR_WRONG_RESPONSE', 'PPT Doctor 返回的结果不属于本次请求，请重试');
}
// Doctor v2.0.7 的 --hub 失败里，INDEX_READ_FAILED / IO_ERROR / INVALID_REQUEST / INTERNAL_ERROR 直接带 Python 异常原文（多为英文，
// 如 SQLite 12 秒读预算用完的「interrupted」、「database is locked」、「disk I/O error」、[WinError …]，常夹本机路径和文稿名）。
// 界面（本机本人看）：原文带中文照原样，否则按错误码换成人话。
// 日志、错误卡和「一键反馈」（#624 负责人定）：不放 Doctor 任何原文，只放白名单结构化字段，见 diagnosticOf / diagnosticText。
const CJK = /[㐀-鿿]/;
function indexReason(raw) {
  if (/^interrupted$/i.test(raw)) return 'interrupted';
  if (/locked|busy/i.test(raw)) return 'locked';
  if (/disk i\/o|readonly|unable to open|no such table|malformed|not a database/i.test(raw)) return 'unreadable';
  return 'other';
}
const INDEX_TEXT = {
  interrupted: 'PPT Doctor 状态读取被中断：索引较大或磁盘较忙，没在限定时间内读完，请重试',
  locked: 'PPT Doctor 的索引正被占用（可能正在更新索引），请稍后重试',
  unreadable: 'PPT Doctor 读不了索引文件，请检查索引所在的磁盘，或在 PPT Doctor 里重建索引后重试',
  other: 'PPT Doctor 读取索引失败，请重试',
};
// 只按错误码（和 Hub 归好的类别）给出的人话，不含任何原文：错误卡、一键反馈和日志用它
const CODE_TEXT = {
  IO_ERROR: 'PPT Doctor 读写本机文件失败（可能被占用或没有权限），请重试',
  INVALID_REQUEST: 'PPT Doctor 没看懂 Hub 发来的请求，请把 Hub 和 PPT Doctor 都更新到最新版后重试',
  INTERNAL_ERROR: 'PPT Doctor 内部出错，请重试；反复出现请点「一键反馈」',
  OCR_UNAVAILABLE: 'PPT Doctor 的识别组件不可用',
  REQUEST_INTERRUPTED: 'PPT Doctor 上次退出时任务没做完，请检查输出后重试',
  DOCTOR_NOT_FOUND: '没找到 PPT Doctor',
  DOCTOR_UPGRADE_REQUIRED: 'PPT Doctor 版本太旧或安装不完整，需要升级',
  DOCTOR_TIMEOUT: 'PPT Doctor 没在限定时间内返回',
  DOCTOR_START_FAILED: 'PPT Doctor 没能启动',
  DOCTOR_SERVER_START_FAILED: 'PPT Doctor 常驻服务没能启动',
  DOCTOR_SERVER_INTERRUPTED: 'PPT Doctor 常驻服务中断',
  DOCTOR_INVALID_RESPONSE: 'PPT Doctor 返回的结果不完整',
  DOCTOR_WRONG_RESPONSE: 'PPT Doctor 返回的结果不属于本次请求',
  DOCTOR_CLOSED: 'PPT Doctor 调用已关闭',
};
function codeText(code, reason) {
  if (code === 'INDEX_READ_FAILED') return INDEX_TEXT[reason] || INDEX_TEXT.other;
  return CODE_TEXT[code] || 'PPT Doctor 没完成这次操作，请重试';
}
function humanMessage(code, message) {
  const raw = String(message || '').trim();
  if (!raw || CJK.test(raw)) return raw; // 本人界面：带中文就照原样（#626 P2：不先删引号里的内容）
  return codeText(code, code === 'INDEX_READ_FAILED' ? indexReason(raw) : '');
}
// 异常类名只认这张表（#626 P1）：原文开头那段（到冒号为止）以表里某个类名结尾才算，输出表里的常量，不保留输入里的任何前缀。
// 表按 Doctor v2.0.7 hub_cli.py 的分支（OSError / ValueError·TypeError·KeyError / sqlite3.Error / 其他）和 Python 常见子类列出。
const KNOWN_KINDS = ['sqlite3.OperationalError', 'sqlite3.DatabaseError', 'sqlite3.IntegrityError', 'sqlite3.ProgrammingError', 'sqlite3.Error',
  'PermissionError', 'FileNotFoundError', 'FileExistsError', 'IsADirectoryError', 'NotADirectoryError', 'TimeoutError', 'InterruptedError', 'BlockingIOError',
  'ConnectionError', 'OSError', 'IOError', 'ValueError', 'TypeError', 'KeyError', 'IndexError', 'UnicodeDecodeError', 'UnicodeEncodeError',
  'RuntimeError', 'MemoryError', 'RecursionError', 'NotImplementedError', 'AttributeError', 'ImportError', 'ModuleNotFoundError', 'KeyboardInterrupt', 'SystemExit'];
function knownKind(text) {
  const head = /^([A-Za-z0-9_.]{1,200})(?=:|$)/.exec(String(text || '').trim())?.[1];
  if (!head) return undefined;
  return KNOWN_KINDS.find(k => head === k || head.endsWith('.' + k));
}
// 白名单结构化诊断：错误码、异常类名（原文开头像 sqlite3.OperationalError / PermissionError 那段）、errno / WinError 数字、
// 索引读取失败的类别（Hub 归类，固定几种）、Doctor 版本。不含原文里的任何其他文字。
function diagnosticOf(code, raw, doctorVersion) {
  const text = String(raw || '');
  const d = { code: String(code || 'DOCTOR_ERROR').replace(/[^A-Z0-9_]/gi, '').slice(0, 64) };
  const kind = knownKind(text);
  if (kind) d.kind = kind;
  const errno = /\[Errno (\d{1,5})\]/.exec(text)?.[1], win = /\[WinError (\d{1,6})\]/.exec(text)?.[1];
  if (errno) d.errno = Number(errno);
  if (win) d.winError = Number(win);
  if (d.code === 'INDEX_READ_FAILED' && text) d.reason = indexReason(text.trim());
  if (doctorVersion && /^[0-9][0-9A-Za-z.+-]{0,31}$/.test(String(doctorVersion))) d.doctorVersion = String(doctorVersion);
  return d;
}
// 给错误卡「原始报错」和一键反馈的一行：只由白名单字段拼成
function diagnosticText(d = {}, extra = {}) {
  const parts = [d.code || 'DOCTOR_ERROR'];
  if (d.kind) parts.push(d.kind);
  if (Number.isFinite(d.errno)) parts.push('errno ' + d.errno);
  if (Number.isFinite(d.winError)) parts.push('WinError ' + d.winError);
  if (d.reason) parts.push('类别 ' + d.reason);
  if (d.doctorVersion) parts.push('PPT Doctor ' + d.doctorVersion);
  if (Number.isFinite(extra.exitCode)) parts.push('退出码 ' + extra.exitCode);
  return parts.join(' · ') + '：' + codeText(d.code, d.reason);
}
function validateResult(result, requestId, action, exitCode) {
  matchEnvelope(result, requestId, action);
  if (result.ok === false || (exitCode !== undefined && exitCode !== 0)) {
    const code = result.code || result.error?.code || 'DOCTOR_FAILED';
    const raw = typeof result.error === 'string' ? result.error : result.error?.message;
    const message = humanMessage(code, raw);
    throw failure(code, message || `PPT Doctor 操作失败${exitCode === undefined ? '' : `（退出码 ${exitCode}）`}`, {
      ...(exitCode !== undefined ? { exitCode } : {}), retryable: result.retryable === true, resultMayBePartial: result.resultMayBePartial === true,
      diagnostic: diagnosticOf(code, raw, result.doctorVersion),
      ...(Number.isFinite(result.elapsedMs) ? { doctorElapsedMs: result.elapsedMs } : {}),
    });
  }
  if (result.ok !== true) throw failure('DOCTOR_INVALID_RESPONSE', 'PPT Doctor 没有明确确认操作成功，请重试');
  return result;
}
module.exports = { API_VERSION, DOWNLOAD_URL, MIRROR_MANIFEST_URLS, READ_ONLY, failure, readJson, matchEnvelope, validateResult, humanMessage, codeText, diagnosticOf, diagnosticText };
