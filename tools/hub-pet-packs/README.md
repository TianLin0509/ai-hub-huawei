# 下载形象包（桌宠）发布源文件

这里放的是线上「下载形象」的包和目录，客户端从 core/hub-pet/role-packs.js 的 SOURCES 下载。本目录不进安装包。

- `catalog.json`：顶层 version 必须随任一包升级而升高（客户端在多源里取顶层版本最高的目录）。
- `<id>-<version>.json`：形象包。旧版本文件在服务器上保留不删，客户端只按 catalog 里列的版本下载。
- 1.1.0（2026-11-17）：兔子、柴犬、仓鼠、玄凤补了打字 5 帧、待机 5 段小动作（各 5 帧），开心/睡觉重画高清，每帧 400 像素。
- 1.2.0（2026-11-18）：新增拟人形象鲸鱼娘（19-whale-maid）、Claude 娘（21-claude-girl）、GPT 娘（23-gpt-girl），目录顶层升到 1.2.0，原 4 个形象不变。
  三个包的 meta.credit 带作者、协议、作者原话、改动说明与 CC BY-NC-SA 4.0 协议全文，设置页卡片上「形象来源与授权」可看；目录条目的 credit 是一句话署名，没下载时显示。
  这三个形象不可商用，公开渠道分发时须保留署名；鲸鱼娘另须附 https://github.com/PC2005-cloud/dsh-pet 。
- 1.3.0（2026-12-11 桌宠三期）：鲸鱼娘改为随程序自带（renderer/assets/hub-pet/19-whale-maid，新装默认形象），目录里不再列它；
  Claude、GPT 换成 ai-pet-7in1 补全动作的新包（GPT 由立牌换成同一白龙设计的动画版），新增 Gemini（25-gemini）、Kimi（27-kimi）、GLM（29-glm）、Grok（31-grok）；
  显示名去掉「娘」字。每包 9 段序列：typing、idle-life、happy、tired、sleep、drag、walk、wave、think（不满 25 帧的空格写进 meta.clipped），
  meta.walkFaces 标走路序列朝向（left＝朝左画，往右走时渲染端翻转；front＝正面横着走，不翻）。单包约 4.5–5 MB。
  1.2.0 的三个旧包文件保留不删：还没升级的客户端照旧按自己带的 1.2.0 目录去内源 pet-role-1.2.0 下载。
  帧取自上游钉死提交的透明动画（ai-pet-7in1 08f2c6f3、dsh-pet fb38ce62），每帧按待机帧统一缩放落脚。
- 发布前跑 `node --test tests/unit-hub-pet-role-packs-v110.test.js tests/unit-hub-pet-role-packs-r49b.test.js tests/unit-hub-pet-avatars-p3-1211.test.js`（字节数、哈希、帧规格、署名）。
- 上传顺序：先传包、核对哈希，最后换 catalog.json。阿里云 me. 改完后 dl. 约 5 分钟内自动同步，公司内源由组件同步按包版本补建（pet-role-<版本>）；公开版另传公开版仓库的 hub-pet-v1 release。
