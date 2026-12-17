'use strict';
// 从官方开源 lucide-static SVG 目录生成离线矢量图标数据 core/company-assistant/ppt-lucide-icons.json。
// 用法：node scripts/build-lucide-icons.js <lucide-static/package 目录>
// 仅开发/更新图标库时运行，运行时零依赖。
const fs = require('node:fs');
const path = require('node:path');

const SCALE = 1000; // 24×24 viewBox → 24000×24000 整数网格（0.001px 精度）
const KAPPA = 0.5522847498307936; // 90° 圆弧转三次贝塞尔控制点系数
const r = v => Math.round(v * SCALE);

// ---- W3C SVG 1.1 Appendix F.6：椭圆弧转三次贝塞尔（PowerPoint / WPS / SVG 三端完全一致） ----
function arcToCubics(x1, y1, rxIn, ryIn, phiDeg, largeArc, sweep, x2, y2) {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return [];
  let rx = Math.abs(rxIn), ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6) return [['L', x2, y2]];
  const phi = (phiDeg % 360) * Math.PI / 180;
  const cosP = Math.cos(phi), sinP = Math.sin(phi);
  const dx2 = (x1 - x2) / 2, dy2 = (y1 - y2) / 2;
  const x1p = cosP * dx2 + sinP * dy2;
  const y1p = -sinP * dx2 + cosP * dy2;
  let rxSq = rx * rx, rySq = ry * ry;
  const x1pSq = x1p * x1p, y1pSq = y1p * y1p;
  const lam = x1pSq / rxSq + y1pSq / rySq;
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; rxSq = rx * rx; rySq = ry * ry; }
  const sign = largeArc === sweep ? -1 : 1;
  const num = Math.max(0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq);
  const den = rxSq * y1pSq + rySq * x1pSq;
  const coef = sign * Math.sqrt(den > 1e-12 ? num / den : 0);
  const cxp = coef * (rx * y1p / ry);
  const cyp = coef * (-ry * x1p / rx);
  const cx = cosP * cxp - sinP * cyp + (x1 + x2) / 2;
  const cy = sinP * cxp + cosP * cyp + (y1 + y2) / 2;
  const vecAngle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1;
    let ang = Math.acos(Math.max(-1, Math.min(1, dot / len)));
    if (ux * vy - uy * vx < 0) ang = -ang;
    return ang;
  };
  const ux = (x1p - cxp) / rx, uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx, vy = (-y1p - cyp) / ry;
  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
  if (sweep && dTheta < 0) dTheta += 2 * Math.PI;
  const segs = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segs;
  const t = (4 / 3) * Math.tan(delta / 4);
  const out = [];
  const map = (px, py) => [cx + cosP * rx * px - sinP * ry * py, cy + sinP * rx * px + cosP * ry * py];
  for (let i = 0; i < segs; i++) {
    const a1 = theta1 + i * delta, a2 = a1 + delta;
    const c1 = Math.cos(a1), s1 = Math.sin(a1), c2 = Math.cos(a2), s2 = Math.sin(a2);
    const [p1x, p1y] = map(c1 - t * s1, s1 + t * c1);
    const [p2x, p2y] = map(c2 + t * s2, s2 - t * c2);
    const [ex, ey] = i === segs - 1 ? [x2, y2] : map(c2, s2);
    out.push(['C', p1x, p1y, p2x, p2y, ex, ey]);
  }
  return out;
}

