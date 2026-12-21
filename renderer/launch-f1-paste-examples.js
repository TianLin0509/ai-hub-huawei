'use strict';
// 启动中心 F1 · 连接管理「添加来源」的粘贴示例（2026-12-10：给新用户一眼能看懂的示例）。
// 四种最常见的写法：部门通知原文、只有一串 Key、环境变量、curl 命令。全部是假数据：
// Key 用 sk-xxxxxxxx 加 4 位尾巴占位（sk- 后 12 位：够识别下限，低于仓库里各处密钥识别与脱敏规则的 16/20/24 位门槛），地址用 api.example.com，不出现真实 Key 或公司域名。
// 「它会识别出」不手写：点中示例时才用 launch-f1-paste.js 的同一套识别函数现场跑一遍，示例与真实行为永远一致。
// 示例只做演示：不发请求、不写配置、不进粘贴框。

const paste = require('./launch-f1-paste');

// 示例原文按界面语言各备一份（英文界面下照样能被同一套识别规则认出来，单测逐条核对两种语言结果一致）。
const EXAMPLES = [
  {
    id: 'notice', label: '部门通知',
    zh: [
      '各位好，部门 API 已开通：', // i18n-ignore：用户数据示例，按原文展示，英文界面另用 en 版
      'Key：sk-xxxxxxxx1234',
      '推荐模型：glm-4.6', // i18n-ignore：用户数据示例
    ].join('\n'),
    en: [
      'Hi all, the department API is ready:',
      'Key: sk-xxxxxxxx1234',
      'Recommended model: glm-4.6',
    ].join('\n'),
  },
  { id: 'key', label: '只有一串 Key', zh: 'sk-xxxxxxxx5678', en: 'sk-xxxxxxxx5678' },
  {
    id: 'env', label: '环境变量',
    zh: [
      'export OPENAI_BASE_URL=https://api.example.com/v1',
      'export OPENAI_API_KEY=sk-xxxxxxxx9abc',
      'export OPENAI_MODEL=qwen3-coder-plus',
    ].join('\n'),
  },
  {
    id: 'curl', label: 'curl 命令',
    zh: [
      'curl https://api.example.com/v1/chat/completions \\',
      '  -H "Authorization: Bearer sk-xxxxxxxxdef0" \\',
      '  -d \'{"model": "deepseek-chat", "messages": []}\'',
    ].join('\n'),
  },
];

function exampleText(ex, lang = 'zh') {
  return (lang === 'en' && ex.en) || ex.zh;
}

// 点中某个示例时调用：返回原文和真实识别结果。defaultHost 与粘贴识别时传的一致。
function describeExample(id, { lang = 'zh', defaultHost, defaultURL = '' } = {}) {
  const ex = EXAMPLES.find(e => e.id === id);
  if (!ex) return null;
  const text = exampleText(ex, lang);
  const r = paste.parsePastedSource(text, defaultHost == null ? (defaultURL ? { defaultURL } : undefined) : { defaultHost, defaultURL });
  return { id: ex.id, label: ex.label, text, key: r.key, keyMasked: paste.maskKey(r.key), url: r.url, model: r.model, kind: r.kind, problems: r.problems };
}

module.exports = { EXAMPLES, exampleText, describeExample };
