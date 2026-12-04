'use strict';
// ACP（Antigravity 等）会话的卡片顺序（负责人 #101，12-02 真机发现）：会话里有 /compact 这类命令记录时，
// 命令那一轮的回答要等整轮结束才出来，期间后发的问答已经挂到了下面；增量刷新只拿最近几轮、按「这几轮之前 / 之后」
// 两段摆放，命令卡（Hub 命令记录，编号不在原生快照里）把后面的卡分错了段，后发的问答就被插到命令和它的结果之间。
// 改成按回合时间稳定排序：每张卡取它所属回合的时间（window._sessionTurns 里的 ts），同一时刻用户卡在前。
// 拿不到时间的卡（通知、错误等）紧跟前一张卡：沿用前一张的时间和先后档，不会跳到前一张前面（独立审查 P2）。
// 纯函数：输入卡片序列，输出排好的序列。
function orderAcpCards(cards, tsOf, roleOf) {
  let last = { ts: -Infinity, rank: 1 };
  const keyed = cards.map((card, index) => {
    const raw = Number(tsOf(card));
    const own = Number.isFinite(raw) && raw > 0;
    const key = own ? { ts: raw, rank: roleOf(card) === 'user' ? 0 : 1 } : { ...last };
    last = key;
    return { card, index, ...key };
  });
  keyed.sort((a, b) => (a.ts - b.ts) || (a.rank - b.rank) || (a.index - b.index));
  return keyed.map(k => k.card);
}

module.exports = { orderAcpCards };
