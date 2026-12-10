'use strict';

// 顶栏重画时沿用指定节点（负责人 #1286，治本方案 A）：群聊顶栏原来每次 meeting-updated 都整块 innerHTML 重写，
// 成员在答时一秒好几次。按下和松开之间按钮被换成新节点（哪怕把旧节点摘下再挂回），浏览器就不派 click，这一下点击丢了。
// replaceKeeping 把新内容换进 target，但 keep 节点和它的祖先链一直挂在文档里、从不摘下：
//   沿着祖先链逐层只换掉链外的兄弟节点、同步链上元素的属性，链本身原地不动；keep 自己保留原样（处理函数、变灰状态都在）。
// source 是新内容的容器（template.content），fresh 是新内容里和 keep 对应的节点。对不上（新内容里没有它、层级变了）返回 false，调用方退回整块重写。
function branchOf(parent, node) {
  for (let n = node; n; n = n.parentNode) if (n.parentNode === parent) return n;
  return null;
}
function syncAttributes(target, source) {
  if (!target.attributes || !source.attributes) return;
  for (const { name } of [...target.attributes]) if (!source.hasAttribute(name)) target.removeAttribute(name);
  for (const { name, value } of [...source.attributes]) if (target.getAttribute(name) !== value) target.setAttribute(name, value);
}
function replaceKeeping(target, source, keep, fresh) {
  if (!target || !source || !keep || !fresh) return false;
  // 先确认整条链对得上（标签相同），对不上就什么都不动
  const pairs = [];
  let t = target, s = source;
  while (true) {
    const tb = branchOf(t, keep), sb = branchOf(s, fresh);
    if (!tb || !sb || tb.nodeType !== 1 || sb.nodeType !== 1 || tb.tagName !== sb.tagName) return false;
    pairs.push([t, s, tb, sb]);
    if (tb === keep) { if (sb !== fresh) return false; break; }
    if (sb === fresh) return false;
    t = tb; s = sb;
  }
  for (const [t0, s0, tb, sb] of pairs) {
    for (const n of [...t0.childNodes]) if (n !== tb) n.remove();
    const kids = [...s0.childNodes], at = kids.indexOf(sb);
    for (const n of kids.slice(0, at)) t0.insertBefore(n, tb);
    for (const n of kids.slice(at + 1)) t0.appendChild(n);
    if (tb !== keep) syncAttributes(tb, sb);
  }
  return true;
}

module.exports = { replaceKeeping };
