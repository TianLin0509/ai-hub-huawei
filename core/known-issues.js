'use strict';
// 已知问题表（5.5.24 产品负责人拍板）：错误卡命中已知问题时，在标题下直接给「已知解法」，能一键做的配主按钮。
// 数据驱动：加一条就是往 KNOWN_ISSUES 里加一项；每条都注明代码里的文案依据，不凭空写。
//   areas：只在这些功能区匹配（不写 = 任何功能区）；test：匹配 标题 + 原始报错 的正则；
//   fix：一两句话的解法（可以是函数，拿到正则匹配结果，比如端口号）；action：一键动作 { label, act }，
//   act 以 known: 开头，由 renderer/hub-error-card.js 统一处理。
// 顺序就是优先级：更具体的排前面（证书被拦截排在「被公司网络拦截」前）。
// 只管「给出解法」，不改原有的报错流程；认不出的不硬套。

const CLI_NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', kimi: 'Kimi Code' };
const CLI_IDS = { 'claude code': 'claude', codex: 'codex', 'gemini cli': 'gemini', 'kimi code': 'kimi' };
function cliMissingId(m) {
  if (m[1]) return CLI_IDS[m[1].toLowerCase()] || '';
  return String(m[2] || m[3] || m[4] || '').toLowerCase();
}
function cliMissingName(m) { return m[1] || CLI_NAMES[cliMissingId(m)] || 'CLI'; }

// Windows 崩溃退出码 → 「0xC0000005 内存访问违例」这类写法（codeagent-crashed 用）。
function crashHex(code) {
  const n = Number(code); const u = n < 0 ? n + 0x100000000 : n;
  const name = { 0xC0000005: ' 内存访问违例', 0xC0000409: ' 栈缓冲区溢出', 0xC00000FD: ' 栈溢出', 0xC000001D: ' 非法指令',
    0xC0000374: ' 堆损坏', 0xC0000135: ' 缺少运行库 DLL', 0xC0000142: ' 运行库初始化失败' }[u] || '';
  return '0x' + u.toString(16).toUpperCase() + name;
}
// 公司版才有免费模型（w3 一键领取，网关只在公司内网可达）；公开版的按钮仍是「打开自有 API」。
function freeModelOffered() { try { return require('./distribution').target === 'company'; } catch { return false; } }
const USE_FREE = Object.freeze({ label: '改用免费模型继续', act: 'known:use-free-model' });

