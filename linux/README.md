# 小主机双系统 + 后端安装

给已有 Windows 的小主机装 Linux 双系统，再一条命令装家庭 AI 管家后端。
全程不自动分区、不改 BIOS，危险步骤都由你手动确认。

## 第 0 步：装双系统前（Windows 里做）

1. **备份**重要文件到移动硬盘或网盘。
2. 如果开了 BitLocker，**保存恢复密钥**（设置 → 隐私和安全性 → 设备加密）。
3. 关闭快速启动：控制面板 → 电源选项 → 选择电源按钮的功能 → 取消「启用快速启动」。
4. 压缩出空闲空间：右键开始菜单 → 磁盘管理 → 右键 C 盘 → 压缩卷，
   至少压缩 **30GB**（建议 50GB 以上），压缩出的空间保持「未分配」，不要新建分区。

## 第 1 步：制作 Linux 启动盘（Windows 里做）

1. 下载 Debian ISO（推荐 Debian 12/13，netinst 或 live 版均可），
   并记下官网公布的 SHA256。
2. 运行刷机工具 `jtlt-flasher.exe`（在仓库 Actions 构建产物或 Release 里下载），
   它会要求管理员权限。
3. 选 U 盘（工具只列可移动 USB 磁盘，系统盘不会出现）、选 ISO、
   可选填 SHA256 先校验，确认两次后写入。
   **写入会清空 U 盘全部数据。**

## 第 2 步：安装 Debian（双系统）

1. 重启小主机，开机按启动菜单键选 U 盘启动（常见 F12 / F7 / F11 / Del，
   以主板提示为准）。
2. 进入 Debian 安装程序，分区步骤选「使用最大的连续空闲空间」，
   或手动分区时**只用第 0 步预留的未分配空间**，
   不要格式化、不要删除任何 Windows 分区（NTFS / EFI 分区都别动）。
3. 安装引导程序（GRUB）到整块硬盘，装完重启会出现
   Debian / Windows 双系统选择菜单。

> Secure Boot 一般不用关，Debian 官方镜像支持 Secure Boot。
> 如果 U 盘不出现在启动菜单，先换 USB 口、确认 ISO 写入成功，
> 再考虑进 BIOS 检查启动顺序——不要照网上教程乱关安全选项。

## 第 3 步：一条命令装后端（Debian 里做）

```bash
sudo apt update && sudo apt install -y git
git clone https://github.com/wen775866/jtlt.git
cd jtlt
sudo bash linux/install.sh
```

脚本会：装 Node.js 22（已有新版则跳过）、把代码放到 `/opt/jtlt`、
建数据目录 `/var/lib/jtlt`、注册 systemd 服务（开机自启、崩溃自动重启），
最后打印局域网地址。重复运行是安全的，只更新代码不动数据。

## 第 4 步：绑定 APK

1. 看首次配对码：`journalctl -u jtlt -n 30 --no-pager`
2. 家人手机连同一个 WiFi，APK 设置里填 `小主机IP:3000` 和配对码绑定。
3. 第一个绑定的设备自动成为管理员，其他家人由管理员生成配对码加入。
4. 建议在路由器里给小主机固定局域网 IP，避免重启后地址变化。

## 日常维护

```bash
systemctl status jtlt        # 看状态
journalctl -u jtlt -f        # 看日志
sudo bash /opt/jtlt/linux/install.sh   # 更新到最新代码并重启
```

备份就是备份 `/var/lib/jtlt` 目录。不要把 3000 端口映射到公网。
