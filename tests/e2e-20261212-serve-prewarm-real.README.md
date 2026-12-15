# 代跑说明：卡片 serve 预热真机探针（任务 F，m17，给发版 m1）

1. 前提：候选便携包 zip（含本分支 perf/20261212-2c758833-serve-prewarm），机器装着 CodeAgent 且 `~/.cac` 已登录；可用内存 ≥2 GB、不是轻载档位（否则预热按设计跳过）。
2. 在本分支检出目录跑（只读真实 `~/.cac`，隔离数据目录，不碰生产 Hub，约 8–12 分钟）：
   `node tests/e2e-20261212-serve-prewarm-real.js --zip <候选包.zip> --out <run目录> --port 19793`
   已解包时把 `--zip` 换成 `--exe "<解包目录>\AI Hub Community.exe"`。
3. 只取回 stdout 最后一行 `PREWARM_DIGEST {...}`（≤3 KB）；完整 `report.json`、`hub-stdout.log` 留在 run 目录。
4. 看这几项（全满足 `ok:true`）：
   - `A.ready` 为 true，`A.readyMs` 是预热就绪耗时，`A.firstServeMs` 是打开启动中心到 serve 进程出现；
   - `A.peakMb` 是预热 serve 进程树内存，`A.reclaimedAfterSec` 是关掉启动中心后多久回收（预期 60–70 秒）；
   - `B.reused` 为 true：点「创建会话」后 serve pid 与预热那台相同、没多起一台，`B.openMs` 是建卡片到连上的耗时；
   - `sessions` 3 个都 `answered:true`，`serveCountEnd` 为 1；`warn`/`warnTop` 看告警行；`leftovers` 为空。
5. `A.line` 是「预热跳过：<原因>」时不算探针失败，回报原因即可（low-memory、low-tier、pool-uncertain、not-installed、not-logged-in、session-env 等）。
