/**
 * 后端冒烟测试：配对 -> 提醒 -> 群聊 -> 重启 -> 数据还在 + 提醒归属校验。
 * 运行：npm run test:backend（需要先 npm install --omit=dev）
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jtlt-smoke-"));
const PORT = 18765;
const base = `http://127.0.0.1:${PORT}`;

function start() {
  const proc = spawn(process.execPath, ["server.ts"], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(PORT),
      DATA_DIR: dataDir,
      PAIRING_CODE: "123456",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  proc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
  return proc;
}

async function stop(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  await new Promise((resolve) => {
    p.once("exit", resolve);
    p.kill("SIGTERM");
  });
}

async function waitHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not start");
}

async function api(method, p, token, body) {
  const r = await fetch(base + p, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
  console.log(`ok - ${msg}`);
}

let proc = start();
try {
  await waitHealth();
  assert(true, "health endpoint up (production, no vite)");

  const pair = await api("POST", "/api/pair", null, {
    code: "123456", device_name: "管理员手机", user: "爸爸",
  });
  assert(pair.json.ok && pair.json.role === "admin", "first pair becomes admin");
  const adminToken = pair.json.token;

  const code2 = await api("POST", "/api/pairing-code", adminToken, {});
  const pair2 = await api("POST", "/api/pair", null, {
    code: code2.json.code, device_name: "妈妈手机", user: "妈妈",
  });
  assert(pair2.json.ok && pair2.json.role === "member", "second pair is member");
  const memberToken = pair2.json.token;

  const unauth = await api("GET", "/api/me", "bad-token");
  assert(unauth.status === 401, "invalid token rejected with 401");

  const askTime = await api("POST", "/api/reminders", adminToken, { text: "提醒妈妈吃药" });
  assert(askTime.json.ok === false && askTime.json.need === "ask_time", "ambiguous time asks user");

  const trigger = new Date(Date.now() + 3600_000).toISOString().slice(0, 19);
  const rem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "吃药", trigger_at: trigger, confirmed: true,
  });
  assert(rem.status === 201 && rem.json.ok, "admin creates reminder");
  const rid = rem.json.reminder.id;

  const forbidden = await api("POST", `/api/reminders/${rid}/cancel`, memberToken, {});
  assert(forbidden.status === 403, "member cannot cancel other's reminder");

  const dueTrigger = new Date(Date.now() - 60_000).toISOString().slice(0, 19);
  const memberRem = await api("POST", "/api/reminders", adminToken, {
    target: "妈妈", matter: "量血压", trigger_at: dueTrigger, confirmed: true,
  });
  assert(memberRem.status === 201 && memberRem.json.ok, "admin creates reminder for member");
  const mrid = memberRem.json.reminder.id;

  const due1 = await api("GET", "/api/reminders/due", memberToken);
  assert(due1.json.due.some((r) => r.id === mrid), "due reminder returned for device");
  const ack = await api("POST", `/api/reminders/${mrid}/ack`, memberToken, {});
  assert(ack.json.ok === true, "device can ack due reminder");
  const due2 = await api("GET", "/api/reminders/due", memberToken);
  assert(!due2.json.due.some((r) => r.id === mrid), "acked reminder no longer returned as due");

  const targetOk = await api("POST", `/api/reminders/${mrid}/complete`, memberToken, {});
  assert(targetOk.json.ok === true && targetOk.json.reminder.status === "done", "member can complete reminder targeting self");

  const chat = await api("POST", "/api/chat/messages", memberToken, { text: "晚饭好了" });
  assert(chat.status === 201 && chat.json.ok, "member sends chat message");
  const chat2 = await api("POST", "/api/chat/messages", adminToken, { text: "马上回来" });
  assert(chat2.status === 201 && chat2.json.ok, "admin sends chat message");
  const chatDelForbidden = await api("DELETE", `/api/chat/messages/${chat2.json.message.id}`, memberToken);
  assert(chatDelForbidden.status === 403, "member cannot delete other's chat message");

  // 重启后数据还在
  await stop(proc);
  proc = start();
  await waitHealth();

  const me = await api("GET", "/api/me", adminToken);
  assert(me.json.ok && me.json.me.role === "admin", "token survives restart");
  const list = await api("GET", "/api/reminders", adminToken);
  assert(list.json.reminders.some((r) => r.id === rid), "reminder survives restart");
  const msgs = await api("GET", "/api/chat/messages", adminToken);
  assert(msgs.json.messages.some((m) => m.text === "晚饭好了"), "chat survives restart");
  const family = await api("GET", "/api/family", adminToken);
  assert(family.json.family.length === 2, "family members survive restart");

  const adminDel = await api("DELETE", `/api/chat/messages/${chat.json.message.id}`, adminToken);
  assert(adminDel.json.ok === true, "admin can delete member's chat message");

  console.log("\nALL BACKEND SMOKE TESTS PASSED");
} finally {
  await stop(proc);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
