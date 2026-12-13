'use strict';

// 每周每位队友仅展示最近一次明确发起的提问。这里只保存回执和匹配的答复，周报草稿另存。
const waiting = new Map([
  ['queued', '排队中'], ['delivered', '已送达'], ['answering', '正在作答'], ['reply-pending', '回复处理中'],
]);
const failures = new Map([
  ['old', '对方版本过旧'], ['limit', '对方今天接待次数已满'], ['dnd', '对方已开启勿扰'],
  ['expired', '已过期未送达'], ['failed', '提问失败'], ['not-mate', '双方尚未配对'],
  ['no-avatar', '对方没有这个分身'], ['disabled', '对方暂时不能接待'],
]);

function unknown(reason) {
  return { state: 'unknown', error: (reason || '无法确认提问结果') + '，请先核对对话', detail: '结果待核对' };
}

function statusOf(result) {
  if (!result) return unknown('没有收到对应回执');
  const reason = result.reason || result.error || '';
  if (result.state === 'unknown' || /超时|timeout|timed out/i.test(reason)) return unknown(reason);
  if (result.ok === false || failures.has(result.state)) {
    return { state: 'failed', error: reason || failures.get(result.state) || '未能发出提问', detail: '未完成' };
  }
  return { state: 'waiting', error: '', detail: waiting.get(result.state) || '等待回复' };
}

async function request(call, action, payload) {
  let timer;
  try {
    // multi-ask 首次投递本身可等 6.5 秒。界面超时只停止等待，不会再次发送。
    const pending = Promise.resolve(call(action, payload));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('等待回执超时'), { pending })), 15000);
    });
    const result = await Promise.race([pending, timeout]);
    if (!result || result.ok === false) throw new Error(result?.error || '未收到结果');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function createRounds(storage, ownerId, call, onLate = () => {}) {
  const owner = String(ownerId ?? '').trim();
  if (!owner) throw new Error('缺少提问所属的账号信息');
  function key(week, id) {
    if (!week || !id) throw new Error('缺少提问所属的周次或队友');
    return 'teammates.rounds.v1:' + JSON.stringify([owner, week, String(id)]);
  }
  function read(week, id) {
    const raw = storage.getItem(key(week, id));
    return raw == null ? null : JSON.parse(raw);
  }
  function write(week, id, row) {
    try {
      storage.setItem(key(week, id), JSON.stringify(row));
    } catch (err) {
      throw new Error('未能在本机保存提问结果，请先核对对话。' + err.message);
    }
  }

  async function refresh(week, mateIds) {
    await Promise.all([...new Set(mateIds.map(String))].map(async mateId => {
      const row = read(week, mateId);
      if (row?.state !== 'waiting' || !row.mid || !row.conv) return;
      let update;
      try {
        const result = await request(call, 'conv-turns', { mateId, conv: row.conv });
        const turn = result.turns?.find(t => t.mid === row.mid && (!t.dir || t.dir === 'out'));
        if (!turn) update = unknown('最近的对话中未找到这次提问');
        else if (typeof turn.a === 'string' && turn.a.trim()) {
          update = { state: 'replied', answer: turn.a, at: turn.aAt || row.at, error: '', detail: '已回复' };
        } else if (turn.state === 'replied') update = unknown('回复内容为空');
        else update = statusOf(turn);
      } catch (err) {
        // 读取失败不改变原投递状态，下次手动刷新仍只查这条提问。
        update = { detail: '刷新失败', error: (err.message || '读取失败') + '，请核对对话或重新刷新' };
      }
      const current = read(week, mateId);
      if (current?.state === 'waiting' && current.mid === row.mid && current.conv === row.conv) {
        write(week, mateId, { ...row, ...update });
      }
    }));
  }

  async function send(week, targets, text, onProgress) {
    const body = String(text ?? '').trim();
    if (!body || body.length > 20000) throw new Error('提问内容应为 1 至 20000 字');
    const picked = new Map();
    for (const target of targets) {
      const mateId = String(target?.mateId ?? '').trim();
      if (mateId && !picked.has(mateId)) picked.set(mateId, { mateId, avatarId: String(target.avatarId ?? '').trim() });
    }
    const list = [...picked.values()];
    if (!list.length) throw new Error('请至少勾选一位队友');

    // 先落盘本轮标识。刷新页面或第二次发起提问时，旧回执不能替代新回执。
    const ticket = crypto.randomUUID();
    const at = Date.now();
    for (const { mateId } of list) {
      write(week, mateId, { ticket, at, mid: '', conv: '', answer: '', ...unknown('发送结果尚未确认') });
    }
    for (let offset = 0; offset < list.length; offset += 5) {
      const batch = list.slice(offset, offset + 5).filter(t => read(week, t.mateId)?.ticket === ticket);
      if (batch.length) {
        // 仅认原调用回来的编号。不能凭相似内容在其他对话里猜，也不能自动重发。
        async function apply(response) {
          if (!Array.isArray(response?.results)) throw new Error(response?.error || '未收到对应回执');
          const results = new Map(response.results.map(r => [r.mateId, r]));
          const answered = [];
          let changed = false;
          for (const { mateId } of batch) {
            if (read(week, mateId)?.ticket !== ticket) continue;
            const result = results.get(mateId);
            const mid = result?.mid || '', conv = result?.conv || '';
            let status = statusOf(result);
            if (status.state === 'waiting') {
              if (!mid || !conv) status = unknown('提问回执缺少编号');
              else if (result.state === 'replied') answered.push(mateId);
            }
            write(week, mateId, { at, mid, conv, answer: '', ...status });
            changed = true;
          }
          if (answered.length) await refresh(week, answered);
          return changed;
        }
        let response;
        try {
          response = await request(call, 'multi-ask', { targets: batch, text: body });
        } catch (err) {
          for (const { mateId } of batch) {
            const row = read(week, mateId);
            if (row?.ticket === ticket) write(week, mateId, { ...row, ...unknown(err.message) });
          }
          if (err.pending) err.pending.then(apply).then(changed => {
            if (changed) onLate(week);
          }, error => onLate(week, error));
        }
        if (response) await apply(response);
      }
      onProgress?.(Math.min(offset + 5, list.length), list.length);
    }
  }
  return { read, send, refresh };
}

module.exports = { createRounds };
