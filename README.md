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
├── linux/                   # Linux 小主机一键安装脚本与双系统说明
├── windows-flasher/         # Windows 刷机工具源码（制作 Linux 启动盘 EXE）
├── termux/                  # 闲置手机 Termux 部署脚本与说明
├── tests/                   # 后端冒烟测试
└── .github/workflows/       # CI：网页构建检查 + Android 正式签名 APK 发布
```

## 部署方式一：闲置手机（Termux，推荐给没有小主机的家庭）

闲置安卓手机装 Termux，在 Termux 里粘贴：

```bash
pkg update -y && pkg install -y git && git clone https://github.com/wen775866/jtlt.git && cd jtlt
bash termux/install.sh
bash termux/start.sh
```

启动后屏幕打印局域网地址（如 `192.168.1.10:3000`）和首次配对码，
家人 APK 设置里填地址和配对码绑定。详细步骤、开机自启、固定 IP、
常见问题见 [termux/README.md](termux/README.md)。

## 部署方式二：Linux 小主机（推荐一键安装）

Debian/Ubuntu 小主机一条命令装好（自动装 Node、写 systemd 开机自启、
健康检查）：先 clone 本仓库，再 `sudo bash linux/install.sh`，
完整步骤见 [linux/README.md](linux/README.md)。

手动方式（备选）：需要 Node.js 22.18+。生产模式只依赖 express（纯 JS，无原生编译）：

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
  完成/推迟/取消、重复提醒自动排下一次（逾期完成也推进到未来）、
  按目标设备 ID 独立投递与离线补发（改昵称不影响投递）；
  只能操作自己创建或发给自己的提醒，管理员除外；
  成员列表只看自己创建、发给自己和全家的提醒。
- **家庭群聊与私聊**：纯文本，发送人严格以设备令牌为准，
  支持增量拉取与本人/管理员删除；每会话保留最近 2000 条，
  删除同步记录保留 2000 条；成员被移除后其私聊历史不再可读。
- **频率限制**：每设备聊天 10 秒最多 20 条、提醒创建 60 秒最多 30 个，
  超限返回 429，避免误触/刷屏把小主机写爆。
- **数据持久化**：JSON 文件原子落盘（纯 Node 内置模块），
  Termux 与小主机同一套，重启不丢数据；落盘失败接口明确报错，
  不假装保存成功。手动备份恢复前做结构深度校验，
  损坏备份会被拒绝且不影响现有数据。
- **配置检测与服务推荐**：检测 CPU/内存/磁盘，按档推荐服务组合；
  管理员在设置里勾选启用哪些服务，未勾选的服务接口直接拒绝（403）。
- **NAS 服务（v0.4.0）**：文件共享、家庭相册、影视库（Range 流式播放 +
  扫描 `DATA_DIR/media` 目录）、密码保险箱（主密码 scrypt 派生密钥、
  条目 AES-256-GCM 加密落盘，主密码丢失无法恢复）、智能家居（模拟设备 +
  局域网 HTTP 设备开关，管理员添加）、下载机（后台下载，SSRF 防护：
  拒绝内网/元数据地址、DNS 校验后钉 IP、重定向逐跳复检）。
  文件实体在 `DATA_DIR/files|album|media|downloads/`，元数据在
  `state.json`；备份只含元数据与加密条目，文件实体请另行备份数据目录。
  旧版本保存的服务方案只有提醒+聊天时，升级后需管理员在设置里勾选
  NAS 服务并保存才会启用。

## 功能状态

| 功能 | 状态 | 说明 |
| --- | --- | --- |
| 设备配对、令牌鉴权、角色与移除 | 已实现 | 首个设备为管理员，配对码一次有效 |
| 提醒（解析、确认、完成/推迟/取消、重复） | 已实现 | 按目标设备 ID 投递，旧昵称数据自动迁移 |
| 家庭群聊、私聊、删除同步 | 已实现 | 每会话保留最近 2000 条；聊天/提醒有频率限制 |
| 数据落盘、手动备份与恢复、审计日志 | 已实现 | 恢复前深度校验，损坏备份拒绝恢复 |
| 网页前端（聊天/家人/管家/服务/设置） | 已实现 | 有 `dist/` 时后端托管，没有时只跑 API |
| Android 后台提醒（WorkManager 周期拉取到时提醒） | 待真机验证 | 代码已接入，需真机验证后台存活、通知权限与厂商省电策略 |
| 语音转文字（ASR） | 后端可选接通，客户端录音待接 | 管理员装 sherpa-onnx-node 并配 paraformer-zh-small 模型后 `/api/asr` 可用（见 linux/README.md）；未配置时明确返回 503 待接通，APK/网页语音按钮仍提示先用文字 |
| 文件共享 | 已实现 | 流式上传/下载/删除，512MB 上限，本人或管理员可删 |
| 家庭相册 | 已实现 | 图片上传/查看/删除，50MB 上限 |
| 影视库 | 已实现 | 视频上传、Range 在线播放、扫描媒体目录自动登记 |
| 密码保险箱 | 已实现 | 主密码加密（scrypt + AES-256-GCM），解锁会话 30 分钟 |
| 智能家居 | 已实现 | 模拟设备 + 局域网 HTTP 开关设备（管理员添加） |
| 下载机 | 已实现 | 后台下载/进度/取消，SSRF 防护，2GB 上限 |
| 服务自动安装/重启/卸载（Docker 部署等） | 规划中 | 目前只保存服务方案配置，未真正执行安装动作 |

## 部署方式三：Windows 小主机装双系统

已有 Windows 的小主机可以装 Debian 双系统再跑后端：
用刷机工具 `jtlt-flasher.exe`（Release 的 `flasher-latest`，
源码在 `windows-flasher/`）制作 Linux 启动盘，装好 Debian 后
一条命令装后端。完整流程（备份、BitLocker、压缩分区、绑定 APK）
见 [linux/README.md](linux/README.md)，安装脚本是 `linux/install.sh`。
