#!/usr/bin/env bash
# 家庭 AI 管家 · Linux 小主机更新后端
# 用法（root 或 sudo）：sudo bash /opt/jtlt/linux/update.sh
# 拉最新代码 -> 重装生产依赖 -> 重启 systemd 服务 -> 健康检查。
# 数据目录（/var/lib/jtlt）不动，更新不丢配对/提醒/聊天。
set -euo pipefail

INSTALL_DIR="${JTLT_DIR:-/opt/jtlt}"
PORT="${JTLT_PORT:-3000}"

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 运行：sudo bash $INSTALL_DIR/linux/update.sh" >&2
  exit 1
fi
if [ ! -d "$INSTALL_DIR/.git" ]; then
  echo "$INSTALL_DIR 不是 git 仓库（可能是 install.sh 复制代码装的），无法自动拉取更新。" >&2
  echo "请下载新版代码后重跑安装脚本：sudo bash linux/install.sh（数据不动）" >&2
  exit 1
fi
if ! command -v systemctl >/dev/null 2>&1; then
  echo "没找到 systemctl：需要带 systemd 的 Debian/Ubuntu。" >&2
  exit 1
fi

# 先记下当前版本，更新失败时给回滚命令
OLD_COMMIT="$(git -c "safe.directory=$INSTALL_DIR" -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"

rollback_hint() {
  echo "回滚到更新前版本（$OLD_COMMIT）：" >&2
  echo "  sudo git -c safe.directory=$INSTALL_DIR -C $INSTALL_DIR reset --hard $OLD_COMMIT" >&2
  echo "  cd $INSTALL_DIR && sudo npm ci --omit=dev && sudo systemctl restart jtlt" >&2
}

echo "==> 拉取最新代码（当前 $OLD_COMMIT）"
if ! git -c "safe.directory=$INSTALL_DIR" -C "$INSTALL_DIR" pull --ff-only; then
  echo "拉取失败（多半是网络问题或本地改过代码）。旧版本未停、继续可用。" >&2
  echo "本地改动可先看：git -C $INSTALL_DIR status；网络好了再重跑本脚本。" >&2
  exit 1
fi
NEW_COMMIT="$(git -c "safe.directory=$INSTALL_DIR" -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
echo "==> 代码版本：$OLD_COMMIT -> $NEW_COMMIT"

echo "==> 安装依赖（生产模式只装 express）"
# npm ci 不改写 lockfile；国内网络慢可设 JTLT_NPM_REGISTRY=https://registry.npmmirror.com
if ! (cd "$INSTALL_DIR" && npm ci --omit=dev --no-audit --no-fund ${JTLT_NPM_REGISTRY:+--registry="$JTLT_NPM_REGISTRY"} >/dev/null); then
  echo "依赖安装失败，多半是网络问题。换镜像源重试：" >&2
  echo "  JTLT_NPM_REGISTRY=https://registry.npmmirror.com sudo -E bash $INSTALL_DIR/linux/update.sh" >&2
  rollback_hint
  exit 1
fi
chmod -R a+rX "$INSTALL_DIR"

echo "==> 重启服务"
systemctl restart jtlt

# 健康检查：服务真起来了才报完成
HEALTHY=0
HEALTH_BODY=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if HEALTH_BODY="$(curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null)"; then
    HEALTHY=1
    break
  fi
  sleep 1
done
if [ "$HEALTHY" -ne 1 ]; then
  echo "==> 更新后服务没起来，最近日志：" >&2
  journalctl -u jtlt -n 30 --no-pager >&2 || true
  echo "看完整日志：journalctl -u jtlt -f" >&2
  rollback_hint
  exit 1
fi

echo "==> 更新完成，健康检查通过：$HEALTH_BODY"
echo "    数据目录未动；家人 APK 不用重新绑定。"
