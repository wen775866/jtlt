# 闲置手机当后端（Termux 部署）

没有小主机的家庭，可以用一台闲置安卓手机跑后端：装 Termux，跑一条安装命令，
这台手机就是家里的后端，家人 APK 连它的局域网地址即可。数据存在手机本地
`~/jtlt-data/state.json`，重启不丢配对、提醒和聊天记录。

## 准备

1. 闲置手机连家里 WiFi，插着充电器长期供电（后端要一直在线）。
2. 安装 Termux：优先从 F-Droid 或 Termux 官网装，不要用 Play 商店的旧版。
3. 在手机设置里把 Termux 的电池优化设为「不限制/允许后台运行」，
   否则系统会杀掉后端。各品牌路径不同，一般在
   设置 → 应用 → Termux → 电池。
4. 建议在路由器里给这台手机固定局域网 IP（DHCP 地址保留），
   这样 APK 里填的地址不会变。不会设置也可以先用，先记下启动时打印的 IP。

## 安装（一条命令）

在 Termux 里粘贴这一条（仓库已公开，不需要账号；全新 Termux 没有 git，
这条命令会先装 git 再拉代码）：

```bash
pkg update -y && pkg install -y git && git clone https://github.com/wen775866/jtlt.git && cd jtlt
```

（卖方给了代码包的，解压后在 Termux 里进入代码目录即可。）

然后运行：

```bash
bash termux/install.sh
```

脚本会自动装 Node.js、装后端依赖、建数据目录、保持唤醒，
并写好开机自启脚本。

## 启动

```bash
bash termux/start.sh
```

启动后屏幕会打印类似：

```text
局域网地址 http://192.168.1.10:3000（APK 设置里填 192.168.1.10:3000）
首次绑定配对码：123456（xx:xx 前有效，一次有效）
```

家人打开 APK → 设置 → 填 `192.168.1.10:3000`（换成屏幕上打印的 IP）和
6 位配对码绑定。第一个绑定的自动成为管理员，之后由管理员生成配对码给其他家人。
配对码 30 分钟过期；过期了在 Termux 里按 `Ctrl+C` 停掉、重跑
`bash termux/start.sh`，屏幕会打印新码。

停止后端：在 Termux 窗口按 `Ctrl+C`。

## 开机自启

另外安装 **Termux:Boot**（和 Termux 同一来源安装）并打开一次，
之后手机重启会自动启动后端（安装脚本已把自启脚本写到 `~/.termux/boot/jtlt.sh`）。

## 更新

```bash
bash termux/update.sh
bash termux/start.sh
```

数据在 `~/jtlt-data`，更新代码不会丢。备份数据就是备份这个目录。

## 常见问题

- **APK 连不上**：确认手机和家人设备在同一 WiFi；地址填的是启动打印的
  局域网 IP 加 `:3000`；Termux 窗口里后端还在运行；浏览器打开
  `http://IP:3000/api/health` 应返回 `{"ok":true,...}`。
- **过一会儿就断**：电池优化没关，或没保持唤醒。重跑 `bash termux/start.sh`
  并检查电池设置；Termux 通知里点 Acquire wakelock。
- **IP 变了**：路由器里给手机做 DHCP 地址保留固定 IP，然后 APK 里改一次地址。
- **端口被占**：`PORT=3001 bash termux/start.sh` 换端口，APK 里填新端口。
- **不要把后端暴露到公网**：不要做端口映射到互联网，只在家里局域网用；
  外出访问请用客户自己的组网工具，不要把 3000 端口直接映射出去。
- **手机发热**：长期插电 + 后台运行会有热量，放通风处，电量别长期 100% 满充
  （有充电上限设置的手机打开它）。
