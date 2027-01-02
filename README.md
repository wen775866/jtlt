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
├── linux/                   # Linux 小主机一键安装脚本与双系统说明（含 firstboot 预配置）
├── windows-flasher/         # Windows 刷机工具源码（分区向导+启动盘+远程/AI 配置 EXE）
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
  10 分钟一次性配对码加入；令牌仅存 SHA-256 哈希；配对失败按来源 IP
  计数锁定（5 次/5 分钟，一个 IP 输错不连累其他家人）。令牌不设强制过期，
  怀疑泄露时在设置里主动轮换（`POST /api/token/rotate`），旧令牌立即失效。
- **规则引擎提醒**：自然语言解析（时间不明确或互相冲突时反问，不瞎猜；
  目标只认紧跟「提醒」后的人名；支持「提前X分钟/小时/天」、
  「到…为止/截止到…」重复截止、每年公历日期、农历每年（正月/腊月/初一…）、
  周几/M月D号下一次日期、晚上12点=次日0点等口语时间）、确认卡、
  完成/推迟/取消、重复提醒自动排下一次（逾期完成也推进到未来；
  推进后超过截止时间则结束）、提前提醒窗口内即可投递确认、
  按目标设备 ID 独立投递与离线补发（改昵称不影响投递）；
  只能操作自己创建或发给自己的提醒，管理员除外；
  成员列表只看自己创建、发给自己和全家的提醒。
- **家庭群聊与私聊**：文字、图片与语音消息，发送人严格以设备令牌为准，
  支持增量拉取、已读回执（未读数/对方已读位置）与本人/管理员删除；
  每会话保留最近 2000 条，删除同步记录保留 2000 条；
  成员被移除后其私聊历史不再可读。聊天附件（图片 jpg/png/gif/webp、
  语音 wav/mp3/m4a/ogg，≤10MB）随聊天服务走，不要求文件共享服务启用；
  附件只能被上传者本人或消息可见的人下载（群聊全员、私聊仅双方，
  管理员对私聊附件也不可见除非是参与者）。删消息不删附件实体：
  消息删掉后他人不可再下载，上传者本人仍可下载，实体文件需管理员
  在数据目录手动清理。
- **频率限制**：每设备聊天 10 秒最多 20 条、提醒创建 60 秒最多 30 个，
  超限返回 429，避免误触/刷屏把小主机写爆。
- **数据持久化**：JSON 文件原子落盘（纯 Node 内置模块），
  Termux 与小主机同一套，重启不丢数据；落盘失败接口明确报错并回滚
  本次变更，不假装保存成功。手动备份恢复前做结构深度校验，
  损坏备份会被拒绝且不影响现有数据；旧版本备份可直接恢复，
  新字段自动补默认值。
- **版本与检查更新**：`GET /api/health` 返回当前版本与运行时长；
  管理员在设置里点「检查更新」时后端才联网查 GitHub 最新 Release
  （5 秒超时，失败只提示不报错），平时不主动外连。
- **配置检测与服务推荐**：检测 CPU/内存/磁盘，按档推荐服务组合；
  管理员在设置里勾选启用哪些服务，未勾选的服务接口直接拒绝（403）。
- **NAS 服务（v0.4.0 起）**：文件共享、家庭相册、影视库（Range 流式播放 +
  扫描 `DATA_DIR/media` 目录）、密码保险箱（主密码 scrypt 派生密钥、
  条目 AES-256-GCM 加密落盘，主密码丢失无法恢复）、智能家居（模拟设备 +
  局域网 HTTP 设备开关，管理员添加）、下载机（后台下载，SSRF 防护：
  拒绝内网/元数据地址、DNS 校验后钉 IP、重定向逐跳复检）。
  文件实体在 `DATA_DIR/files|album|media|downloads/`，元数据在
  `state.json`；备份只含元数据与加密条目，文件实体请另行备份数据目录。
  旧版本保存的服务方案只有提醒+聊天时，升级后需管理员在设置里勾选
  NAS 服务并保存才会启用。

