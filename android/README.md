# 家庭 AI 管家 APK

Android 客户端骨架：Kotlin + Jetpack Compose。界面已同步空间原型定版。

## 页面（定版）
默认打开聊天页，底部四页依次为：

- **聊天**：微信式会话列表，顶部不显示“聊天”标题；已绑定时“家庭群”接入小主机真实群聊（轮询增量拉取、长按删除）
- **家人**：已绑定时拉取真实家人名单与角色（不追踪在线状态，不展示虚假在线态）
- **AI管家**：上方显示真实系统状态，中间近期提醒（含待确认/已确认/已到时，支持确认/推迟/完成/取消），底部微信式语音/文本整合输入栏
- **设置**：个人设置（含绑定小主机与令牌失效提示）+ 管理员配置区（服务配置检测与资源预算、成员与权限管理）；进入需管理员确认，普通成员看不到

## 构建与发布
- 每次推送到 `main`（或手动触发 `workflow_dispatch`），仓库根目录的 `.github/workflows/build-apk.yml` 会自动跑后端测试、使用固定版本 Gradle `8.10.2` 与 JDK `17` 构建 debug APK，上传 Artifact（保留 30 天），并**自动滚动更新 `latest-debug` Release（标记为 `Latest`）**，可在仓库首页 Releases 侧栏或 `/releases/latest` 直接下载 `.apk` 和 `.sha256` 校验文件。
- 推送形如 `v0.3.1` 的 tag 时，测试与构建均通过后会自动创建/更新对应的正式 GitHub Release（含自动生成的变更日志与安装说明）。
- 本地构建（在 `android/` 目录）：`gradle :app:assembleDebug`

## 后续接入
- 局域网发现与扫码绑定
- 提醒到时系统通知轮询（`ButlerApi.dueReminders` / `ackReminder` 已封装）
- 语音录音上传与转文字真链路
- Tailscale / Cloudflare Tunnel 配置向导
- Docker 服务安装执行器（当前仅校验权限与确认状态）
