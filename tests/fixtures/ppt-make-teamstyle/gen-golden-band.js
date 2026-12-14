'use strict';
// 两端渐隐栏头团队素材款（梯形标题带）的两份金标准。生成时用 git 取旧引擎，运行时单测只读这里写出的 json，不再取提交：
//   golden-teamroof-80b6bbb01.json：屋顶栏头团队素材款第一批交付的引擎，teamRoof 打开。证明「不开 teamBand、开着 teamRoof 时与第一批相同」
//     （两个都不开的情况由 golden-v5.6.334.json 管）。
//   golden-teamband-009a9ec1e.json：梯形标题带两家审过的那一版引擎（调节值固定 60000），teamBand 打开，teamRoof 不开、开各一份。
//     证明「常规栏头与评审过的那一版相同」。
// 用例与 golden-v5.6.334.json 相同（23 骨架 × 示意/交付、23 页整套、旧写法、主题混排，共 50 个，另加只有手选素材的页）；
// 每份只存包内各文件内容的摘要、每页摘要、报告摘要和整份字节的摘要（整份字节只在压缩库版本相同时比），不存整包。
// 用法（需要保留完整历史的检出）：node tests/fixtures/ppt-make-teamstyle/gen-golden-band.js
// 生成时核对：提交号能解析成下面写死的完整提交号；git show 取出的引擎摘要与写死的摘要一致。
const fs = require('fs'), os = require('os'), path = require('path');
const G = require('./gen-golden');

// engineSha256：git show 取出的引擎原始字节的 SHA-256
const SOURCES = {
  teamroof: { commit: '80b6bbb013ddcb6853524574f51d3117fe84f23a', engineSha256: '6f321b3c2b2bb850fedbe59996bfbe3a9533da2fecfbc8ba1657679c0e4f0160', file: 'golden-teamroof-80b6bbb01.json', variants: { teamRoof: { teamRoof: true } } },
  teamband: { commit: '009a9ec1eae3e23dc03722d3ea48b027eb32ae14', engineSha256: 'a5b6ce4d966eb9fa267649599f03d21e5d82937f113d87e0208d85dce0c1c134', file: 'golden-teamband-009a9ec1e.json', variants: { teamBand: { teamBand: true }, teamRoofTeamBand: { teamRoof: true, teamBand: true } } },
};

function generate(key) {
  const s = SOURCES[key];
  const full = G.git(['rev-parse', `${s.commit}^{commit}`]).toString().trim();
  if (full !== s.commit) throw new Error(`${s.commit} 解析成 ${full}`);
  const src = G.git(['show', `${s.commit}:${G.ENGINE}`]);
  if (G.sha(src) !== s.engineSha256) throw new Error(`${s.commit} 的引擎摘要 ${G.sha(src)} 与写死的 ${s.engineSha256} 不同`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `golden-${key}-`));
  try {
    const f = path.join(dir, 'ppt-make-engine.js');
    fs.writeFileSync(f, src);
    const engine = require(f);
    const sk = G.baseSkeletons(), cases = G.cases(sk);
    const variants = {};
    for (const [name, extra] of Object.entries(s.variants)) {
      variants[name] = {
        options: extra,
        golden: Object.fromEntries(Object.entries(cases).map(([k, [spec, opts]]) => [k, G.digest(engine.build(spec, { ...opts, ...extra }))])),
        pure: G.digest(engine.build(G.PURE, { ...G.PURE_OPTS(), ...extra })),
      };
    }
    const record = { commit: s.commit, engineFile: G.ENGINE, engineSha256: s.engineSha256, skeletonsFrom: G.COMMIT, skeletons: Object.keys(sk).length, cases: Object.keys(cases).length, node: process.version, zlib: process.versions.zlib, generatedAt: new Date().toISOString().slice(0, 10), variants };
    fs.writeFileSync(path.join(__dirname, s.file), JSON.stringify(record, null, 1) + '\n');
    console.log(`${s.file}：用例 ${record.cases} 个 × ${Object.keys(variants).length} 种开关；引擎摘要 ${s.engineSha256.slice(0, 16)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
if (require.main === module) for (const key of Object.keys(SOURCES)) generate(key);
module.exports = { SOURCES };
