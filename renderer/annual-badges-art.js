'use strict';
// 年度徽章的插画：十枚奖章 + 绶带。页面里颜色走 CSS 变量（styles/annual-badges-page.css），画到分享图时换成实际色值。
const PALETTE = Object.freeze({ pine: '#0f3b33', pine2: '#1c5347', gold: '#f3c969', gold2: '#fbe5ab', rim: '#b8863b', cream: '#fff8e7', ink: '#1d2f2b', rose: '#d9604f', ribbon: '#d8503f', ribbon2: '#b73c30', navy: '#172e4b',
  t0: '#fd986e', t1: '#91d9cc', t2: '#ffcf5c', t3: '#afaff0', t4: '#f7afad', t5: '#82bde7', t6: '#f5cf8b', t7: '#a6d59b', t8: '#bdacf5', t9: '#ffae61', life: '#f0a04b', paper: '#fffdf7', sub: '#6b7a74', line: '#e9dfc8' });
const v = k => `var(--ab-${k})`;
// 十张脸：耳朵三种、表情三种轮换，每位一个底色。
function face(i, happy = true) {
  const ear = i % 3 === 1 ? '<circle cx="26" cy="27" r="16"/><circle cx="74" cy="27" r="16"/>' : i % 3 === 2 ? '<path d="M12 48L15 9 44 23H58L85 9 89 49Z"/>' : '<path d="M50 24Q30 -3 55 9L58 17Q82 4 69 24"/>';
  const eye = i % 4 === 3 ? '<path d="M30 53q5-7 10 0M60 53q5-7 10 0" fill="none"/>' : `<g fill="${v('navy')}" stroke="none"><ellipse cx="35" cy="52" rx="3.8" ry="5.4"/><ellipse cx="65" cy="52" rx="3.8" ry="5.4"/></g>`;
  return `<g fill="${v('t' + i % 10)}" stroke="${v('navy')}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round">${ear}<path d="M6 60C6 29 28 19 50 19S94 31 94 60Q94 90 50 90T6 60Z"/>${eye}<path d="M44 61Q50 68 56 61${happy ? 'Q50 79 44 61' : ''}" fill="${happy ? v('navy') : 'none'}"/><path d="M20 63h7M73 63h7" stroke="${v('rose')}" stroke-width="5"/></g>`;
}
// 花边：24 瓣。
const scallop = (() => { let d = ''; for (let k = 0; k < 24; k++) { const a = k * Math.PI / 12, r = 92; d += `<circle cx="${(110 + r * Math.cos(a)).toFixed(1)}" cy="${(102 + r * Math.sin(a)).toFixed(1)}" r="13"/>`; } return d; })();
const star = (x, y, s) => `<path transform="translate(${x} ${y}) scale(${s})" d="M0-10L2.6-3.2 10-3.1 4.2 1.4 6.2 8.6 0 4.4-6.2 8.6-4.2 1.4-10-3.1-2.6-3.2Z"/>`;
// 一枚奖章。blank：还没颁出的空章。
function medal(i, { blank = false } = {}) {
  const body = blank
    ? `<circle cx="110" cy="102" r="70" fill="none" stroke="${v('gold')}" stroke-width="3" stroke-dasharray="5 9" opacity=".75"/><g fill="${v('gold')}" opacity=".85">${star(110, 104, 3)}</g>`
    : `<circle cx="110" cy="102" r="72" fill="${v('cream')}"/><circle cx="110" cy="102" r="66" fill="none" stroke="${v('rim')}" stroke-width="1.2" opacity=".38"/><g transform="translate(61 52) scale(.98)">${face(i)}</g>`;
  return `<g><path d="M66 150L34 246 74 232 96 258 122 168Z" fill="${v('ribbon')}"/><path d="M154 150L186 246 146 232 124 258 98 168Z" fill="${v('ribbon2')}"/><g fill="${v('gold')}">${scallop}</g><circle cx="110" cy="102" r="92" fill="${v('gold')}"/><circle cx="110" cy="102" r="85" fill="${blank ? v('pine2') : v('gold2')}" stroke="${v('rim')}" stroke-width="2.4"/><path d="M44 64 A76 76 0 0 1 176 64" fill="none" stroke="${v('paper')}" stroke-width="2" opacity=".45"/>${body}<g fill="${v('rim')}">${star(110, 24, .62)}${star(80, 30, .42)}${star(140, 30, .42)}</g></g>`;
}
const medalSvg = (i, opts = {}) => `<svg class="ab-medal ${opts.cls || ''}" viewBox="0 -8 220 270" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${medal(i, opts)}</svg>`;
const faceSvg = i => `<svg class="ab-face" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${face(i, false)}</svg>`;
// 固定位置的彩屑（不用随机数：每次打开、每张图都一样）。
function confetti(w, h, n = 46) {
  const col = ['gold', 'gold2', 'ribbon', 't1', 't8']; let s = '';
  for (let k = 0; k < n; k++) {
    const x = (k * 97.3 + 31) % w, y = (k * k * 13.7 + k * 41) % h, a = (k * 53) % 180;
    s += k % 3 ? `<rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="${5 + k % 4 * 2}" height="3.6" rx="1.5" transform="rotate(${a} ${x.toFixed(0)} ${y.toFixed(0)})" fill="${v(col[k % 5])}"/>` : `<circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="${2 + k % 3}" fill="${v(col[k % 5])}"/>`;
  }
  return s;
}
const confettiSvg = (w, h, n) => `<svg class="ab-confetti" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${confetti(w, h, n)}</svg>`;
const resolveColors = svg => svg.replace(/var\(--ab-([a-z0-9]+)\)/g, (_, k) => PALETTE[k]);
module.exports = { PALETTE, face, medal, medalSvg, faceSvg, confetti, confettiSvg, resolveColors };