## 语音/视频通话

私聊里可以发起一对一语音/视频通话（随「家庭聊天」服务走，关掉聊天服务
通话接口一并拒绝）。媒体走 WebRTC 点对点直连（DTLS-SRTP 加密），
**后端只转发信令（offer/answer/ICE），不转发、不存储音视频**；
通话状态只存后端内存，后端重启即结束所有通话（通话中重启不补写记录）。

- **局域网 / Tailscale**：同一局域网或同一 tailnet 内两台设备通常可直连，
  不需要任何额外服务器。默认带一个公开 STUN
  （`stun:stun.l.google.com:19302`，只帮设备发现自己的公网地址，
  不经手媒体）；纯局域网想完全不外连可设 `CALL_STUN_URLS=`（空）。
- **跨网通话**：两边不在同一网络时，NAT 类型苛刻可能打不通，
  需要 TURN 中转服务器，**默认不提供**。管理员自备 TURN 后用环境变量配置：
  `CALL_TURN_URL=turn:turn.example.com:3478`、
  `CALL_TURN_USERNAME=...`、`CALL_TURN_CREDENTIAL=...`；
  `CALL_STUN_URLS` 可逗号分隔多个 STUN 覆盖默认。
  ICE 地址只允许 `stun:`/`stuns:`/`turn:`/`turns:`。
- **响铃与断线**：响铃超时默认 45 秒（`CALL_RING_TIMEOUT_MS` 可改），
  接通后任一方心跳超时默认 60 秒（`CALL_HEARTBEAT_TIMEOUT_MS`）自动结束，
  并通知对方；任一方已有通话时再呼叫返回忙线。
- **通话记录**：通话结束（接通挂断/拒接/取消/未接超时/断线）时往双方
  私聊写一条通话记录（如「视频通话 · 已接通 01:23」「语音通话 · 未接来电」），
  只写一条，随聊天记录一起落盘保留。
- **浏览器限制**：网页端通话需要安全环境（https 或 localhost），
  用局域网 http 地址在浏览器打开时麦克风/摄像头会被浏览器禁用，
  通话页会明确提示；APK 内打开不受此限（WebView 加载后端
  `/api/call.html` 独立通话页，令牌由 APK 注入；网页端读
  localStorage 里的绑定令牌）。

## 远程与 AI 预配置（v0.6.0，全部可选）

刷机工具 EXE 新增「③ 远程与 AI 配置」页签，生成 `jtlt-config.json`。
启动盘是 ISO 原始写入、没有可写分区，配置文件请另存到 U 盘/电脑；
Debian 装好后插上 U 盘运行 `sudo bash linux/install.sh` 会自动找到
并应用（`linux/firstboot.sh`，幂等可重跑，单项失败不阻断后端）。
也可手动：`sudo bash linux/firstboot.sh /path/to/jtlt-config.json`。
⚠ 配置文件含密钥：U 盘保管好，应用后删除 U 盘副本（本机副本在
`/etc/jtlt/jtlt-config.json`，权限 0600；密钥不进仓库、不进日志）。

| 项目 | 填什么 | 哪里获取 | 风险与关闭 |
| --- | --- | --- | --- |
| Tailscale 组网 | `tailscale_auth_key`（+可选主机名） | login.tailscale.com → Settings → Keys → Generate auth key（建议一次性） | 加入你自己的 tailnet，APK 可用 100.x.x.x IP 异地绑定；关闭：`sudo tailscale down` 或后台删设备 |
| Cloudflare 域名 | `cloudflare_tunnel_token`（+域名记录） | Cloudflare → Zero Trust → Networks → Tunnels → Create tunnel，主机名指向 `http://localhost:3000`，复制 token | 域名公开可达，配对码/令牌别外泄；关闭：`sudo systemctl disable --now jtlt-cloudflared` |
| Worker AI | `worker_ai.account_id/api_token/model` | Cloudflare 后台看 Account ID；My Profile → API Tokens 建最小权限令牌（只给 Workers AI） | 提醒文本会发给 Cloudflare 模型处理；令牌只存小主机本地（0600，不进备份）；关闭：APK 设置里停用 |
| SSH 远程维护 | `ssh_public_key` + `ssh_user` | 维护者自己的公钥（`ssh-keygen` 生成，私钥不给任何人） | 默认关闭，填了才装 openssh-server；谁持有私钥谁能登录，只填信任的人；关闭：删 `~/.ssh/authorized_keys` 对应行或 `sudo systemctl disable --now ssh`；建议只经 Tailscale 连，别把 22 端口映射公网 |

