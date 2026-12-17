'use strict';
// 启动中心 F1 · 连接管理「整段粘贴识别」：部门通知、自建服务、环境变量、curl、JSON、截断与打码等真实样例。
const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePastedSource, maskKey } = require('../renderer/launch-f1-paste');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');


test('URL 中的账号与参数不能当钥匙或模型导入，模型系列域名也不当模型名', () => {
  for (const url of [`https://user:${K1}@api.example/v1`, `https://api.example/v1?key=${K1}`, 'https://api.example/v1#fragment']) {
    const r = parsePastedSource(url);
    assert.equal(r.url, ''); assert.equal(r.key, ''); assert.ok(codes(r).includes('url_invalid'));
  }
  const r = parsePastedSource(`https://qwen.team.example/v1\n${K1}-claude-secret`);
  assert.equal(r.model, ''); assert.equal(r.key, K1 + '-claude-secret');
});

test('两把存在前缀关系的钥匙也需确认，同一地址的多个端点按一个服务处理', () => {
  const r = parsePastedSource(`https://api.example/v1\nhttps://api.example/v1/models\napi_key=${K1}\napi_key=${K1}abc`);
  assert.deepEqual(codes(r), ['multiple_keys']); assert.equal(r.url, 'https://api.example/v1');
});
const GW = DEFAULT_BASE_URL.replace(/\/+$/, '');
const GW_HOST = new URL(GW).host;
const K1 = ['sk', 'Ab3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1f'].join('-'); // 假 key，运行时拼接（防公开审计误报）
const K2 = ['sk', 'Zz9yX8wV7uT6sR5qP4oN3mL2kJ1iH0gF9eD8cB7aZ6yX5w'].join('-'); // 假 key，运行时拼接（防公开审计误报）
const codes = r => r.problems.map(p => p.code);

const CASES = [
  ['部门通知（中文冒号、多行）', `各位好，部门 API 已开通：\n地址：${GW}\nkey：${K1}\n推荐模型：GLM-5.2-WX`, { key: K1, url: GW, model: 'GLM-5.2-WX', kind: 'dept' }],
  ['部门通知（只有 key 和模型，没写地址）', `部门 key 发一下：${K1}，模型用 DeepSeek-V3.2`, { key: K1, url: '', model: 'DeepSeek-V3.2', kind: null }],
  ['只有 key', K1, { key: K1, url: '', model: '', kind: null }],
  ['只有 key（前后空格换行）', `\n\n   ${K1}   \n`, { key: K1, kind: null }],
  ['自建服务（中文冒号）', `团队自建 Qwen 服务\n地址：https://qwen.team.example/v1\nkey：${K2}\n模型：qwen3-coder-plus`, { key: K2, url: 'https://qwen.team.example/v1', model: 'qwen3-coder-plus', kind: 'own' }],
  ['自建服务（全角冒号与全角括号）', `服务地址：http://10.1.2.3:8000/v1（内网）\nAPI Key：${K2}\n默认模型：Qwen3-32B`, { key: K2, url: 'http://10.1.2.3:8000/v1', model: 'Qwen3-32B', kind: 'own' }],
  ['环境变量（OPENAI_*）', `export OPENAI_BASE_URL=https://llm.lab.example/v1\nexport OPENAI_API_KEY=${K2}\nexport OPENAI_MODEL=glm-4.6`, { key: K2, url: 'https://llm.lab.example/v1', model: 'glm-4.6', kind: 'own' }],
  ['环境变量（Windows set + 引号）', `set OPENAI_API_KEY="${K1}"\nset OPENAI_BASE_URL="${GW}"`, { key: K1, url: GW, kind: 'dept' }],
  ['Anthropic 环境变量', `ANTHROPIC_BASE_URL=https://claude-proxy.team.example\nANTHROPIC_AUTH_TOKEN=${K2}\nANTHROPIC_MODEL=claude-sonnet-4`, { key: K2, url: 'https://claude-proxy.team.example', model: 'claude-sonnet-4', kind: 'own' }],
  ['curl 命令（Authorization: Bearer，地址带 /chat/completions）', `curl https://api.team.example/v1/chat/completions \\\n  -H "Authorization: Bearer ${K2}" \\\n  -d '{"model": "deepseek-chat", "messages": []}'`, { key: K2, url: 'https://api.team.example/v1', model: 'deepseek-chat', kind: 'own' }],
  ['curl 到部门网关', `curl ${GW}/chat/completions -H "Authorization: Bearer ${K1}" -d '{"model":"GLM-5.2-WX"}'`, { key: K1, url: GW, model: 'GLM-5.2-WX', kind: 'dept' }],
  ['Bearer 令牌不带 sk- 前缀', `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdefghijkl\nbase_url: https://gpu.team.example/v1`, { key: 'eyJhbGciOiJIUzI1NiJ9abcdefghijkl', url: 'https://gpu.team.example/v1', kind: 'own' }],
  ['JSON 片段', `{\n  "base_url": "https://vllm.team.example/v1",\n  "api_key": "${K2}",\n  "model": "Qwen2.5-72B-Instruct"\n}`, { key: K2, url: 'https://vllm.team.example/v1', model: 'Qwen2.5-72B-Instruct', kind: 'own' }],
  ['JSON 片段（驼峰 apiKey、无 sk- 前缀）', `{"baseURL":"https://x.team.example/v1","apiKey":"0123456789abcdef0123456789abcdef"}`, { key: '0123456789abcdef0123456789abcdef', url: 'https://x.team.example/v1', kind: 'own' }],
  ['带中文引号', `key 是“${K1}”，地址“${GW}”`, { key: K1, url: GW, kind: 'dept' }],
  ['带英文单引号', `api_key='${K2}' base_url='https://a.team.example/v1'`, { key: K2, url: 'https://a.team.example/v1', kind: 'own' }],
  ['句末中文句号紧跟 key', `你的 key 是 ${K1}。有问题找我。`, { key: K1, kind: null }],
  ['地址末尾带句号和逗号', `地址 https://b.team.example/v1。key ${K2}，模型 kimi-k2`, { key: K2, url: 'https://b.team.example/v1', model: 'kimi-k2', kind: 'own' }],
  ['地址没写协议', `地址 llm.team.example/v1\nkey: ${K2}`, { key: K2, url: 'https://llm.team.example/v1', kind: 'own' }],
  ['全角字母与数字', `ｋｅｙ：${K1}`, { key: K1, kind: null }],
  ['部门网关地址带末尾斜杠', `${GW}/\n${K1}`, { key: K1, url: GW, kind: 'dept' }],
];

