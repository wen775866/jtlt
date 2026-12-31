"""绑定鉴权 + 健壮性自动化测试：临时库 + 子进程起真实服务。

运行：python3 test_auth.py   （全过退出码 0）
覆盖：无令牌 401、伪造 X-Role 被拒、配对码错/重用、首个设备=管理员、
管理员生成码加成员、成员管理员动作 403、管理员动作需确认、吊销后 401、
非法 mem_gb/trigger_at/delay/JSON 回 400 不断连、超大 body 413、
ASR 路径穿越被拒且不回显路径、配对失败锁定、提醒创建/确认全流程。
"""
import json, os, socket, subprocess, sys, tempfile, time
import urllib.request, urllib.error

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
    tmp = tempfile.mkdtemp(prefix="butler-test-")
    db_path = os.path.join(tmp, "test.db")
    audio_dir = os.path.join(tmp, "audio"); os.makedirs(audio_dir)
    env = {**os.environ, "DB_PATH": db_path, "PAIRING_CODE": "123456",
           "ASR_AUDIO_DIR": audio_dir}
    env.pop("ASR_MODEL_DIR", None)
    proc = subprocess.Popen([sys.executable, "app.py", str(port)], cwd=HERE,
                            env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True)

    def req(method, path, body=None, token=None, headers=None, raw=None):
        data = raw if raw is not None else (
            json.dumps(body).encode() if body is not None else None)
        r = urllib.request.Request(base + path, data=data, method=method)
        if data is not None:
            r.add_header("Content-Type", "application/json")
        if token:
            r.add_header("Authorization", f"Bearer {token}")
        for k, v in (headers or {}).items():
            r.add_header(k, v)
        try:
            with urllib.request.urlopen(r, timeout=5) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    try:
        # 等服务起来（无令牌应回 401，说明已在监听）
        for _ in range(50):
            try:
                code, _ = req("GET", "/api/status")
                break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("server did not start")

        code, body = req("GET", "/api/status")
        check("无令牌访问 status -> 401", code == 401 and body.get("error") == "unauthorized", f"{code} {body}")

        code, body = req("POST", "/api/admin/action",
                         {"action": "restart_service", "confirmed": True},
                         headers={"X-Role": "admin", "X-User": "dad"})
        check("伪造 X-Role: admin 无令牌 -> 401", code == 401, f"{code} {body}")

        code, body = req("POST", "/api/pair", {"code": "000000", "device_name": "手机", "user": "爸爸"})
        check("配对码错误 -> 401", code == 401 and body.get("error") == "invalid_code", f"{code} {body}")

        code, body = req("POST", "/api/pair", {"code": "123456", "device_name": "爸爸的手机", "user": "爸爸"})
        admin_token = body.get("token", "")
        check("首个设备配对成功且为管理员",
              code == 200 and body.get("role") == "admin" and len(admin_token) > 20, f"{code} {body}")
        admin_id = body.get("device", {}).get("id")

        with open(db_path, "rb") as f:
            check("令牌原文不落库（只存哈希）", admin_token.encode() not in f.read())

        code, body = req("POST", "/api/pair", {"code": "123456", "device_name": "x", "user": "y"})
        check("配对码一次性，重用 -> 401", code == 401, f"{code} {body}")

        code, body = req("GET", "/api/status", token=admin_token)
        check("管理员令牌访问 status -> 200 且身份来自令牌",
              code == 200 and body.get("device", {}).get("user") == "爸爸", f"{code} {body}")

        code, body = req("GET", "/api/status", token="forged-token")
        check("伪造令牌 -> 401", code == 401, f"{code} {body}")

        # 提醒创建/确认全流程
        code, body = req("POST", "/api/reminders", {"text": "明天早上提醒妈妈吃药"}, token=admin_token)
        rem = body.get("reminder", {})
        check("一句话建提醒 -> 待确认", code == 201 and body.get("need_confirm") is True
              and rem.get("status") == "pending" and rem.get("creator") == "爸爸", f"{code} {body}")
        rid = rem.get("id")
        code, body = req("POST", f"/api/reminders/{rid}/confirm", {}, token=admin_token)
        check("确认提醒 -> confirmed", code == 200
              and body.get("reminder", {}).get("status") == "confirmed", f"{code} {body}")
        code, body = req("POST", f"/api/reminders/{rid}/postpone",
                         {"delay": {"minutes": 10}}, token=admin_token)
        check("推迟 10 分钟 -> 200", code == 200, f"{code} {body}")

        # 管理员动作分级
        code, body = req("POST", "/api/admin/action", {"action": "restart_service"}, token=admin_token)
        check("管理员动作未确认 -> need=confirm", code == 200 and body.get("need") == "confirm", f"{code} {body}")
        code, body = req("POST", "/api/admin/action",
                         {"action": "restart_service", "confirmed": True}, token=admin_token)
        check("管理员动作已确认 -> accepted", code == 200 and body.get("status") == "accepted", f"{code} {body}")
        code, body = req("POST", "/api/admin/action",
                         {"action": "delete_all_files", "confirmed": True}, token=admin_token)
        check("危险动作管理员也永拒 -> 403", code == 403 and body.get("error") == "forbidden", f"{code} {body}")
        code, body = req("POST", "/api/admin/action",
                         {"action": "unknown_op", "confirmed": True}, token=admin_token)
        check("未知管理员动作 -> 400 unknown_action",
              code == 400 and body.get("error") == "unknown_action", f"{code} {body}")

        # 管理员生成配对码加成员
        code, body = req("POST", "/api/pairing-code", {}, token=admin_token)
        member_code = body.get("code", "")
        check("管理员生成配对码", code == 200 and len(member_code) == 6, f"{code} {body}")
        code, body = req("POST", "/api/pair",
                         {"code": member_code, "device_name": "妈妈的手机", "user": "妈妈"})
        member_token = body.get("token", "")
        member_id = body.get("device", {}).get("id")
        check("第二个设备配对为成员", code == 200 and body.get("role") == "member", f"{code} {body}")

        code, body = req("POST", "/api/admin/action",
                         {"action": "restart_service", "confirmed": True}, token=member_token,
                         headers={"X-Role": "admin"})
        check("成员调管理员动作（带伪造 X-Role）-> 403 admin_only",
              code == 403 and body.get("error") == "admin_only", f"{code} {body}")
        code, body = req("POST", "/api/pairing-code", {}, token=member_token)
        check("成员生成配对码 -> 403", code == 403, f"{code} {body}")
        code, body = req("GET", "/api/devices", token=member_token)
        check("成员看设备列表 -> 403", code == 403, f"{code} {body}")
        code, body = req("GET", "/api/family", token=member_token)
        fam = body.get("family", [])
        check("成员看家人列表 -> 200 且只有昵称/角色",
              code == 200 and len(fam) == 2 and
              all(set(m) == {"id", "user", "role"} for m in fam) and
              body.get("me") == member_id, f"{code} {body}")
        code, body = req("GET", "/api/family")
        check("未绑定看家人列表 -> 401", code == 401, f"{code} {body}")
        code, body = req("GET", "/api/me", token=member_token)
        me = body.get("me", {})
        check("成员 /api/me 拿到自己角色且只有 id/user/role",
              code == 200 and me == {"id": member_id, "user": "妈妈", "role": "member"},
              f"{code} {body}")
        code, body = req("GET", "/api/me")
        check("未绑定 /api/me -> 401", code == 401, f"{code} {body}")
        code, body = req("GET", "/api/me", token="forged-token")
        check("伪造令牌 /api/me -> 401", code == 401, f"{code} {body}")
        code, body = req("GET", "/api/reminders", token=member_token)
        check("成员看提醒列表 -> 200", code == 200, f"{code} {body}")

        # 角色调整：升管理员再降回
        code, body = req("POST", f"/api/devices/{member_id}/role", {"role": "admin"}, token=admin_token)
        check("管理员提升成员为管理员", code == 200 and body.get("device", {}).get("role") == "admin", f"{code} {body}")
        code, body = req("POST", "/api/admin/action", {"action": "restart_service"}, token=member_token)
        check("提升后令牌立即生效（need=confirm）", code == 200 and body.get("need") == "confirm", f"{code} {body}")
        code, body = req("GET", "/api/me", token=member_token)
        check("提升后 /api/me 立即反映 admin",
              code == 200 and body.get("me", {}).get("role") == "admin", f"{code} {body}")
        code, body = req("POST", f"/api/devices/{member_id}/role", {"role": "member"}, token=admin_token)
        check("降回成员", code == 200 and body.get("device", {}).get("role") == "member", f"{code} {body}")
        code, body = req("GET", "/api/me", token=member_token)
        check("降级后 /api/me 立即反映 member",
              code == 200 and body.get("me", {}).get("role") == "member", f"{code} {body}")

        # 健壮性：非法输入回 400 JSON，不断连
        code, body = req("GET", "/api/services/recommend?mem_gb=abc", token=admin_token)
        check("GET mem_gb=abc -> 400", code == 400 and body.get("error") == "invalid_mem_gb", f"{code} {body}")
        code, body = req("POST", "/api/services/recommend", {"mem_gb": "abc"}, token=admin_token)
        check("POST mem_gb 字符串 -> 400", code == 400, f"{code} {body}")
        code, body = req("POST", "/api/services/recommend", {"mem_gb": 4}, token=admin_token)
        check("POST mem_gb=4 正常推荐", code == 200 and body.get("tier") == 4, f"{code} {body}")
        code, body = req("POST", "/api/services/recommend",
                         {"mem_gb": 4, "selected": ["chat", "chat"]}, token=admin_token)
        check("POST selected 去重不重复计内存",
              code == 200 and body.get("selected") == ["chat"] and body.get("used_gb") == 0.3,
              f"{code} {body}")
        code, body = req("POST", "/api/reminders",
                         {"trigger_at": "2027-01-01T09:00:00"}, token=admin_token)
        check("提醒缺少 matter -> 400 matter_required",
              code == 400 and body.get("error") == "matter_required", f"{code} {body}")
        code, body = req("POST", "/api/reminders",
                         {"text": "明天25点提醒妈妈吃药"}, token=admin_token)
        check("提醒非法时间(25点) -> 反问 ask_time",
              code == 200 and body.get("need") == "ask_time", f"{code} {body}")
        code, body = req("POST", "/api/reminders",
                         {"matter": "吃药", "trigger_at": "not-a-date"}, token=admin_token)
        check("trigger_at 非法 -> 400", code == 400 and body.get("error") == "invalid_trigger_at", f"{code} {body}")
        code, body = req("POST", f"/api/reminders/{rid}/postpone",
                         {"delay": {"weeks": 1}}, token=admin_token)
        check("postpone delay 未知键 -> 400", code == 400 and body.get("error") == "invalid_delay", f"{code} {body}")
        code, body = req("POST", f"/api/reminders/{rid}/postpone",
                         {"delay": {"minutes": "x"}}, token=admin_token)
        check("postpone delay 非数字 -> 400", code == 400, f"{code} {body}")
        code, body = req("POST", "/api/parse", token=admin_token, raw=b"{not json")
        check("非法 JSON -> 400", code == 400 and body.get("error") == "invalid_json", f"{code} {body}")
        code, body = req("POST", "/api/parse", token=admin_token,
                         raw=b'{"text":"' + b"x" * (1024 * 1024 + 100) + b'"}')
        check("超大 body -> 413", code == 413 and body.get("error") == "body_too_large", f"{code} {body}")

        # ASR 路径穿越
        code, body = req("POST", "/api/asr", {"audio_path": "../../etc/passwd"}, token=admin_token)
        check("ASR 路径穿越 -> 400 且不回显路径",
              code == 400 and "passwd" not in json.dumps(body), f"{code} {body}")
        code, body = req("POST", "/api/asr", {"audio_path": "x.wav"}, token=admin_token)
        check("ASR 目录内路径无模型 -> 503 model_not_configured",
              code == 503 and body.get("error") == "model_not_configured", f"{code} {body}")

        # 最后一个管理员保护 + 吊销
        code, body = req("DELETE", f"/api/devices/{admin_id}", token=admin_token)
        check("吊销最后一个管理员 -> 409", code == 409 and body.get("error") == "last_admin", f"{code} {body}")
        code, body = req("DELETE", f"/api/devices/{member_id}", token=admin_token)
        check("管理员吊销成员设备", code == 200, f"{code} {body}")
        code, body = req("GET", "/api/status", token=member_token)
        check("被吊销令牌 -> 401", code == 401, f"{code} {body}")

        # 配对失败锁定（放最后，会锁 5 分钟）
        codes = []
        for _ in range(6):
            code, _ = req("POST", "/api/pair", {"code": "999999", "device_name": "x", "user": "y"})
            codes.append(code)
        check("配对连错 5 次后锁定 -> 429", codes[-1] == 429, f"{codes}")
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
