# 小主机双系统 + 后端安装

给已有 Windows 的小主机装 Linux 双系统，再一条命令装家庭 AI 管家后端。
低配小主机跑 Windows 本身就卡，刷成双系统后平时进 Linux 跑后端，
占用小得多；Windows 留着保底，需要时还能切回去。
全程不自动分区、不改 BIOS，危险步骤都由你手动确认。

## 第 0 步：创建 Linux 分区（Windows 里做，最关键）

刷机工具 `jtlt-flasher.exe` 的「① 双系统分区向导」页签会先只读检测：
C 盘剩余、系统盘未分配空间、BitLocker 状态、快速启动状态，
并给出建议压缩大小。检测不改任何设置。也可以按下面手动做，步骤一致。

### 0.1 先做三件事

1. **备份**重要文件到移动硬盘或网盘。分区操作理论上不丢数据，但断电/选错盘会。
2. **BitLocker**：设置 → 隐私和安全性 → 设备加密，看是否开启。
   开着就**先保存恢复密钥**（微软账号网页也能查），否则装完双系统
   可能被要求输入恢复密钥才能进 Windows。
3. **关闭快速启动**：控制面板 → 电源选项 → 选择电源按钮的功能 →
   更改当前不可用的设置 → 取消「启用快速启动」。
   不关的话 Linux 可能读不到 Windows 分区，双系统时间也会差 8 小时。

### 0.2 给 Linux 多大空间

后端本身很小，主要是 Debian 系统 + 聊天/提醒数据慢慢增长，
以后若加相册/文件服务还要更多。按 C 盘剩余分档：

| C 盘剩余 | 建议 | 压缩量填多少 MB |
| --- | --- | --- |
| < 40GB | 不建议现在装，先清理或换大硬盘 | — |
| 40–80GB | 给 Linux 30GB | 30720 |
| > 80GB | 给 Linux 40–60GB | 40960 / 51200 / 61440 |

换算记住：GB × 1024 = MB。30GB=30720MB，40GB=40960MB，
50GB=51200MB，60GB=61440MB。压缩后 Windows 至少要留 15–20GB
剩余给更新和日常使用，别压到见底。

### 0.3 压缩卷步骤（截图位置说明）

1. 右键开始菜单 →「磁盘管理」（或刷机工具向导里点「打开磁盘管理」）。
2. 窗口下半部分是磁盘条形图，找到「磁盘 0」上蓝色的 C 盘分区
   （通常最大、标着 NTFS 和 C:）。
3. **右键 C 盘分区 →「压缩卷」**，稍等它计算可压缩空间。
4. 弹出窗口中间有「输入压缩空间量(MB)」，把里面数字改成上表的 MB 数，
   点右下「压缩」。
5. 完成后 C 盘右边多出一块**黑色条**，写着「未分配」和容量。
   这就是给 Linux 的空间，创建分区到此完成。

> ⚠ 黑色「未分配」保持原样：**不要**右键新建简单卷、不要格式化、
> 不要分配盘符。Debian 安装程序会自己用它建分区。
> 压缩完回刷机工具点「重新检测」，未分配空间够 30GB 左右即可。

### 0.4 分区红线

- **不要删/格式化 EFI 系统分区**（几百 MB，标着 EFI）和**恢复分区**，
  删了 Windows 可能起不来、也无法重置。
- 装 Debian 时**不要选「使用整个磁盘」**，那会清空 Windows。
- 不要把未分配空间在 Windows 里格式化成 NTFS/exFAT。
- 磁盘管理里显示「动态」磁盘或组了 RAID 的，不要装双系统，先咨询。

### 0.5 分区常见问题

- **能压缩的量很小**（剩余很多却只能压几 GB）：休眠文件、页面文件、
  系统保护还原点等不可移动文件挡在分区尾部。依次试：
  管理员终端 `powercfg /h off` 关休眠 → 关系统保护 →
  页面文件临时设小 →「碎片整理和优化驱动器」优化 C 盘 → 重启再压缩。
  还不行就别硬来，清理大文件或换大硬盘。
