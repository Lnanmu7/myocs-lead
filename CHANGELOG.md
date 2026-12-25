# Changelog — MyOCS! Lead（维护版）

## lead.14 — 修复长视频回跳循环 + 自动导出看课日志
- 看完一节后，等超星自己的末次 `/multimedia/log` 播放心跳返回成功（或最多 1.8~3.5 秒兜底）再切下一节，避免长视频只记到上一个 20/30 秒心跳、回来补最后几十秒。
- 记住本次会话已经看完的章节（sessionStorage）：目录 DOM 刷新滞后时也不会把刚看完的章节再点回来。
- 新增**导出日志**：看课日志先缓存在内存里，不持续写文件；点通知上的「导出日志」才写一次到 `Download/DSH-Go/myocs-watch-log.txt`（本地文件，不经过网络）。
- 公开版的本地 HTTP 诊断上报（127.0.0.1:17890）仍默认关闭。

## lead.13 — 修复视频提前判“播完”导致的回跳循环
- 视频“播完”判定不再用 `floor(duration) - 1` 提前 1 秒多：改为 `v.ended` 或
  `currentTime >= duration - 0.08`。提前上报会让超星拿不到最后一次播放心跳，
  判本节未完成，目录又把这一节点回来（来回跳）。
- `video-ended` 的 `t` 改为 `min(floor(duration), ceil(currentTime))`。
- 真机日志验证：33.24s 的视频播到 33.2s 才判定结束，本节任务点正常标记完成并进入下一节。
- 公开版继续默认关闭本机诊断日志（`REMOTE_LOG_ENABLED = false`）。
- 注：lead.12 的线上发布已撤回，本版基于 lead.11 重新修复。

## lead.11 — 应用内声明与仓库地址
- 免责声明/关于页文案改为维护版说明；「开发者 Anlanas」→「维护者 Lnanmu7」。
- GitHub 仓库、更新检查 API（releases/tags）改为 `Lnanmu7/myocs-lead`。
- 注：原版作者的 MIT 版权声明保留在 LICENSE 与关于页「MIT 许可」中。

基于 MyOCS! v0.3.2（原作者 Kasbuky-sudo，MIT；原仓库已停止维护并不可访问）。
本维护版由 Lnanmu7 修复与维护（2026-12）。

> 已知限制：当前仓库保存的是针对 **v0.3.2 发布包** 的补丁与构建产物，而不是上游 v0.3.2 的完整构建源码（上游源码库已删除）。改动分两层：`assets/watch/boot.js`（脚本层）与一处 Smali（Android 14+ 前台服务类型）。

## lead.9 — 视频弹题答案记忆
- 同一道视频弹题答对一次后，写入本地 `localStorage` 题库（最多 300 条）；
  以后遇到相同题干+选项直接命中，不再重复问 AI / 试错。
- 本地日志上报改为**默认关闭**（公开版），需要排障时可自行打开 `REMOTE_LOG_ENABLED`。

## lead.8 — 多选题答错自动换组合
- 视频弹题支持多选题：识别「多选题/单选题/判断题」，题干从页面正文第一项选项之前提取
  （原先 `.ans-videoquiz-title` 真机取到空串，AI 只能盲猜）。
- 多选题可连续点击多个选项；`pickIndices` 支持 A–Z（原先只认 A–D，漏 E）。
- 传入 `work-multi` 让 AI 作答；答错后不再反复问 AI，而是在本地按选项组合枚举重试，
  并依据选项当前选中状态切换，避免重复点击变成取消。实测：
  ABCD 判错 → 自动补 E 提交 ABCDE → 回答正确、恢复播放。

## lead.7 — 视频弹题题干/多选解析（与 lead.8 同日继续完善）
- 修复题干为空 → AI 盲猜导致无限重试；
- 修复视频弹题只点一个选项、`pickIndices` 漏 E。

## lead.6 — 后台看课被系统杀掉（Android 14+ 前台服务类型）
- `WatchService` 调 `startForeground(..., 0x40000002)`（mediaPlayback|specialUse），
  但 APK Manifest 只声明 `mediaPlayback`；Android 14+ 抛 SecurityException 被代码吞掉，
  前台服务没启动，退到后台几十秒就被系统回收。
- 改成仅传 `FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK`（与 Manifest 一致）。
- 实测：Home 后台 80+ 秒，视频进度持续增长、日志不断；需同时授予通知权限，
  自启动 + 电池无限制。

## lead.1 ~ lead.5 — 看课稳定性基础修复
- 视频弹题等待 AI 从 40 秒改为 330 秒；超时/答非所问/提交没生效不再永久标记 handled，而是重试；
  等 AI 期间每 12 秒上报真实视频状态，避免 App 120 秒卡死计时器误跳章。
- 章节测验无选项题（全填空/简答）不再静默结束，重试 3 次后补发 `quiz-give-up` + `quiz-done`。
- 章节测验全部没答出时补发 `quiz-done`，避免 App 卡住不推进。
- 章节测验 AI 等待 180→330 秒；抢卷锁从 5 分钟降到 30 秒→12 秒并每秒心跳、按页 key 生效。
- 测验/弹题期间通过 postMessage 通知主帧，让 `__MYJLBTC_STATE__` 返回空串跳过探针，
  防止 App 的 noVideoProbes 在 100 秒后重载看课页把测验打断；期间发 frame 事件防误判卡死。
- 目录脚本修复：各内容帧用 postMessage 广播 busy，主帧 15 秒内收到 busy 不自动点章节；
  当前页有 work 附件时不再自动跳 num=1 把测验卸载。