// ---- W3C SVG Path 解析器（完整支持相对命令、隐式 L、平滑 S/T、压缩弧标志位与微点 h.01） ----
function parseSvgPath(d) {
  const s = String(d || '');
  const len = s.length;
  let i = 0;
  const skipSep = () => { while (i < len && /[\s,]/.test(s[i])) i++; };
  const readNum = () => {
    skipSep();
    const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    return Number(m[0]);
  };
  const readFlag = () => {
    skipSep();
    if (i < len && (s[i] === '0' || s[i] === '1')) return Number(s[i++]);
    return null;
  };
  const isCmd = ch => /[MmLlHhVvCcSsQqTtAaZz]/.test(ch);
  const out = [];
  let cmd = '', cx = 0, cy = 0, sx = 0, sy = 0, lastCtrlX = 0, lastCtrlY = 0, lastCmd = '';
  while (true) {
    skipSep();
    if (i >= len) break;
    if (isCmd(s[i])) { cmd = s[i++]; }
    else if (!cmd) throw new Error(`Invalid SVG path near: ${s.slice(i, i + 20)}`);
    const rel = cmd === cmd.toLowerCase();
    const up = cmd.toUpperCase();
    if (up === 'Z') {
      out.push(['Z']);
      cx = sx; cy = sy; lastCmd = up; cmd = '';
      continue;
    }
    if (up === 'M') {
      const x = readNum(), y = readNum();
      if (x === null || y === null) break;
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      sx = cx; sy = cy;
      out.push(['M', cx, cy]);
      lastCmd = 'M';
      cmd = rel ? 'l' : 'L'; // 后续坐标对按隐式 L/l 处理
      continue;
    }
    if (up === 'L') {
      const x = readNum(), y = readNum();
      if (x === null || y === null) break;
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      out.push(['L', cx, cy]);
      lastCmd = 'L';
      continue;
    }
    if (up === 'H') {
      const x = readNum();
      if (x === null) break;
      cx = rel ? cx + x : x;
      out.push(['L', cx, cy]);
      lastCmd = 'H';
      continue;
    }
    if (up === 'V') {
      const y = readNum();
      if (y === null) break;
      cy = rel ? cy + y : y;
      out.push(['L', cx, cy]);
      lastCmd = 'V';
      continue;
    }
    if (up === 'C') {
      const x1 = readNum(), y1 = readNum(), x2 = readNum(), y2 = readNum(), x = readNum(), y = readNum();
      if (y === null) break;
      const ax1 = rel ? cx + x1 : x1, ay1 = rel ? cy + y1 : y1;
      const ax2 = rel ? cx + x2 : x2, ay2 = rel ? cy + y2 : y2;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      out.push(['C', ax1, ay1, ax2, ay2, ax, ay]);
      lastCtrlX = ax2; lastCtrlY = ay2; cx = ax; cy = ay; lastCmd = 'C';
      continue;
    }
    if (up === 'S') {
      const x2 = readNum(), y2 = readNum(), x = readNum(), y = readNum();
      if (y === null) break;
      const ax1 = (lastCmd === 'C' || lastCmd === 'S') ? 2 * cx - lastCtrlX : cx;
      const ay1 = (lastCmd === 'C' || lastCmd === 'S') ? 2 * cy - lastCtrlY : cy;
      const ax2 = rel ? cx + x2 : x2, ay2 = rel ? cy + y2 : y2;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      out.push(['C', ax1, ay1, ax2, ay2, ax, ay]);
      lastCtrlX = ax2; lastCtrlY = ay2; cx = ax; cy = ay; lastCmd = 'S';
      continue;
    }
    if (up === 'Q') {
      const qx = readNum(), qy = readNum(), x = readNum(), y = readNum();
      if (y === null) break;
      const aqx = rel ? cx + qx : qx, aqy = rel ? cy + qy : qy;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      // 二次贝塞尔精确升阶为三次贝塞尔
      out.push(['C', cx + (2 / 3) * (aqx - cx), cy + (2 / 3) * (aqy - cy), ax + (2 / 3) * (aqx - ax), ay + (2 / 3) * (aqy - ay), ax, ay]);
      lastCtrlX = aqx; lastCtrlY = aqy; cx = ax; cy = ay; lastCmd = 'Q';
      continue;
    }
    if (up === 'T') {
      const x = readNum(), y = readNum();
      if (y === null) break;
      const aqx = (lastCmd === 'Q' || lastCmd === 'T') ? 2 * cx - lastCtrlX : cx;
      const aqy = (lastCmd === 'Q' || lastCmd === 'T') ? 2 * cy - lastCtrlY : cy;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      out.push(['C', cx + (2 / 3) * (aqx - cx), cy + (2 / 3) * (aqy - cy), ax + (2 / 3) * (aqx - ax), ay + (2 / 3) * (aqy - ay), ax, ay]);
      lastCtrlX = aqx; lastCtrlY = aqy; cx = ax; cy = ay; lastCmd = 'T';
      continue;
    }
    if (up === 'A') {
      const rx = readNum(), ry = readNum(), rot = readNum(), la = readFlag(), sw = readFlag(), x = readNum(), y = readNum();
      if (y === null || la === null || sw === null) break;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      out.push(...arcToCubics(cx, cy, rx, ry, rot, la, sw, ax, ay));
      cx = ax; cy = ay; lastCmd = 'A';
      continue;
    }
    throw new Error(`Unsupported SVG command: ${cmd}`);
  }
  return out;
}

