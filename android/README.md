# 家庭 AI 管家 APK

Android 客户端骨架：Kotlin + Jetpack Compose。界面已同步空间原型定版。

## 页面（定版）
默认打开聊天页，底部五页依次为：

- **聊天**：微信式会话列表，顶部不显示“聊天”标题；已绑定时“家庭群”接入小主机真实群聊（轮询增量拉取、长按删除、文字/图片/语音消息、未读角标与已读状态）
- **家人**：已绑定时拉取真实家人名单与角色（不追踪在线状态，不展示虚假在线态）
- **AI管家**：上方显示真实系统状态，中间近期提醒（含待确认/已确认/已到时，支持确认/推迟/完成/取消），底部微信式语音/文本整合输入栏（按住说话录音经小主机离线语音识别设提醒，需小主机装好识别模型）
- **服务**：文件、相册、影视（短时票据直连流式播放）、保险箱（主密码加密、改主密码）、智能家居（局域网开关与编辑）与离线下载
- **设置**：个人设置（含绑定小主机与令牌失效提示）+ 管理员配置区（服务配置检测与资源预算、成员与权限管理）；进入需管理员确认，普通成员看不到

## 构建与发布
- 推送到 `main`（或手动触发 `workflow_dispatch`）时，根目录 `.github/workflows/build-apk.yml` 会构建 Release APK 并发布到 `latest-release`（设为 `Latest`）。
- 配置 `KEYSTORE_BASE64`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD` 四个 GitHub Secrets 后，CI 会校验密钥有效性、使用固定正式签名输出 `family-butler-v<版本>-release.apk`，并在 Release 说明中附上签名证书 SHA-256 指纹（支持直接覆盖升级）；仅配置部分 Secrets 时 CI 会直接报错提示缺少哪一项。
- 推送形如 `v0.6.0` 的 tag 时，会自动创建/更新对应的正式 GitHub Release。
- 本地构建（在 `android/` 目录）：仓库已带 Gradle Wrapper（8.10.2），Android Studio 直接打开 `android/` 即可同步构建；命令行运行 `./gradlew :app:assembleRelease`（Windows 用 `gradlew.bat`）。
- 本地签名构建：设置环境变量 `RELEASE_STORE_FILE`、`RELEASE_STORE_PASSWORD`、`RELEASE_KEY_ALIAS`、`RELEASE_KEY_PASSWORD` 后运行上面的命令（不设置时输出未签名包）。
