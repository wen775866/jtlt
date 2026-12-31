#!/usr/bin/env bash
# 家庭AI管家 · 一键部署（低配 Linux 小主机）
#
# 用法（在解压后的 family-butler-server 目录里）：
#   sudo bash install.sh                 # 正式部署：专用用户 + systemd 开机自启
#   bash install.sh --prefix ~/family-butler --no-systemd --port 8765
#                                        # 模拟/无 systemd 环境：装到指定目录并后台启动
#
# 特性：幂等——重复运行只更新程序文件、重启服务，不删除、不覆盖已有数据
#       （数据目录里的 reminders.db 原样保留）；任何一步失败立即停下并报错。
# 不做的事：不改客户网络、不装 Tailscale/Cloudflare（远程访问由客户自配）。
set -euo pipefail

PORT=8765
PREFIX=""
NO_SYSTEMD=0
NO_START=0
SERVICE_NAME="family-butler"
SERVICE_USER="family-butler"

die() { echo "✗ 部署失败：$*" >&2; exit 1; }
info() { echo "→ $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)     [ $# -ge 2 ] || die "--prefix 后面要跟安装目录"; PREFIX="$2"; shift 2 ;;
    --port)       [ $# -ge 2 ] || die "--port 后面要跟端口号"; PORT="$2"; shift 2 ;;
    --no-systemd) NO_SYSTEMD=1; shift ;;
    --no-start)   NO_START=1; shift ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "不认识的参数：$1（可用 --prefix 目录 / --port 端口 / --no-systemd / --no-start）" ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) die "端口必须是数字，收到的是：$PORT" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "端口要在 1-65535 之间，收到的是：$PORT"

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_FILES="app.py auth.py parser.py store.py system_info.py asr.py"
for f in $APP_FILES; do
  [ -f "$SRC_DIR/$f" ] || die "当前目录缺后端文件 $f，请在解压完整的 family-butler-server 目录里运行本脚本"
done

# ---- 检查 python3（后端零依赖，只用标准库，需要 3.8+）----
command -v python3 >/dev/null 2>&1 || die "没找到 python3。请先装：Debian/Ubuntu 用 sudo apt install -y python3，装完再跑本脚本"
PYTHON_BIN="$(command -v python3)"
"$PYTHON_BIN" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' \
  || die "python3 版本太旧（$("$PYTHON_BIN" --version 2>&1)），需要 3.8 或更新，请升级后重试"
info "python3 检查通过：$("$PYTHON_BIN" --version 2>&1)"

# ---- 决定安装目录 ----
if [ "$NO_SYSTEMD" -eq 1 ]; then
  [ -n "$PREFIX" ] || PREFIX="$HOME/family-butler"
  mkdir -p "$PREFIX" || die "建不了安装目录 $PREFIX"
  PREFIX="$(cd "$PREFIX" && pwd)"
  APP_DIR="$PREFIX/app"
  DATA_DIR="$PREFIX/data"
  UNIT_PATH="$PREFIX/$SERVICE_NAME.service"
  LOG_FILE="$PREFIX/server.log"
  PID_FILE="$PREFIX/server.pid"
  SERVICE_USER="$(id -un)"
else
  [ "$(id -u)" -eq 0 ] || die "正式部署需要管理员权限，请用 sudo bash install.sh（或加 --no-systemd --prefix 目录 做模拟安装）"
  command -v systemctl >/dev/null 2>&1 \
    || die "这台机器没有 systemd（systemctl 不存在）。可改用：bash install.sh --no-systemd --prefix ~/family-butler"
  PREFIX="${PREFIX:-/opt/family-butler}"
  APP_DIR="$PREFIX/app"
  DATA_DIR="/var/lib/family-butler"
  UNIT_PATH="/etc/systemd/system/$SERVICE_NAME.service"
  LOG_FILE=""
  PID_FILE=""
fi
DB_PATH="$DATA_DIR/reminders.db"

