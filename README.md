# 家庭 AI 管家（jtlt）

面向家庭低配 Linux 小主机与 Android 手机的私有化「家庭 AI 管家」项目。核心数据（提醒、家庭群聊、设备令牌）全部保存在客户自己的小主机上，不依赖大模型、不经过第三方平台。

## 目录结构

```text
.
├── .github/workflows/build-apk.yml   # GitHub Actions：后端测试 + Android Debug APK 构建
├── android/                          # Android 客户端（Kotlin + Jetpack Compose，零第三方网络依赖）
└── server/                           # Linux 小主机后端（零依赖 Python 3.8+ 标准库，默认端口 8765）
```

## 快速开始

### 1. 启动后端（Linux / 本地开发）

```bash
cd server
python3 app.py 8765
```

首次启动（数据库为空）会在控制台打印 **6 位一次性配对码**（30 分钟有效）。正式部署到小主机可使用一键脚本：

```bash
cd server
sudo bash install.sh
```

更多说明见 [server/README.md](server/README.md)。

### 2. 运行后端自动化测试

```bash
cd server
python3 test_auth.py
python3 test_chat.py
python3 test_delivery.py
python3 test_install.py
```

### 3. 构建 Android 客户端

```bash
cd android
gradle :app:assembleDebug
```

推送到 `main`（或手动触发）后，根目录的 `.github/workflows/build-apk.yml` 会自动跑后端测试、构建带版本号的 debug APK 与 SHA-256 校验文件并上传为 Artifact，同时滚动发布到 `latest-debug` Release（设为 `Latest`，可在仓库 Releases 侧栏直接下载安装）；推送 `v*` 标签且测试/构建全过时会自动发布对应版本号的正式 GitHub Release。更多说明见 [android/README.md](android/README.md)。

## 主要功能

- **设备配对与令牌鉴权**：首个绑定设备自动成为管理员；家人凭管理员生成的 10 分钟一次性配对码加入；令牌仅存 SHA-256 哈希。
- **规则引擎提醒**：自然语言解析（时间不明确时反问，不瞎猜）、确认卡、完成/推迟/取消、重复提醒自动排下一次、按设备独立投递与离线补发。
- **家庭群聊**：纯文本群聊，发送人严格以设备令牌为准，支持增量拉取与本人/管理员删除。
- **配置检测与服务推荐**：检测小主机 CPU/内存/磁盘，按 2/4/8/16GB 分档推荐组合并预留 20% 系统内存。
- **语音转文字接口预留**：`sherpa-onnx` + `paraformer-zh-small int8`（需单独配置模型目录与依赖）。
