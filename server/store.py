"""提醒存储与调度：SQLite，零依赖。"""
import sqlite3, calendar
from datetime import datetime, timedelta

class ReminderStore:
    def __init__(self, db_path="reminders.db"):
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS reminders(
            id INTEGER PRIMARY KEY AUTOINCREMENT, creator TEXT, target TEXT,
            matter TEXT, trigger_at TEXT, repeat TEXT, status TEXT DEFAULT 'pending',
            created_at TEXT)""")
        # 按设备投递记录：同一提醒每个设备各投一份、各自确认，
        # 一台手机先拉走不会让其他家人收不到；没确认的下次拉取还会再给
        # （离线补发）。trigger_at 入键：重复提醒下一次是新的一份。
        self.db.execute("""CREATE TABLE IF NOT EXISTS reminder_deliveries(
            reminder_id INTEGER, device_id INTEGER, trigger_at TEXT,
            acked_at TEXT, PRIMARY KEY(reminder_id, device_id, trigger_at))""")
        self.db.commit()

    def create(self, creator, target, matter, trigger_at, repeat=None, confirmed=False):
        cur = self.db.execute(
            "INSERT INTO reminders(creator,target,matter,trigger_at,repeat,status,created_at) VALUES(?,?,?,?,?,?,?)",
            (creator, target, matter, trigger_at, repeat,
             "confirmed" if confirmed else "pending", datetime.now().isoformat()))
        self.db.commit()
        return self.get(cur.lastrowid)

    def get(self, rid):
        row = self.db.execute("SELECT * FROM reminders WHERE id=?", (rid,)).fetchone()
        return dict(row) if row else None

    def list(self, status=None):
        if status:
            rows = self.db.execute("SELECT * FROM reminders WHERE status=? ORDER BY trigger_at", (status,))
        else:
            rows = self.db.execute("SELECT * FROM reminders WHERE status!='cancelled' ORDER BY trigger_at")
        return [dict(r) for r in rows]

    def _set(self, rid, **kw):
        sets = ",".join(f"{k}=?" for k in kw)
        self.db.execute(f"UPDATE reminders SET {sets} WHERE id=?", (*kw.values(), rid))
        self.db.commit()
        return self.get(rid)

    def confirm(self, rid):
        r = self.get(rid)
        if not r or r["status"] in ("done", "cancelled"):
            return r
        return self._set(rid, status="confirmed")

    def cancel(self, rid): return self._set(rid, status="cancelled")

    def postpone(self, rid, trigger_at=None, delay=None):
        r = self.get(rid)
        if not r: return None
        if r["status"] == "cancelled":
            return r
        if delay:
            t = datetime.fromisoformat(r["trigger_at"]) + timedelta(**delay)
            trigger_at = t.isoformat()
        return self._set(rid, trigger_at=trigger_at, status="confirmed")

    def complete(self, rid):
        """完成：重复提醒自动排下一次，一次性提醒标记 done。"""
        r = self.get(rid)
        if not r: return None
        if r["status"] in ("done", "cancelled"):
            return r
        if not r["repeat"]:
            return self._set(rid, status="done")
        t = datetime.fromisoformat(r["trigger_at"])
        if r["repeat"] == "daily": t += timedelta(days=1)
        elif r["repeat"] == "weekly": t += timedelta(days=7)
        elif r["repeat"].startswith("monthly"):
            day = int(r["repeat"].split(":")[1]) if ":" in r["repeat"] else t.day
            y, mo = t.year, t.month + 1
            if mo > 12: mo, y = 1, y + 1
            t = t.replace(year=y, month=mo, day=min(day, calendar.monthrange(y, mo)[1]))
        return self._set(rid, trigger_at=t.isoformat(), status="confirmed")

    def due_for_device(self, device_id, now=None):
        """本设备到时未确认的提醒：每台设备各一份，互不影响。

        拉取不消费：手机拉到后没来得及弹通知就关机，下次拉取还会再给；
        弹完通知调 ack() 确认后才不再给。已完成/推迟/取消的不再投递。
        """
        now = (now or datetime.now()).isoformat()
        rows = self.db.execute(
            """SELECT r.* FROM reminders r
               WHERE r.status IN ('confirmed','triggered') AND r.trigger_at<=?
                 AND NOT EXISTS (SELECT 1 FROM reminder_deliveries d
                                 WHERE d.reminder_id=r.id AND d.device_id=?
                                   AND d.trigger_at=r.trigger_at)
               ORDER BY r.trigger_at""", (now, device_id)).fetchall()
        for r in rows:
            self.db.execute(
                "UPDATE reminders SET status='triggered' WHERE id=? AND status='confirmed'",
                (r["id"],))
        self.db.commit()
        return [dict(r, status="triggered") for r in rows]

    def ack(self, device_id, rid, trigger_at=None):
        """本设备确认已收到某次提醒；重复确认无副作用。提醒不存在返回 None。"""
        r = self.get(rid)
        if not r:
            return None
        self.db.execute(
            "INSERT OR IGNORE INTO reminder_deliveries VALUES(?,?,?,?)",
            (rid, device_id, trigger_at or r["trigger_at"],
             datetime.now().isoformat()))
        self.db.commit()
        return r


class ChatStore:
    """家庭群聊：纯文本，消息只存客户自己的小主机，不经卖方平台。

    发送人由设备令牌决定（device_id/user），客户端自报的名字不采信，
    家人之间冒充不了。删除：本人可删自己的，管理员可删任何人的
    （管理员绝对控制）；删掉后所有人列表里都不再出现。
    """

    def __init__(self, db):
        self.db = db
        self.db.execute("""CREATE TABLE IF NOT EXISTS chat_messages(
            id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER,
            sender TEXT, text TEXT, created_at TEXT)""")
        self.db.commit()

    def send(self, device_id, sender, text):
        cur = self.db.execute(
            "INSERT INTO chat_messages(device_id,sender,text,created_at) VALUES(?,?,?,?)",
            (device_id, sender, text, datetime.now().isoformat()))
        self.db.commit()
        return self.get(cur.lastrowid)

    def get(self, mid):
        row = self.db.execute(
            "SELECT id,device_id,sender,text,created_at FROM chat_messages WHERE id=?",
            (mid,)).fetchone()
        return dict(row) if row else None

    def list(self, since_id=None, limit=50):
        """since_id 给了：返回其后新消息（手机轮询增量拉取）；
        没给：返回最近 limit 条（首次打开聊天页）。均按时间正序。"""
        if since_id is not None:
            rows = self.db.execute(
                """SELECT id,device_id,sender,text,created_at FROM chat_messages
                   WHERE id>? ORDER BY id LIMIT ?""", (since_id, limit)).fetchall()
            return [dict(r) for r in rows]
        rows = self.db.execute(
            """SELECT id,device_id,sender,text,created_at FROM chat_messages
               ORDER BY id DESC LIMIT ?""", (limit,)).fetchall()
        return [dict(r) for r in reversed(rows)]

    def delete(self, mid, device_id, is_admin):
        """返回 (消息, 错误)：不存在 not_found；删别人的且非管理员 forbidden。"""
        msg = self.get(mid)
        if not msg:
            return None, "not_found"
        if msg["device_id"] != device_id and not is_admin:
            return None, "forbidden"
        self.db.execute("DELETE FROM chat_messages WHERE id=?", (mid,))
        self.db.commit()
        return msg, None
