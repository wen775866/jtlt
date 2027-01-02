#!/usr/bin/env bash
# 家庭 AI 管家 · 首次启动预配置应用（幂等，可重复运行）
#
# 读取刷机工具 EXE 生成的 jtlt-config.json，按填了的项目逐项启用：
#   1. Tailscale 组网（tailscale_auth_key）
#   2. Cloudflare Tunnel 域名（cloudflare_tunnel_token）
#   3. Worker AI（worker_ai.account_id/api_token/model → /etc/jtlt.env）
#   4. SSH 远程维护（ssh_public_key，填了才装 openssh-server）
# 全部可选；单项失败只打印中文排查提示，不阻断后端启动（退出码恒为 0，
# 除非用法错误）。密钥不打印到日志。
#
# 用法（root）：sudo bash linux/firstboot.sh [配置文件路径]
# 不给路径时依次找：$JTLT_CONFIG、/etc/jtlt/jtlt-config.json、
# 当前目录、/media/*/*/jtlt-config.json、/mnt/*/jtlt-config.json、
# ~/jtlt-config.json（U 盘插上后通常自动挂在 /media/<用户>/<卷标>/）。
set -uo pipefail

PORT="${JTLT_PORT:-3000}"
DATA_DIR="${JTLT_DATA_DIR:-/var/lib/jtlt}"
ENV_FILE="/etc/jtlt.env"
LOG_PREFIX="[jtlt-firstboot]"

log() { echo "$LOG_PREFIX $*"; }
warn() { echo "$LOG_PREFIX ⚠ $*" >&2; }

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 运行：sudo bash linux/firstboot.sh" >&2
  exit 1
fi

