# libapp.so 原位文案替换（lead.11）

Flutter 的界面文本在 `lib/arm64-v8a/libapp.so` 的 Dart AOT 字符串表里，本维护版做了**等长 UTF-16LE 原位替换**（不改长度/对象结构）：

| 位置 | 原文 | 维护版 |
| --- | --- | --- |
| 201392（111 code units） | 这个项目是免费开源的…（原版长声明） | 本项目基于 Kasbuky-sudo 的 MyOCS!（MIT）。\nLnanmu7 维护版，非官方；免费开源，请勿倒卖。\n原版已停更，本版仅修复看课与弹题问题。\n反馈：Lnanmu7/myocs-lead（不足补空格） |
| 477728（21） | 免费开源，请勿倒卖；发现倒卖会直接归档项目 | 免费开源，请勿倒卖；Lnanmu7维护版。 |
| 494569（19） | 学习通（超星）看课自动化 · 免费开源 | 学习通（超星）看课自动化 · 维护版  |
| 186614（11） | 开发者 Anlanas | 维护者 Lnanmu7 |

同时把所有 `Kasbuky-sudo/myocs` 链接（18 字符，与 `Lnanmu7/myocs-lead` 等长）替换为维护者仓库：
- `https://github.com/Kasbuky-sudo/myocs` → `https://github.com/Lnanmu7/myocs-lead`
- `https://api.github.com/repos/Kasbuky-sudo/myocs/releases/latest` → `.../repos/Lnanmu7/myocs-lead/releases/latest`
- `https://api.github.com/repos/Kasbuky-sudo/myocs/tags` → `.../repos/Lnanmu7/myocs-lead/tags`

注意：需要与实际发布的 GitHub 仓库名保持一致；如果仓库叫别的名字，需要重新做等长替换。
