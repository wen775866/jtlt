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

  // ---- target_device_id：创建、投递、改昵称后仍按 ID ----
  assert(rem.json.reminder.target_device_id === adminId, "nickname target resolved to device id");
  assert(memberRem.json.reminder.target_device_id === memberId, "member nickname resolved to device id");

  const codeC = await api("POST", "/api/pairing-code", adminToken, {});
  const pair3 = await api("POST", "/api/pair", null, {
    code: codeC.json.code, device_name: "孩子手机", user: "孩子",
  });
  assert(pair3.json.ok && pair3.json.role === "member", "third device pairs as member");
  const thirdToken = pair3.json.token;
  const thirdId = pair3.json.device.id;

  const byId = await api("POST", "/api/reminders", adminToken, {
    target_device_id: memberId, matter: "按ID投递", trigger_at: dueTrigger, confirmed: true,
  });
  assert(byId.status === 201 && byId.json.reminder.target_device_id === memberId, "create by target_device_id");
  assert(byId.json.reminder.target === "妈妈", "target nickname stored for display");
  const byIdRid = byId.json.reminder.id;
  const dueAdmin2 = await api("GET", "/api/reminders/due", adminToken);
  assert(!dueAdmin2.json.due.some((r) => r.id === byIdRid), "id-targeted due not pushed to admin");
  const dueMember2 = await api("GET", "/api/reminders/due", memberToken);
  assert(dueMember2.json.due.some((r) => r.id === byIdRid), "id-targeted due pushed to target device");

  // 改昵称后投递仍按 ID，不受昵称变化影响
  await api("POST", `/api/devices/${memberId}/rename`, adminToken, { user: "妈妈新名" });
  const dueRenamed = await api("GET", "/api/reminders/due", memberToken);
  assert(dueRenamed.json.due.some((r) => r.id === byIdRid), "due still delivered by id after rename");
  await api("POST", `/api/devices/${memberId}/rename`, adminToken, { user: "妈妈" });

  // ack 归属：非目标成员不能替别人 ack，目标本人可以
  const ackForbidden = await api("POST", `/api/reminders/${byIdRid}/ack`, thirdToken, {});
  assert(ackForbidden.status === 403, "non-target member cannot ack other's reminder");
  const ackByTarget = await api("POST", `/api/reminders/${byIdRid}/ack`, memberToken, {});
  assert(ackByTarget.json.ok === true, "target device can ack own reminder");

  // ack 不能提前确认未来提醒（会永久抑制投递）
  const futureRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "未来提醒", trigger_at: "2099-01-01T09:00:00", confirmed: true,
  });
  const ackFuture = await api("POST", `/api/reminders/${futureRem.json.reminder.id}/ack`, adminToken, {});
  assert(ackFuture.status === 409 && ackFuture.json.error === "reminder_not_due", "ack future reminder rejected 409");

  // 目标不存在 / ID 不存在 / 同名多个
  const targetMissing = await api("POST", "/api/reminders", adminToken, {
    target: "不存在的人", matter: "x", trigger_at: trigger, confirmed: true,
  });
  assert(targetMissing.status === 400 && targetMissing.json.error === "target_not_found", "unknown nickname target rejected 400");
  const targetIdMissing = await api("POST", "/api/reminders", adminToken, {
    target_device_id: 99999, matter: "x", trigger_at: trigger, confirmed: true,
  });
  assert(targetIdMissing.status === 400 && targetIdMissing.json.error === "target_not_found", "unknown target_device_id rejected 400");
  const dupRename = await api("POST", `/api/devices/${thirdId}/rename`, adminToken, { user: "妈妈" });
  assert(dupRename.status === 409 && dupRename.json.error === "nickname_taken", "duplicate nickname rename rejected 409");
  const reservedRename = await api("POST", `/api/devices/${thirdId}/rename`, adminToken, { user: "全家" });
  assert(reservedRename.status === 409, "reserved nickname rejected 409");

  // 全家提醒：target_device_id = null，成员可见
  const familyRem = await api("POST", "/api/reminders", adminToken, {
    target_device_id: null, matter: "全家提醒", trigger_at: trigger, confirmed: true,
  });
  assert(familyRem.status === 201 && familyRem.json.reminder.target_device_id === null, "family reminder has null target_device_id");
  assert(familyRem.json.reminder.target === "全家", "family reminder display target is 全家");

  // 列表过滤：成员看不到他人私密提醒，管理员全部可见
  const privateAdmin = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "爸爸私密", trigger_at: trigger, confirmed: true,
  });
  const privateMember = await api("POST", "/api/reminders", memberToken, {
    target: "我", matter: "妈妈私密", trigger_at: trigger, confirmed: true,
  });
  assert(privateMember.status === 201 && privateMember.json.reminder.target_device_id === memberId, "target 我 resolves to self device");
  const memberList = await api("GET", "/api/reminders", memberToken);
  assert(!memberList.json.reminders.some((r) => r.id === privateAdmin.json.reminder.id), "member list hides admin private reminder");
  assert(memberList.json.reminders.some((r) => r.id === familyRem.json.reminder.id), "member list includes family reminder");
  assert(memberList.json.reminders.some((r) => r.id === privateMember.json.reminder.id), "member list includes own reminder");
  const thirdList = await api("GET", "/api/reminders", thirdToken);
  assert(!thirdList.json.reminders.some((r) => r.id === privateMember.json.reminder.id), "third member list hides other's private reminder");
  const adminList = await api("GET", "/api/reminders", adminToken);
  assert(adminList.json.reminders.some((r) => r.id === privateMember.json.reminder.id), "admin list includes all reminders");

  // 服务目录：implemented 标记、推荐只含已实现、保存拒绝规划中服务
  const rec2 = await api("POST", "/api/services/recommend", adminToken, {});
  assert(rec2.json.catalog.ai_reminder.implemented === true && rec2.json.catalog.chat.implemented === true, "catalog marks implemented services");
  assert(rec2.json.catalog.files.implemented === false, "catalog marks planned services not implemented");
  assert(rec2.json.recommended.every((k) => rec2.json.catalog[k].implemented), "recommended only includes implemented services");
  const saveUnimpl = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true, selected: ["ai_reminder", "files"],
  });
  assert(saveUnimpl.status === 400 && saveUnimpl.json.error === "service_not_implemented", "unimplemented service save rejected 400");

  // ASR 可选接通：测试环境没装引擎/没配模型，必须明确 503 待接通，不假成功
  const asrStatus = await api("GET", "/api/asr/status", adminToken);
  assert(asrStatus.json.ok && asrStatus.json.ready === false && asrStatus.json.reason, "asr status reports not ready with reason");
  const asrTry = await api("POST", "/api/asr", adminToken, { audio_base64: Buffer.from("not-a-wav").toString("base64") });
  assert(asrTry.status === 503 && asrTry.json.error === "asr_not_ready", "asr unconfigured returns 503 not fake success");
  const asrNoAuth = await api("GET", "/api/asr/status", null);
  assert(asrNoAuth.status === 401, "asr status requires auth");

  // 重复提醒逾期完成：推进到未来下一次（daily / monthly）
  const tenDaysAgo = new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 19);
  const repeatRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "每天吃药", trigger_at: tenDaysAgo, repeat: "daily", confirmed: true,
  });
  const repeatDone = await api("POST", `/api/reminders/${repeatRem.json.reminder.id}/complete`, adminToken, {});
  assert(repeatDone.json.ok && repeatDone.json.reminder.status === "confirmed", "repeat complete stays confirmed");
  assert(new Date(repeatDone.json.reminder.trigger_at).getTime() > Date.now(), "overdue daily repeat advances to future");
  const threeMonthsAgo = new Date();
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  const monthlyRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "每月交费",
    trigger_at: threeMonthsAgo.toISOString().slice(0, 19), repeat: "monthly:15", confirmed: true,
  });
  const monthlyDone = await api("POST", `/api/reminders/${monthlyRem.json.reminder.id}/complete`, adminToken, {});
  assert(new Date(monthlyDone.json.reminder.trigger_at).getTime() > Date.now(), "overdue monthly repeat advances to future");
  assert(new Date(monthlyDone.json.reminder.trigger_at).getDate() === 15, "monthly repeat keeps day of month");

  // 已完成 / 已取消不能推迟
  const doneRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "做完的事", trigger_at: trigger, confirmed: true,
  });
  await api("POST", `/api/reminders/${doneRem.json.reminder.id}/complete`, adminToken, {});
  const postponeDone = await api("POST", `/api/reminders/${doneRem.json.reminder.id}/postpone`, adminToken, {
    delay: { minutes: 10 },
  });
  assert(postponeDone.status === 409, "postpone completed reminder rejected 409");
  const cancelRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "取消的事", trigger_at: trigger, confirmed: true,
  });
  await api("POST", `/api/reminders/${cancelRem.json.reminder.id}/cancel`, adminToken, {});
  const postponeCancelled = await api("POST", `/api/reminders/${cancelRem.json.reminder.id}/postpone`, adminToken, {
    delay: { minutes: 10 },
  });
  assert(postponeCancelled.status === 409, "postpone cancelled reminder rejected 409");

  // 聊天频率限制：10 秒内连发 21 条，第 21 条 429
  const floodStatuses = [];
  let floodLast = null;
  for (let i = 0; i < 21; i++) {
    floodLast = await api("POST", "/api/chat/messages", thirdToken, { text: `刷屏测试${i}` });
    floodStatuses.push(floodLast.status);
  }
  assert(floodStatuses.slice(0, 20).every((s) => s === 201), "first 20 chat messages within window accepted");
  assert(floodLast.status === 429 && floodLast.json.error === "rate_limited", "21st chat message rate limited 429");

  // 被移除成员：私聊历史拦截
  const dmThird = await api("POST", "/api/chat/messages", adminToken, {
    text: "给孩子的话", to_device_id: thirdId,
  });
  assert(dmThird.status === 201, "admin DMs third device before revoke");
  const dmThirdList = await api("GET", `/api/chat/messages?peer_id=${adminId}`, thirdToken);
  assert(dmThirdList.json.messages.some((m) => m.text === "给孩子的话"), "third device reads DM before revoke");
  const revoked = await api("POST", `/api/devices/${thirdId}/revoke`, adminToken, {});
  assert(revoked.json.ok === true, "admin revokes third device");
  const dmAfterRevoke = await api("GET", `/api/chat/messages?peer_id=${thirdId}`, adminToken);
  assert(dmAfterRevoke.status === 404, "DM history with revoked peer blocked");
  const thirdMe = await api("GET", "/api/me", thirdToken);
  assert(thirdMe.status === 401, "revoked device token no longer works");

  // 备份 / 列表 / 路径遍历拦截 / 恢复
  const bak = await api("POST", "/api/admin/backups", adminToken, {});
  assert(bak.status === 201 && bak.json.backup.name.startsWith("backup-"), "admin creates backup");
  const bakList = await api("GET", "/api/admin/backups", adminToken);
  assert(bakList.json.backups.some((b) => b.name === bak.json.backup.name), "backup listed");
  const trav = await api("POST", "/api/admin/backups/..%2Fstate.json/restore", adminToken, {});
  assert(trav.status === 400, "path traversal rejected on backup restore");
  const memberBak = await api("GET", "/api/admin/backups", memberToken);
  assert(memberBak.status === 403, "member cannot access backups");

  // 损坏备份恢复：结构深度校验拒绝，且现有数据不丢
  const backupsDir = path.join(dataDir, "backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const badStructName = "backup-20990101-000000-bad.json";
  fs.writeFileSync(
    path.join(backupsDir, badStructName),
    JSON.stringify({
      version: 1,
      auth: { devices: "oops" },
      reminders: { items: [] },
      chat: { messages: [] },
      audit: { entries: [] },
    }),
  );
  const badRestore = await api("POST", `/api/admin/backups/${badStructName}/restore`, adminToken, {});
  assert(badRestore.status === 400 && badRestore.json.error === "invalid_backup_format", "structurally invalid backup restore rejected 400");
  const badJsonName = "backup-20990101-000001-bad.json";
  fs.writeFileSync(path.join(backupsDir, badJsonName), "{not json");
  const badJsonRestore = await api("POST", `/api/admin/backups/${badJsonName}/restore`, adminToken, {});
  assert(badJsonRestore.status === 400, "corrupt JSON backup restore rejected 400");
  const meAfterBad = await api("GET", "/api/me", adminToken);
  assert(meAfterBad.json.ok && meAfterBad.json.me.role === "admin", "existing data intact after rejected restore");
  const listAfterBad = await api("GET", "/api/reminders", adminToken);
  assert(listAfterBad.json.reminders.some((r) => r.id === rid), "reminders intact after rejected restore");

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
