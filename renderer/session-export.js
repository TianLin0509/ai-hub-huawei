'use strict';

// 把一个会话的完整问答存成 Markdown。排版是纯函数，取记录和保存都由调用方传入。
const { assistantSender } = require('./recent-turn-copy');
const { isCodeAgentKind } = require('../core/ai-kinds');

const FORBIDDEN_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function pad(value) { return String(value).padStart(2, '0'); }

function exportFileName(title, now = new Date()) {
  const clean = String(title || '').replace(FORBIDDEN_NAME_CHARS, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, 40).replace(/[. ]+$/, '');
  const base = !clean || RESERVED_NAME.test(clean) ? '对话' : clean;
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${base}-${stamp}.md`;
}

// 代码块的缩进要留着，所以只统一换行和去掉首尾空白，不动行内容。
function normalizeBody(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim();
}

function exportEntries(turns, sessionKind) {
  const entries = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (!turn || (turn.role !== 'user' && turn.role !== 'assistant')) continue;
    if (turn.source === 'hub-command') continue;
    const text = normalizeBody(turn.role === 'user' ? (turn.assistantContext?.userText ?? turn.text) : require('../core/brief-detail-split').stripDetailMarkers(turn.text));
    if (!text) continue;
    // CodeAgent 的记录格式和 Claude 相同，解析结果标的来源不代表实际用的工具，以会话本身为准。
    const kind = isCodeAgentKind(sessionKind) ? 'codeagent' : (turn.kind || sessionKind);
    const entry = { role: turn.role, text, kind, model: turn.model };
    const previous = entries[entries.length - 1];
    if (previous && previous.role === entry.role && previous.text === entry.text
      && assistantSender(previous) === assistantSender(entry)) continue;
    entries.push(entry);
  }
  return entries;
}

function formatSessionMarkdown({ title, turns, kind, now = new Date() }) {
  const entries = exportEntries(turns, kind);
  // 轮数只数用户真正提的问题；Hub 自动发的续跑、通知署名 Hub。
  const { hubNotice } = require('../core/hub-notice-identity');
  const rounds = entries.filter(entry => entry.role === 'user' && !hubNotice(entry.text)).length;
  if (!entries.length) return { text: '', rounds: 0, entries: 0 };
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const lines = [`# ${String(title || '对话').replace(/\s+/g, ' ').trim()}`, '',
    `导出时间：${stamp} · 共 ${rounds} 轮问答 · 只含问答文字，不含工具调用过程`];
  entries.forEach(entry => {
    if (entry.role === 'user') lines.push('', '---', '', hubNotice(entry.text) ? '## Hub' : '## 我', '', entry.text);
    else lines.push('', `## ${assistantSender(entry)}`, '', entry.text);
  });
  return { text: lines.join('\n') + '\n', rounds, entries: entries.length };
}

const READ_TIMEOUT = Symbol('read-timeout');

