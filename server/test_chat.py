"""家庭群聊后端测试：临时库 + 子进程起真实服务。

运行：python3 test_chat.py   （全过退出码 0）
覆盖：未绑定不能看/发、发送人只认令牌不能冒充、家人互看、
since_id 增量拉取、首次打开取最近 N 条、空/超长文本拒绝、
本人删自己的、成员删不了别人的、管理员可删任何人的。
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
    tmp = tempfile.mkdtemp(prefix="butler-chat-")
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

    try:
        for _ in range(50):
            try:
                req("GET", "/api/status"); break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("server did not start")

        code, _ = req("GET", "/api/chat/messages")
        check("未绑定不能看聊天", code == 401, str(code))
        code, _ = req("POST", "/api/chat/messages", {"text": "hi"})
        check("未绑定不能发聊天", code == 401, str(code))

        _, body = req("POST", "/api/pair",
                      {"code": "123456", "device_name": "爸爸的手机", "user": "爸爸"})
        admin = body["token"]
        _, body = req("POST", "/api/pairing-code", {}, token=admin)
        _, body = req("POST", "/api/pair",
                      {"code": body["code"], "device_name": "妈妈的手机", "user": "妈妈"})
        member = body["token"]

        code, body = req("POST", "/api/chat/messages",
                         {"text": "今晚回家吃饭", "sender": "妈妈", "user": "妈妈"},
                         token=admin)
        m1 = body.get("message", {})
        check("管理员发消息成功", code == 201, f"{code} {body}")
        check("发送人只认令牌、自报冒充无效", m1.get("sender") == "爸爸", str(m1))

        code, body = req("POST", "/api/chat/messages",
                         {"text": "好，我买菜"}, token=member)
        m2 = body.get("message", {})
        check("成员发消息成功且署名正确",
              code == 201 and m2.get("sender") == "妈妈", f"{code} {body}")

        code, body = req("GET", "/api/chat/messages", token=member)
        texts = [m["text"] for m in body.get("messages", [])]
        check("家人能看到彼此消息（正序）",
              texts == ["今晚回家吃饭", "好，我买菜"], str(texts))

        code, body = req("GET", f"/api/chat/messages?since_id={m1['id']}",
                         token=admin)
        texts = [m["text"] for m in body.get("messages", [])]
        check("since_id 只拉新消息", texts == ["好，我买菜"], str(texts))

        code, body = req("GET", "/api/chat/messages?limit=1", token=admin)
        texts = [m["text"] for m in body.get("messages", [])]
        check("首次打开 limit 取最近一条", texts == ["好，我买菜"], str(texts))

        code, _ = req("GET", "/api/chat/messages?since_id=abc", token=admin)
        check("since_id 非法被拒", code == 400, str(code))
        code, _ = req("GET", "/api/chat/messages?limit=9999", token=admin)
        check("limit 超上限被拒", code == 400, str(code))

        code, _ = req("POST", "/api/chat/messages", {"text": "   "}, token=admin)
        check("空白消息被拒", code == 400, str(code))
        code, _ = req("POST", "/api/chat/messages",
                      {"text": "x" * 2001}, token=admin)
        check("超长消息被拒", code == 400, str(code))

        code, _ = req("DELETE", f"/api/chat/messages/{m1['id']}", token=member)
        check("成员删不了别人的消息", code == 403, str(code))
        code, _ = req("DELETE", f"/api/chat/messages/{m2['id']}", token=member)
        check("本人能删自己的消息", code == 200, str(code))
        code, body = req("GET", "/api/chat/messages", token=admin)
        texts = [m["text"] for m in body.get("messages", [])]
        check("删掉后所有人都看不到", texts == ["今晚回家吃饭"], str(texts))
        code, _ = req("DELETE", f"/api/chat/messages/{m1['id']}", token=admin)
        check("管理员能删消息", code == 200, str(code))
        code, _ = req("DELETE", "/api/chat/messages/99999", token=admin)
        check("删不存在的消息回 404", code == 404, str(code))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
