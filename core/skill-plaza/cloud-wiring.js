'use strict';
// 超级广场接线（2026-12-09）：只有公司版（distribution.target === 'company'）才接全公司官方市场；
// 社区版、个人版返回空对象，技能广场保持原来的干净通用行为。
// 单机可设 CLAUDE_HUB_SKILL_PLAZA_CLOUD=0 关掉；隔离测试可设 =1 打开（必须同时有隔离数据目录）。
function cloudEnabled(env = process.env, distribution = require('../distribution')) {
  if (env.CLAUDE_HUB_SKILL_PLAZA_CLOUD === '0') return false;
  if (env.CLAUDE_HUB_SKILL_PLAZA_CLOUD === '1' && env.CLAUDE_HUB_DATA_DIR) return true;
  return distribution.target === 'company';
}

// 怠速零开销：Hub 启动时只交出一个工厂函数，不加载官方市场模块、不建对象、不联网；
// 用户第一次打开 Skill 角或技能广场（skill-plaza:list 等 IPC）时才 require 并创建。
function wire({ dataDir, homeDir, center, env = process.env } = {}) {
  if (!cloudEnabled(env)) return {};
  return {
    cloudFactory: () => {
      const { AgentCenterCloud, AgcInstaller } = require('./agentcenter-cloud');
      const domain = () => { try { return require('../company-domain').knownDomain(dataDir).domain || ''; } catch { return ''; } };
      const log = msg => console.log('[skill-plaza-cloud] ' + msg);
      return { cloud: new AgentCenterCloud({ dataDir, domain, center, log }), agc: new AgcInstaller({ dataDir, homeDir, domain, log }) };
    },
  };
}

module.exports = { cloudEnabled, wire };
