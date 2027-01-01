# 家庭 AI 管家（jtlt）

面向家庭的私有化「家庭 AI 管家」：核心数据（提醒、家庭群聊、设备令牌）
全部保存在客户自己的设备上，不依赖大模型、不经过第三方平台。
后端可以跑在 **Linux 小主机**，也可以跑在 **闲置安卓手机（Termux）**，
没有小主机的家庭也能用。

## 目录结构

```text
.
├── android/                 # Android 客户端（Kotlin + Jetpack Compose）
├── backend/                 # 后端逻辑：鉴权、提醒/群聊存储、提醒解析、系统检测
├── server.ts                # Express 后端入口（默认端口 3000，绑定 0.0.0.0）
├── src/                     # 网页前端（React，开发/可选托管）
├── termux/                  # 闲置手机 Termux 部署脚本与说明
├── tests/                   # 后端冒烟测试
└── .github/workflows/       # CI：网页构建检查 + Android 正式签名 APK 发布
```

## 部署方式一：闲置手机（Termux，推荐给没有小主机的家庭）

闲置安卓手机装 Termux，把代码弄到手机上后运行：

```bash
bash termux/install.sh
bash termux/start.sh
```

启动后屏幕打印局域网地址（如 `192.168.1.10:3000`）和首次配对码，
家人 APK 设置里填地址和配对码绑定。详细步骤、开机自启、固定 IP、
常见问题见 [termux/README.md](termux/README.md)。

## 部署方式二：Linux 小主机

需要 Node.js 22.18+。生产模式只依赖 express（纯 JS，无原生编译）：

```bash
npm install --omit=dev
DATA_DIR=/var/lib/jtlt PORT=3000 npm start
```

- 数据落盘在 `$DATA_DIR/state.json`（默认项目下 `data/`），重启不丢
  配对、提醒、聊天；备份就是备份这个目录。
- 首次启动控制台打印 6 位配对码（30 分钟有效，一次有效），
  第一个绑定的设备自动成为管理员。
- 开机自启可用 systemd 把上面命令做成服务（`WorkingDirectory` 指向代码目录）。
- 有 `dist/`（`npm run build` 产物）时同时托管网页前端；
  没有时只跑 API，APK 直连即可，不依赖 vite 等开发依赖。

## 本地开发

```bash
npm install
npm run dev            # tsx + vite 中间件，端口 3000
npm run lint           # tsc --noEmit
npm run build          # 构建网页前端到 dist/
npm run test:backend   # 后端冒烟测试：配对/提醒/群聊/重启持久化/归属校验
```

## Android 客户端

推送到 `main` 后 CI 自动构建固定签名正式包并滚动发布到
`latest-release` Release（`family-butler-v<版本>-release.apk`），
可直接覆盖升级。签名钥匙只放在 GitHub Secrets，不进仓库。

## 主要功能

- **设备配对与令牌鉴权**：首个绑定设备自动成为管理员；家人凭管理员生成的
  10 分钟一次性配对码加入；令牌仅存 SHA-256 哈希；配对失败多次自动锁定。
- **规则引擎提醒**：自然语言解析（时间不明确时反问，不瞎猜）、确认卡、
  完成/推迟/取消、重复提醒自动排下一次、按设备独立投递与离线补发；
  只能操作自己创建或发给自己的提醒，管理员除外。
- **家庭群聊**：纯文本群聊，发送人严格以设备令牌为准，
  支持增量拉取与本人/管理员删除。
- **数据持久化**：JSON 文件原子落盘（纯 Node 内置模块），
  Termux 与小主机同一套，重启不丢数据。
- **配置检测与服务推荐**：检测 CPU/内存/磁盘，按档推荐服务组合。
- **语音转文字接口预留**：需单独配置模型目录与引擎，未配置时明确返回未就绪。

## 部署方式三：Windows 小主机装双系统

已有 Windows 的小主机可以装 Debian 双系统再跑后端：
用刷机工具 `jtlt-flasher.exe`（Release 的 `flasher-latest`，
源码在 `windows-flasher/`）制作 Linux 启动盘，装好 Debian 后
一条命令装后端。完整流程（备份、BitLocker、压缩分区、绑定 APK）
见 [linux/README.md](linux/README.md)，安装脚本是 `linux/install.sh`。
