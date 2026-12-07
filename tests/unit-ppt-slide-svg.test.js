'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { sceneSvg, isDarkColor, fallbackTextColor } = require('../renderer/ppt-slide-svg');

describe('ppt-slide-svg 保真度升级', () => {
  it('深色背景上无显式文字色自动反白，浅色背景保持深灰', () => {
    assert.equal(isDarkColor('#121A2B'), true);
    assert.equal(isDarkColor('#FFFFFF'), false);
    assert.equal(fallbackTextColor('#121A2B'), '#FFFFFF');
    assert.equal(fallbackTextColor('#F7F8FA'), '#1F2329');
    // 半透明深色叠加在白底上仍为浅色
    assert.equal(isDarkColor('rgba(0,0,0,0.15)'), false);
    assert.equal(isDarkColor('rgba(15,23,42,0.95)'), true);

    const darkSvg = sceneSvg({
      w: 960, h: 540,
      bg: { color: '#101828' },
      items: [
        { t: 'text', x: 40, y: 40, w: 400, h: 60, paras: [{ runs: [{ text: '深底标题', sz: 28 }] }] },
        { t: 'text', x: 40, y: 120, w: 400, h: 60, paras: [{ runs: [{ text: '显式高亮', sz: 18, color: '#FFD166' }] }] },
      ],
    });
    assert.match(darkSvg, /color:#FFFFFF;/, '深色背景默认文字色应反白为 #FFFFFF');
    assert.match(darkSvg, /color:#FFD166;/, '显式指定的文字色保持不变');

    const lightSvg = sceneSvg({
      w: 960, h: 540,
      bg: { color: '#FFFFFF' },
      items: [{ t: 'text', x: 40, y: 40, w: 400, h: 60, paras: [{ runs: [{ text: '浅底标题', sz: 28 }] }] }],
    });
    assert.match(lightSvg, /color:#1F2329;/, '浅色背景默认文字色保持 #1F2329');
  });

  it('表格纵向合并（vMerge/merged 与显式 rowSpan）正确输出 rowspan 不错列', () => {
    // 场景 1：OOXML 全网格行，主单元格未带 rowSpan，下方续行带 merged/vMerge
    const implicitMerge = sceneSvg({
      w: 960, h: 540,
      bg: { color: '#FFFFFF' },
      items: [{
        t: 'table', x: 40, y: 40, w: 600, h: 200,
        cols: [200, 200, 200],
        rows: [
          { cells: [
            { span: 1, paras: [{ runs: [{ text: '分组A' }] }] },
            { span: 1, paras: [{ runs: [{ text: '指标1' }] }] },
            { span: 1, paras: [{ runs: [{ text: '95%' }] }] },
          ] },
          { cells: [
            { span: 1, merged: true },
            { span: 1, paras: [{ runs: [{ text: '指标2' }] }] },
            { span: 1, paras: [{ runs: [{ text: '98%' }] }] },
          ] },
          { cells: [
            { span: 1, vMerge: true },
            { span: 1, paras: [{ runs: [{ text: '指标3' }] }] },
            { span: 1, paras: [{ runs: [{ text: '99%' }] }] },
          ] },
        ],
      }],
    });
    assert.match(implicitMerge, /<td colspan="1" rowspan="3"[^>]*>.*分组A<\/span><\/div><\/td>/);
    const trMatches = implicitMerge.match(/<tr>.*?<\/tr>/g) || [];
    assert.equal(trMatches.length, 3);
    assert.equal((trMatches[0].match(/<td /g) || []).length, 3);
    assert.equal((trMatches[1].match(/<td /g) || []).length, 2, '第 2 行省略被纵向合并的第 1 列');
    assert.equal((trMatches[2].match(/<td /g) || []).length, 2, '第 3 行省略被纵向合并的第 1 列');

    // 场景 2：显式 2x2 合并（colspan=2, rowSpan=2）
    const explicitMerge = sceneSvg({
      w: 960, h: 540,
      bg: { color: '#FFFFFF' },
      items: [{
        t: 'table', x: 40, y: 40, w: 600, h: 200,
        cols: [200, 200, 200],
        rows: [
          { cells: [
            { span: 2, rowSpan: 2, paras: [{ runs: [{ text: '大合并' }] }] },
            { span: 1, merged: true },
            { span: 1, paras: [{ runs: [{ text: '右1' }] }] },
          ] },
          { cells: [
            { span: 2, merged: true },
            { span: 1, merged: true },
            { span: 1, paras: [{ runs: [{ text: '右2' }] }] },
          ] },
        ],
      }],
    });
    assert.match(explicitMerge, /<td colspan="2" rowspan="2"[^>]*>.*大合并/);
    const tr2 = explicitMerge.match(/<tr>.*?<\/tr>/g) || [];
    assert.equal((tr2[0].match(/<td /g) || []).length, 2);
    assert.equal((tr2[1].match(/<td /g) || []).length, 1);
  });

  it('线条支持 headEnd/tailEnd 箭头标记与 dash 虚线样式', () => {
    const svg = sceneSvg({
      w: 960, h: 540,
      bg: { color: '#FFFFFF' },
      items: [
        { t: 'line', x: 50, y: 100, w: 240, h: 0, color: '#0A59F7', lw: 2, dash: 'dash', headEnd: { type: 'oval', w: 'sm', len: 'sm' }, tailEnd: 'triangle' },
        { t: 'line', x: 50, y: 160, w: 240, h: 0, color: '#0A59F7', lw: 1.5, dash: 'dashDot', tailEnd: 'stealth' },
        { t: 'line', x: 50, y: 220, w: 240, h: 0, color: '#333333', lw: 1, dash: 'solid', headEnd: 'none', tailEnd: 'none' },
      ],
    });
    assert.match(svg, /<defs>.*<marker id="[^"]+"[^>]*><circle/, '应生成起点圆形标记');
    assert.match(svg, /<marker id="[^"]+"[^>]*><path d="M0 0 L10 5 L0 10 Z"/, '应生成终点三角形箭头');
    assert.match(svg, /<marker id="[^"]+"[^>]*><path d="M0 0 L10 5 L0 10 L3 5 Z"/, '应生成 stealth 箭头');
    assert.match(svg, /marker-start="url\(#[^"]+\)"/, '应挂载 marker-start');
    assert.match(svg, /marker-end="url\(#[^"]+\)"/, '应挂载 marker-end');
    assert.match(svg, /stroke-dasharray="8 6"/, 'dash 虚线应按线宽换算 stroke-dasharray');
    assert.match(svg, /stroke-dasharray="6 3\.8 1\.8 3\.8"/, 'dashDot 应输出点划线');
    // solid + none 线条不应含 dasharray 或 marker
    const lines = svg.match(/<line [^>]+>/g) || [];
    assert.equal(lines.length, 3);
    assert.doesNotMatch(lines[2], /stroke-dasharray|marker-start|marker-end/);
  });

  it('非法尺寸或注入色值安全降级', () => {
    assert.equal(sceneSvg(null), '');
    assert.equal(sceneSvg({ w: 0, h: 100 }), '');
    const svg = sceneSvg({
      w: 100, h: 100,
      bg: { color: 'red;background:url(evil)' },
      items: [{ t: 'line', x: 0, y: 0, w: 50, h: 50, color: 'javascript:alert(1)', dash: '4;evil' }],
    });
    assert.doesNotMatch(svg, /evil|javascript/);
    assert.match(svg, /fill="#FFFFFF"/);
  });

  it('transparent 模式使用透明背景以透出深色底/棋盘格（适配白色矢量素材）', () => {
    const svg = sceneSvg({
      w: 960, h: 540,
      bg: { color: '#FFFFFF' },
      items: [{ t: 'box', x: 100, y: 100, w: 200, h: 80, fill: '#FFFFFF', stroke: '#FFFFFF' }],
    }, { fit: true, transparent: true });
    assert.match(svg, /<rect[^>]*fill="none"\/>/, 'transparent 模式下画布背景应为 fill="none"');
  });
});