Worker AI 也可装好后在 APK/网页管理员设置里填（存 `DATA_DIR/worker-ai.json`，
0600，不进备份）。作用：规则引擎没听懂的提醒说法让 AI 增强理解
（结果严格校验才用，失败回退规则），管家页非提醒问题当聊天助手回答。
未配置/停用时明确提示，不假装。Termux 部署同样可在设置里配 Worker AI
（Tailscale/域名/SSH 预配置是 Linux 小主机路径）。


## 功能状态

| 功能 | 状态 | 说明 |
| --- | --- | --- |
| 设备配对、令牌鉴权、角色与移除 | 已实现 | 首个设备为管理员，配对码一次有效；失败锁定按 IP 计数 |
| 令牌轮换 | 已实现（后端），待真机验证 | 旧令牌立即失效；令牌不设强制过期，主动轮换 |
| 提醒（解析、确认、完成/推迟/取消、重复） | 已实现 | 按目标设备 ID 投递，旧昵称数据自动迁移 |
| 提前提醒、重复截止、每年/农历重复、解析器口语时间 | 已实现（后端），待真机验证 | 农历 1900–2100 纯算法，闰月不区分、小月缺日取最后一天 |
| 家庭群聊、私聊、删除同步 | 已实现 | 每会话保留最近 2000 条；聊天/提醒有频率限制 |
| 语音/视频通话 | 已实现（后端信令+通话页），待真机验证 | WebRTC 点对点，后端只信令；跨网可能需自备 TURN，浏览器需 https/localhost |
| 聊天图片/语音附件、已读回执 | 已实现（后端），待真机验证 | 附件 ≤10MB，按消息可见性下载；删消息不删附件实体 |
| 检查更新（管理员手动） | 已实现（后端），待真机验证 | 仅管理员点检查才联网查 GitHub，失败不报错 |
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
| Tailscale/Cloudflare 域名/SSH 预配置（firstboot） | 已实现（脚本+EXE 配置页），待真机验证 | jtlt-config.json 填了才启用，失败不阻断后端 |
| Worker AI 增强解析/聊天助手 | 已实现（后端+两端设置），待真账号验证 | 管理员自备 Cloudflare 账号，失败回退规则引擎 |
| 离线授权码（v0.7.0） | 已实现（后端+两端激活页+签发工具），待真机验证 | Ed25519 离线校验、设备上限；未配公钥不启用，见 docs/授权签发说明.md |
| 自动备份与数据维护（v0.7.0） | 已实现 | 每日自动备份保留 14 份（AUTO_BACKUP_HOURS/KEEP 可调），180 天前已完成提醒清理 |
| 访客只读角色（v0.7.0） | 已实现（后端+两端文案） | guest 只能查看，写操作 403 |
| APK 可靠性状态卡（v0.7.0） | 已实现，待真机验证 | 通知/精确闹钟/电池白名单/来电全屏四项检测与引导 |
| 客户安装手册 | 已写 | docs/客户安装手册.md（三条部署路+常见问题） |

## 部署方式三：Windows 小主机装双系统

已有 Windows 的小主机可以装 Debian 双系统再跑后端：
用刷机工具 `jtlt-flasher.exe`（Release 的 `flasher-latest`，
源码在 `windows-flasher/`）制作 Linux 启动盘，装好 Debian 后
一条命令装后端。完整流程（备份、BitLocker、压缩分区、绑定 APK）
见 [linux/README.md](linux/README.md)，安装脚本是 `linux/install.sh`。
