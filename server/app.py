"""家庭AI管家 Linux端后端骨架：零依赖（Python标准库），供APK调用。

启动：python3 app.py [端口]   默认 8765
鉴权：设备令牌。除 POST /api/pair 外所有 /api/* 都要带
      Authorization: Bearer <令牌>；角色/昵称由令牌决定，
      不再看 X-Role/X-User 自报请求头（见 auth.py）。
首次启动（零设备）控制台打印 6 位配对码，第一个配对的设备是管理员；
之后加家人由管理员生成配对码（POST /api/pairing-code）。
"""
import json, math, os, re, sys, threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

from parser import parse
from store import ReminderStore, ChatStore
from auth import AuthStore
import system_info
import asr

store = ReminderStore(os.environ.get("DB_PATH", "reminders.db"))
auth = AuthStore(store.db)
chat = ChatStore(store.db)
# 单连接 SQLite + 多线程：请求串行化，避免并发写竞态（家庭场景够用）
_request_lock = threading.Lock()

MAX_BODY_BYTES = 1024 * 1024          # JSON 请求体上限 1MB
ASR_AUDIO_DIR = os.environ.get("ASR_AUDIO_DIR", "")

# 危险动作分级：member 全拒；admin 需确认；AI永不执行
ADMIN_CONFIRM_ACTIONS = {"restart_service", "install_service", "uninstall_service", "kick_member"}
FORBIDDEN_ACTIONS = {"delete_all_files", "change_admin_password", "open_remote_entry", "run_shell"}
REMINDER_STATUSES = {"pending", "confirmed", "triggered", "done", "cancelled"}
DELAY_KEYS = {"seconds", "minutes", "hours", "days"}
_UNKNOWN_ACTION = object()


class BadRequest(Exception):
    def __init__(self, error, code=400):
        super().__init__(error)
        self.error, self.code = error, code


def _require_str(data, key, max_len=200, required=False):
    v = data.get(key)
    if v is None:
        if required:
            raise BadRequest(f"{key}_required")
        return None
    if not isinstance(v, str) or len(v) > max_len or (required and not v.strip()):
        raise BadRequest(f"invalid_{key}")
    return v


def _validate_trigger_at(value):
    if not isinstance(value, str):
        raise BadRequest("invalid_trigger_at")
    try:
        datetime.fromisoformat(value)
    except ValueError:
        raise BadRequest("invalid_trigger_at")
    return value


def _validate_repeat(value):
    if value is None:
        return None
    if not isinstance(value, str) or not re.fullmatch(r"daily|weekly|monthly(:([1-9]|[12]\d|3[01]))?", value):
        raise BadRequest("invalid_repeat")
    return value


