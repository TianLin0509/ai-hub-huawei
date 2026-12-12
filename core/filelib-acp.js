'use strict';
// 文件库 · ACP 会话（DeepSeek、千问、Kimi ACP、Hermes、OpenCode 等卡片会话，2026-12-11）。
// 这些会话的记录不在会话搜索的来源里，只在 Hub 自己的 ACP 历史库 <数据目录>/acp-history/<sha256(会话 id)>.json.sqlite。
// 只读打开，用 SQL 先筛出 kind=edit/move 的工具卡，再取路径相关的几个字段，不把工具结果正文读进内存。
// 每个历史库按「库文件 + WAL 的大小与修改时间」做签名，没变就不再打开。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { rawFileOpsFromAcpItem } = require('./filelib-extract.js');

const SUFFIX = '.json.sqlite';

function statKey(file) {
  try { const stat = fs.statSync(file); return `${stat.size}:${Math.round(stat.mtimeMs)}`; } catch { return '-'; }
}

function hubIdHash(id) {
  return crypto.createHash('sha256').update(String(id)).digest('hex');
}

/**
 * 列出 ACP 历史库。sessions：Hub 会话快照（按 sha256(id) 认回是哪个会话）。
 * 返回 [{ key, file, signature, hubSession }]。目录不存在返回空。
 */
function listAcpHistorySources(dir, sessions = []) {
  if (!dir) return [];
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const byHash = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = String(session && (session.hubId || session.id) || '');
    if (id) byHash.set(hubIdHash(id), session);
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(SUFFIX)) continue;
    const hash = name.slice(0, -SUFFIX.length);
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    const file = path.join(dir, name);
    const hubSession = byHash.get(hash) || null;
    const signature = `acp-v1:${statKey(file)}:${statKey(`${file}-wal`)}:${hubSession ? `${hubSession.title || ''}\u0001${hubSession.model || ''}` : ''}`;
    out.push({ key: `acp:${hash}`, file, signature, hubSession });
  }
  return out;
}

const ITEM_SQL = `SELECT
    json_extract(value, '$.kind') AS kind,
    json_extract(value, '$.title') AS title,
    json_extract(value, '$.locations') AS locations,
    json_extract(value, '$.rawInput') AS raw_input,
    json_extract(value, '$.toolCallId') AS tool_call_id,
    json_extract(value, '$.id') AS item_id,
    json_extract(value, '$.hubCompletedAt') AS completed_at,
    json_extract(value, '$.hubRunningAt') AS running_at,
    json_extract(value, '$.hubStartedAt') AS started_at,
    CASE WHEN json_extract(value, '$.kind') = 'execute' THEN substr(json_extract(value, '$.rawOutput'), 1, 65536) END AS raw_output,
    CASE WHEN json_extract(value, '$.kind') = 'execute' THEN substr(json_extract(value, '$.content'), 1, 65536) END AS content
  FROM items
  WHERE json_extract(value, '$.type') = 'acpTool' AND json_extract(value, '$.kind') IN ('edit', 'move', 'execute')`;

function parseJson(text, fallback) {
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

/** 一个 ACP 历史库 → { cwd, kind, ops: 原始候选 }。读不了就抛错（调用方记诊断、下次再试）。 */
function readAcpFileOps(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=200');
    const meta = parseJson(db.prepare('SELECT value FROM metadata WHERE id = 1').get()?.value, {}) || {};
    const ops = [];
    for (const row of db.prepare(ITEM_SQL).all()) {
      const item = {
        kind: row.kind, title: row.title,
        locations: parseJson(row.locations, []),
        rawInput: parseJson(row.raw_input, {}),
        toolCallId: row.tool_call_id || row.item_id,
        hubCompletedAt: row.completed_at, hubRunningAt: row.running_at, hubStartedAt: row.started_at,
      };
      if (row.kind === 'execute') {
        // rawOutput 可能是字符串或对象；content 是 ACP 内容块数组。截断后解析失败就按原文本给。
        if (row.raw_output != null) item.rawOutput = parseJson(row.raw_output, row.raw_output);
        if (row.content != null) item.content = parseJson(row.content, []);
      }
      for (const op of rawFileOpsFromAcpItem(item)) ops.push(op);
    }
    return { cwd: typeof meta.cwd === 'string' ? meta.cwd : null, kind: meta.kind || null, ops };
  } finally {
    db.close();
  }
}

module.exports = { listAcpHistorySources, readAcpFileOps, hubIdHash };
