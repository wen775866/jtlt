"""到时提醒按设备投递测试：临时库 + 子进程起真实服务。

运行：python3 test_delivery.py   （全过退出码 0）
覆盖：一台设备拉走/确认不影响其他家人、没确认重复拉取仍给（离线补发）、
重复确认无副作用、未到时不投、每日重复完成排下一次后重新投递、取消后停投。
"""
import json, os, socket, subprocess, sys, tempfile, time
import urllib.request, urllib.error
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
passed, failed = [], []


def check(name, cond, detail=""):
    (passed if cond else failed).append(name)
    print(f"{'PASS' if cond else 'FAIL'}  {name}" + (f"  {detail}" if detail and not cond else ""))


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]; s.close(); return port


def main():
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    tmp = tempfile.mkdtemp(prefix="butler-delivery-")
    env = {**os.environ, "DB_PATH": os.path.join(tmp, "test.db"),
           "PAIRING_CODE": "123456"}
    proc = subprocess.Popen([sys.executable, "app.py", str(port)], cwd=HERE,
                            env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True)

    def req(method, path, body=None, token=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(base + path, data=data, method=method)
        if data is not None:
            r.add_header("Content-Type", "application/json")
        if token:
            r.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(r, timeout=5) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def due_ids(token):
        code, body = req("GET", "/api/reminders/due", token=token)
        return [r["id"] for r in body.get("due", [])]

    try:
        for _ in range(50):
            try:
                req("GET", "/api/status"); break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("server did not start")

        _, body = req("POST", "/api/pair",
                      {"code": "123456", "device_name": "爸爸的手机", "user": "爸爸"})
        admin = body["token"]
        _, body = req("POST", "/api/pairing-code", {}, token=admin)
        _, body = req("POST", "/api/pair",
                      {"code": body["code"], "device_name": "妈妈的手机", "user": "妈妈"})
        member = body["token"]

        past = (datetime.now() - timedelta(minutes=5)).isoformat()
        future = (datetime.now() + timedelta(hours=1)).isoformat()

        code, body = req("POST", "/api/reminders",
                         {"matter": "吃药", "target": "妈妈", "trigger_at": past,
                          "confirmed": True}, token=admin)
        rid = body["reminder"]["id"]
        check("建已到时提醒", code == 201, f"{code} {body}")
        check("管理员拉到到时提醒", due_ids(admin) == [rid])
        check("成员也拉到同一条（不被管理员拉走）", due_ids(member) == [rid])
        check("没确认重复拉取仍给（离线补发）", due_ids(member) == [rid])

        code, _ = req("POST", f"/api/reminders/{rid}/ack", {}, token=admin)
        check("管理员确认收到", code == 200)
        check("管理员确认后不再投", due_ids(admin) == [])
        check("成员未确认仍能拉到", due_ids(member) == [rid])
        req("POST", f"/api/reminders/{rid}/ack", {}, token=member)
        code, _ = req("POST", f"/api/reminders/{rid}/ack", {}, token=member)
        check("重复确认无副作用", code == 200 and due_ids(member) == [])
        code, _ = req("POST", "/api/reminders/9999/ack", {}, token=member)
        check("确认不存在的提醒 -> 404", code == 404)

        code, body = req("POST", "/api/reminders",
                         {"matter": "缴费", "trigger_at": future, "confirmed": True},
                         token=admin)
        check("未到时不投递", due_ids(admin) == [] and due_ids(member) == [])

        # 每日重复：触发时间设在两天前，完成一次排到昨天，仍到时，应重新投给两台
        two_days_ago = (datetime.now() - timedelta(days=2)).isoformat()
        code, body = req("POST", "/api/reminders",
                         {"matter": "量血压", "trigger_at": two_days_ago,
                          "repeat": "daily", "confirmed": True}, token=admin)
        did = body["reminder"]["id"]
        check("每日提醒两台都拉到", due_ids(admin) == [did] and due_ids(member) == [did])
        req("POST", f"/api/reminders/{did}/ack", {}, token=admin)
        req("POST", f"/api/reminders/{did}/ack", {}, token=member)
        req("POST", f"/api/reminders/{did}/complete", {}, token=member)
        check("重复提醒下一次重新投递两台",
              due_ids(admin) == [did] and due_ids(member) == [did])
        req("POST", f"/api/reminders/{did}/cancel", {}, token=admin)
        check("取消后停投", due_ids(admin) == [] and due_ids(member) == [])
    finally:
        proc.terminate()
        try:
            out, _ = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill(); out, _ = proc.communicate()
        if failed:
            print("\n--- server output ---\n", out)

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