function attrsOf(tag) {
  const out = {};
  for (const m of tag.matchAll(/\b([a-zA-Z0-9_-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

function ellipseOps(cx, cy, rx, ry) {
  const ox = rx * KAPPA, oy = ry * KAPPA;
  return [
    ['M', cx, cy - ry],
    ['C', cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy],
    ['C', cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry],
    ['C', cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy],
    ['C', cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry],
    ['Z'],
  ];
}

function rectOps(x, y, w, h, rxIn, ryIn) {
  let rx = Number.isFinite(rxIn) ? rxIn : (Number.isFinite(ryIn) ? ryIn : 0);
  let ry = Number.isFinite(ryIn) ? ryIn : rx;
  rx = Math.max(0, Math.min(w / 2, rx));
  ry = Math.max(0, Math.min(h / 2, ry));
  if (rx < 1e-4 && ry < 1e-4) {
    return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
  }
  const ox = rx * KAPPA, oy = ry * KAPPA;
  const ops = [['M', x + rx, y], ['L', x + w - rx, y]];
  ops.push(['C', x + w - rx + ox, y, x + w, y + ry - oy, x + w, y + ry]);
  if (h - 2 * ry > 1e-4) ops.push(['L', x + w, y + h - ry]);
  ops.push(['C', x + w, y + h - ry + oy, x + w - rx + ox, y + h, x + w - rx, y + h]);
  if (w - 2 * rx > 1e-4) ops.push(['L', x + rx, y + h]);
  ops.push(['C', x + rx - ox, y + h, x, y + h - ry + oy, x, y + h - ry]);
  if (h - 2 * ry > 1e-4) ops.push(['L', x, y + ry]);
  ops.push(['C', x, y + ry - oy, x + rx - ox, y, x + rx, y], ['Z']);
  return ops;
}

function parsePoints(str) {
  const nums = (String(str || '').match(/[+-]?(?:\d+\.?\d*|\.\d+)/g) || []).map(Number);
  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
  return pts;
}

function svgToNormalizedPath(svgText, slug) {
  const inner = String(svgText || '').replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg\b[^>]*>/i, '').replace(/<\/svg>[\s\S]*$/i, '').trim();
  const ops = [];
  for (const m of inner.matchAll(/<([a-zA-Z]+)\b([^>]*)\/?>/g)) {
    const tag = m[1].toLowerCase(), a = attrsOf(m[2]);
    if (tag === 'path') {
      ops.push(...parseSvgPath(a.d));
    } else if (tag === 'circle') {
      const cx = Number(a.cx || 0), cy = Number(a.cy || 0), rad = Number(a.r || 0);
      ops.push(...ellipseOps(cx, cy, rad, rad));
    } else if (tag === 'ellipse') {
      ops.push(...ellipseOps(Number(a.cx || 0), Number(a.cy || 0), Number(a.rx || 0), Number(a.ry || 0)));
    } else if (tag === 'rect') {
      ops.push(...rectOps(Number(a.x || 0), Number(a.y || 0), Number(a.width || 0), Number(a.height || 0), a.rx != null ? Number(a.rx) : NaN, a.ry != null ? Number(a.ry) : NaN));
    } else if (tag === 'line') {
      ops.push(['M', Number(a.x1 || 0), Number(a.y1 || 0)], ['L', Number(a.x2 || 0), Number(a.y2 || 0)]);
    } else if (tag === 'polyline' || tag === 'polygon') {
      const pts = parsePoints(a.points);
      if (pts.length) {
        ops.push(['M', pts[0][0], pts[0][1]]);
        for (let k = 1; k < pts.length; k++) ops.push(['L', pts[k][0], pts[k][1]]);
        if (tag === 'polygon') ops.push(['Z']);
      }
    } else {
      throw new Error(`Unexpected SVG tag <${tag}> in icon ${slug}`);
    }
  }
  if (!ops.length) throw new Error(`No vector paths parsed for icon ${slug}`);
  const parts = [];
  let lastX = 0, lastY = 0;
  for (const op of ops) {
    if (op[0] === 'M') {
      const x = r(op[1]), y = r(op[2]);
      parts.push(`M${x} ${y}`); lastX = x; lastY = y;
    } else if (op[0] === 'L') {
      let x = r(op[1]), y = r(op[2]);
      // 微小点（如 Lucide M12 17h.01）保证至少 10 单位位移，确保圆头点在 PowerPoint 与 SVG 中清晰可见
      if (x === lastX && y === lastY) x = lastX + 10;
      parts.push(`L${x} ${y}`); lastX = x; lastY = y;
    } else if (op[0] === 'C') {
      const vals = op.slice(1).map(r);
      if (vals.some(v => !Number.isFinite(v))) throw new Error(`Non-finite cubic coord in ${slug}`);
      parts.push(`C${vals[0]} ${vals[1]} ${vals[2]} ${vals[3]} ${vals[4]} ${vals[5]}`);
      lastX = vals[4]; lastY = vals[5];
    } else if (op[0] === 'Z') {
      parts.push('Z');
    }
  }
  return parts.join('');
}

// 精选 160 个通用高频 PPT 现代线性图标（全部来自 Lucide 官方开源库，不强分生硬行业小类，统一归入「现代图标」）
const CATALOG = [
  // 状态与强调
  ['check', '对勾', ['完成', '通过', '确认', '打勾']],
  ['circle-check', '圆圈对勾', ['成功', '达标', '已完成', '通过']],
  ['x', '关闭叉号', ['叉号', '取消', '否定', '删除']],
  ['circle-x', '圆圈叉号', ['失败', '错误', '未通过', '驳回']],
  ['plus', '加号', ['新增', '添加', '增加']],
  ['minus', '减号', ['减少', '移除', '扣减']],
  ['circle-plus', '圆圈加号', ['新增', '补充', '扩展']],
  ['circle-minus', '圆圈减号', ['缩减', '删减']],
  ['info', '信息提示', ['说明', '备注', '详情']],
  ['circle-question-mark', '问号帮助', ['疑问', '问题', '帮助', 'FAQ']],
  ['triangle-alert', '警告三角', ['风险', '告警', '注意', '预警']],
  ['circle-alert', '圆圈警示', ['异常', '提醒', '重点']],
  ['ban', '禁止', ['阻断', '不可用', '限制']],
  ['shield', '盾牌保护', ['安全', '防护', '保障']],
  ['shield-check', '安全通过', ['合规', '可信', '已验证']],
  ['shield-alert', '安全风险', ['隐患', '安全告警']],
  ['star', '星标', ['重点', '评分', '亮点', '推荐']],
  ['heart', '点赞收藏', ['喜爱', '偏好', '满意度']],
  ['bookmark', '书签', ['标记', '留存', '关键页']],
  ['flag', '旗帜节点', ['里程碑', '目标点', '标记']],
  ['sparkles', '闪光亮点', ['智能', '创新', '亮点', '优化']],
  ['flame', '热点活力', ['热门', '高优', '爆款', '紧急']],
  ['award', '徽章荣誉', ['荣誉', '认证', '品质']],
  ['trophy', '奖杯成果', ['第一', '成绩', '成果', '达成']],

  // 方向、箭头与流程
  ['arrow-right', '右箭头', ['下一步', '流向', '推进']],
  ['arrow-left', '左箭头', ['返回', '回退']],
  ['arrow-up', '上箭头', ['上升', '提升', '增长']],
  ['arrow-down', '下箭头', ['下降', '降低', '收窄']],
  ['arrow-up-right', '右上箭头', ['增长', '突破', '跳转']],
  ['arrow-down-right', '右下箭头', ['收敛', '下探', '落地']],
  ['arrow-left-right', '双向箭头', ['交互', '对比', '同步', '双向']],
  ['arrow-up-down', '上下箭头', ['切换', '排序', '联动']],
  ['chevron-right', '右尖括号', ['展开', '进入', '步骤']],
  ['chevron-down', '下尖括号', ['下拉', '展开', '明细']],
  ['chevrons-right', '双右箭头', ['加速', '快进', '推进']],
  ['corner-down-right', '折线右转', ['子步骤', '承接', '延伸']],
  ['move-right', '长右箭头', ['流程', '演进', '方向']],
  ['refresh-cw', '循环刷新', ['闭环', '迭代', '刷新', '持续']],
  ['repeat', '往复循环', ['复用', '重复', '周期']],
  ['rotate-ccw', '回退撤销', ['回滚', '复盘', '重置']],
  ['shuffle', '交叉分流', ['灵活', '随机', '切换']],
  ['undo-2', '撤销返回', ['回退', '返工']],
  ['redo-2', '前进重做', ['推进', '重做']],
  ['git-branch', '分支演进', ['分叉', '并行', '版本']],
  ['git-merge', '汇合收敛', ['合并', '汇总', '融合']],
  ['git-compare-arrows', '双向对比', ['差异', '比较', '对照']],
  ['workflow', '工作流', ['流程', '编排', '节点', '流水线']],
  ['milestone', '路标里程碑', ['阶段', '规划', '节点']],

  // 数据、图表与指标
  ['trending-up', '趋势上升', ['增长', '增益', '向好', '提升']],
  ['trending-down', '趋势下降', ['下降', '降低', '压缩', '收敛']],
  ['chart-column', '柱状图', ['对比', '统计', '指标', 'bar']],
  ['chart-bar', '横向条形图', ['排行', '占比', '对比']],
  ['chart-line', '折线图', ['走势', '趋势', '变化', '曲线']],
  ['chart-pie', '饼图占比', ['比例', '分布', '份额', '构成']],
  ['chart-area', '面积趋势图', ['累计', '走势', '趋势']],
  ['chart-scatter', '散点分布图', ['分布', '聚类', '相关性']],
  ['activity', '波动监控', ['脉搏', '实时', '指标', '监控']],
  ['gauge', '仪表盘', ['性能', '速率', '效率', '评分']],
  ['percent', '百分比', ['比例', '增速', '达成率']],
  ['hash', '编号标签', ['序号', '标签', '话题']],
  ['calculator', '测算评估', ['成本', '预算', '估算', '计算']],
  ['scale', '天平衡量', ['权衡', '平衡', '对比', '取舍']],
  ['sliders-horizontal', '参数调节', ['调优', '配置', '阈值']],
  ['funnel', '漏斗筛选', ['转化', '过滤', '筛选', 'filter']],
  ['list-checks', '清单核对', ['检查项', '验收', '任务清单']],
  ['table', '数据表格', ['清单', '矩阵', '明细表']],

  // 文档、内容与结构
  ['file-text', '文本文档', ['报告', '方案', '说明', '文档']],
  ['file-check', '验收文档', ['定稿', '审批', '归档']],
  ['file-plus', '新建文档', ['新增材料', '提案']],
  ['file-search', '文档检索', ['查找', '审阅', '审计']],
  ['files', '多份文档', ['资料库', '汇总', '合集']],
  ['folder', '文件夹', ['目录', '分类', '项目']],
  ['folder-open', '打开文件夹', ['目录展开', '资源库']],
  ['archive', '归档箱', ['沉淀', '历史', '封存']],
  ['clipboard-list', '任务列表', ['计划', '待办', '调研']],
  ['clipboard-check', '核查完成', ['验收通过', '达标']],
  ['book-open', '知识手册', ['规范', '指南', '学习', '文档']],
  ['notebook-pen', '记录笔记', ['纪要', '编写', '总结']],
  ['newspaper', '资讯简报', ['动态', '周报', '洞察']],
  ['presentation', '演示汇报', ['PPT', '宣讲', '评审', '展示']],
  ['layers', '分层架构', ['层级', '叠加', '架构', '平台']],
  ['layout-grid', '网格布局', ['模块', '全景', '矩阵']],
  ['layout-list', '列表视图', ['条列', '大纲', '结构']],
  ['kanban', '看板进度', ['排期', '进度', '敏捷', '分工']],
  ['panel-left', '分栏界面', ['导航', '结构', '布局']],
  ['blocks', '模块化积木', ['组件', '积木', '扩展', '能力']],

  // 人物、团队与沟通
  ['user', '单人用户', ['角色', '负责人', '客户']],
  ['users', '团队群组', ['协作', '组织', '多人', '客户群']],
  ['user-check', '认证人员', ['专家', '审批人', '确认']],
  ['user-plus', '新增成员', ['招募', '扩编', '新用户']],
  ['building-2', '企业大楼', ['公司', '组织', '园区', '行业']],
  ['briefcase', '商务项目', ['业务', '工作', '案例']],
  ['handshake', '合作共赢', ['协同', '伙伴', '签约', '对接']],
  ['message-square', '对话气泡', ['反馈', '沟通', '评论', '意见']],
  ['message-circle', '讨论交流', ['问答', '聊天', '客服']],
  ['messages-square', '多方讨论', ['评审', '研讨', '会议沟通']],
  ['mail', '邮件通知', ['邮箱', '信件', '触达']],
  ['send', '发送发布', ['提交', '推送', '外发']],
  ['phone', '电话联系', ['语音', '热线', '沟通']],
  ['bell', '消息提醒', ['通知', '预警', '订阅']],
  ['megaphone', '公告宣发', ['推广', '发布', '宣贯']],
  ['share-2', '分享联动', ['传播', '分发', '关联', '节点']],
  ['thumbs-up', '认可点赞', ['好评', '同意', '推荐']],
  ['smile', '满意体验', ['体验', '口碑', '正向']],

  // 时间、目标与效率
  ['clock', '时钟耗时', ['时间', '时延', '周期', '响应']],
  ['timer', '计时效率', ['提速', '倒计时', '耗时']],
  ['hourglass', '等待周期', ['沙漏', '排队', '过程']],
  ['calendar', '日历排期', ['日程', '计划', '时间轴']],
  ['calendar-check', '按期完成', ['节点达成', '如期交付']],
  ['calendar-clock', '时间计划', ['截止日期', '里程碑']],
  ['target', '核心目标', ['靶心', '精准', 'KPI', '聚焦']],
  ['crosshair', '精准定位', ['瞄准', '定位', '聚焦']],
  ['compass', '方向指南', ['战略', '导航', '指引']],
  ['map-pin', '地点定位', ['区域', '站点', '位置']],
  ['route', '路径规划', ['路线图', '旅程', '方案路径']],
  ['rocket', '启动提速', ['上线', '发布', '起飞', '创新']],
  ['zap', '闪电高效', ['极速', '效率', '能量', '即时']],
  ['lightbulb', '灵感创意', ['想法', '思路', '洞察', '方案']],
  ['gem', '核心价值', ['精品', '高价值', '亮点']],
  ['crown', '领先标杆', ['王者', '领先', '旗舰', '最佳实践']],

  // 连接、云端与设备
  ['globe', '全球网络', ['互联网', '生态', '全局', '国际化']],
  ['cloud', '云端服务', ['云计算', '线上', '云平台']],
  ['cloud-upload', '上传云端', ['同步', '发布', '备份']],
  ['cloud-download', '云端获取', ['拉取', '下载', '同步']],
  ['wifi', '无线连接', ['信号', '联网', '无线']],
  ['radio', '无线广播', ['信号覆盖', '发射', '感知']],
  ['signal', '信号强度', ['覆盖', '质量', '格数']],
  ['link', '链接关联', ['连接', '绑定', '打通']],
  ['unlink', '断开解耦', ['解耦', '隔离', '断开']],
  ['lock', '安全锁定', ['加密', '权限', '私密', '保护']],
  ['lock-open', '解锁开放', ['开放', '释放', '权限放开']],
  ['key-round', '密钥关键', ['钥匙', '核心', '权限', '关键点']],
  ['fingerprint-pattern', '身份识别', ['生物识别', '唯一', '鉴权', 'fingerprint']],
  ['laptop', '笔记本电脑', ['办公', '终端', '研发']],
  ['monitor', '桌面大屏', ['展示', '看板', '系统']],
  ['smartphone', '手机移动', ['移动端', '终端', 'App']],
  ['tablet', '平板终端', ['移动展示', '终端']],
  ['server', '服务器节点', ['后台', '主机', '集群', '基础设施']],
  ['database', '数据库存储', ['存储', '仓库', '资料']],
  ['hard-drive', '本地存储', ['磁盘', '硬件', '设备']],

  // 编辑、操作与工具
  ['search', '搜索放大镜', ['查找', '检索', '发现', '洞察']],
  ['zoom-in', '放大聚焦', ['细节', '深挖', '放大']],
  ['zoom-out', '缩小全景', ['全局', '概览', '缩小']],
  ['eye', '查看可见', ['可视化', '透明', '监控', '预览']],
  ['eye-off', '隐藏脱敏', ['隐私', '屏蔽', '脱敏']],
  ['pencil', '编辑修改', ['撰写', '批注', '修订']],
  ['pen-tool', '设计绘制', ['创意', '设计', '绘图']],
  ['copy', '复制复用', ['拷贝', '模板', '复用']],
  ['download', '下载导出', ['导出', '获取', '落地']],
  ['upload', '上传导入', ['导入', '提交', '上报']],
  ['external-link', '外链跳转', ['打开', '跳转', '延伸']],
  ['paperclip', '附件关联', ['回形针', '附带', '材料']],
  ['settings', '系统设置', ['齿轮', '配置', '机制', '运维']],
  ['wrench', '工具修复', ['维修', '调优', '运维', '工具']],
  ['hammer', '构建打造', ['建设', '施工', '打造']],
  ['package', '标准封装', ['组件包', '交付物', '产品']],
  ['box', '模块盒子', ['容器', '单元', '基础块']],
  ['tag', '分类标签', ['价格', '属性', '标记']],
  ['trash-2', '清理删除', ['淘汰', '清理', '下线']],
  ['puzzle', '生态拼图', ['集成', '插件', '适配', '协同']],
];

function main() {
  const pkgDir = process.argv[2] ? path.resolve(process.argv[2]) : '';
  if (!pkgDir || !fs.existsSync(path.join(pkgDir, 'icons'))) {
    console.error('Usage: node scripts/build-lucide-icons.js <lucide-static/package>');
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const iconsDir = path.join(pkgDir, 'icons');
  const outIcons = [];
  const seenSlug = new Set();
  const seenName = new Set();
  const missing = [];

  for (const [slug, name, extraKw] of CATALOG) {
    if (seenSlug.has(slug)) throw new Error(`Duplicate slug: ${slug}`);
    if (seenName.has(name)) throw new Error(`Duplicate Chinese name: ${name}`);
    seenSlug.add(slug); seenName.add(name);
    const svgPath = path.join(iconsDir, `${slug}.svg`);
    if (!fs.existsSync(svgPath)) {
      missing.push(slug);
      continue;
    }
    const svg = fs.readFileSync(svgPath, 'utf8');
    const d = svgToNormalizedPath(svg, slug);
    const slugTokens = slug.split('-').filter(Boolean);
    const keywords = [...new Set([slug, ...slugTokens, ...(extraKw || [])])];
    outIcons.push({ id: slug, name, keywords, d });
  }

  if (missing.length) {
    console.error('Missing Lucide slugs in package:', missing.join(', '));
    process.exit(2);
  }

  const output = {
    source: 'Lucide',
    version: pkg.version || '1.91.0',
    license: 'ISC / MIT (Feather)',
    licenseNotice: 'Icons derived from Lucide (https://lucide.dev), Copyright (c) Lucide Icons and Contributors (ISC License), with Feather-derived icons Copyright (c) Cole Bemis (MIT License).',
    category: '现代图标',
    strokeColor: '1F2329',
    icons: outIcons,
  };
  const outFile = path.resolve(__dirname, '../core/company-assistant/ppt-lucide-icons.json');
  fs.writeFileSync(outFile, JSON.stringify(output), 'utf8');
  const bytes = fs.statSync(outFile).size;
  console.log(JSON.stringify({ ok: true, count: outIcons.length, version: output.version, bytes, outFile }, null, 2));
}

main();