HAD_DATA=0
[ -f "$DB_PATH" ] && HAD_DATA=1
if [ "$HAD_DATA" -eq 1 ]; then
  info "检测到已有数据 $DB_PATH，本次只更新程序，数据原样保留"
fi

# ---- 专用用户（仅 systemd 正式部署）----
if [ "$NO_SYSTEMD" -eq 0 ]; then
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    NOLOGIN="/usr/sbin/nologin"; [ -x "$NOLOGIN" ] || NOLOGIN="/bin/false"
    useradd --system --home-dir "$DATA_DIR" --shell "$NOLOGIN" "$SERVICE_USER" \
      || die "创建专用用户 $SERVICE_USER 失败"
    info "已创建专用用户 $SERVICE_USER（无登录权限，只跑本服务）"
  fi
fi

# ---- 建目录、复制程序文件（只复制 .py，绝不碰数据）----
mkdir -p "$APP_DIR" "$DATA_DIR" || die "建目录失败：$APP_DIR / $DATA_DIR"
for f in $APP_FILES; do
  cp "$SRC_DIR/$f" "$APP_DIR/$f" || die "复制 $f 到 $APP_DIR 失败"
done
chmod 755 "$APP_DIR"
chmod 644 "$APP_DIR"/*.py
if [ "$NO_SYSTEMD" -eq 0 ]; then
  chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR" || die "设置数据目录权限失败"
  chmod 750 "$DATA_DIR"
else
  chmod 700 "$DATA_DIR"
fi
info "程序已装到 $APP_DIR，数据目录 $DATA_DIR"

# ---- 生成 systemd unit（开机自启、失败自动重启、最小权限）----
cat > "$UNIT_PATH" <<EOF
[Unit]
Description=家庭AI管家后端
After=network.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$APP_DIR
Environment=DB_PATH=$DB_PATH
Environment=PYTHONUNBUFFERED=1
ExecStart=$PYTHON_BIN $APP_DIR/app.py $PORT
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF
info "systemd 服务文件已生成：$UNIT_PATH"

if [ "$NO_START" -eq 1 ]; then
  echo "✓ 文件已就位（--no-start，未启动服务）"
  exit 0
fi

# ---- 健康检查：无令牌访问 /api/status 应回 401，说明服务在监听 ----
health_ok() {
  "$PYTHON_BIN" - "$PORT" <<'PYEOF'
import sys, urllib.request, urllib.error
try:
    urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/api/status", timeout=2)
    sys.exit(1)  # 无令牌居然 200，不正常
except urllib.error.HTTPError as e:
    sys.exit(0 if e.code == 401 else 1)
except Exception:
    sys.exit(1)
PYEOF
}

PAIRING_CODE=""
START_EPOCH="$(date +%s)"

if [ "$NO_SYSTEMD" -eq 0 ]; then
  systemctl daemon-reload || die "systemctl daemon-reload 失败"
  systemctl enable "$SERVICE_NAME" >/dev/null || die "设置开机自启失败（systemctl enable $SERVICE_NAME）"
  # restart 而非 start：重复部署时确保跑的是新程序；未绑定时配对码会刷新，下方重新读取
  systemctl restart "$SERVICE_NAME" || die "启动服务失败，看日志：sudo journalctl -u $SERVICE_NAME -n 50"
else
  # 模拟模式：先停掉本目录之前启动的旧进程（核对命令行，避免误杀）
  if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      if tr '\0' ' ' < "/proc/$OLD_PID/cmdline" 2>/dev/null | grep -q "$APP_DIR/app.py"; then
        kill "$OLD_PID" 2>/dev/null || true
        for _ in 1 2 3 4 5 6 7 8 9 10; do
          kill -0 "$OLD_PID" 2>/dev/null || break
          sleep 0.5
        done
        kill -9 "$OLD_PID" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE"
  fi
  LOG_OFFSET=0
  [ -f "$LOG_FILE" ] && LOG_OFFSET="$(wc -c < "$LOG_FILE")"
  touch "$LOG_FILE"; chmod 600 "$LOG_FILE"
  DB_PATH="$DB_PATH" PYTHONUNBUFFERED=1 nohup "$PYTHON_BIN" "$APP_DIR/app.py" "$PORT" >>"$LOG_FILE" 2>&1 &
  echo $! > "$PID_FILE"
  info "服务已后台启动（PID $(cat "$PID_FILE")，日志 $LOG_FILE）"
fi

# ---- 等健康检查通过 ----
HEALTHY=0
for _ in $(seq 1 30); do
  if health_ok; then HEALTHY=1; break; fi
  if [ "$NO_SYSTEMD" -eq 1 ]; then
    kill -0 "$(cat "$PID_FILE")" 2>/dev/null || break
  fi
  sleep 0.5
done
if [ "$HEALTHY" -ne 1 ]; then
  if [ "$NO_SYSTEMD" -eq 1 ]; then
    echo "--- 服务日志最后 20 行 ---" >&2
    tail -n 20 "$LOG_FILE" >&2 || true
    die "健康检查没通过（端口 $PORT 可能被占用，或服务启动报错，看上面日志）"
  else
    die "健康检查没通过，看日志：sudo journalctl -u $SERVICE_NAME -n 50"
  fi
fi
info "健康检查通过：服务在端口 $PORT 正常监听"

# ---- 读首次绑定配对码（只读本次启动的输出，避免拿到旧码）----
if [ "$NO_SYSTEMD" -eq 1 ]; then
  PAIRING_CODE="$(tail -c "+$((LOG_OFFSET + 1))" "$LOG_FILE" \
    | grep -oE '首次绑定配对码：[0-9]{6}' | tail -n 1 | grep -oE '[0-9]{6}' || true)"
else
  PAIRING_CODE="$(journalctl -u "$SERVICE_NAME" --since "@$START_EPOCH" -o cat --no-pager 2>/dev/null \
    | grep -oE '首次绑定配对码：[0-9]{6}' | tail -n 1 | grep -oE '[0-9]{6}' || true)"
fi

# ---- 局域网地址 ----
LAN_IP=""
if command -v hostname >/dev/null 2>&1; then
  LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
fi
if [ -z "$LAN_IP" ]; then
  LAN_IP="$("$PYTHON_BIN" - <<'PYEOF' 2>/dev/null || true
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try:
    s.connect(("8.8.8.8", 80))
    print(s.getsockname()[0])
except Exception:
    print("127.0.0.1")
PYEOF
)"
fi

echo ""
echo "✓ 部署完成"
echo "  小主机地址：$LAN_IP:$PORT"
if [ -n "$PAIRING_CODE" ]; then
  echo "  首次绑定配对码：$PAIRING_CODE（30 分钟内有效，只能用一次）"
  echo "  下一步：手机打开 App → 设置 → 绑定小主机，填地址 $LAN_IP:$PORT 和上面的配对码，"
  echo "          第一个绑定的手机自动成为管理员。配对码过期就重启服务生成新码。"
elif [ "$HAD_DATA" -eq 1 ]; then
  echo "  已有数据：绑过的手机不用重新绑定，加家人由管理员在 App 设置里生成配对码；"
  echo "          若还没绑过第一台，重启服务后配对码会出现在日志里。"
else
  echo "  下一步：手机打开 App → 设置 → 绑定小主机，填地址 $LAN_IP:$PORT；"
  if [ "$NO_SYSTEMD" -eq 1 ]; then
    echo "          配对码在日志 $LOG_FILE 里（搜「首次绑定配对码」）。"
  else
    echo "          配对码看日志：sudo journalctl -u $SERVICE_NAME -n 20（搜「首次绑定配对码」）。"
  fi
fi
if [ "$NO_SYSTEMD" -eq 0 ]; then
  echo "  服务管理：sudo systemctl status|restart|stop $SERVICE_NAME（已设开机自启、失败自动重启）"
fi
echo "  提示：不在家时想远程连，由你自己配 Tailscale/Cloudflare 等组网，本脚本不改你的网络。"