function createSessionExporter({ invoke, getSession, toast, now = () => new Date(), status = null, loadImage = null, secretsOf = null, homeDirs = [], readTimeoutMs = 60000 }) {
  // HTML 导出：点下立刻显示「正在导出…」，逐批报进度，结束落到成功（带打开文件夹）或失败的一句话。文案经 t() 取当前语言。
  async function runHtml(sessionId) {
    const session = getSession(sessionId);
    if (!session) return { ok: false, reason: 'no-session' };
    const { t } = require('../core/i18n');
    const base = status || { progress: () => {}, done: () => {}, fail: (message) => toast(message, 'error'), clear: () => {} };
    const say = { progress: text => base.progress(text), done: (text, file) => base.done(text, file), clear: () => base.clear(),
      fail: message => base.fail(message, () => runHtml(sessionId)) };
    say.progress(t('正在读取会话记录…'));
    let result, timer = null;
    try {
      // 主进程一直不回时不能永远停在「正在读取…」：到点落到「读取超时」，给重试。
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, readTimeoutMs, READ_TIMEOUT); });
      result = await Promise.race([invoke('parse-session-transcript', {
        hubSessionId: sessionId,
        ccSessionId: session.ccSessionId || null,
        transcriptPath: session.transcriptPath || null,
        kind: session.kind || null,
        opts: { limit: Infinity, fromTail: true, includeBranchHistory: true },
      }), timeout]);
    } catch (error) {
      say.fail(t('导出失败：读不到这个会话的记录（{0}）', String(error?.message || error)));
      return { ok: false, reason: 'read-failed' };
    } finally {
      clearTimeout(timer);
    }
    if (result === READ_TIMEOUT) {
      say.fail(t('导出失败：读取会话记录超时（{0} 秒没有响应）', Math.round(readTimeoutMs / 1000)));
      return { ok: false, reason: 'read-timeout' };
    }
    if (result?.error) {
      say.fail(t('导出失败：读不到这个会话的记录（{0}）', String(result.error)));
      return { ok: false, reason: 'read-failed' };
    }
    const at = now();
    let formatted;
    try {
      formatted = await require('./session-export-html').formatSessionHtml({
        title: session.title, turns: result?.turns, kind: session.kind, now: at, loadImage,
        model: [session.currentModel, session.model].map(value => (typeof value === 'string' ? value : value?.id || value?.displayName || ''))
          .find(value => typeof value === 'string' && value.trim()) || '',
        secrets: typeof secretsOf === 'function' ? secretsOf(session) : [], homeDirs,
        onProgress: (done, total) => say.progress(t('正在生成网页… {0}/{1} 条', done, total)),
      });
    } catch (error) {
      say.fail(t('导出失败：生成网页时出错（{0}）', String(error?.message || error)));
      return { ok: false, reason: 'format-failed' };
    }
    if (!formatted.entries) {
      say.clear();
      toast('这个会话还没有可以导出的问答');
      return { ok: false, reason: 'empty' };
    }
    say.progress(t('请选择保存位置…'));
    let saved;
    try {
      saved = await invoke('session-export:save', {
        suggestedName: require('./session-export-html').htmlExportFileName(formatted.title, at),
        cwd: session.cwd || null, content: formatted.html, format: 'html',
      });
    } catch (error) {
      saved = { ok: false, error: error?.message || String(error) };
    }
    if (saved?.canceled) { say.clear(); return { ok: true, canceled: true }; }
    if (!saved?.ok) {
      say.fail(t('导出失败：{0}', String(saved?.error || t('文件没有写成功'))));
      return { ok: false, reason: 'save-failed' };
    }
    say.done(t('已导出 {0} 轮问答为网页', formatted.rounds), saved.filePath);
    return { ok: true, filePath: saved.filePath, rounds: formatted.rounds };
  }

  async function run(sessionId, { format = 'md' } = {}) {
    if (format === 'html') return runHtml(sessionId);
    const session = getSession(sessionId);
    if (!session) return { ok: false, reason: 'no-session' };
    let result;
    try {
      result = await invoke('parse-session-transcript', {
        hubSessionId: sessionId,
        ccSessionId: session.ccSessionId || null,
        transcriptPath: session.transcriptPath || null,
        kind: session.kind || null,
        opts: { limit: Infinity, fromTail: true, includeBranchHistory: true },
      });
    } catch (error) {
      toast(`导出失败：读不到这个会话的记录（${error?.message || error}）`, 'error');
      return { ok: false, reason: 'read-failed' };
    }
    if (result?.error) {
      toast(`导出失败：读不到这个会话的记录（${result.error}）`, 'error');
      return { ok: false, reason: 'read-failed' };
    }
    const at = now();
    const formatted = formatSessionMarkdown({ title: session.title, turns: result?.turns, kind: session.kind, now: at });
    if (!formatted.entries) {
      toast('这个会话还没有可以导出的问答');
      return { ok: false, reason: 'empty' };
    }
    let saved;
    try {
      saved = await invoke('session-export:save', {
        suggestedName: exportFileName(session.title, at), cwd: session.cwd || null, content: formatted.text,
      });
    } catch (error) {
      saved = { ok: false, error: error?.message || String(error) };
    }
    if (saved?.canceled) return { ok: true, canceled: true };
    if (!saved?.ok) {
      toast(`导出失败：${saved?.error || '文件没有写成功'}`, 'error');
      return { ok: false, reason: 'save-failed' };
    }
    toast(`已导出 ${formatted.rounds} 轮问答：${saved.filePath}`);
    return { ok: true, filePath: saved.filePath, rounds: formatted.rounds };
  }
  return { run };
}

module.exports = { createSessionExporter, exportEntries, exportFileName, formatSessionMarkdown };
