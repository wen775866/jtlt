"""设备令牌鉴权：一次性配对码 -> 设备令牌，角色由令牌决定。

规则：
- 首次启动（零设备）生成 6 位配对码，打印到控制台，30 分钟有效；
  重启会作废旧码并生成新码（忘了码就重启服务看控制台）。
  环境变量 PAIRING_CODE 可指定初始码（仅供测试/部署脚本）。
- 第一个配对的设备是管理员；之后新设备配对必须由管理员先生成
  配对码（POST /api/pairing-code，10 分钟有效），配对后为成员。
- 配对码一次性使用；令牌只存 SHA-256 哈希，原文只在配对响应里出现一次。
- 配对失败 5 次锁定 5 分钟（内存计数，重启清零）。
"""
import hashlib, hmac, os, secrets, time
from datetime import datetime, timedelta

INITIAL_CODE_TTL_MIN = 30
ADMIN_CODE_TTL_MIN = 10
MAX_PAIR_FAILURES = 5
PAIR_LOCK_SECONDS = 300


def _hash(value):
    return hashlib.sha256(value.encode()).hexdigest()


class AuthStore:
    """与 ReminderStore 共用同一 SQLite 连接（同一 DB 文件）。"""

    def __init__(self, db):
        self.db = db
        self.db.execute("""CREATE TABLE IF NOT EXISTS devices(
            id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT UNIQUE,
            device_name TEXT, user TEXT, role TEXT,
            created_at TEXT, revoked_at TEXT)""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS pairing_codes(
            id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT,
            created_by INTEGER, created_at TEXT, expires_at TEXT, used_at TEXT)""")
        self.db.commit()
        self._failures = []        # 近期配对失败时间戳
        self._locked_until = 0.0

    # ---- 配对码 ----
    def _new_code(self, created_by, ttl_min, fixed_code=None):
        # 同时只保留一个有效码：作废之前未用的
        self.db.execute("UPDATE pairing_codes SET used_at=? WHERE used_at IS NULL",
                        (datetime.now().isoformat(),))
        code = fixed_code or f"{secrets.randbelow(1_000_000):06d}"
        expires = datetime.now() + timedelta(minutes=ttl_min)
        self.db.execute(
            "INSERT INTO pairing_codes(code_hash,created_by,created_at,expires_at) VALUES(?,?,?,?)",
            (_hash(code), created_by, datetime.now().isoformat(), expires.isoformat()))
        self.db.commit()
        return code, expires

    def ensure_initial_code(self):
        """零设备时生成初始配对码并返回 (code, expires)；已有设备返回 None。"""
        n = self.db.execute("SELECT COUNT(*) FROM devices").fetchone()[0]
        if n:
            return None
        fixed = os.environ.get("PAIRING_CODE") or None
        return self._new_code(None, INITIAL_CODE_TTL_MIN, fixed_code=fixed)

    def create_admin_code(self, admin_device_id):
        return self._new_code(admin_device_id, ADMIN_CODE_TTL_MIN)

    # ---- 配对 ----
    def pair(self, code, device_name, user):
        """成功返回 (token, device_dict)；失败返回 (None, error_str)。"""
        now = time.time()
        if now < self._locked_until:
            return None, "pairing_locked"
        row = self.db.execute(
            "SELECT * FROM pairing_codes WHERE used_at IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()
        ok = (row is not None
              and hmac.compare_digest(row["code_hash"], _hash(code))
              and datetime.fromisoformat(row["expires_at"]) > datetime.now())
        if not ok:
            self._failures = [t for t in self._failures if now - t < PAIR_LOCK_SECONDS]
            self._failures.append(now)
            if len(self._failures) >= MAX_PAIR_FAILURES:
                self._locked_until = now + PAIR_LOCK_SECONDS
                self._failures = []
                return None, "pairing_locked"
            return None, "invalid_code"
        self._failures = []
        self.db.execute("UPDATE pairing_codes SET used_at=? WHERE id=?",
                        (datetime.now().isoformat(), row["id"]))
        n = self.db.execute("SELECT COUNT(*) FROM devices").fetchone()[0]
        role = "admin" if n == 0 else "member"
        token = secrets.token_urlsafe(32)
        cur = self.db.execute(
            "INSERT INTO devices(token_hash,device_name,user,role,created_at) VALUES(?,?,?,?,?)",
            (_hash(token), device_name, user, role, datetime.now().isoformat()))
        self.db.commit()
        return token, self.get_device(cur.lastrowid)

    # ---- 令牌校验与设备管理 ----
    def authenticate(self, token):
        if not token:
            return None
        row = self.db.execute(
            "SELECT id,device_name,user,role,created_at FROM devices "
            "WHERE token_hash=? AND revoked_at IS NULL", (_hash(token),)).fetchone()
        return dict(row) if row else None

    def get_device(self, device_id):
        row = self.db.execute(
            "SELECT id,device_name,user,role,created_at,revoked_at FROM devices WHERE id=?",
            (device_id,)).fetchone()
        return dict(row) if row else None

    def list_devices(self):
        rows = self.db.execute(
            "SELECT id,device_name,user,role,created_at,revoked_at FROM devices ORDER BY id")
        return [dict(r) for r in rows]

    def list_family(self):
        """家人页用：任何已绑定成员可看，只给昵称和角色，
        不给设备名/绑定时间；已吊销的不出现。"""
        rows = self.db.execute(
            "SELECT id,user,role FROM devices WHERE revoked_at IS NULL ORDER BY id")
        return [dict(r) for r in rows]

    def _active_admin_count(self):
        return self.db.execute(
            "SELECT COUNT(*) FROM devices WHERE role='admin' AND revoked_at IS NULL"
        ).fetchone()[0]

    def set_role(self, device_id, role):
        """返回 (device, None) 或 (None, error)。不允许降级最后一个管理员。"""
        dev = self.get_device(device_id)
        if not dev or dev["revoked_at"]:
            return None, "device_not_found"
        if dev["role"] == "admin" and role != "admin" and self._active_admin_count() <= 1:
            return None, "last_admin"
        self.db.execute("UPDATE devices SET role=? WHERE id=?", (role, device_id))
        self.db.commit()
        return self.get_device(device_id), None

    def revoke(self, device_id):
        """吊销令牌。不允许吊销最后一个管理员，避免全家锁在门外。"""
        dev = self.get_device(device_id)
        if not dev or dev["revoked_at"]:
            return None, "device_not_found"
        if dev["role"] == "admin" and self._active_admin_count() <= 1:
            return None, "last_admin"
        self.db.execute("UPDATE devices SET revoked_at=? WHERE id=?",
                        (datetime.now().isoformat(), device_id))
        self.db.commit()
        return self.get_device(device_id), None