const KNOWN_ISSUES = [
  // 终端输入框里还留着没发出去的字（renderer/renderer.js、renderer/composer-codeagent-input.js「终端输入框未能清空，请到终端确认后再发送」；
  // core/group-chat-watcher.js「终端输入行已有内容或尚未确认空白，请先在终端处理」）。同事反馈不知道「终端」在哪（2026-11-19）：
  // 按钮直接切到这个会话的后台终端。
  { id: 'terminal-input-residual',
    test: /终端输入框未能清空|终端输入行已有内容|终端消息未清空/,
    title: '终端里还有没发出去的字',
    fix: '点「去后台」切到这个会话的后台终端，看一眼输入行：没用的字按退格删掉，或按回车把它发出去；处理完回到卡片再发送。',
    action: { label: '去后台', act: 'known:open-backstage' } },
  // DSH 没配套装好（2026-11-17 起分情况讲，core/dsh-cli-profile.js describeRuntimeIssue）：只装了桌面版的单独讲清「桌面版不是终端版」。
  // 一键修复默认装 Hub 自管的运行环境、不改全局 npm；「装到我的全局 npm」才按界面包要求配套装进用户自己的目录。
  { id: 'dsh-package-mismatch',
    test: /(?:Cannot find|ERR_MODULE_NOT_FOUND|missing|未找到|找不到)[^\n]{0,180}(?:dsh-user-questions|dsh-llm-pi-ai)|DSH CLI 终端运行环境(?:不完整|.*请先安装)|找到了 DSH 桌面版[^\n]*桌面版不是终端版|请先安装 DSH CLI 终端运行环境|DSH 需要本机的 Node\.js 22/i,
    // 完全没装、缺 Node.js 22（2026-12-11 D3）同样一键装：DSH 组件声明要 Node，没有时安装器一并装上。
    title: m => /卡片会话直接用它/.test(m.input) ? '后台终端还缺配套的界面包' : /桌面版不是终端版/.test(m.input) ? '装的是 DSH 桌面版，Hub 要用终端版' : /没找到 DSH|Node\.js 22/.test(m.input) ? 'DSH 没装好，会话起不来' : 'DSH 与终端界面包没有配套装好',
    fix: m => /卡片会话直接用它/.test(m.input)
      ? '你自己装的 DSH 已经认出，卡片会话直接用它，不受影响。只有后台终端要多一个终端界面包：点「一键补齐」由 Hub 另装配套的一份（约 1 分钟），不动你装的 DSH。'
      : /桌面版不是终端版/.test(m.input)
      ? '桌面版的核心封在桌面程序里、也不带终端界面包（TUI），Hub 借用不了；你的桌面版照常可用。点「一键安装终端版」由 Hub 装一份自管的终端运行环境（约 1 分钟，不改全局 npm），装好后重新新建会话。'
      : '点「一键修复 DSH」：Hub 装一份自管的运行环境，按 @deepseek-harness-tui/dsh-tui 要求配套 @deepseek-ai/dsh 及同代插件（约 1 分钟，不改你的全局 npm），装好后重新新建会话。想装进自己的 npm 全局目录就点「装到我的全局 npm」。',
    action: { label: '一键修复 DSH', act: 'known:dsh-repair' },
    actionLabel: m => /卡片会话直接用它/.test(m.input) ? '一键补齐' : /桌面版不是终端版/.test(m.input) ? '一键安装终端版' : null,
    more: [{ label: '装到我的全局 npm', act: 'known:dsh-repair-global' }] },
  { id: 'welink-proxy-unreachable', areas: ['welink', 'hub-alert', 'notice', 'toast'],
    // 排在登录过期前面：自动续期因连不上代理失败时，提示同时含「自动续期没成功」和「连不上公司代理」，要给打开代理设置。
    // 正则与 core/company-assistant/welink.js LOGIN_CAUSES proxy 保持一致：扫码登录时 welink-cli 报「Could not connect to server (code=7) … Failed to connect to proxy.corp.example」。
    test: /连不上公司代理|Failed\s+to\s+connect\s+to\s+\S*proxy\S*|Could(?:\s+not|n'?t)\s+connect\s+to\s+(?:server|proxy)[^\r\n]*proxy|\bcode\s*=\s*7\b[^\r\n]*proxy|proxy[^\r\n]*\bcode\s*=\s*7\b/i,
    title: '连不上公司代理，WeLink 登录发不出去',
    fix: 'code=7 表示这台电脑连不上公司代理，和 WeLink 账号无关。先确认在公司内网（在家先连公司 VPN），再到助理页点「重新获取二维码」；仍不行，打开 Windows 代理设置核对代理地址。',
    action: { label: '打开代理设置', act: 'known:open-proxy-settings' } },
  { id: 'welink-login-expired', areas: ['welink', 'hub-alert', 'notice', 'toast'],
    // core/company-assistant/welink.js「WeLink 登录已过期，Hub 正在自动续期」、service.js「WeLink 没登录或登录过期」、phone.js 同句。
    test: /WeLink\s*(?:没登录或)?登录(?:已)?过期|自动续期没成功|needs-scan/i,
    title: 'WeLink 登录过期了',
    fix: '用手机 WeLink 扫码重新登录一次；登录后助理会自动接着取数，已有内容不会丢。',
    action: { label: '扫码登录', act: 'known:welink-login' } },
  { id: 'codeagent-missing', areas: ['codeagent', 'session-create'],
    // core/community-provider.js「未找到 ${name} CLI」，renderer/codeagent-setup.js「CodeAgent 未安装」。
    test: /未找到\s*CodeAgent\s*CLI|CodeAgent\s*未安装/i,
    title: '这台电脑上没找到 CodeAgent',
    fix: '点「一键安装」：Hub 用官方安装包静默安装（Windows 会弹一次管理员确认）；本机没有安装包时会打开官方下载页，点下载后自动接着装。装在自定义位置的，到「Token」页「连接与安装」点 CodeAgent 旁的「安装」，在弹窗里点「手动选择…」。',
    action: { label: '一键安装', act: 'known:codeagent-oneclick' },
    more: [{ label: '改用 Claude Code（公司模型）', act: 'known:switch-claude-proxy' }] },
  { id: 'codeagent-outdated', areas: ['codeagent'],
    // core/codeagent-version-check.js 门槛 1.2615.02.01；renderer/codeagent-version-notice.js「CodeAgent 版本较旧，卡片视图可能显示不出回答」。
    test: /CodeAgent\s*版本(?:较旧|过旧|太旧)|codeagent[^\n]{0,40}(?:outdated|too old)/i,
    title: 'CodeAgent 版本太旧',
    fix: '点「一键升级」：Hub 在后台运行 codeagent update，不弹命令行窗口；升级失败时会打开官方下载页让你下载重装。',
    action: { label: '一键升级', act: 'known:codeagent-upgrade' } },
  { id: 'cli-missing',
    // core/community-provider.js「未找到 Claude Code CLI。请到「账号」页「连接与安装」安装 …」；
    // core/group-chat-watcher.js 发送时终端停在 PowerShell「找不到命令」上（反馈 08441c2e）；
    // PowerShell 原文：中文「无法将“claude”项识别为 cmdlet…」、英文「The term 'claude' is not recognized…」、
    // 两种语言共有的「ObjectNotFound: (claude:String) [], CommandNotFoundException」（写成绝对路径时括号里是完整路径）。
    test: /未找到\s*(Claude Code|Codex|Gemini CLI|Kimi Code)\s*CLI|无法将\s*["“]?(claude|codex|gemini|kimi)["”]?\s*项识别|The term\s+'(claude|codex|gemini|kimi)'\s+is not recognized|\((?:[^()\n]*[\\/])?(claude|codex|gemini|kimi)(?:\.exe|\.cmd)?:String\)[^\n]*CommandNotFoundException/i,
    title: m => `这台电脑上没找到 ${cliMissingName(m)}`,
    fix: (m, area) => {
      const name = cliMissingName(m), id = cliMissingId(m);
      // 新建会话时报的：会话根本没建起来，没有「重启」可点，只给安装这一步。
      if (area === 'session-create' && (id === 'claude' || id === 'codex')) return `这台电脑上还没有 ${name}，会话没有建起来。点「一键安装 ${name}」（Hub 自管的一份，约 1 分钟，不改你已有的安装），装好后再点「创建会话」。`;
      // Kimi 有 Hub 自管的组件包（2026-12-11 审查 P0-3）：和 Claude / Codex 一样一键装，装好自动重试。
      if (id === 'kimi') return `这台电脑上没找到 ${name}，会话没有起来、消息没有发出去。点「一键补装 ${name}」：从公司内源装进 Hub 自己的目录（约 1 分钟，缺 Git 时一并装上，不改你已有的安装），装好后自动重试。`;
      return (id === 'claude' || id === 'codex')
        ? `终端里找不到 ${name} 的程序，CLI 没启动起来，消息没有发出去。先在会话上点「重启」再试（Hub 会按检测到的完整路径启动）；还不行就点「一键安装 ${name}」（Hub 自管的一份，约 1 分钟，不改你已有的安装），装好后重启会话。`
        : `到 Token 页「部门 API」装好 ${name}，回到新建会话点「重新检测」，再到「Token」页登录。`;
    },
    action: m => {
      const id = cliMissingId(m);
      if (id === 'kimi') return { label: `一键补装 ${cliMissingName(m)}`, act: 'known:cli-install:kimi' };
      return id === 'claude' || id === 'codex' ? { label: `一键安装 ${cliMissingName(m)}`, act: `known:cli-install:${id}` } : null;
    } },
  // 千问、Kimi 起不来（2026-12-11 D3：缺 Qwen Code / Node.js 22，或没装 Kimi Code、版本太旧）：报错旁边一键补装，装 Hub 自管的一份。
  // 原文：core/qwen-acp-profile.js QWEN_MISSING / QWEN_NO_NODE，core/kimi-acp-profile.js「没有找到 Kimi Code」/ KIMI_OUTDATED。
  { id: 'harness-missing',
    // 2026-12-12：公司版 ZCode 也走这里（core/zcode-acp-profile.js ZCODE_MISSING / ZCODE_NO_NODE）。
    test: /没有找到 (Qwen Code|Kimi Code|ZCode)|(Qwen Code|ZCode) 需要 Node\.js 22|(Kimi Code) 卡片和 Hub 模型线路要 2\.x 版本/,
    title: m => `${m[1] || m[2] || m[3]} 没装好，会话起不来`,
    fix: m => {
      const name = m[1] || m[2] || m[3];
      return `点「一键补装 ${name}」：从公司内源下载，装进 Hub 自己的目录（约 1 分钟，缺 Node.js、Git 时一并装上，不改你已有的安装），装好后重新创建会话或在会话上点「重启」。`;
    },
    action: m => {
      const name = m[1] || m[2] || m[3];
      return { label: `一键补装 ${name}`, act: `known:cli-install:${{ 'Qwen Code': 'qwen', ZCode: 'zcode' }[name] || 'kimi'}` };
    } },
  // 智谱 ZCode（非公司版的老路）：还没有可一键安装的组件包，只能在「原生 Harness」设置里填本机装好的路径。
  // 公司版的 ZCode 走上面的 harness-missing（一键补装，2026-12-12）。
  { id: 'zcode-missing',
    test: /缺少原生 ZCode 后端路径/,
    title: '智谱 ZCode 还没配置好',
    fix: '智谱 ZCode 暂时不能一键安装：请先在本机装好 ZCode，再点「打开原生 Harness 设置」填入口文件、zcode.cjs 和 Node 的完整路径，保存后重新创建会话。',
    action: { label: '打开原生 Harness 设置', act: 'known:open-acp-settings' } },
  { id: 'claude-git-bash', areas: ['session-create', 'model-service', 'hub-alert'],
    // core/community-setup.js advisories「没找到 Git for Windows（Git Bash）…」；Claude Code 自己的「requires a shell tool. Git Bash was not found…」。
    test: /Git for Windows|git-bash|Git Bash/i,
    title: 'Claude Code 没找到 Git Bash',
    fix: '安装 Git for Windows（默认选项即可；公司版可在「环境体检」的 Git Bash 一项点「一键安装 Git for Windows」），装好后新建 Claude 会话。没有 Git 时 Claude 会改用 PowerShell，若 PowerShell 也被关掉就无法执行命令。',
    action: null },
  { id: 'company-proxy-not-ready', areas: ['company-proxy', 'session-create', 'codeagent', 'model-service', 'hub-alert'],
    // core/company-model-proxy.js「公司模型反代还没准备好，请稍等几秒再新建会话」；main/company-proxy-service.js「正在启动…」「意外退出，正在自动重启…」「公司上游还没准备好」。
    test: /公司模型反代(?:还没准备好|正在启动|意外退出，正在自动重启)|公司上游还没准备好/,
    title: '公司模型反代还在准备',
    fix: '反代刚启动或正在初始化（首次约 10–20 秒），稍等它就绪就能用；点下面的按钮会等它准备好后自动重试。',
    action: { label: '等它就绪后重试', act: 'known:proxy-wait' } },
  // 签名探测里 CodeAgent 起来后自己以非 0 退出码结束、没写签名日志（core/company-proxy/upstream-profile.mjs signerInitFailureMessage
  // 「约 N 秒后 CodeAgent 就退出了（退出码 1），未生成签名日志」；反馈 11e4dff3 等 3 人 5 条）：多半是账号本身用不了，
  // 签名探测里 CodeAgent 说没有可用模型（signerInitFailureMessage CLI_MODEL_REJECTED）、或读模型清单时 serve 给的是空清单
  // （main/ipc/session-handlers.js 经 codeagent-model-probe describeEmptyModels）：多半是账号没开通内置模型权限，
  // CodeAgent 会话里一问就被拒：账号没有 CodeAgent 模型权限，或部门管控了外部模型（core/codeagent-screen-error.js 公司版提示
  // NO_ACCESS_LINE / POLICY_LINE；2026-12-11 WeLink 5 人反馈「每次都提示申请 CodeAgent 权限」）。主按钮就地改用免费模型，申请权限只作补充。
  // 只认 Hub 自己写的这两句开头（公开版不写这两句，自然不命中）。
  { id: 'codeagent-session-no-access', areas: ['codeagent', 'session', 'hub-alert', 'notice'],
    test: /^(你的账号暂无 CodeAgent 权限|部门不让 CodeAgent 用外部模型（公司侧的模型管控）)，可先用免费模型/m,
    title: m => `${m[1]}，可先用免费模型`,
    fix: '点「改用免费模型」：Hub 接上免费模型（没领过就用 w3 一键领），打开新建会话并选好免费模型，点「创建会话」就能接着用。要用 CodeAgent 自己的模型，再找本部门负责人申请权限。',
    action: USE_FREE,
    more: [{ label: '打开连接管理', act: 'known:open-company-api' }] },
  { id: 'codeagent-no-model', areas: ['company-proxy', 'session-create', 'codeagent', 'model-service', 'hub-alert', 'notice'],
    test: /CodeAgent 认为没有可用的模型|CodeAgent 账号读不到任何可用模型/,
    title: 'CodeAgent 账号没有可用模型',
    // m34 第 3 项（2026-12-09）：公司版不再让人去申请权限，主按钮就地改用免费模型接着做（renderer/use-free-model.js）。
    fix: () => (freeModelOffered()
      ? '这个 CodeAgent 账号现在一个可用模型都没有（多半是没开通内置模型权限），重新启动模型通道解决不了。点「改用免费模型继续」，Hub 会接上免费模型（没领过就用 w3 一键领）并接着做，不用等。'
      : '这个 CodeAgent 账号现在一个可用模型都没有（多半是没开通内置模型权限），重新启动模型通道解决不了。点「打开连接管理」接部门 API 网关或自己的接口，让 Claude Code、Codex、DSH 先用起来。'),
    action: () => (freeModelOffered() ? USE_FREE : { label: '打开连接管理', act: 'known:open-company-api' }),
    more: () => [...(freeModelOffered() ? [{ label: '打开连接管理', act: 'known:open-company-api' }] : []), { label: '重新启动模型通道', act: 'known:proxy-restart' }] },
  // 签名探测里 CodeAgent 以 Windows 崩溃码退出（如 -1073741819 = 0xC0000005 内存访问违例，Issue #28）：程序自己崩了，
  // 不是账号问题，主按钮给一键升级（重装程序文件）。旧版文案只有「退出码 -1073741819」也认。排在 codeagent-account-unusable 前。
  { id: 'codeagent-crashed', areas: ['company-proxy', 'session-create', 'codeagent', 'model-service', 'hub-alert', 'notice'],
    test: /CodeAgent (?:就退出了|程序自己崩溃了)（退出码 (-(?:10[0-6]\d|107[0-3])\d{6}|-(?:[89]\d{8})|3(?:2[2-9]|3\d|4[0-8])\d{7})/,
    title: 'CodeAgent 程序崩溃了',
    fix: m => `Hub 在后台启动 CodeAgent 时，它自己崩溃退出了（退出码 ${m[1]}，即 ${crashHex(m[1])}）。这是程序本身出错，不是账号问题，常见原因是程序文件损坏、版本与本机不兼容、安全软件拦截或内存不足。先点「一键升级」重装最新版 CodeAgent，再点「重新启动模型通道」；仍然崩溃就在命令行运行一次 codeagent，打不开请卸载重装，还不行点「问问 Agent」看日志。`,
    action: { label: '一键升级', act: 'known:codeagent-upgrade' },
    more: [{ label: '改用 Claude Code（公司模型）', act: 'known:switch-claude-proxy' }, { label: '重新启动模型通道', act: 'known:proxy-restart' }] },
  { id: 'codeagent-account-unusable', areas: ['company-proxy', 'session-create', 'codeagent', 'model-service', 'hub-alert', 'notice'],
    test: /^(?![\s\S]*(?:后台进程还没确认结束|仍然没有送达))[\s\S]*首次签名初始化没完成[\s\S]{0,400}?CodeAgent 就退出了（退出码 ([1-9]\d*)），未生成签名日志/,
    title: 'CodeAgent 账号现在用不了',
    fix: m => `Hub 在后台试着启动 CodeAgent 取签名信息，它几秒后自己以退出码 ${m[1]} 结束了。最常见的原因是这个 CodeAgent 账号没登录、登录过期，或没有模型权限，光重新启动模型通道解决不了。先点「个人账号重新登录」用自己的 W3 账号登录，登录成功后点「重新启动模型通道」，再新建会话；还不行点「问问 Agent」让它看日志。`,
    action: { label: '个人账号重新登录', act: 'known:codeagent-personal-login' },
    more: () => [...(freeModelOffered() ? [USE_FREE] : []), { label: '重新启动模型通道', act: 'known:proxy-restart' }] },
  { id: 'company-proxy-failed', areas: ['company-proxy', 'session-create', 'codeagent', 'model-service', 'hub-alert', 'notice'],
    // main/company-proxy-service.js「公司模型反代没能启动」「反复退出，已停止自动重启」；core/company-proxy/server.mjs「公司模型反代启动失败：」。
    test: /^(?![\s\S]*(?:后台进程还没确认结束|仍然没有送达))[\s\S]*(?:公司模型反代(?:没能启动|反复退出|启动失败)|首次签名初始化没完成|CodeAgent 未收到签名初始化所需的测试输入)/,
    title: '公司模型反代没能启动',
    fix: () => (freeModelOffered() ? '先重新启动一次反代；还不行（账号没有模型权限时常见）就点「改用免费模型继续」先用起来。' : '先重新启动一次反代；还不行就点「问问 Agent」让它看反代日志找原因。'),
    action: { label: '重新启动模型通道', act: 'known:proxy-restart' },
    more: () => (freeModelOffered() ? [USE_FREE] : []) },
  { id: 'update-corrupt', areas: ['app-update'],
    // core/app-update/downloader.js「文件校验不一致」「文件不完整」「文件大小不对」。
    test: /文件校验不一致|文件不完整|文件大小不对|收到的内容比应有的/,
    title: '更新包下载得不完整',
    fix: '下载过程中内容被截断或改动了，重新下载一次即可（会自动换下一个更新源），已有的程序不受影响。',
    action: { label: '重新下载', act: 'known:update-redownload' } },
  { id: 'cert-intercepted',
    // core/app-update/downloader.js「证书校验失败（可能被公司代理拦截了加密连接）」。
    test: /证书校验失败|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|self[- ]signed certificate/i,
    title: '加密连接被拦截了',
    fix: '公司代理替换了网站证书。换到能直连的网络再试，或先在浏览器里打开一次这个地址完成放行。',
    action: null },
  { id: 'update-blocked', areas: ['app-update'],
    // core/app-update/downloader.js「收到的是网页…可能被公司代理拦截」；R35 起更新窗已没有逐个网址放行的按钮。
    test: /可能被公司代理拦截|被公司网络拦截/,
    title: '更新被公司网络拦住了',
    fix: '更新只走公司内源：确认电脑连着公司网络（公司内网或 VPN），再点「重新检查」。',
    action: { label: '重新检查', act: 'known:update-check' } },
  { id: 'port-in-use',
    // main/lan-pool-service.js「共享端口已被其他程序占用；关闭共享后换一个端口」；core/company-proxy/server.mjs 遇 EADDRINUSE 换端口。
    test: /EADDRINUSE[^\n]*?:(\d{2,5})\b|端口\s*(\d{2,5})?\s*(?:已)?被(?:其他程序)?占用|EADDRINUSE/i,
    title: m => (m[1] || m[2] ? `端口 ${m[1] || m[2]} 被别的程序占着` : '端口被别的程序占着'),
    fix: m => {
      const port = m[1] || m[2];
      return port
        ? `在 PowerShell 运行 Get-NetTCPConnection -LocalPort ${port} | Select OwningProcess 查出占用它的进程号，到任务管理器「详细信息」里按这个号找到程序关掉；常见是上次没退干净的同一个程序。`
        : '关掉重复打开的同类程序（常见是上次没退干净的同一个程序），或换一个端口后再试。';
    },
    action: null },
  { id: 'codeagent-quota', areas: ['codeagent', 'model-service'],
    // renderer/turn-error-help.js 真实样本「API Error token消耗过快， 已达到4亿上限」。
    test: /token\s*消耗\s*过快|已\s*达\s*到\s*4\s*亿\s*上\s*限/i,
    title: '这个 CodeAgent 账号今天的额度用完了',
    fix: '到「Token」页换一个还有额度的号继续，或等第二天 0 点额度恢复；对话不会丢。',
    action: { label: '打开 Token 页', act: 'known:open-accounts' } },
  { id: 'account-unavailable', areas: ['session-create', 'codeagent'],
    // renderer/workspace-controller.js「所选账号当前不可用，请到「账号」页登录或恢复使用后再试」。
    test: /所选账号当前不可用/,
    title: '选中的账号现在用不了',
    fix: '到「Token」页重新登录这个号，或在新建会话里换一个可用的号。',
    action: { label: '打开 Token 页', act: 'known:open-accounts' } },
];

function matchKnownIssue({ area = '', title = '', details = '', cause = '' } = {}) {
  const text = [title, cause, details].map(v => String(v || '')).join('\n').slice(0, 6000);
  if (!text.trim()) return null;
  for (const issue of KNOWN_ISSUES) {
    if (issue.areas && area && !issue.areas.includes(area)) continue;
    const m = issue.test.exec(text);
    if (!m) continue;
    const pick = v => (typeof v === 'function' ? v(m, area) : v);
    const action = pick(issue.action);
    return { id: issue.id, title: pick(issue.title), fix: pick(issue.fix), action: action ? { ...action,...(issue.actionLabel && pick(issue.actionLabel) ? { label: pick(issue.actionLabel) } : {}) } : null,
      more: ((typeof issue.more === 'function' ? issue.more(m, area) : issue.more) || []).map(a => ({ ...a })) };
  }
  return null;
}

module.exports = { KNOWN_ISSUES, matchKnownIssue };
