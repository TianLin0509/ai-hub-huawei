'use strict';
// 老页面说明（不用 2026-12-12 新图形）：引擎改动后生成结果必须与改前逐字节一致。
// 内置 23 个骨架另外从 ppt-make-skeletons 读取；这里补上流程链、曲线、深色主题等会被新选项碰到的老写法。
module.exports = {
  'flow-h': { title: '方案：三步流程', col: [{ type: 'flow', nodes: ['输入', { t: '环节一', hl: 'red', sub: '说明' }, { t: '环节二', hl: 'blue' }, { t: '环节三', hl: 'dash' }, '输出'] }] },
  'flow-v-round': { title: '方案：竖排流程', row: [{ type: 'flow', dir: 'v', round: true, nodes: ['一', '二', '三'] }, { type: 'text', items: ['要点'] }] },
  'curve-ticks': { title: '趋势：指标逐步上升', col: [{ type: 'curve', title: '走势', unit: '%', xlabels: ['一', '二', '三', '四'], series: [{ name: '方案', color: 'red', points: [1, 3, 2, 5], labels: ['', '峰', '', '末'] }, { name: '基线', color: 'gray', dash: 'dash', points: [1, 1.5, 2, 2.5] }] }] },
  'curve-minmax': { title: '趋势：固定纵轴范围', col: [{ type: 'curve', min: 0, max: 8, xlabels: ['一', '二', '三'], series: [{ color: 'C7000B', w: 3, points: [3, 1, 7] }] }] },
  'timeline-dark': { title: '计划：三个节点', theme: { bg: '0B1F33', accent: 'F2A900', secondary: '4FC3F7' }, col: [{ type: 'timeline', now: 1, nodes: [{ label: '一季度', t: '启动' }, { label: '二季度', t: '试点' }, { label: '三季度', t: '推广' }] }, { type: 'flow', nodes: ['甲', '乙'] }] },
};
