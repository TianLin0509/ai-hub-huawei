'use strict';
const fs = require('node:fs');

// Inspect exact native identity after the old writer has exited. Receipt/history
// evidence is not a completion signal and must never advance a workflow.
async function inspect(session, records) {
  const file = session.historyPath();
  const evidence = new Map(records.map(r => [r.userMessageId, file ? 'not-found' : 'history-missing']));
  if (!file || !records.length) return evidence;
  const expected = new Map(records.filter(r => !r.nativeActivity).map(r => [r.userMessageId, r]));
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  // 核对的结论只有「不重发、不追认成功」。旧消息对不上（#3113：引擎把 /compact 等命令改写后存盘）也按这个结论登记，
  // 证据记 mismatch；以前直接抛错，会话永远停在「待核对」、新消息全被拒。坏行跳过，不让一行坏数据锁死会话。
  let unreadable = false;
  const inspectLine = line => {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { unreadable = true; return; }
    const record = expected.get(row?.uuid);
    if (!record || row.type !== 'user') return;
    const same = !(row.sessionId && row.sessionId !== session.sessionId)
      && !(row.session_id && row.session_id !== session.sessionId)
      && session.echoMatches(row, { ...record, fingerprint: record.promptFingerprint });
    evidence.set(row.uuid, same ? 'received' : 'mismatch');
  };
  let pending = '';
  try {
    // Iterate the stream itself so read/open errors reject this operation.
    // readline's iterator does not forward errors from its input stream.
    for await (const chunk of input) {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        inspectLine(pending.slice(0, end)); pending = pending.slice(end + 1);
      }
    }
    inspectLine(pending);
  } finally { input.destroy(); }
  // 有坏行（如写到一半被杀）时，没找到不等于没送到：记成读不全，不让界面提示「未送达」去重发。
  if (unreadable) for (const [id, found] of evidence) if (found === 'not-found') evidence.set(id, 'inspect-failed');
  return evidence;
}
module.exports = { inspect };
