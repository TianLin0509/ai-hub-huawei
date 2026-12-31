# DSH 插话和排队对照

在已安装依赖的 Windows 测试副本运行，使用 Node 24、支持 DSH 卡片的 Electron、Edge 和 Playwright。传入已装依赖的 DSH CLI 入口绝对路径和未占用的结果路径。使用临时用户目录和本机模拟模型，不提供真实凭据。测试会通过 DSH 的命令工具访问本机回环服务。

```powershell
node scripts/dsh-steer-parity/dsh-steer4-run.cjs web $entry $webResult $playwright
node scripts/dsh-steer-parity/dsh-steer4-run.cjs card $entry $cardResult $playwright
```

可在最后追加逗号分隔的场景名。每项两轮，第二轮倒序。首轮模型请求触发工具等待，在等待期间操作窗口，放行后检查第二次请求是否含插话，正常流程还有第二次工具调用。

- steer 检查第二次模型请求已收到原文，且没有重复。
- withdraw 检查撤回后未发送，卡片还须恢复输入框原文。
- queue 检查三条消息依次显示、依次发送且不重复。
- stop 和 stopsteer 分别在排队和插话未读时停止，确认后只送一次。
- stoplate 在第二次请求已收到插话但还没回答时停止，续聊时原文只出现一次。

两端使用同一组预期。结果中 ok 表示操作跑完，out.pass 表示满足预期。任一项未满足或清理失败会返回非零。操作超时、控件没找到时先查界面，不能直接认定为产品差距。
