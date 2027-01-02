'use strict';

// AI 群聊前端协作纯逻辑辅助（零 DOM 依赖，可独立单测）：
// 1. 临时职责帽去重替换（修 #3394）
// 2. 右键 AI 头像快捷 @ 插入（#3607）
// 3. 按序接力成员排序调整与职责帽顺序推导（#3615）
// 4. 负责人自选工具清单规范化（#3616 / #3471）

function _isDutyHatHeaderLine(line) {
  const s = String(line || '');
  return /^【本轮完整分工：/.test(s)
    || /^所有成员都能看到完整分工/.test(s);
}

function _isDutyHatItemLine(line) {
  const s = String(line || '');
  return /^- (?:m\d+|slot\d+)（[^）]+）：/.test(s)
    || /^ {2}输出格式：/.test(s);
}

/**
 * 从输入框文本中彻底剥离所有临时职责帽区块（含历史重复残留），
 * 完整保留用户自己的提问文本（包括用户以 `- ` 开头的列表提问），再将最新唯一一份职责帽 prompt 放到最前面。
 */
function dedupeAndReplaceDutyHatBlock(text, marker, prompt) {
  const raw = String(text || '').replace(/\r\n/g, '\n');
  const mark = String(marker || '').trim();
  const lines = raw.split('\n');
  const kept = [];
  let i = 0;

  while (i < lines.length) {
    if (mark && lines[i].trim() === mark) {
      i += 1;
      let seenItems = false;
      // 跳过紧随其后的分工说明、空行与精确格式的职责项（允许说明行与第一条职责项之间隔空行）。
      while (i < lines.length) {
        const cur = lines[i];
        if (mark && cur.trim() === mark) {
          // 遇到另一份残留职责帽块，继续跳过
          i += 1;
          seenItems = false;
          continue;
        }
        if (_isDutyHatHeaderLine(cur)) {
          if (/^【本轮完整分工：/.test(cur)) seenItems = false;
          i += 1;
          continue;
        }
        if (_isDutyHatItemLine(cur)) {
          seenItems = true;
          i += 1;
          continue;
        }
        if (cur.trim() === '') {
          // 往后看首个非空行：
          // - 还没见过职责项时，空行属于说明行与第一条职责项之间的块内分隔；
          // - 已经见过职责项后，只有紧接着另一份残留职责帽块（marker 或分工头行）才继续跳过，
          //   避免把用户自己的 `- 列表提问` 误判成职责帽续行。
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === '') j += 1;
          if (j < lines.length) {
            const nextLine = lines[j];
            const isNextMarker = !!(mark && nextLine.trim() === mark);
            if (isNextMarker
                || (!seenItems && (_isDutyHatHeaderLine(nextLine) || _isDutyHatItemLine(nextLine)))
                || (seenItems && _isDutyHatHeaderLine(nextLine))) {
              i += 1;
              continue;
            }
          }
          // 块结束后跟用户正文：吃掉块尾部的空行分隔符，跳出当前块
          i = j;
          break;
        }
        // 非职责帽内容：这是用户的真实提问，停止吞行
        break;
      }
      continue;
    }
    kept.push(lines[i]);
    i += 1;
  }

  const userBody = kept.join('\n').replace(/^\n+|\n+$/g, '').trim();
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) return userBody;
  return userBody ? `${cleanPrompt}\n\n${userBody}` : cleanPrompt;
}

/**
 * 在指定光标位置插入 `@m1 ` 等点名标记，自动处理前后空格，避免黏连或多余空格。
 */
function insertMentionToken(text, caret, token) {
  const src = String(text || '');
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return { text: src, caret: Math.min(src.length, Math.max(0, Number(caret) || 0)) };
  const mention = cleanToken.startsWith('@') ? cleanToken : `@${cleanToken}`;
  const pos = Number.isFinite(Number(caret))
    ? Math.max(0, Math.min(src.length, Number(caret)))
    : src.length;
  const before = src.slice(0, pos);
  const after = src.slice(pos);
  const needLeadSpace = before.length > 0 && !/\s$/.test(before);
  const lead = needLeadSpace ? ' ' : '';
  const tail = after.startsWith(' ') ? '' : ' ';
  const inserted = `${lead}${mention}${tail}`;
  const nextText = before + inserted + after;
  const nextCaret = before.length + inserted.length + (after.startsWith(' ') ? 1 : 0);
  return { text: nextText, caret: Math.min(nextText.length, nextCaret) };
}

/**
 * 调整「按序接力」成员顺序（上移 delta=-1 / 下移 delta=+1）。
 */
function moveRelayOrderItem(currentOrder, allIds, targetId, delta) {
  const base = [];
  const seen = new Set();
  const valid = new Set((allIds || []).map(String).filter(Boolean));
  for (const id of (Array.isArray(currentOrder) ? currentOrder : [])) {
    const key = String(id || '');
    if (valid.has(key) && !seen.has(key)) { seen.add(key); base.push(key); }
  }
  for (const id of (allIds || [])) {
    const key = String(id || '');
    if (key && !seen.has(key)) { seen.add(key); base.push(key); }
  }
  const idx = base.indexOf(String(targetId || ''));
  const nextIdx = idx + (Number(delta) || 0);
  if (idx < 0 || nextIdx < 0 || nextIdx >= base.length || nextIdx === idx) return base;
  const copy = base.slice();
  const [moved] = copy.splice(idx, 1);
  copy.splice(nextIdx, 0, moved);
  return copy;
}

/**
 * 根据临时职责帽的场景先后顺序提取去重后的成员 sid 顺序（供按序接力使用）。
 */
function computeDutyHatOrder(dutyHats, assignments, validSids) {
  if (!Array.isArray(dutyHats) || !assignments || typeof assignments !== 'object') return [];
  const valid = validSids instanceof Set ? validSids : new Set(Array.isArray(validSids) ? validSids : []);
  const out = [];
  const seen = new Set();
  for (const hat of dutyHats) {
    if (!hat || !hat.id) continue;
    const sid = assignments[hat.id];
    if (!sid || (valid.size > 0 && !valid.has(sid)) || seen.has(sid)) continue;
    seen.add(sid);
    out.push(sid);
  }
  return out;
}

/**
 * 规范化新建负责人弹窗的可选工具清单，保证默认 CodeAgent 排在第一位且不重复。
 */
function normalizeLeadKindOptions(kinds) {
  const raw = Array.isArray(kinds) ? kinds : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item.kind !== 'string' || !item.kind.trim()) continue;
    const kind = item.kind.trim();
    if (seen.has(kind)) continue;
    seen.add(kind);
    out.push({
      kind,
      label: String(item.label || kind),
      default: kind === 'codeagent' || item.default === true,
      ...(item.routeLabel ? { routeLabel: String(item.routeLabel) } : {}),
    });
  }
  if (!seen.has('codeagent')) {
    out.unshift({ kind: 'codeagent', label: 'CodeAgent', default: true });
  } else {
    out.sort((a, b) => (a.kind === 'codeagent' ? -1 : b.kind === 'codeagent' ? 1 : 0));
  }
  return out;
}

module.exports = {
  dedupeAndReplaceDutyHatBlock,
  insertMentionToken,
  moveRelayOrderItem,
  computeDutyHatOrder,
  normalizeLeadKindOptions,
};