def _validate_mem_gb(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BadRequest("invalid_mem_gb")
    if not math.isfinite(value) or value <= 0 or value > 1024:
        raise BadRequest("invalid_mem_gb")
    return float(value)


def _validate_delay(value):
    if not isinstance(value, dict) or not value:
        raise BadRequest("invalid_delay")
    total_seconds = 0.0
    for k, v in value.items():
        if k not in DELAY_KEYS or isinstance(v, bool) or not isinstance(v, (int, float)) \
                or not math.isfinite(v) or v < 0:
            raise BadRequest("invalid_delay")
        total_seconds += v * {"seconds": 1, "minutes": 60, "hours": 3600, "days": 86400}[k]
    if total_seconds <= 0 or total_seconds > 30 * 86400:
        raise BadRequest("invalid_delay")
    return value


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _body(self):
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return {}
        try:
            n = int(raw_len)
        except ValueError:
            raise BadRequest("invalid_content_length")
        if n < 0:
            raise BadRequest("invalid_content_length")
        if n > MAX_BODY_BYTES:
            # 排空已发送的数据再回 413，避免客户端收到连接重置丢响应
            remaining = min(n, 8 * 1024 * 1024)
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            raise BadRequest("body_too_large", code=413)
        if not n:
            return {}
        try:
            data = json.loads(self.rfile.read(n) or b"{}")
        except (ValueError, UnicodeDecodeError):
            raise BadRequest("invalid_json")
        if not isinstance(data, dict):
            raise BadRequest("invalid_json")
        return data

    def _device(self):
        """从 Authorization: Bearer <令牌> 解析设备；X-Role/X-User 一律忽略。"""
        header = self.headers.get("Authorization", "")
        parts = header.split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return None
        return auth.authenticate(parts[1].strip())

    # 全局兜底：任何异常都回 JSON，绝不断连接
    def do_GET(self):
        with _request_lock:
            try:
                self._get()
            except BadRequest as e:
                self._send(e.code, {"ok": False, "error": e.error})
            except Exception as e:
                print(f"[error] GET {self.path}: {e!r}", file=sys.stderr)
                self._send(500, {"ok": False, "error": "internal_error"})

    def do_POST(self):
        with _request_lock:
            try:
                self._post()
            except BadRequest as e:
                self._send(e.code, {"ok": False, "error": e.error})
            except Exception as e:
                print(f"[error] POST {self.path}: {e!r}", file=sys.stderr)
                self._send(500, {"ok": False, "error": "internal_error"})

    def do_DELETE(self):
        with _request_lock:
            try:
                self._delete()
            except BadRequest as e:
                self._send(e.code, {"ok": False, "error": e.error})
            except Exception as e:
                print(f"[error] DELETE {self.path}: {e!r}", file=sys.stderr)
                self._send(500, {"ok": False, "error": "internal_error"})

    def _require_auth(self):
        device = self._device()
        if device is None:
            self._send(401, {"ok": False, "error": "unauthorized",
                             "message": "未绑定或令牌失效，请在设置里重新绑定小主机"})
        return device

    def _require_admin(self, device):
        if device["role"] != "admin":
            self._send(403, {"ok": False, "error": "admin_only",
                             "message": "普通成员不能做配置操作，请联系管理员"})
            return False
        return True

    def _get(self):
        u = urlparse(self.path); q = parse_qs(u.query)
        if not u.path.startswith("/api/"):
            return self._send(404, {"ok": False, "error": "not_found"})
        device = self._require_auth()
        if device is None:
            return
        if u.path == "/api/status":
            pending_count = len(store.list("confirmed")) + len(store.list("triggered"))
            self._send(200, {"ok": True, "system": system_info.detect(),
                             "reminders_pending": pending_count,
                             "device": device})
        elif u.path == "/api/reminders":
            status = q.get("status", [None])[0]
            if status is not None and status not in REMINDER_STATUSES:
                raise BadRequest("invalid_status")
            self._send(200, {"ok": True, "reminders": store.list(status)})
        elif u.path == "/api/reminders/due":
            self._send(200, {"ok": True, "due": store.due_for_device(device["id"])})
        elif u.path == "/api/services/recommend":
            mem = None
            if "mem_gb" in q:
                try:
                    mem = _validate_mem_gb(float(q["mem_gb"][0]))
                except ValueError:
                    raise BadRequest("invalid_mem_gb")
            self._send(200, {"ok": True, **system_info.recommend(mem)})
        elif u.path == "/api/chat/messages":
            since_id, limit = None, 50
            if "since_id" in q:
                try:
                    since_id = int(q["since_id"][0])
                    if since_id < 0: raise ValueError
                except ValueError:
                    raise BadRequest("invalid_since_id")
            if "limit" in q:
                try:
                    limit = int(q["limit"][0])
                    if not 1 <= limit <= 200: raise ValueError
                except ValueError:
                    raise BadRequest("invalid_limit")
            self._send(200, {"ok": True,
                             "messages": chat.list(since_id, limit)})
        elif u.path == "/api/me":
            # 本机身份：只回自己的 id/昵称/角色，供 APK 刷新本地角色
            # （管理员升/降角色后界面不用重新绑定）；不回设备名等明细。
            self._send(200, {"ok": True, "me": {
                "id": device["id"], "user": device["user"],
                "role": device["role"]}})
        elif u.path == "/api/family":
            # 家人页：成员可看昵称/角色；设备明细仍只给管理员（/api/devices）
            self._send(200, {"ok": True, "family": auth.list_family(),
                             "me": device["id"]})
        elif u.path == "/api/devices":
            if not self._require_admin(device):
                return
            self._send(200, {"ok": True, "devices": auth.list_devices()})
        else:
            self._send(404, {"ok": False, "error": "not_found"})

    def _delete(self):
        u = urlparse(self.path)
        device = self._require_auth()
        if device is None:
            return
        m = re.fullmatch(r"/api/chat/messages/(\d+)", u.path)
        if m:
            msg, err = chat.delete(int(m.group(1)), device["id"],
                                   device["role"] == "admin")
            if err:
                code = 403 if err == "forbidden" else 404
                return self._send(code, {"ok": False, "error": err})
            return self._send(200, {"ok": True, "message": msg})
        m = re.fullmatch(r"/api/devices/(\d+)", u.path)
        if not m:
            return self._send(404, {"ok": False, "error": "not_found"})
        if not self._require_admin(device):
            return
        dev, err = auth.revoke(int(m.group(1)))
        if err:
            code = 409 if err == "last_admin" else 404
            return self._send(code, {"ok": False, "error": err})
        self._send(200, {"ok": True, "device": dev})

    def _post(self):
        u = urlparse(self.path)
        if u.path == "/api/pair":
            return self._pair(self._body())
        if not u.path.startswith("/api/"):
            return self._send(404, {"ok": False, "error": "not_found"})
        device = self._require_auth()
        if device is None:
            return
        data = self._body()

        if u.path == "/api/pairing-code":
            if not self._require_admin(device):
                return
            code, expires = auth.create_admin_code(device["id"])
            self._send(200, {"ok": True, "code": code,
                             "expires_at": expires.isoformat(),
                             "message": "把配对码告诉家人，10 分钟内在设置里绑定，一次有效"})
        elif re.fullmatch(r"/api/devices/\d+/role", u.path):
            if not self._require_admin(device):
                return
            role = data.get("role")
            if role not in ("admin", "member"):
                raise BadRequest("invalid_role")
            dev, err = auth.set_role(int(u.path.split("/")[3]), role)
            if err:
                code = 409 if err == "last_admin" else 404
                return self._send(code, {"ok": False, "error": err})
            self._send(200, {"ok": True, "device": dev})
        elif re.fullmatch(r"/api/devices/\d+/revoke", u.path):
            if not self._require_admin(device):
                return
            dev, err = auth.revoke(int(u.path.split("/")[3]))
            if err:
                code = 409 if err == "last_admin" else 404
                return self._send(code, {"ok": False, "error": err})
            self._send(200, {"ok": True, "device": dev})
        elif u.path == "/api/chat/messages":
            # 纯文本群聊；发送人只认令牌，body 里自报 sender/user 一律忽略
            text = _require_str(data, "text", max_len=2000, required=True)
            if not text.strip():
                raise BadRequest("invalid_text")
            msg = chat.send(device["id"], device["user"], text.strip())
            self._send(201, {"ok": True, "message": msg})
        elif u.path == "/api/parse":
            text = _require_str(data, "text", max_len=1000, required=True)
            try:
                result = parse(text)
            except (ValueError, OverflowError):
                raise BadRequest("unparseable_text")
            self._send(200, {"ok": True, "result": result})
        elif u.path == "/api/reminders":
            self._create_reminder(device, data)
        elif u.path.startswith("/api/reminders/"):
            self._reminder_action(device, u.path, data)
        elif u.path == "/api/services/recommend":
            mem = _validate_mem_gb(data["mem_gb"]) if data.get("mem_gb") is not None else None
            selected = data.get("selected")
            if selected is not None and (not isinstance(selected, list)
                                         or not all(isinstance(s, str) for s in selected)):
                raise BadRequest("invalid_selected")
            self._send(200, {"ok": True, **system_info.recommend(mem, selected)})
        elif u.path == "/api/admin/action":
            action = _require_str(data, "action", max_len=100, required=True)
            if action in FORBIDDEN_ACTIONS:
                return self._send(403, {"ok": False, "error": "forbidden",
                    "message": "该动作AI永不执行，只能管理员在设置里手动操作"})
            if not self._require_admin(device):
                return
            if action not in ADMIN_CONFIRM_ACTIONS:
                raise BadRequest("unknown_action")
            if not data.get("confirmed"):
                return self._send(200, {"ok": False, "need": "confirm",
                    "message": f"确认要执行 {action} 吗？"})
            self._send(200, {"ok": True, "action": action, "status": "accepted"})
        elif u.path == "/api/asr":
            self._asr(data)
        else:
            self._send(404, {"ok": False, "error": "not_found"})

    def _pair(self, data):
        code = _require_str(data, "code", max_len=20, required=True)
        device_name = (_require_str(data, "device_name", max_len=100) or "").strip() or "手机"
        user = (_require_str(data, "user", max_len=50) or "").strip() or "家人"
        token, result = auth.pair(code.strip(), device_name, user)
        if token is None:
            if result == "pairing_locked":
                return self._send(429, {"ok": False, "error": "pairing_locked",
                                        "message": "配对码输错太多次，5 分钟后再试"})
            return self._send(401, {"ok": False, "error": "invalid_code",
                                    "message": "配对码不对或已过期，请核对后重试"})
        self._send(200, {"ok": True, "token": token, "device": result,
                         "role": result["role"], "user": result["user"]})

    def _create_reminder(self, device, data):
        text = _require_str(data, "text", max_len=1000)
        r = None
        if text:
            try:
                r = parse(text)
            except (ValueError, OverflowError):
                raise BadRequest("unparseable_text")
        if r and r["action"] == "ask_time":
            return self._send(200, {"ok": False, "need": "ask_time",
                                    "question": r["question"], "result": r})
        if r and r["action"] != "create":
            return self._send(200, {"ok": False, "need": r["action"], "result": r})
        target = (_require_str(data, "target", max_len=50) or "").strip() or (r or {}).get("target", "我")
        matter = _require_str(data, "matter", max_len=500)
        if matter is None:
            matter = (r or {}).get("matter", "")
        if not matter.strip():
            raise BadRequest("matter_required")
        trigger = data.get("trigger_at") or (r or {}).get("trigger_at")
        if not trigger:
            raise BadRequest("trigger_at_required")
        trigger = _validate_trigger_at(trigger)
        repeat = _validate_repeat(data.get("repeat") or (r or {}).get("repeat"))
        rem = store.create(device["user"], target, matter.strip(), trigger, repeat,
                           confirmed=bool(data.get("confirmed")))
        self._send(201, {"ok": True, "reminder": rem,
                         "need_confirm": not data.get("confirmed")})

    def _reminder_action(self, device, path, data):
        parts = path.strip("/").split("/")  # api/reminders/<id>/<action>
        if len(parts) != 4 or not parts[2].isdigit():
            return self._send(404, {"ok": False, "error": "not_found"})
        rid, action = int(parts[2]), parts[3]
        try:
            rem = self._do_reminder_action(device, rid, action, data)
        except (ValueError, OverflowError):
            # 库里历史坏数据（如旧版存入的非法 trigger_at）也不断连接
            raise BadRequest("invalid_stored_trigger_at")
        if rem is _UNKNOWN_ACTION:
            return self._send(404, {"ok": False, "error": "unknown_action"})
        if not rem:
            return self._send(404, {"ok": False, "error": "reminder_not_found"})
        self._send(200, {"ok": True, "reminder": rem})

    def _do_reminder_action(self, device, rid, action, data):
        if action == "ack":
            trigger_at = data.get("trigger_at")
            if trigger_at is not None:
                trigger_at = _validate_trigger_at(trigger_at)
            rem = store.ack(device["id"], rid, trigger_at)
        elif action == "confirm":
            rem = store.confirm(rid)
        elif action == "complete":
            rem = store.complete(rid)
        elif action == "cancel":
            rem = store.cancel(rid)
        elif action == "postpone":
            trigger_at, delay = data.get("trigger_at"), data.get("delay")
            if bool(trigger_at) == bool(delay):
                raise BadRequest("postpone_needs_trigger_at_or_delay")
            if trigger_at:
                trigger_at = _validate_trigger_at(trigger_at)
            if delay:
                delay = _validate_delay(delay)
            rem = store.postpone(rid, trigger_at, delay)
        else:
            return _UNKNOWN_ACTION
        return rem

    def _asr(self, data):
        # 只接受 ASR_AUDIO_DIR 目录内的文件；未配置则不接受路径，错误不回显路径
        audio_path = _require_str(data, "audio_path", max_len=500, required=True)
        if not ASR_AUDIO_DIR:
            return self._send(503, {"ok": False, "error": "audio_dir_not_configured",
                                    "message": "语音上传目录未配置"})
        base = os.path.realpath(ASR_AUDIO_DIR)
        full = os.path.realpath(os.path.join(base, audio_path))
        if os.path.commonpath([base, full]) != base or full == base:
            raise BadRequest("invalid_audio_path")
        result = asr.transcribe(full)
        self._send(200 if result["ok"] else 503, result)


if __name__ == "__main__":
    try:
        port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    except ValueError:
        sys.exit("端口必须是 1-65535 之间的数字")
    if not 1 <= port <= 65535:
        sys.exit("端口必须是 1-65535 之间的数字")
    initial = auth.ensure_initial_code()
    print(f"家庭AI管家后端启动 http://0.0.0.0:{port}")
    if initial:
        code, expires = initial
        print(f"首次绑定配对码：{code}（{expires:%H:%M} 前有效，一次有效）")
        print("在手机 App 设置里填小主机地址和这个配对码绑定，第一个绑定的是管理员。")
        print("配对码过期或忘了：重启本服务会生成新码。")
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