- **C 盘右边紧挨着恢复分区**：压缩出的未分配空间在恢复分区右边，
  Debian 照样能装，不用挪动/删除恢复分区。
- **NVMe 硬盘装 Debian 时看不到盘**：多半 BIOS 里硬盘模式是
  RAID/RST，需改 AHCI。改之前先查自己机型教程——直接改 Windows
  会蓝屏，要先让 Windows 装好 AHCI 驱动再切换。
- **交换分区（swap）**：用安装向导自动分区会自己建，不用手动管；
  小内存机器它能防止后端被系统杀掉。

## 第 1 步：制作 Linux 启动盘（Windows 里做）

1. 下载 Debian ISO（推荐 Debian 12/13，netinst 或 live 版均可），
   并记下官网公布的 SHA256。
2. 运行刷机工具 `jtlt-flasher.exe`（在仓库 Release 的 `flasher-latest` 里下载，
   仅 64 位 Windows）。工具未做代码签名，Windows 会弹蓝色拦截
   「Windows 已保护你的电脑」：点「更多信息」→「仍要运行」。
   它会要求管理员权限。先在「① 双系统分区向导」确认分区就绪，
   再切到「② 制作启动盘」。
3. 选 U 盘（工具只列可移动 USB 磁盘，系统盘不会出现）、选 ISO、
   可选填 SHA256 先校验，确认两次后写入，写完会自动读回校验。
   **写入会清空 U 盘全部数据。**写完 Windows 若弹出
   「使用驱动器前需要格式化」，千万别点格式化，点「取消」。

## 第 2 步：安装 Debian（双系统）

1. 重启小主机，开机按启动菜单键选 U 盘启动（常见 F12 / F7 / F11 / Del，
   以主板提示为准）。
2. 进入 Debian 安装程序，分区步骤选**「向导 - 使用最大的连续空闲空间」**，
   它只用第 0 步预留的未分配空间，自动建根分区和交换分区；
   手动分区也只能用这块空闲空间。
   不要格式化、不要删除任何 Windows 分区（NTFS / EFI / 恢复分区都别动）。
3. 安装引导程序（GRUB）到整块硬盘。装完重启出现双系统菜单：
   选 Debian 进 Linux，选 Windows Boot Manager 进 Windows。
   默认启动项可在 Debian 里改 GRUB 配置（`GRUB_DEFAULT`）。

> Secure Boot 一般不用关，Debian 官方镜像支持 Secure Boot。
> 如果 U 盘不出现在启动菜单，先换 USB 口、确认 ISO 写入成功，
> 再考虑进 BIOS 检查启动顺序——不要照网上教程乱关安全选项。
>
> Windows 大更新后双系统菜单没了：多半引导顺序被改。
> 进 BIOS 把 `debian` 设为第一启动项；还不行用启动 U 盘进
> 救援模式（Rescue mode）重装 GRUB。
> 两个系统时间差 8 小时：在 Debian 里执行
> `sudo timedatectl set-local-rtc 1`，并确认快速启动已关。

## 第 3 步：一条命令装后端（Debian 里做）

```bash
sudo apt update && sudo apt install -y git ca-certificates curl
git clone https://github.com/wen775866/jtlt.git
cd jtlt
sudo bash linux/install.sh
```

> 若 `sudo` 报 command not found 或不在 sudoers（装 Debian 时设了 root
> 密码就会这样）：先 `su -` 切到 root，执行
> `apt install -y sudo && usermod -aG sudo 你的用户名`，退出重新登录后再跑上面命令；
> 或者全程用 root 执行（去掉 sudo）。
> 脚本需要能访问 GitHub/NodeSource/npm；国内网络慢时可加镜像：
> `JTLT_NPM_REGISTRY=https://registry.npmmirror.com sudo -E bash linux/install.sh`

