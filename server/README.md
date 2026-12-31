# 家庭AI管家 · Linux端后端骨架

零依赖 Python（标准库）后端，跑在客户小主机 Linux 上，供 Android APK 调用。
提醒靠规则引擎 + 确认卡，不需要大模型；语音转文字用 sherpa-onnx 小模型。

## 启动

```bash
cd server
python3 app.py 8765          # 默认端口 8765
DB_PATH=/data/reminders.db python3 app.py
ASR_MODEL_DIR=/data/models/paraformer-zh-small ASR_AUDIO_DIR=/data/audio python3 app.py  # 启用语音转文字
```

## 绑定与鉴权（设备令牌）

除 `POST /api/pair` 外，所有 `/api/*` 都必须带设备令牌：
`Authorization: Bearer <令牌>`。角色（管理员/成员）和昵称由令牌决定，
旧的 `X-Role`/`X-User` 自报请求头已废弃、服务端完全忽略。

绑定流程：

1. **第一个设备（管理员）**：服务首次启动（数据库里零设备）时，控制台打印
   6 位配对码，30 分钟有效、一次有效。在手机 App「设置 → 绑定小主机」
   填小主机地址（如 `192.168.1.10:8765`）、配对码和昵称即可绑定，
   第一个绑定的设备自动成为管理员。配对码过期或忘了：重启服务生成新码。
2. **加家人**：管理员在 App 设置的绑定卡点「生成家人配对码」
   （或调 `POST /api/pairing-code`），得到 10 分钟有效的一次性配对码，
   家人用同样方式绑定，角色为成员。
3. 配对成功返回设备令牌，App 存在本地；服务端只存令牌的 SHA-256 哈希。
   配对码连错 5 次锁定 5 分钟。
4. 管理员可调 `GET /api/devices` 看设备、`POST /api/devices/<id>/role`
   改角色、`DELETE /api/devices/<id>` 吊销令牌（最后一个管理员不能被
   降级/吊销，防全家锁在门外）。App 内设备管理界面待做，目前靠接口。

环境变量 `PAIRING_CODE` 可指定初始配对码，仅供测试/部署脚本，正式部署不要设。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | /api/pair | {code, device_name, user} 配对换令牌（唯一免令牌接口） |
| POST | /api/pairing-code | 管理员生成家人配对码（10 分钟、一次有效） |
| GET | /api/me | 本设备身份（id/昵称/角色），供 App 刷新本地角色 |
| GET | /api/family | 家人列表（昵称/角色，不含设备明细；已吊销不出现） |
| GET | /api/devices | 管理员看已绑定设备列表 |
| POST | /api/devices/<id>/role | 管理员改角色 {role: admin\|member} |
| DELETE | /api/devices/<id> | 管理员吊销设备令牌（也支持 POST .../revoke） |
| GET | /api/chat/messages | 家庭群聊拉消息（支持 `since_id` 增量与 `limit` 1..200） |
| POST | /api/chat/messages | 发送纯文本群聊消息（最长 2000 字，发送人只认令牌） |
| DELETE | /api/chat/messages/<id> | 删除群聊消息（本人删自己的，管理员可删任何人的） |
| GET | /api/status | 系统状态（CPU/内存/磁盘）+ 待触发提醒数（confirmed+triggered）+ 本设备身份 |
| POST | /api/parse | {"text":"明天早上提醒妈妈吃药"} → 解析结果/反问 |
| POST | /api/reminders | 一句话建提醒，先待确认（确认卡），confirmed=true 直接生效 |
| GET | /api/reminders | 提醒列表 |
| GET | /api/reminders/due | 本设备到时未确认的提醒（每台设备各一份，互不影响） |
| POST | /api/reminders/<id>/ack | 本设备确认已收到，确认后不再投给本设备 |
| POST | /api/reminders/<id>/confirm\|complete\|postpone\|cancel | 确认/完成（重复自动排下一次）/推迟/取消 |
| GET/POST | /api/services/recommend | 配置检测分档（2/4/8/16GB）+ 推荐组合 + 资源预算校验（20%预留） |
| POST | /api/admin/action | 配置动作权限校验：成员全拒、管理员需确认、危险动作永拒 |
| POST | /api/asr | {"audio_path":"x.wav"} 语音转文字；只接受 ASR_AUDIO_DIR 目录内文件 |

健壮性：请求体上限 1MB（超限 413）；非法 JSON、非法 mem_gb/trigger_at/
postpone delay 一律回 400 JSON，不再断连接；未带/无效令牌回 401。

## 测试

```bash
python3 test_auth.py     # 临时库+子进程起真实服务，鉴权/提醒/推荐/健壮性测试
python3 test_chat.py     # 家庭群聊接口测试（权限/增量拉取/删除控制）
python3 test_install.py  # 一键部署模拟验收（临时目录+非root+无systemd），24 项断言
python3 test_delivery.py # 到时提醒按设备投递（多设备互不影响/离线补发），13 项断言
```

## 模块

- `auth.py` 设备令牌鉴权：配对码（哈希存储/一次性/限速）、令牌校验、设备管理
- `parser.py` 提醒规则解析：明天早上/每天晚上九点/半小时后/每周/每月/推迟/取消，时间不明确反问不瞎猜
- `store.py` SQLite 存储与调度：创建/确认/完成/推迟/取消/重复下一次/到时队列
- `system_info.py` 配置检测与服务推荐，AI提醒档按 ASR 峰值 173MB 估算
- `asr.py` sherpa-onnx paraformer-zh-small int8 接口预留（模型 79MB，2 线程 RTF 0.06–0.09）
- `app.py` HTTP API + 输入校验 + 全局异常处理

## 一键部署（install.sh 已落地，2026-12-21）

客户把安装包解压到小主机后一条命令：

```bash
sudo bash install.sh
```

脚本做：检查 python3（需 3.8+，后端零依赖不用装包）→ 建专用系统用户
`family-butler` → 程序装到 `/opt/family-butler/app`、数据放
`/var/lib/family-butler/reminders.db` → 写 systemd 服务（开机自启、
失败自动重启、最小权限沙箱）→ 健康检查 → 打印局域网地址和首次绑定
配对码（30 分钟、一次有效，第一个绑定的手机是管理员）。
重复运行只更新程序并重启，不覆盖已有数据。失败立即停下并说明原因。
不改客户网络、不装 Tailscale/Cloudflare（远程访问客户自配）。

无 systemd / 模拟环境：`bash install.sh --prefix ~/family-butler --no-systemd`
（装到指定目录、后台启动，unit 文件生成在该目录供查看）。

还没做的：安装包从哪下载（发布渠道/校验和）未定，脚本目前要求先有
解压好的目录；真小主机、真 systemd、不同发行版尚未实测（只在本机
模拟验收过，见 test_install.py）。

## 待办

- APK 扫码绑定（二维码含地址+配对码）+ 局域网发现（mDNS）
- 到时推送通道（APK 轮询/长连接 + 系统通知，弹完调 ack 确认；后端按设备投递与离线补发已落地 2026-12-23，客户端 `ButlerApi.dueReminders`/`ackReminder` 已封装）
- ASR 音频上传接口（替代本地路径）+ 模型分发；真人老人语音准确率实测
- 服务安装执行器（Docker 拉取/健康检查/回滚）走 host-agent 白名单
- 明文 http 只放行内网段（networkSecurityConfig）；证书指纹校验
