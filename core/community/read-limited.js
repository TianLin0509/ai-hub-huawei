'use strict';
// 有上限地读 HTTP 正文（2026-11-29 双模型审查返工）：先看 content-length 提前拒收；能流式读就按实际 UTF-8 字节累加，
// 超上限立刻 cancel 并报错，不把一个超大回复整个读进内存。测试替身没有 body 流时，回退 res.text() 再按 UTF-8 字节数检查。
// 超限抛 Error（code: 'BODY_TOO_LARGE'）。
function tooLarge(maxBytes) {
  return Object.assign(new Error(`内容过大（超过 ${maxBytes} 字节）`), { code: 'BODY_TOO_LARGE' });
}

async function readLimitedText(res, maxBytes) {
  const limit = Math.max(0, Number(maxBytes) || 0);
  const lenHeader = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
  if (lenHeader != null && /^\d+$/.test(String(lenHeader).trim()) && Number(lenHeader) > limit) {
    try { await res.body?.cancel?.(); } catch { /* 取消失败不影响拒收 */ }
    throw tooLarge(limit);
  }
  const body = res && res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > limit) { try { await reader.cancel(); } catch { /* 已经在关 */ } throw tooLarge(limit); }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = String(await res.text());
  if (Buffer.byteLength(text, 'utf8') > limit) throw tooLarge(limit);
  return text;
}

module.exports = { readLimitedText };
