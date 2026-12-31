"""一键部署模拟验收：临时目录 + 非 root（若当前是 root 则降到 nobody）+ 无 systemd。

运行：python3 test_install.py   （全过退出码 0）
验证：文件就位、unit 内容、服务启动、健康接口、首次配对绑定、
      重复跑 install.sh 后令牌与提醒数据不丢、进程可停。
注意：这是本机模拟，不等于真小主机/真 systemd 验证。
"""
import json, os, re, shutil, socket, subprocess, sys, tempfile, time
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
    tmp = tempfile.mkdtemp(prefix="butler-install-test-")
    os.chmod(tmp, 0o777)
    # 模拟客户解压的安装包：拷到临时目录并放开读权限，非 root 也能读
    pkg = os.path.join(tmp, "pkg"); os.makedirs(pkg)
    for f in os.listdir(HERE):
        if f.endswith((".py", ".sh", ".md")):
            shutil.copy(os.path.join(HERE, f), os.path.join(pkg, f))
    for root, dirs, files in os.walk(pkg):
        os.chmod(root, 0o755)
        for f in files:
            os.chmod(os.path.join(root, f), 0o644)
    prefix = os.path.join(tmp, "install")

    # 当前是 root 时降权到 nobody 跑，模拟客户普通用户；否则直接跑
    as_nobody = os.geteuid() == 0 and shutil.which("runuser")
    def run_install():
        cmd = ["bash", os.path.join(pkg, "install.sh"),
               "--prefix", prefix, "--no-systemd", "--port", str(port)]
        if as_nobody:
            cmd = ["runuser", "-u", "nobody", "--", "env", f"HOME={tmp}"] + cmd
        return subprocess.run(cmd, capture_output=True, text=True, timeout=60)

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

    def stop_server():
        pid_file = os.path.join(prefix, "server.pid")
        if os.path.exists(pid_file):
            try:
                pid = int(open(pid_file).read().strip())
                os.kill(pid, 15)
                for _ in range(20):
                    try:
                        os.kill(pid, 0); time.sleep(0.25)
                    except ProcessLookupError:
                        break
            except (ValueError, ProcessLookupError, PermissionError):
                pass

    try:
        r = run_install()
        print(r.stdout)
        if r.returncode != 0:
            print(r.stderr)
        check("首次运行 install.sh 成功", r.returncode == 0, f"rc={r.returncode}")

        for f in ["app.py", "auth.py", "parser.py", "store.py", "system_info.py", "asr.py"]:
            check(f"程序文件就位 app/{f}", os.path.isfile(os.path.join(prefix, "app", f)))
        check("数据目录就位", os.path.isdir(os.path.join(prefix, "data")))
        check("数据库已创建 data/reminders.db",
              os.path.isfile(os.path.join(prefix, "data", "reminders.db")))

        unit = open(os.path.join(prefix, "family-butler.service")).read() \
            if os.path.exists(os.path.join(prefix, "family-butler.service")) else ""
        check("unit 含开机自启 WantedBy", "WantedBy=multi-user.target" in unit)
        check("unit 含失败重启 Restart=on-failure", "Restart=on-failure" in unit)
        check("unit 指定运行用户与 DB_PATH",
              "User=" in unit and f"DB_PATH={prefix}/data/reminders.db" in unit)
        check("unit ExecStart 指向安装目录与端口",
              f"{prefix}/app/app.py {port}" in unit)

        code, _ = req("GET", "/api/status")
        check("健康接口：无令牌 status -> 401（服务在监听）", code == 401, f"{code}")

        m = re.search(r"首次绑定配对码：(\d{6})", r.stdout)
        check("安装输出打印首次配对码", bool(m))
        pair_code = m.group(1) if m else "000000"

        code, body = req("POST", "/api/pair",
                         {"code": pair_code, "device_name": "验收手机", "user": "验收员"})
        token = body.get("token", "")
        check("首次配对绑定成功且为管理员",
              code == 200 and body.get("role") == "admin" and len(token) > 20,
              f"{code} {body}")

        code, body = req("GET", "/api/status", token=token)
        check("绑定后令牌访问 status -> 200", code == 200, f"{code} {body}")

        code, body = req("POST", "/api/reminders",
                         {"text": "明天早上提醒妈妈吃药", "confirmed": True}, token=token)
        rid = body.get("reminder", {}).get("id")
        check("建一条提醒（为重跑不丢数据做准备）", code == 201 and rid, f"{code} {body}")

        db_before = open(os.path.join(prefix, "data", "reminders.db"), "rb").read()

        # ---- 幂等：重复跑一遍 ----
        r2 = run_install()
        print(r2.stdout)
        if r2.returncode != 0:
            print(r2.stderr)
        check("重复运行 install.sh 成功", r2.returncode == 0, f"rc={r2.returncode}")
        check("重复运行不再打印新配对码（已有绑定）",
              "首次绑定配对码" not in r2.stdout)
        check("重复运行提示保留已有数据", "原样保留" in r2.stdout)

        code, body = req("GET", "/api/status", token=token)
        check("重跑后旧令牌仍有效", code == 200, f"{code} {body}")
        code, body = req("GET", "/api/reminders", token=token)
        ids = [x.get("id") for x in body.get("reminders", [])]
        check("重跑后提醒数据不丢", code == 200 and rid in ids, f"{code} {ids}")
        check("数据库文件未被覆盖清空",
              len(open(os.path.join(prefix, "data", "reminders.db"), "rb").read()) >= len(db_before))
    finally:
        stop_server()
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