脚本会：装 Node.js 22（已有新版则跳过）、把代码放到 `/opt/jtlt`、
建数据目录 `/var/lib/jtlt`、注册 systemd 服务（开机自启、崩溃自动重启），
最后打印局域网地址。重复运行是安全的，只更新代码不动数据。

## 第 4 步：绑定 APK

1. 看首次配对码：`journalctl -u jtlt --no-pager | grep 配对码 | tail -1`
   （配对码 30 分钟过期；过期就 `sudo systemctl restart jtlt` 再看新码）
2. 家人手机连同一个 WiFi，APK 设置里填 `小主机IP:3000` 和配对码绑定。
3. 第一个绑定的设备自动成为管理员，其他家人由管理员生成配对码加入。
4. 建议在路由器里给小主机固定局域网 IP，避免重启后地址变化。

## 日常维护

```bash
systemctl status jtlt        # 看状态
journalctl -u jtlt -f        # 看日志
sudo bash /opt/jtlt/linux/update.sh    # 更新：拉代码、装依赖、重启、健康检查
```

更新脚本会先记下当前版本，拉代码（`git pull --ff-only`）、重装生产依赖
（`npm ci --omit=dev`）、重启服务并做健康检查；失败时会打印最近日志
（`journalctl -u jtlt`）和回滚到更新前版本的命令，照着执行即可。
数据目录 `/var/lib/jtlt` 不动，更新不丢数据、家人 APK 不用重新绑定。
国内网络慢可加镜像：`JTLT_NPM_REGISTRY=https://registry.npmmirror.com sudo -E bash /opt/jtlt/linux/update.sh`。
注意：`npm ci` 会清掉手动装的可选包（如语音识别的 sherpa-onnx-node），
更新后需按下面 ASR 一节重装一次。
若 `/opt/jtlt` 不是 git 仓库（install.sh 复制代码装的），更新脚本会提示
改用新版代码重跑 `sudo bash linux/install.sh`。

开机自启：install.sh 已注册 systemd 服务并 `systemctl enable jtlt`，
小主机重启后后端自动启动。可核实：`systemctl is-enabled jtlt` 应输出
`enabled`。备份就是备份 `/var/lib/jtlt` 目录。不要把 3000 端口映射到公网。

## 全流程安全审计清单（防无法进入系统）

刷机工具向导里有硬性检查清单：备份、BitLocker 恢复密钥、关快速启动、
接通电源、磁盘健康、固件/分区表匹配、分区红线等未全部勾选时，
**禁止写入启动盘**。其中快速启动未关、磁盘健康异常、固件/分区表组合
不正常这三项由工具自动检测，检测报红时光勾选也没用，必须处理后
点「重新检测」；检测不到状态的项目必须手动核对后勾选。

| 顺序 | 目的 | 操作 | 成功标志 | 失败停在哪 |
| --- | --- | --- | --- | --- |
| 1 | 防丢数据 | 备份重要文件；保存并验证 BitLocker 恢复密钥能查到 | 备份能打开、密钥在手边 | 密钥找不到就停，先找回再分区 |
| 2 | 防分区后进不了 Windows | 关快速启动；确认磁盘健康（SMART Healthy）；非动态磁盘/RAID/存储空间 | 向导检测全绿 | 磁盘异常/动态磁盘就停，咨询卖家 |
| 3 | 固件匹配 | 确认 UEFI+GPT 或 Legacy+MBR；Secure Boot 保持开启，用官方 Debian ISO（支持签名）；32 位 UEFI 老机器不装 64 位 Debian | 向导固件行无警告 | 组合不匹配就停 |
| 4 | 创建 Linux 空间 | 磁盘管理压缩卷，留黑色「未分配」，不新建卷不格式化 | 未分配 ≥30GB 左右 | 可压缩量太小按 0.5 处理，不硬压 |
| 5 | 做启动盘 | EXE 只写可移动 U 盘，ISO 先 SHA256 校验，写入两次确认 | 写入 100% 无报错 | 校验不一致重新下载 ISO |
| 6 | 正常关机 | 关机（不是睡眠/休眠），接通电源，U 盘启动 | 进 Debian 安装界面 | U 盘不出现换口/查启动顺序 |
| 7 | 安装分区 | 只选「向导-使用最大的连续空闲空间」；NTFS 是 Windows 不格式化；EFI 分区复用不格式化；GRUB 装整盘 EFI | 分区方案里 Windows 分区未动 | 看不懂分区表就停，拍照问卖家 |
| 8 | 驱动预案 | 优先有线网；WiFi 认不出用带 non-free firmware 的 ISO | 安装中能联网或能离线装完 | 无网卡驱动先装完系统再补 |
| 9 | 装完验证 | GRUB 菜单 Debian+Windows 都在且都能进，再设默认项；校准双系统时钟 | 两个系统轮流重启都正常 | 只有一个能进看恢复手册 |
| 10 | 长期维护 | Windows 大更新后复查快速启动和引导顺序；Linux 保留旧内核 | 更新后仍双启动 | 菜单消失按恢复手册修 |