for (const [name, text, want] of CASES) {
  test(`识别：${name}`, () => {
    const r = parsePastedSource(text);
    for (const [k, v] of Object.entries(want)) assert.equal(r[k], v, `${k}：${JSON.stringify(r)}`);
    assert.deepEqual(codes(r), want.kind === null ? ['need_url'] : [], `不该有问题：${JSON.stringify(r.problems)}`);
  });
}

test('无效：没有 key，只给出提示，kind 为空', () => {
  const r = parsePastedSource('部门 API 已开通，地址稍后发');
  assert.equal(r.key, ''); assert.equal(r.kind, null); assert.deepEqual(codes(r), ['no_key']);
  assert.match(r.problems[0].message, /未识别到 API Key/);
});
test('无效：空内容', () => {
  const r = parsePastedSource('');
  assert.equal(r.kind, null); assert.deepEqual(codes(r), ['no_key']);
});
test('截断：key 打码（sk-…末 4 位）不能用', () => {
  const r = parsePastedSource('已保存 · 连接正常 · sk-…8f2a');
  assert.equal(r.key, ''); assert.equal(r.kind, null); assert.deepEqual(codes(r), ['key_masked']);
});
test('截断：key 中间被星号打码', () => {
  const r = parsePastedSource('key: sk-Ab3d****************xY5z');
  assert.equal(r.kind, null); assert.deepEqual(codes(r), ['key_masked']);
});
test('截断：key 太短，判定为复制不全', () => {
  const r = parsePastedSource('key: sk-abc123');
  assert.equal(r.kind, null); assert.ok(codes(r).includes('key_short'));
});
test('多个 key：请用户明确指定一把', () => {
  const r = parsePastedSource(`旧的：${K1}\n新的：${K2}`);
  assert.equal(r.key, ''); assert.equal(r.kind, null); assert.deepEqual(codes(r), ['multiple_keys']);
});
test('同一个 key 出现两次（Bearer + 环境变量）不算多个', () => {
  const r = parsePastedSource(`OPENAI_API_KEY=${K2}\ncurl -H "Authorization: Bearer ${K2}" https://c.team.example/v1/models`);
  assert.equal(r.key, K2); assert.deepEqual(codes(r), []); assert.equal(r.url, 'https://c.team.example/v1');
});
test('多个地址：即使有标签也要明确选择接收地址', () => {
  const r = parsePastedSource(`文档见 https://wiki.team.example/page/123\nbase_url: https://api.team.example/v1\nkey ${K2}`);
  assert.equal(r.url, ''); assert.deepEqual(codes(r), ['multiple_urls']);
  assert.deepEqual(r.urls, ['https://wiki.team.example/page/123', 'https://api.team.example/v1']);
});
test('部门判断用默认网关常量：同主机不同路径也算部门', () => {
  const r = parsePastedSource(`${new URL(GW).origin}/v1\n${K1}`);
  assert.equal(r.kind, 'dept');
  assert.equal(parsePastedSource(`https://${GW_HOST}.evil.example/v1 ${K1}`).kind, 'own', '只看完整主机名，前缀相同不算');
});
test('models.* 这类主机名不会被当成模型标签', () => {
  const r = parsePastedSource(`地址 https://models.team.example/v1 key ${K2}`);
  assert.equal(r.model, '');
});
test('maskKey 只露末 4 位', () => {
  assert.equal(maskKey(K1), 'sk-…' + K1.slice(-4));
  assert.equal(maskKey('0123456789abcdef'), '…cdef');
  assert.equal(maskKey(''), '');
});
