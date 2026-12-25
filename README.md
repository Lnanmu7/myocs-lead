# MyOCS! Lead（社区维护版）

> 基于 [MyOCS!](https://github.com/Kasbuky-sudo/myocs)（原作者 **Kasbuky-sudo**，MIT License；原仓库已停止维护、当前不可访问）的 Android 维护分叉。
> 不是官方版本，仅供学习与个人使用，**请勿倒卖**；使用前请留意所在学校与平台的使用规定。

- 包名：`com.lead.myocs`（可与原版 `com.anlanas.myocs` 共存）
- 应用名：**MyOCS! Lead**
- 版本：`0.3.2`（版本代码 26，lead.14）
- 平台：Android 8.0+（arm64）
- 默认语言：简体中文

## 这个版本修了什么

详见 [CHANGELOG.md](CHANGELOG.md)。主要修复：

1. **退到后台就“卡住”/被系统杀掉**（Android 14+ 前台服务类型与 Manifest 不一致）
2. **视频弹题多选题无限重试**（题干取不到、只认单选、只认 A–D）
3. 多选题答错后**自动枚举选项组合重试**并按选中状态点击
4. 视频弹题**正确答案记忆**（localStorage，同题直接命中）
5. 章节测验无选项、交卷后不推进、探针误判重载、目录误点章节等稳定性修复
6. **视频最后几秒提前判“播完”导致的回跳循环**（等末次播放心跳、记住已看完章节）
7. **看课日志按需导出**：点通知上的「导出日志」，写到 `Download/DSH-Go/myocs-watch-log.txt`（本地文件，便于反馈问题）

## 安装

从 [Releases](../../releases) 下载 `MyOCS_Lead_0.3.2-lead.14.apk` 安装。

- 首次打开：同意免责声明 → 登录学习通（验证码 / 扫码）→「我的 → 看课设置」填写 AI 服务商、Base URL、Key、模型名。
- 建议在系统设置中为 **MyOCS! Lead** 开启：通知权限、自启动、省电策略「无限制」，否则后台看课可能被系统中断。
- 本版关闭了默认的本机诊断日志上报；如需排障，可在 `patches/boot.js` 里把 `REMOTE_LOG_ENABLED` 改为 `true` 并自备 127.0.0.1:17890 日志服务。
- **导出日志**：看课时下拉通知栏，展开「MyOCS! Lead · 正在看课」通知，点「导出日志」；日志写到 `Download/DSH-Go/myocs-watch-log.txt`（只在点按钮时写一次，看课过程中不会持续生成）。

## 签名校验

发布 APK 使用维护者私有的 keystore 签名（**私钥不入库**）。

- 证书 DN：`CN=Lead, OU=MyOCS Fork, O=Lead, C=CN`
- 证书 SHA-256：`35e2abc61be6f8133350261109bb634db2b5d8e4dc94eeee27fdc03dfdb9a07a`

（本仓库不提供私钥；如需自行构建并长期更新，请自备 Android keystore 并保持同一签名。）

## 补丁说明（不含完整上游源码）

我们手头只有开源的 **0.1.0 源码快照**（`ocs-for-android`）；而本 APK 基于 **MyOCS! v0.3.2 发布包**。
因此这个仓库发布的是 **可复现补丁**，而不是一套与 v0.3.2 完全对应的完整源码工程：

- `patches/boot.js`：替换 APK 内 `assets/flutter_assets/assets/watch/boot.js` 的完整脚本。
- `patches/smali-ym.md`：设置前台服务类型的唯一 Smali 修改说明。
- `patches/build_guide.md`：从原版 v0.3.2 APK 打补丁到重新签名（apktool / zipalign / apksigner）的步骤。
- `scripts/build.sh`：不包含任何密码的构建脚本（从环境变量读取 keystore 配置）。

如果你能提供上游 v0.3.2 的源码，欢迎提交 PR 把改动上游化。

## License

Original work Copyright (c) 2026 Kasbuky-sudo — MIT License（见 [LICENSE](LICENSE)）。
思路参考 [OCS](https://github.com/ocsjs/ocsjs)（MIT）。
本维护版修改同样以 MIT License 发布。

> 免责声明：本项目与 DeepSeek、超星学习通、OCS 官方均无隶属或合作关系；仅用于个人学习、研究与自动化演示。