# --- 找配置文件 ---
CONFIG="${1:-${JTLT_CONFIG:-}}"
if [ -z "$CONFIG" ]; then
  for cand in /etc/jtlt/jtlt-config.json ./jtlt-config.json \
      /media/*/*/jtlt-config.json /mnt/*/jtlt-config.json \
      "$HOME/jtlt-config.json"; do
    # shellcheck disable=SC2086
    for f in $cand; do
      if [ -f "$f" ]; then CONFIG="$f"; break 2; fi
    done
  done
fi
if [ -z "$CONFIG" ] || [ ! -f "$CONFIG" ]; then
  log "没找到 jtlt-config.json，跳过预配置（后端照常运行）。"
  log "想启用 Tailscale/域名/Worker AI/SSH：用刷机工具「③ 远程与 AI 配置」生成配置文件，"
  log "拷到 U 盘插上小主机，再运行：sudo bash linux/firstboot.sh /media/<用户>/<卷标>/jtlt-config.json"
  exit 0
fi
log "读取预配置：$CONFIG（内容含密钥，不会打印）"

# --- 用 node 解析 JSON（后端本来就依赖 Node），输出 shell 安全赋值 ---
# 密钥只进变量不进日志；node 不在时给出提示并跳过。
if ! command -v node >/dev/null 2>&1; then
  warn "没找到 node，无法解析配置。先跑 sudo bash linux/install.sh 装后端，再重跑本脚本。"
  exit 0
fi
PARSED="$(node -e '
const fs = require("fs");
let cfg;
try { cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
catch { console.error("配置文件不是合法 JSON"); process.exit(2); }
const get = (o, k) => (o && typeof o[k] === "string" ? o[k].trim() : "");
const wa = (cfg && typeof cfg.worker_ai === "object" && cfg.worker_ai) || {};
const fields = {
  TS_KEY: get(cfg, "tailscale_auth_key"),
  TS_HOST: get(cfg, "tailscale_hostname"),
  CF_TUNNEL_TOKEN: get(cfg, "cloudflare_tunnel_token"),
  CF_DOMAIN: get(cfg, "cloudflare_domain"),
  CF_AI_ACCOUNT: get(wa, "account_id"),
  CF_AI_TOKEN: get(wa, "api_token"),
  CF_AI_MODEL: get(wa, "model"),
  SSH_KEY: get(cfg, "ssh_public_key"),
  SSH_USER: get(cfg, "ssh_user"),
};
const shQuote = (s) => "\x27" + s.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
for (const [k, v] of Object.entries(fields)) {
  if (/[\r\n\0]/.test(v)) { console.error("字段 " + k + " 含非法字符，已拒绝"); process.exit(2); }
  console.log(k + "=" + shQuote(v));
}
' "$CONFIG")" || { warn "配置文件解析失败，跳过预配置。后端照常运行，修好配置后重跑本脚本。"; exit 0; }
eval "$PARSED"

# 本机留一份收紧权限的副本，方便重跑；提醒删 U 盘原件
mkdir -p /etc/jtlt
if [ "$CONFIG" != "/etc/jtlt/jtlt-config.json" ]; then
  install -m 600 "$CONFIG" /etc/jtlt/jtlt-config.json 2>/dev/null || true
  log "配置已保存到 /etc/jtlt/jtlt-config.json（0600）。U 盘上的原件含密钥，装完请删除。"
fi

apt_install() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq "$@" >/dev/null 2>&1
}

# --- 1. Tailscale ---
if [ -n "${TS_KEY:-}" ]; then
  log "配置 Tailscale 组网…"
  if ! command -v tailscale >/dev/null 2>&1; then
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL https://tailscale.com/install.sh | sh >/dev/null 2>&1 || true
    fi
  fi
  if command -v tailscale >/dev/null 2>&1; then
    systemctl enable --now tailscaled >/dev/null 2>&1 || true
    TS_ARGS=(up --auth-key "$TS_KEY" --accept-dns=false)
    [ -n "${TS_HOST:-}" ] && TS_ARGS+=(--hostname "$TS_HOST")
    if tailscale "${TS_ARGS[@]}" >/dev/null 2>&1; then
      TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
      log "Tailscale 已加入${TS_IP:+，本机 Tailscale IP：$TS_IP}。APK 可用 ${TS_IP:-100.x.x.x}:$PORT 异地绑定。"
    else
      warn "Tailscale 加入失败：多半是 auth key 过期/已用过/填错。"
      warn "去 login.tailscale.com → Settings → Keys 重新生成一次性 key，改配置后重跑本脚本。"
    fi
  else
    warn "Tailscale 安装失败（网络问题？）。手动装：curl -fsSL https://tailscale.com/install.sh | sh，再重跑本脚本。"
  fi
fi

# --- 2. Cloudflare Tunnel ---
if [ -n "${CF_TUNNEL_TOKEN:-}" ]; then
  log "配置 Cloudflare Tunnel${CF_DOMAIN:+（域名 $CF_DOMAIN）}…"
  if ! command -v cloudflared >/dev/null 2>&1; then
    ARCH="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
    TMP_DEB="$(mktemp /tmp/cloudflared.XXXXXX.deb)"
    if curl -fsSL -o "$TMP_DEB" \
        "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb" \
        && dpkg -i "$TMP_DEB" >/dev/null 2>&1; then
      :
    else
      warn "cloudflared 下载/安装失败（架构 $ARCH，网络问题？）。手动装见 developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
    fi
    rm -f "$TMP_DEB"
  fi
  if command -v cloudflared >/dev/null 2>&1; then
    # token 只写进 0600 的 systemd 环境文件，cloudflared 自己读 TUNNEL_TOKEN
    # 环境变量；不要写 --token ${TUNNEL_TOKEN}，展开后会出现在 ps 进程命令行里
    install -m 600 /dev/null /etc/jtlt-cloudflared.env
    printf 'TUNNEL_TOKEN=%s\n' "$CF_TUNNEL_TOKEN" > /etc/jtlt-cloudflared.env
    chmod 600 /etc/jtlt-cloudflared.env
    cat > /etc/systemd/system/jtlt-cloudflared.service <<'EOF'
[Unit]
Description=家庭 AI 管家 Cloudflare Tunnel (cloudflared)
After=network-online.target jtlt.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/jtlt-cloudflared.env
ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate run
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload >/dev/null 2>&1 || true
    if systemctl enable --now jtlt-cloudflared.service >/dev/null 2>&1; then
      log "Cloudflare Tunnel 已启动。确认 Cloudflare 后台隧道里域名指向 http://localhost:$PORT，"
      log "之后 APK/浏览器可用 https://${CF_DOMAIN:-你的域名} 访问（注意：域名公开可达，配对码和令牌别外泄）。"
    else
      warn "cloudflared 服务启动失败：journalctl -u jtlt-cloudflared -n 20 看原因（token 填错最常见）。"
    fi
  fi
fi

# --- 3. Worker AI → /etc/jtlt.env（后端 systemd 服务已引用该文件）---
if [ -n "${CF_AI_ACCOUNT:-}" ] && [ -n "${CF_AI_TOKEN:-}" ]; then
  log "配置 Worker AI…"
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  # 幂等：用 0600 临时文件先删旧的 CF_AI_* 行再追加，避免密钥短暂暴露
  ENV_TMP="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
  ENV_NEW="$(mktemp "${ENV_FILE}.new.XXXXXX")"
  chmod 600 "$ENV_TMP" "$ENV_NEW"
  grep -v '^CF_AI_' "$ENV_FILE" > "$ENV_TMP" 2>/dev/null || true
  {
    cat "$ENV_TMP" 2>/dev/null || true
    printf 'CF_AI_ACCOUNT_ID=%s\n' "$CF_AI_ACCOUNT"
    printf 'CF_AI_API_TOKEN=%s\n' "$CF_AI_TOKEN"
    [ -n "${CF_AI_MODEL:-}" ] && printf 'CF_AI_MODEL=%s\n' "$CF_AI_MODEL"
  } > "$ENV_NEW"
  chmod 600 "$ENV_NEW"
  mv "$ENV_NEW" "$ENV_FILE"
  rm -f "$ENV_TMP"
  if systemctl is-active --quiet jtlt.service 2>/dev/null; then
    systemctl restart jtlt.service >/dev/null 2>&1 || true
  fi
  log "Worker AI 已写入 $ENV_FILE（0600）并重启后端。管理员也可在 APK 设置里改/关。"
fi

# --- 4. SSH 远程维护（填了公钥才开）---
if [ -n "${SSH_KEY:-}" ]; then
  case "$SSH_KEY" in
    ssh-ed25519\ *|ssh-rsa\ *|ecdsa-sha2-*\ *|sk-*\ *) : ;;
    *) warn "ssh_public_key 格式不对（应以 ssh-ed25519 等开头、一行），跳过 SSH 配置。"; SSH_KEY="" ;;
  esac
fi
if [ -n "${SSH_KEY:-}" ]; then
  TARGET_USER="${SSH_USER:-${SUDO_USER:-}}"
  if [ -z "$TARGET_USER" ] || [ "$TARGET_USER" = "root" ]; then
    warn "没确定 SSH 登录用户（ssh_user 未填且无法从 sudo 推断，或填了 root）。"
    warn "为安全不给 root 开公钥登录：在配置里填 ssh_user 为你的普通用户名后重跑。"
  elif ! id "$TARGET_USER" >/dev/null 2>&1; then
    warn "用户 $TARGET_USER 不存在，跳过 SSH 配置。先建用户或改配置里的 ssh_user。"
  else
    log "配置 SSH 远程维护（用户 $TARGET_USER，公钥登录）…"
    if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then
      apt_install openssh-server || true
    fi
    USER_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
    if [ -n "$USER_HOME" ] && [ -d "$USER_HOME" ]; then
      install -d -m 700 -o "$TARGET_USER" -g "$TARGET_USER" "$USER_HOME/.ssh"
      AUTH_KEYS="$USER_HOME/.ssh/authorized_keys"
      touch "$AUTH_KEYS"
      if ! grep -qxF "$SSH_KEY" "$AUTH_KEYS" 2>/dev/null; then
        printf '%s\n' "$SSH_KEY" >> "$AUTH_KEYS"
      fi
      chown "$TARGET_USER:$TARGET_USER" "$AUTH_KEYS"
      chmod 600 "$AUTH_KEYS"
      systemctl enable --now ssh >/dev/null 2>&1 || systemctl enable --now sshd >/dev/null 2>&1 || true
      log "SSH 已开启：维护者可用对应私钥登录 $TARGET_USER@<小主机IP或Tailscale IP>。"
      log "⚠ 谁持有这把私钥谁就能登录这台小主机。关闭方法：删掉 $AUTH_KEYS 里这行，"
      log "   或 sudo systemctl disable --now ssh。建议只经 Tailscale 连，不要把 22 端口映射到公网。"
    else
      warn "找不到用户 $TARGET_USER 的家目录，跳过 SSH 配置。"
    fi
  fi
fi

# --- 健康检查（不阻断，重启后最多等 10 秒）---
if command -v curl >/dev/null 2>&1; then
  OK=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then OK=1; break; fi
    sleep 1
  done
  if [ "$OK" -eq 1 ]; then
    log "后端健康检查通过（端口 $PORT）。"
  else
    warn "后端暂时没响应（可能还没装/没启动）：先跑 sudo bash linux/install.sh，再看 journalctl -u jtlt。"
  fi
fi
log "预配置应用结束。改配置后重跑本脚本即可（幂等）。"
exit 0
