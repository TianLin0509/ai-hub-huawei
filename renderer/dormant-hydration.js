'use strict';

// 启动时把上次存盘的会话、群聊逐条放回侧栏。界面保存时会把“列表里没有的”当成已删除，
// 所以一条记录出错不能中断后面的加载；整份没放完之前也不能保存。
// 出错的记录：先用 repair 去掉坏字段再试，还不行就按原记录显示；保存时交回原记录（rawOf），坏字段不被改写。
function createDormantHydration({ onReady = () => {}, logger = console, label = '会话', idOf = row => row?.hubId } = {}) {
  let complete = false, blockedSave = false;
  const damaged = new WeakMap();
  const persisted = new WeakSet();
  const rawRecords = new WeakMap();
  const cleanFallbackSession = (meta, id) => {
    if (label === '群聊') {
      return {
        ...meta,
        id,
        title: typeof meta.title === 'string' && meta.title ? meta.title : 'AI 群聊',
        workspace: typeof meta.workspace === 'string' ? meta.workspace : null,
        workspaceLabel: typeof meta.workspaceLabel === 'string' ? meta.workspaceLabel : null,
        scene: typeof meta.scene === 'string' && meta.scene ? meta.scene : 'general',
        layout: typeof meta.layout === 'string' && meta.layout !== 'split' ? meta.layout : 'focus',
        subSessions: Array.isArray(meta.subSessions) ? meta.subSessions.filter(x => typeof x === 'string') : [],
        slotSpecs: Array.isArray(meta.slotSpecs) ? meta.slotSpecs : null,
        participants: Array.isArray(meta.participants) ? meta.participants : null,
        status: 'dormant',
      };
    }
    const shell = { ...meta, id, status: 'dormant' };
    for (const key of SESSION_TEXT) if (shell[key] != null && typeof shell[key] !== 'string') shell[key] = null;
    shell.kind = typeof shell.kind === 'string' && shell.kind ? shell.kind : 'claude';
    shell.title = typeof shell.title === 'string' && shell.title ? shell.title : 'Claude';
    return shell;
  };
  return {
    get complete() { return complete; },
    // 保存前调用。没加载完时返回 false，并记住加载完后要补存一次。
    canPersist() {
      if (!complete) blockedSave = true;
      return complete;
    },
    // 这个界面对象若来自读取出错的记录，返回盘上的原记录。
    rawOf(shown) { return damaged.get(shown) || null; },
    isPersisted(shown) { return !!(shown && typeof shown === 'object' && persisted.has(shown)); },
    rawRecordOf(shown) { return (shown && typeof shown === 'object' && rawRecords.get(shown)) || null; },
    run(rows, { hydrate, repair = null, add, skip = () => false }) {
      if (!Array.isArray(rows)) { logger.error(`[session-restore] 没读到历史${label}，本次运行不保存会话列表`); return { failed: 0, unmountable: 0 }; }
      let failed = 0, unmountable = 0;
      const mount = (id, value, meta) => {
        if (value?.session && typeof value.session === 'object') {
          persisted.add(value.session);
          rawRecords.set(value.session, meta);
        }
        add(id, value);
      };
      for (const meta of rows) {
        if (!meta || typeof meta !== 'object') { logger.warn(`[session-restore] 一条${label}记录不是对象，已跳过`); continue; }
        const rawId = idOf(meta);
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!id) {
          if (rawId != null && rawId !== '') unmountable += 1;
          logger.warn(`[session-restore] 一条${label}记录没有有效编号，无法显示，已跳过`);
          continue;
        }
        try {
          if (skip(meta)) continue;
          mount(id, hydrate(meta), meta);
        } catch (error) {
          failed += 1;
          logger.warn(`[session-restore] 一条${label}按原记录恢复：`, String(id).slice(0, 8), error?.message);
          let value = null;
          try { value = repair?.(meta); }
          catch (repairError) { logger.warn(`[session-restore] 去掉坏字段后仍读不出：`, String(id).slice(0, 8), repairError?.message); }
          value ||= { session: cleanFallbackSession(meta, id), healed: false };
          damaged.set(value.session, meta);
          try { mount(id, value, meta); }
          catch (mountError) {
            unmountable += 1;
            logger.error(`[session-restore] ${label}兜底挂载仍失败，本次运行暂停覆盖列表以防误删：`, String(id).slice(0, 8), mountError?.message);
          }
        }
      }
      if (unmountable === 0) {
        complete = true;
        if (blockedSave) onReady();
      }
      return { failed, unmountable };
    },
  };
}

// 侧栏和群聊页直接对这些字段做文字、列表操作；类型不对会让整个列表画不出来。
const badText = (row, fields) => fields.filter(key => row[key] != null && typeof row[key] !== 'string');
const SESSION_TEXT = ['title', 'kind', 'cwd', 'lastOutputPreview', 'workspaceLabel', 'transcriptPath', 'purpose', 'meetingId'];
function assertSessionRow(meta) {
  const bad = badText(meta, SESSION_TEXT);
  if (bad.length) throw new TypeError('字段格式不对：' + bad.join('、'));
}
function repairSessionRow(meta, readModel) {
  const row = { ...meta };
  for (const key of badText(row, SESSION_TEXT)) row[key] = null;
  try { readModel(row); } catch { row.fixedModel = null; row.currentModel = null; row.model = null; } // 上一层已记日志
  return row;
}

const MEETING_TEXT = ['title', 'workspace', 'workspaceLabel', 'scene', 'layout'];
const badLists = row => [
  ...(Array.isArray(row.subSessions) && row.subSessions.every(id => typeof id === 'string') ? [] : ['subSessions']),
  ...['slotSpecs', 'participants'].filter(key => row[key] != null && !Array.isArray(row[key])),
];
function meetingFromRow(row) {
  const bad = [...badText(row, MEETING_TEXT), ...badLists(row)];
  if (bad.length) throw new TypeError('字段格式不对：' + bad.join('、'));
  if (row.layout === 'split') row.layout = 'focus';
  return { session: row };
}
function repairMeetingRow(row) {
  const next = { ...row };
  for (const key of badText(row, MEETING_TEXT)) next[key] = key === 'title' ? 'AI 群聊' : null;
  for (const key of badLists(row)) next[key] = key === 'subSessions' && Array.isArray(row.subSessions) ? row.subSessions.filter(id => typeof id === 'string') : key === 'subSessions' ? [] : null;
  return meetingFromRow(next);
}

module.exports = { createDormantHydration, assertSessionRow, repairSessionRow, meetingFromRow, repairMeetingRow };
