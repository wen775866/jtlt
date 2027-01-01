/**
 * 后端冒烟测试：覆盖配对/多码、提醒解析/编辑/历史/按人投递、群聊与私聊/删除同步/分页、
 * 改昵称、服务方案保存、备份/恢复与路径遍历拦截、审计日志、重启持久化。
 * 运行：npm run test:backend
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
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : {}, text };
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
  const adminId = pair.json.device.id;

  // 多配对码并发有效
  const codeA = await api("POST", "/api/pairing-code", adminToken, {});
  const codeB = await api("POST", "/api/pairing-code", adminToken, {});
  assert(codeB.json.active_count >= 2, "admin supports multiple active pairing codes");
  const pair2 = await api("POST", "/api/pair", null, {
    code: codeA.json.code, device_name: "妈妈手机", user: "妈妈",
  });
  assert(pair2.json.ok && pair2.json.role === "member", "older active code still pairs as member");
  const memberToken = pair2.json.token;
  const memberId = pair2.json.device.id;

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

  const editForbidden = await api("PATCH", `/api/reminders/${rid}`, memberToken, { matter: "偷改" });
  assert(editForbidden.status === 403, "member cannot edit other's reminder");

  const edited = await api("PATCH", `/api/reminders/${rid}`, adminToken, { matter: "吃维生素" });
  assert(edited.json.ok && edited.json.reminder.matter === "吃维生素", "admin can edit reminder");

  const forbidden = await api("POST", `/api/reminders/${rid}/cancel`, memberToken, {});
  assert(forbidden.status === 403, "member cannot cancel other's reminder");

  // 按目标对象投递：给妈妈的提醒不应弹给爸爸
  const dueTrigger = new Date(Date.now() - 60_000).toISOString().slice(0, 19);
  const memberRem = await api("POST", "/api/reminders", adminToken, {
    target: "妈妈", matter: "量血压", trigger_at: dueTrigger, confirmed: true,
  });
  assert(memberRem.status === 201 && memberRem.json.ok, "admin creates reminder for member");
  const mrid = memberRem.json.reminder.id;

  const dueAdmin = await api("GET", "/api/reminders/due", adminToken);
  assert(!dueAdmin.json.due.some((r) => r.id === mrid), "member-targeted due reminder not pushed to admin");

  const due1 = await api("GET", "/api/reminders/due", memberToken);
  assert(due1.json.due.some((r) => r.id === mrid), "due reminder returned for target device");
  const ack = await api("POST", `/api/reminders/${mrid}/ack`, memberToken, {});
  assert(ack.json.ok === true, "device can ack due reminder");
  const due2 = await api("GET", "/api/reminders/due", memberToken);
  assert(!due2.json.due.some((r) => r.id === mrid), "acked reminder no longer returned as due");

  const targetOk = await api("POST", `/api/reminders/${mrid}/complete`, memberToken, {});
  assert(targetOk.json.ok === true && targetOk.json.reminder.status === "done", "member can complete reminder targeting self");

  const hist = await api("GET", "/api/reminders?status=history", adminToken);
  assert(hist.json.reminders.some((r) => r.id === mrid), "completed reminder appears in history");

  // 群聊 + 删除同步 + 私聊
  const chat = await api("POST", "/api/chat/messages", memberToken, { text: "晚饭好了" });
  assert(chat.status === 201 && chat.json.ok, "member sends group chat message");
  const chat2 = await api("POST", "/api/chat/messages", adminToken, { text: "马上回来" });
  assert(chat2.status === 201 && chat2.json.ok, "admin sends group chat message");
  const chatDelForbidden = await api("DELETE", `/api/chat/messages/${chat2.json.message.id}`, memberToken);
  assert(chatDelForbidden.status === 403, "member cannot delete other's chat message");

  const dm = await api("POST", "/api/chat/messages", adminToken, {
    text: "买点菜回来", to_device_id: memberId,
  });
  assert(dm.status === 201 && dm.json.message.to_device_id === memberId, "admin sends DM to member");
  const dmList = await api("GET", `/api/chat/messages?peer_id=${adminId}`, memberToken);
  assert(dmList.json.messages.some((m) => m.text === "买点菜回来"), "member sees DM from admin");
  const convs = await api("GET", "/api/chat/conversations", memberToken);
  assert(convs.json.conversations.length >= 2, "conversations include group and peer DM");

  // 改昵称
  const ren = await api("POST", `/api/devices/${memberId}/rename`, memberToken, { user: "妈妈（手机）" });
  assert(ren.json.ok && ren.json.device.user === "妈妈（手机）", "member can rename self");
  await api("POST", `/api/devices/${memberId}/rename`, adminToken, { user: "妈妈" });

  // 服务方案保存
  const plan = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true, selected: ["ai_reminder", "chat"],
  });
  assert(plan.json.ok && plan.json.status === "saved_plan", "admin saves service selection plan");
  const rec = await api("POST", "/api/services/recommend", adminToken, {});
  assert(Array.isArray(rec.json.saved_selected) && rec.json.saved_selected.includes("chat"), "saved service plan returned");

  // 备份 / 列表 / 路径遍历拦截 / 恢复
  const bak = await api("POST", "/api/admin/backups", adminToken, {});
  assert(bak.status === 201 && bak.json.backup.name.startsWith("backup-"), "admin creates backup");
  const bakList = await api("GET", "/api/admin/backups", adminToken);
  assert(bakList.json.backups.some((b) => b.name === bak.json.backup.name), "backup listed");
  const trav = await api("POST", "/api/admin/backups/..%2Fstate.json/restore", adminToken, {});
  assert(trav.status === 400, "path traversal rejected on backup restore");
  const memberBak = await api("GET", "/api/admin/backups", memberToken);
  assert(memberBak.status === 403, "member cannot access backups");

  // 重启后数据还在
  await stop(proc);
  proc = start();
  await waitHealth();

  const me = await api("GET", "/api/me", adminToken);
  assert(me.json.ok && me.json.me.role === "admin", "token survives restart");
  const list = await api("GET", "/api/reminders", adminToken);
  assert(list.json.reminders.some((r) => r.id === rid && r.matter === "吃维生素"), "edited reminder survives restart");
  const msgs = await api("GET", "/api/chat/messages", adminToken);
  assert(msgs.json.messages.some((m) => m.text === "晚饭好了"), "chat survives restart");

  const adminDel = await api("DELETE", `/api/chat/messages/${chat.json.message.id}`, adminToken);
  assert(adminDel.json.ok === true, "admin can delete member's chat message");
  const afterDel = await api("GET", "/api/chat/messages?since_id=0", memberToken);
  assert(afterDel.json.deleted_ids.includes(chat.json.message.id), "deleted_ids synced to other clients");

  const restored = await api("POST", `/api/admin/backups/${bak.json.backup.name}/restore`, adminToken, {});
  assert(restored.json.ok && restored.json.safety_backup, "backup restore succeeds and creates safety snapshot");

  const audit = await api("GET", "/api/admin/audit", adminToken);
  assert(audit.json.ok && audit.json.entries.some((e) => e.action === "restore_backup"), "audit log records actions");

  console.log("\nALL BACKEND SMOKE TESTS PASSED");
} finally {
  await stop(proc);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