## 无法进入系统兜底恢复手册

**原则：先停手、先抢救数据，不要乱点重装/格式化。**

1. **开机直接进 Windows、没双系统菜单**：进 BIOS 启动顺序把
   `debian` 设第一，或开机按启动菜单键手动选 debian。
   多半是 Windows 更新改了引导顺序，数据都在。
2. **黑屏或 `grub rescue>` 提示符**：不要乱输命令。用启动 U 盘进
   Debian 安装程序的救援模式（Rescue mode），选根分区后重装 GRUB。
3. **Windows 进不去/蓝屏**：用 Windows 安装 U 盘 → 修复计算机 →
   启动修复。提示输入 BitLocker 恢复密钥时，输入第 1 步保存的密钥；
   密钥找不到就停，联系卖家，不要格式化。
4. **两个系统都进不去**：U 盘启动 Live 系统，先把重要数据拷到
   移动硬盘抢救，再谈修复引导或重装。
5. **立即停止并联系卖家，不要继续点**：提示分区表损坏、硬盘异响或
   BIOS 里检测不到硬盘、BitLocker 密钥丢失、没备份却提示格式化、
   磁盘健康警告。继续操作可能把可恢复变成不可恢复。

## 可选：离线语音转文字（ASR）

默认不装语音引擎（保持低配机轻量）。管理员想启用时在小主机上：

```bash
cd /opt/jtlt && sudo npm install sherpa-onnx-node
# 下载模型（约 79MB）并解压到 /opt/jtlt-models
sudo mkdir -p /opt/jtlt-models && cd /opt/jtlt-models
sudo curl -LO https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2
sudo tar -xjf sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2
echo 'ASR_MODEL_DIR=/opt/jtlt-models/sherpa-onnx-paraformer-zh-small-2024-03-09' | sudo tee /etc/jtlt.env
sudo systemctl restart jtlt
```

内存账：2 线程识别峰值约 173MB，2GB 机器可用，识别串行排队。
注意：重跑 `linux/install.sh` 或 `linux/update.sh` 更新代码会用 `npm ci` 重装依赖，
`sherpa-onnx-node` 会被清掉，更新后需重装一次。
目前后端接口 `/api/asr`（16kHz PCM16 WAV，base64，最长 20 秒）已接通；
APK/网页的录音按钮还没接，界面仍提示先用文字输入，不会假装识别。


## 可选：远程与 AI 预配置（jtlt-config.json）

刷机工具「③ 远程与 AI 配置」页签可生成 `jtlt-config.json`（Tailscale
组网、Cloudflare Tunnel 域名、Worker AI、SSH 远程维护，全部可选）。
Debian 装好后把文件拷到 U 盘插上小主机，`install.sh` 末尾会自动
搜索并应用；也可手动重跑（幂等）：

```bash
sudo bash linux/firstboot.sh /media/<用户>/<卷标>/jtlt-config.json
```

四项怎么填、哪里获取、风险与关闭方法见仓库根 README「远程与 AI
预配置」一节。配置文件含密钥，应用后删除 U 盘副本。
