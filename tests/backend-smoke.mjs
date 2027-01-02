/**
 * 后端冒烟测试：覆盖配对/多码、提醒解析/编辑/历史/按人投递、群聊与私聊/删除同步/分页、
 * 改昵称、服务方案保存、备份/恢复与路径遍历拦截、审计日志、重启持久化。
 * 运行：npm run test:backend
 */
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../backend/auth.ts";
import { lunarToSolar, solarToLunar } from "../backend/lunar.ts";
import { jtltConfigSummary, parseJtltConfig } from "../backend/jtltConfig.ts";
import crypto from "node:crypto";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jtlt-smoke-"));
const PORT = Number(process.env.TEST_PORT) || (await getFreePort());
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
      // 测试下载机从本地小服务器拉文件；生产环境不要开（会放行局域网下载）
      ALLOW_PRIVATE_DOWNLOADS: "1",
      // 通话响铃超时缩短到 1.5 秒，方便测 timeout 记录（生产默认 45 秒）
      CALL_RING_TIMEOUT_MS: "1500",
      // Worker AI 走本地 mock（测试里起小服务器），生产默认 Cloudflare 官方接口
      WORKER_AI_API_BASE: process.env.WORKER_AI_API_BASE || "",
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
  const health = await (await fetch(`${base}/api/health`)).json();
  assert(
    health.ok && health.service === "family-butler" && health.version === "0.7.0" &&
    typeof health.uptime_sec === "number" && health.port === PORT,
    "health reports version/uptime/port",
  );

  // 农历算法已知日期校验（春节/中秋/闰月/小月缺三十取最后一天）
  const fmtDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const fmtLocal = (d) => `${fmtDate(d)}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
  assert(fmtDate(lunarToSolar(2024, 1, 1)) === "2024-02-10", "lunar 2024 new year converts");
  assert(fmtDate(lunarToSolar(2025, 8, 15)) === "2025-10-06", "lunar mid-autumn converts");
  assert(fmtDate(lunarToSolar(2025, 6, 1, true)) === "2025-07-25", "lunar leap month converts");
  assert(fmtDate(lunarToSolar(2024, 12, 30)) === "2025-01-28", "lunar small month clamps day 30 to last day");
  const lunarOf = solarToLunar(new Date(2025, 6, 25));
  assert(lunarOf.year === 2025 && lunarOf.month === 6 && lunarOf.day === 1 && lunarOf.isLeap, "solar to lunar with leap flag");

  // 配对失败锁定按来源 IP 计数：一个 IP 锁了不连累其他 IP（直接测 AuthStore）
  {
    const store = new AuthStore();
    const init = store.ensureInitialCode();
    const wrong = init.code === "000000" ? "111111" : "000000";
    let lastErr = "";
    for (let i = 0; i < 5; i++) {
      [, lastErr] = store.pair(wrong, "攻击者手机", "攻击者", "1.1.1.1");
    }
    assert(lastErr === "pairing_locked", "5 wrong codes lock that source IP");
    const [tokenOtherIp, devOtherIp] = store.pair(init.code, "爸爸手机", "爸爸", "2.2.2.2");
    assert(tokenOtherIp && devOtherIp.role === "admin", "other IP unaffected by pairing lock");
    const [, errLockedIp] = store.pair(wrong, "攻击者手机", "攻击者", "1.1.1.1");
    assert(errLockedIp === "pairing_locked", "locked IP stays locked within window");
    const adminCode = store.createAdminCode(devOtherIp.id);
    const wrong2 = adminCode.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) store.pair(wrong2, "妈妈手机", "妈妈", "3.3.3.3");
    const [tokenMom] = store.pair(adminCode.code, "妈妈手机", "妈妈", "3.3.3.3");
    assert(Boolean(tokenMom), "4 wrong codes do not lock yet");
  }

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

  // 服务目录：八项全部已实现、推荐含全部
  const rec2 = await api("POST", "/api/services/recommend", adminToken, {});
  assert(Object.values(rec2.json.catalog).every((v) => v.implemented === true), "catalog marks all services implemented");
  assert(rec2.json.recommended.length === 8, "recommended includes all eight services");

  // 未勾选服务 gating：当前方案只有 ai_reminder+chat，文件 API 应 403
  const gated = await api("GET", "/api/files", adminToken);
  assert(gated.status === 403 && gated.json.error === "service_disabled", "unselected service API rejected 403");
  const gatedNoAuth = await api("GET", "/api/files", null);
  assert(gatedNoAuth.status === 401, "NAS API requires auth before gating");

  const ALL_SERVICES = ["ai_reminder", "chat", "files", "password", "album", "media", "smarthome", "download"];
  const saveAll = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true, selected: ALL_SERVICES,
  });
  assert(saveAll.json.ok === true, "admin saves all eight services within budget");
  const enabled = await api("GET", "/api/services", memberToken);
  assert(enabled.json.enabled.length === 8, "member can read enabled services");

  // ---- NAS：文件共享 / 相册 / 影视 ----
  async function uploadRaw(category, name, bytes, token) {
    const r = await fetch(
      `${base}/api/${category}/upload?name=${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
        body: bytes,
      },
    );
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : {} };
  }

  const up1 = await uploadRaw("files", "../../etc/家庭资料.txt", Buffer.from("hello-family"), adminToken);
  assert(up1.status === 201 && up1.json.file.name === "家庭资料.txt", "file upload sanitizes traversal name");
  const fileId = up1.json.file.id;
  const fileList = await api("GET", "/api/files", memberToken);
  assert(fileList.json.files.some((f) => f.id === fileId), "member lists shared files");
  const dlResp = await fetch(`${base}/api/files/${fileId}/download`, {
    headers: { authorization: `Bearer ${memberToken}` },
  });
  assert(dlResp.status === 200 && (await dlResp.text()) === "hello-family", "member downloads shared file content");
  const dlNoAuth = await fetch(`${base}/api/files/${fileId}/download`);
  assert(dlNoAuth.status === 401, "file download requires auth");
  const delOther = await api("DELETE", `/api/files/${fileId}`, memberToken);
  assert(delOther.status === 403, "member cannot delete admin's file");
  const upMember = await uploadRaw("files", "妈妈的.txt", Buffer.from("mom"), memberToken);
  assert(upMember.status === 201, "member uploads own file");
  const delOwn = await api("DELETE", `/api/files/${upMember.json.file.id}`, memberToken);
  assert(delOwn.json.ok === true, "member deletes own file");
  const emptyUp = await uploadRaw("files", "empty.txt", Buffer.alloc(0), adminToken);
  assert(emptyUp.status === 400, "empty upload rejected");

  const albumBad = await uploadRaw("album", "notes.txt", Buffer.from("x"), adminToken);
  assert(albumBad.status === 400 && albumBad.json.error === "not_an_image", "album rejects non-image");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const albumUp = await uploadRaw("album", "全家福.png", pngBytes, memberToken);
  assert(albumUp.status === 201, "album image upload");
  const albumList = await api("GET", "/api/album", adminToken);
  assert(albumList.json.files.some((f) => f.id === albumUp.json.file.id), "album lists image");

  const videoBytes = Buffer.alloc(1000, 7);
  const mediaUp = await uploadRaw("media", "旅行.mp4", videoBytes, adminToken);
  assert(mediaUp.status === 201, "media video upload");
  const rangeResp = await fetch(`${base}/api/media/${mediaUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${memberToken}`, range: "bytes=100-199" },
  });
  const rangeBuf = Buffer.from(await rangeResp.arrayBuffer());
  assert(rangeResp.status === 206 && rangeBuf.length === 100, "media range streaming returns 206 slice");
  assert((rangeResp.headers.get("content-range") || "").includes("100-199/1000"), "range content-range header");
  // 扫描媒体目录：直接拷进 DATA_DIR/media 的视频自动登记
  fs.mkdirSync(path.join(dataDir, "media"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "media", "扫描电影.mp4"), Buffer.alloc(10, 1));
  const mediaList = await api("GET", "/api/media", adminToken);
  assert(mediaList.json.files.some((f) => f.name === "扫描电影.mp4" && f.scanned), "media dir scan registers dropped video");

  // ---- NAS：密码保险箱 ----
  const vaultInitMember = await api("POST", "/api/vault/init", memberToken, { master_password: "family-master-1" });
  assert(vaultInitMember.status === 403, "member cannot init vault");
  const vaultInit = await api("POST", "/api/vault/init", adminToken, { master_password: "family-master-1" });
  assert(vaultInit.status === 201 && vaultInit.json.vault_session, "admin inits vault and gets session");
  let vaultSession = vaultInit.json.vault_session;
  const vaultHeaders = () => ({ "x-vault-session": vaultSession });
  async function vaultApi(method, p, token, body) {
    const r = await fetch(base + p, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...vaultHeaders(),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : {} };
  }
  const entryAdd = await vaultApi("POST", "/api/vault/entries", adminToken, {
    title: "路由器后台", username: "admin", password: "s3cret-router-pw", url: "http://192.168.1.1", note: "",
  });
  assert(entryAdd.status === 201, "vault entry created");
  const entryId = entryAdd.json.id;
  const entryList = await vaultApi("GET", "/api/vault/entries", adminToken);
  assert(entryList.json.entries.length === 1 && !("password" in entryList.json.entries[0]), "vault list hides passwords");
  const entryGet = await vaultApi("GET", `/api/vault/entries/${entryId}`, adminToken);
  assert(entryGet.json.entry.password === "s3cret-router-pw", "vault entry decrypts with session");
  const stateRaw = fs.readFileSync(path.join(dataDir, "state.json"), "utf8");
  assert(!stateRaw.includes("s3cret-router-pw") && !stateRaw.includes("路由器后台"), "vault plaintext not in state.json");
  await vaultApi("POST", "/api/vault/lock", adminToken, {});
  const lockedList = await vaultApi("GET", "/api/vault/entries", adminToken);
  assert(lockedList.status === 423, "locked vault rejects entry list 423");
  const wrongUnlock = await api("POST", "/api/vault/unlock", memberToken, { master_password: "wrong-password" });
  assert(wrongUnlock.status === 401, "wrong master password rejected");
  const unlock = await api("POST", "/api/vault/unlock", memberToken, { master_password: "family-master-1" });
  assert(unlock.json.ok && unlock.json.vault_session, "member unlocks vault with master password");
  vaultSession = unlock.json.vault_session;
  const entryEdit = await vaultApi("PUT", `/api/vault/entries/${entryId}`, memberToken, {
    title: "路由器后台", username: "admin", password: "new-router-pw", url: "", note: "已改",
  });
  assert(entryEdit.json.ok === true, "vault entry updated");
  const changeMaster = await api("POST", "/api/vault/change-master", adminToken, {
    old_master_password: "family-master-1", new_master_password: "family-master-2",
  });
  assert(changeMaster.json.ok === true, "admin changes master password");
  const oldUnlock = await api("POST", "/api/vault/unlock", adminToken, { master_password: "family-master-1" });
  assert(oldUnlock.status === 401, "old master password no longer works");
  const newUnlock = await api("POST", "/api/vault/unlock", adminToken, { master_password: "family-master-2" });
  assert(newUnlock.json.ok === true, "new master password unlocks");
  vaultSession = newUnlock.json.vault_session;
  const entryAfter = await vaultApi("GET", `/api/vault/entries/${entryId}`, adminToken);
  assert(entryAfter.json.entry.password === "new-router-pw", "entries re-encrypted under new master");

  // ---- NAS：智能家居 + 下载机（本地小服务器当设备/下载源） ----
  let deviceHits = [];
  const fixture = http.createServer((req, res) => {
    deviceHits.push(req.url);
    if (req.url === "/on" || req.url === "/off") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    } else if (req.url === "/file.bin") {
      const body = Buffer.alloc(5000, 3);
      res.writeHead(200, { "content-length": body.length });
      res.end(body);
    } else if (req.url === "/slow.bin") {
      res.writeHead(200, { "content-length": 1000000 });
      const timer = setInterval(() => res.write(Buffer.alloc(100, 1)), 200);
      req.on("close", () => clearInterval(timer));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const fixturePort = await getFreePort();
  await new Promise((resolve) => fixture.listen(fixturePort, "127.0.0.1", resolve));
  try {
    const smartAddMember = await api("POST", "/api/smarthome/devices", memberToken, { name: "客厅灯" });
    assert(smartAddMember.status === 403, "member cannot add smart device");
    const simDev = await api("POST", "/api/smarthome/devices", adminToken, { name: "演示灯" });
    assert(simDev.status === 201 && simDev.json.device.kind === "simulated", "admin adds simulated device");
    const simSwitch = await api("POST", `/api/smarthome/devices/${simDev.json.device.id}/switch`, memberToken, { state: "on" });
    assert(simSwitch.json.ok && simSwitch.json.device.state === "on", "member switches simulated device");
    const httpDev = await api("POST", "/api/smarthome/devices", adminToken, {
      name: "客厅灯", on_url: `http://127.0.0.1:${fixturePort}/on`, off_url: `http://127.0.0.1:${fixturePort}/off`,
    });
    assert(httpDev.status === 201 && httpDev.json.device.kind === "http", "admin adds http device");
    const httpSwitch = await api("POST", `/api/smarthome/devices/${httpDev.json.device.id}/switch`, memberToken, { state: "on" });
    assert(httpSwitch.json.ok && deviceHits.includes("/on"), "http device switch forwards request");

    // 编辑智能设备
    const httpEdit = await api("PATCH", `/api/smarthome/devices/${httpDev.json.device.id}`, adminToken, {
      name: "客厅主灯",
      on_url: `http://127.0.0.1:${fixturePort}/on`,
      off_url: `http://127.0.0.1:${fixturePort}/off`,
      method: "POST",
    });
    assert(
      httpEdit.json.ok && httpEdit.json.device.name === "客厅主灯" && httpEdit.json.device.method === "POST",
      "admin updates smart device name, urls, and method",
    );

    // 智能家居拦截云元数据地址（即使允许私有地址）
    const metaDev = await api("POST", "/api/smarthome/devices", adminToken, {
      name: "元数据测试",
      on_url: "http://169.254.169.254/latest/meta-data/",
      off_url: "http://169.254.169.254/latest/meta-data/",
    });
    const metaSwitch = await api("POST", `/api/smarthome/devices/${metaDev.json.device.id}/switch`, adminToken, { state: "on" });
    assert(
      metaSwitch.status === 502 && metaSwitch.json.error === "device_unreachable",
      "smart device blocks cloud metadata address",
    );

    // 域名下载（覆盖 Node 22 dns.lookup opts.all 场景）
    const dlDomain = await api("POST", "/api/downloads", memberToken, {
      url: `http://localhost:${fixturePort}/file.bin`, name: "域名下载.bin",
    });
    assert(dlDomain.status === 201, "domain download task created");
    let dlDomainDone = null;
    for (let i = 0; i < 50; i++) {
      const list = await api("GET", "/api/downloads", memberToken);
      dlDomainDone = list.json.downloads.find((d) => d.id === dlDomain.json.download.id);
      if (dlDomainDone && dlDomainDone.status !== "downloading") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert(
      dlDomainDone && dlDomainDone.status === "done" && dlDomainDone.received === 5000,
      "domain-name download completes (Node 22 lookup all=true)",
    );

    const dlCreate = await api("POST", "/api/downloads", memberToken, {
      url: `http://127.0.0.1:${fixturePort}/file.bin`, name: "资料包.bin",
    });
    assert(dlCreate.status === 201, "download task created");
    const dlId = dlCreate.json.download.id;
    let dlDone = null;
    for (let i = 0; i < 50; i++) {
      const list = await api("GET", "/api/downloads", memberToken);
      dlDone = list.json.downloads.find((d) => d.id === dlId);
      if (dlDone && dlDone.status !== "downloading") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert(dlDone && dlDone.status === "done" && dlDone.received === 5000, "download completes with progress");
    const dlFile = await fetch(`${base}/api/downloads/${dlId}/file`, {
      headers: { authorization: `Bearer ${memberToken}` },
    });
    assert(dlFile.status === 200 && (await dlFile.arrayBuffer()).byteLength === 5000, "downloaded file retrievable");

    // 主动网页文件 (.html) 必须强制 attachment + application/octet-stream
    const htmlUp = await fetch(`${base}/api/files/upload?name=${encodeURIComponent("test.html")}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/octet-stream",
      },
      body: "<h1>hi</h1><script>alert(1)</script>",
    });
    const htmlUpJson = await htmlUp.json();
    assert(htmlUp.status === 201 && htmlUpJson.ok, "html file uploaded");
    const htmlDl = await fetch(`${base}/api/files/${htmlUpJson.file.id}/download?inline=1`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert(
      htmlDl.status === 200 &&
      (htmlDl.headers.get("content-disposition") || "").startsWith("attachment") &&
      (htmlDl.headers.get("content-type") || "").includes("application/octet-stream"),
      "active web file forced as attachment octet-stream even with inline=1",
    );

    // 短时票据 + Range 206 流式播放
    const mediaPayload = Buffer.alloc(1024, 7);
    const mediaUp = await fetch(`${base}/api/media/upload?name=${encodeURIComponent("clip.mp4")}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/octet-stream",
      },
      body: mediaPayload,
    });
    const mediaUpJson = await mediaUp.json();
    assert(mediaUp.status === 201 && mediaUpJson.ok, "media clip uploaded");
    const ticketResp = await api("POST", `/api/media/${mediaUpJson.file.id}/ticket`, memberToken, {});
    assert(ticketResp.json.ok && ticketResp.json.ticket, "media ticket issued");
    const rangeResp = await fetch(
      `${base}/api/media/${mediaUpJson.file.id}/download?ticket=${encodeURIComponent(ticketResp.json.ticket)}`,
      { headers: { range: "bytes=100-199" } },
    );
    assert(
      rangeResp.status === 206 && (await rangeResp.arrayBuffer()).byteLength === 100,
      "media ticket supports Range 206 without Bearer header",
    );
    const badTicketResp = await fetch(
      `${base}/api/media/${mediaUpJson.file.id}/download?ticket=not-a-valid-ticket`,
    );
    assert(badTicketResp.status === 401, "invalid media ticket rejected with 401");

    // SSRF：云元数据地址永远拒绝（即使测试开了 ALLOW_PRIVATE_DOWNLOADS）
    const ssrf = await api("POST", "/api/downloads", adminToken, {
      url: "http://169.254.169.254/latest/meta-data/", name: "ssrf",
    });
    let ssrfRec = null;
    for (let i = 0; i < 25; i++) {
      const list = await api("GET", "/api/downloads", adminToken);
      ssrfRec = list.json.downloads.find((d) => d.id === ssrf.json.download.id);
      if (ssrfRec && ssrfRec.status !== "downloading") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert(ssrfRec && ssrfRec.status === "failed", "metadata SSRF download blocked");

    // 下载并发上限（MAX_CONCURRENT_DOWNLOADS = 3）
    const slowIds = [];
    for (let i = 0; i < 3; i++) {
      const s = await api("POST", "/api/downloads", adminToken, {
        url: `http://127.0.0.1:${fixturePort}/slow.bin`, name: `并发慢文件${i}.bin`,
      });
      assert(s.status === 201, `concurrent slow download #${i + 1} accepted`);
      slowIds.push(s.json.download.id);
    }
    const overCap = await api("POST", "/api/downloads", adminToken, {
      url: `http://127.0.0.1:${fixturePort}/slow.bin`, name: "超限.bin",
    });
    assert(
      overCap.status === 429 && overCap.json.error === "too_many_downloads",
      "4th concurrent download rejected with 429 too_many_downloads",
    );
    await new Promise((r) => setTimeout(r, 300));
    for (const id of slowIds) {
      const cancel = await api("POST", `/api/downloads/${id}/cancel`, adminToken, {});
      assert(cancel.json.ok && cancel.json.download.status === "cancelled", `slow download ${id} cancelled`);
    }
  } finally {
    fixture.close();
  }

  // gating 关掉再打开
  const saveSubset = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true,
    selected: ALL_SERVICES.filter((k) => k !== "files"),
  });
  assert(saveSubset.json.ok === true, "admin disables files service");
  const gatedAgain = await api("GET", "/api/files", adminToken);
  assert(gatedAgain.status === 403 && gatedAgain.json.error === "service_disabled", "disabled files API rejected again");
  const saveAllAgain = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true, selected: ALL_SERVICES,
  });
  assert(saveAllAgain.json.ok === true, "admin re-enables all services");

  // ASR 可选接通：测试环境没装引擎/没配模型，必须明确 503 待接通，不假成功
  const asrStatus = await api("GET", "/api/asr/status", adminToken);
  assert(asrStatus.json.ok && asrStatus.json.ready === false && asrStatus.json.reason, "asr status reports not ready with reason");
  const asrTry = await api("POST", "/api/asr", adminToken, { audio_base64: Buffer.from("not-a-wav").toString("base64") });
  assert(asrTry.status === 503 && asrTry.json.error === "asr_not_ready", "asr unconfigured returns 503 not fake success");
  const asrNoAuth = await api("GET", "/api/asr/status", null);
  assert(asrNoAuth.status === 401, "asr status requires auth");

  // ---- v0.4.1：解析器新规则 / 提前提醒 / 截止 / 每年·农历 / 附件 / 已读 ----
  async function parse(text) {
    const r = await api("POST", "/api/parse", adminToken, { text });
    return r.json.result;
  }
  {
    const p1 = await parse("明天早上9点提醒我给妈妈打电话");
    assert(p1.target === "我" && p1.matter === "给妈妈打电话", "parser target only name right after 提醒");
    const p2 = await parse("提醒妈妈明天早上9点吃药");
    assert(p2.target === "妈妈" && p2.matter === "吃药", "parser target 妈妈 when right after 提醒");
    const p3 = await parse("明天早上9点提醒我吃药提前30分钟");
    assert(p3.advance_minutes === 30 && p3.trigger_at.endsWith("T09:00:00"), "parser 提前30分钟 sets advance, trigger unchanged");
    const p4 = await parse("每天晚上9点提醒我吃药提前1小时到2027年12月31日为止");
    assert(p4.repeat === "daily" && p4.advance_minutes === 60 && p4.repeat_until === "2027-12-31T23:59:59", "parser advance hours + repeat_until");
    const p5 = await parse("每天早上8点提醒我跑步截止到2027年6月30日");
    assert(p5.repeat_until === "2027-06-30T23:59:59", "parser 截止到 sets repeat_until");
    const p6 = await parse("每年3月5号提醒我交费");
    assert(p6.repeat === "yearly:03-05" && new Date(p6.trigger_at).getMonth() === 2 && new Date(p6.trigger_at).getDate() === 5, "parser 每年M月D号 yearly");
    const p7 = await parse("农历八月十五提醒我吃月饼");
    const p7Lunar = solarToLunar(new Date(p7.trigger_at));
    assert(p7.repeat === "lunar:08-15" && p7Lunar.month === 8 && p7Lunar.day === 15, "parser 农历八月十五 lunar trigger");
    const p8 = await parse("正月初一提醒我拜年");
    assert(p8.repeat === "lunar:01-01", "parser 正月初一 lunar");
    const p9 = await parse("腊月二十三提醒我扫房");
    assert(p9.repeat === "lunar:12-23", "parser 腊月二十三 lunar");
    const p10 = await parse("12月25号提醒我买礼物");
    assert(p10.action === "create" && new Date(p10.trigger_at).getMonth() === 11 && new Date(p10.trigger_at).getDate() === 25 && new Date(p10.trigger_at) > new Date(), "parser M月D号 next occurrence");
    const p11 = await parse("2月30号提醒我");
    assert(p11.action === "ask_time", "parser fake date 2月30号 asks");
    for (const [label, text] of [["周三", "周三提醒我开会"], ["下周三", "下周三提醒我开会"], ["星期三", "星期三提醒我开会"]]) {
      const pw = await parse(text);
      assert(pw.action === "create" && new Date(pw.trigger_at).getDay() === 3 && new Date(pw.trigger_at) > new Date(), `parser ${label} weekday`);
    }
    const pConflictDay = await parse("明天后天早上9点提醒我吃药");
    assert(pConflictDay.action === "ask_time", "parser conflicting days asks");
    const pConflictClock = await parse("明天早上9点晚上8点提醒我吃药");
    assert(pConflictClock.action === "ask_time", "parser conflicting clocks asks");
    const pNight12 = await parse("晚上12点提醒我关灯");
    assert(new Date(pNight12.trigger_at).getHours() === 0 && new Date(pNight12.trigger_at) > new Date(), "parser 晚上12点 is next midnight");
    const pEarly12 = await parse("凌晨12点提醒我关灯");
    assert(new Date(pEarly12.trigger_at).getHours() === 0, "parser 凌晨12点 is midnight");
    const pNoon = await parse("中午12点提醒我吃饭");
    assert(new Date(pNoon.trigger_at).getHours() === 12, "parser 中午12点 is noon");
    const pAfternoon12 = await parse("下午12点提醒我吃饭");
    assert(new Date(pAfternoon12.trigger_at).getHours() === 12, "parser 下午12点 is noon");
  }

  // 创建透传 advance/repeat_until（文本解析）+ 日期串规范化 + 非法字段 400
  const textRem = await api("POST", "/api/reminders", adminToken, {
    text: "每天晚上9点提醒我吃药提前30分钟到2028年1月31日为止", confirmed: true,
  });
  assert(
    textRem.status === 201 && textRem.json.reminder.advance_minutes === 30 &&
    textRem.json.reminder.repeat_until === "2028-01-31T23:59:59",
    "create from text passes advance/repeat_until",
  );
  const dateOnlyRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "日期串截止", trigger_at: trigger, repeat: "daily",
    advance_minutes: 0, repeat_until: "2028-01-31", confirmed: true,
  });
  assert(
    dateOnlyRem.status === 201 && dateOnlyRem.json.reminder.advance_minutes === 0 &&
    dateOnlyRem.json.reminder.repeat_until === "2028-01-31T23:59:59",
    "repeat_until YYYY-MM-DD normalized to end of day, advance 0 kept",
  );
  for (const [label, body] of [
    ["advance too large", { advance_minutes: 10081 }],
    ["advance negative", { advance_minutes: -1 }],
    ["advance fractional", { advance_minutes: 1.5 }],
    ["repeat_until fake date", { repeat_until: "2027-02-30" }],
    ["repeat_until garbage", { repeat_until: "garbage" }],
    ["yearly fake date", { repeat: "yearly:02-30" }],
    ["lunar day 31", { repeat: "lunar:08-31" }],
    ["lunar month 13", { repeat: "lunar:13-01" }],
  ]) {
    const bad = await api("POST", "/api/reminders", adminToken, {
      target: "爸爸", matter: "非法字段", trigger_at: trigger, confirmed: true, ...body,
    });
    assert(bad.status === 400, `create rejects ${label} with 400`);
  }
  const editBadAdvance = await api("PATCH", `/api/reminders/${dateOnlyRem.json.reminder.id}`, adminToken, { advance_minutes: 99999 });
  assert(editBadAdvance.status === 400, "edit rejects invalid advance_minutes 400");
  const editAdvance = await api("PATCH", `/api/reminders/${dateOnlyRem.json.reminder.id}`, adminToken, {
    advance_minutes: 45, repeat_until: "2028-02-29",
  });
  assert(
    editAdvance.json.ok && editAdvance.json.reminder.advance_minutes === 45 &&
    editAdvance.json.reminder.repeat_until === "2028-02-29T23:59:59",
    "edit advance/repeat_until normalized",
  );

  // 提前窗口：trigger-advance 到达即可投递与 ack，更早拒绝
  const in30 = fmtLocal(new Date(Date.now() + 30 * 60_000));
  const advRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "提前提醒", trigger_at: in30, advance_minutes: 60, confirmed: true,
  });
  const dueAdv = await api("GET", "/api/reminders/due", adminToken);
  assert(dueAdv.json.due.some((r) => r.id === advRem.json.reminder.id), "advance window reminder due early");
  const ackAdv = await api("POST", `/api/reminders/${advRem.json.reminder.id}/ack`, adminToken, {});
  assert(ackAdv.json.ok === true, "ack inside advance window accepted");
  const in2h = fmtLocal(new Date(Date.now() + 2 * 3600_000));
  const earlyRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "还没到提前窗口", trigger_at: in2h, advance_minutes: 30, confirmed: true,
  });
  const dueEarly = await api("GET", "/api/reminders/due", adminToken);
  assert(!dueEarly.json.due.some((r) => r.id === earlyRem.json.reminder.id), "before advance window not due");
  const ackEarly = await api("POST", `/api/reminders/${earlyRem.json.reminder.id}/ack`, adminToken, {});
  assert(ackEarly.status === 409, "ack before advance window rejected 409");

  // repeat_until：推进后下一次超过截止则 done
  const yesterday = new Date(Date.now() - 86400_000);
  const untilRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "截止测试", trigger_at: yesterday.toISOString().slice(0, 19),
    repeat: "daily", repeat_until: yesterday.toISOString().slice(0, 10), confirmed: true,
  });
  const untilDone = await api("POST", `/api/reminders/${untilRem.json.reminder.id}/complete`, adminToken, {});
  assert(untilDone.json.ok && untilDone.json.reminder.status === "done", "complete past repeat_until finishes reminder");

  // yearly / lunar 逾期完成推进到未来同月日
  const yearlyRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "每年交费", trigger_at: "2020-06-15T09:00:00",
    repeat: "yearly:06-15", confirmed: true,
  });
  const yearlyDone = await api("POST", `/api/reminders/${yearlyRem.json.reminder.id}/complete`, adminToken, {});
  const yearlyNext = new Date(yearlyDone.json.reminder.trigger_at);
  assert(
    yearlyDone.json.reminder.status === "confirmed" && yearlyNext > new Date() &&
    yearlyNext.getMonth() === 5 && yearlyNext.getDate() === 15,
    "yearly complete advances to future same month-day",
  );
  const lunarRem = await api("POST", "/api/reminders", adminToken, {
    target: "爸爸", matter: "中秋吃月饼", trigger_at: "2024-09-17T09:00:00",
    repeat: "lunar:08-15", confirmed: true,
  });
  const lunarDone = await api("POST", `/api/reminders/${lunarRem.json.reminder.id}/complete`, adminToken, {});
  const lunarNext = new Date(lunarDone.json.reminder.trigger_at);
  const lunarNextLunar = solarToLunar(lunarNext);
  assert(
    lunarDone.json.reminder.status === "confirmed" && lunarNext > new Date() &&
    lunarNextLunar.month === 8 && lunarNextLunar.day === 15,
    "lunar complete advances to future lunar same month-day",
  );

  // 检查更新：非管理员 403（不实际联网）
  const updateCheckMember = await api("GET", "/api/admin/update-check", memberToken);
  assert(updateCheckMember.status === 403, "update-check member rejected 403");
  const updateCheckNoAuth = await api("GET", "/api/admin/update-check", null);
  assert(updateCheckNoAuth.status === 401, "update-check requires auth");

  // 已读：未读数、标记只前进、对方已读位置、回执
  const readDm = await api("POST", "/api/chat/messages", adminToken, {
    text: "已读测试消息", to_device_id: memberId,
  });
  const convBefore = await api("GET", "/api/chat/conversations", memberToken);
  const dmConvBefore = convBefore.json.conversations.find((c) => c.peer_device_id === adminId);
  assert(dmConvBefore.unread_count >= 1, "DM unread_count before read");
  const markRead = await api("POST", "/api/chat/read", memberToken, {
    peer_id: adminId, last_read_id: readDm.json.message.id,
  });
  assert(markRead.json.ok && markRead.json.unread_count === 0, "mark DM read clears unread");
  const markBack = await api("POST", "/api/chat/read", memberToken, {
    peer_id: adminId, last_read_id: readDm.json.message.id - 1,
  });
  assert(markBack.json.last_read_id >= readDm.json.message.id, "mark read never moves backward");
  const convAdmin = await api("GET", "/api/chat/conversations", adminToken);
  const dmConvAdmin = convAdmin.json.conversations.find((c) => c.peer_device_id === memberId);
  assert(dmConvAdmin.peer_read_up_to >= readDm.json.message.id, "peer_read_up_to visible to sender");
  assert(convAdmin.json.conversations[0].peer_read_up_to === null, "group peer_read_up_to is null");
  const dmMsgs = await api("GET", `/api/chat/messages?peer_id=${memberId}`, adminToken);
  assert(
    Array.isArray(dmMsgs.json.read_receipts) &&
    dmMsgs.json.read_receipts.some((r) => r.device_id === memberId && r.last_read_id >= readDm.json.message.id),
    "messages response carries read_receipts",
  );
  const groupConv = (await api("GET", "/api/chat/conversations", memberToken)).json.conversations[0];
  const markGroup = await api("POST", "/api/chat/read", memberToken, {
    peer_id: null, last_read_id: groupConv.last_id,
  });
  assert(markGroup.json.ok && markGroup.json.unread_count === 0, "mark group read clears unread");

  // 聊天附件：上传/发送/权限（files 服务关掉时附件仍走 chat gating）
  async function uploadAttachment(name, bytes, token) {
    const r = await fetch(`${base}/api/chat/attachments?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: bytes,
    });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : {} };
  }
  const saveNoFiles = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true,
    selected: ALL_SERVICES.filter((k) => k !== "files"),
  });
  assert(saveNoFiles.json.ok === true, "admin disables files service for attachment gating test");
  const imgUp = await uploadAttachment("家庭照片.png", pngBytes, memberToken);
  assert(
    imgUp.status === 201 && imgUp.json.file.id && imgUp.json.file.name === "家庭照片.png" &&
    imgUp.json.file.size === pngBytes.length && imgUp.json.file.mime === "image/png",
    "chat attachment upload works without files service",
  );
  const filesGated = await api("GET", "/api/files", adminToken);
  assert(filesGated.status === 403, "files API still gated while attachments work");
  const imgMsg = await api("POST", "/api/chat/messages", memberToken, {
    kind: "image", file_id: imgUp.json.file.id, text: "",
  });
  assert(
    imgMsg.status === 201 && imgMsg.json.message.kind === "image" &&
    imgMsg.json.message.file_id === imgUp.json.file.id &&
    imgMsg.json.message.file_name === "家庭照片.png" &&
    imgMsg.json.message.duration_sec === null && imgMsg.json.message.text === "",
    "image message carries kind/file fields, empty text ok",
  );
  const convImg = await api("GET", "/api/chat/conversations", adminToken);
  assert(convImg.json.conversations[0].last_message.includes("[图片]"), "conversation preview shows [图片]");
  const saveAllForAttach = await api("POST", "/api/admin/action", adminToken, {
    action: "install_service", confirmed: true, selected: ALL_SERVICES,
  });
  assert(saveAllForAttach.json.ok === true, "admin re-enables all services after attachment test");

  const badAttach = await uploadAttachment("说明.txt", Buffer.from("x"), memberToken);
  assert(badAttach.status === 400, "attachment rejects unsupported type 400");
  const bigAttach = await uploadAttachment("大图.png", Buffer.alloc(10 * 1024 * 1024 + 1, 1), memberToken);
  assert(bigAttach.status === 413, "attachment over 10MB rejected 413");

  const wavBytes = Buffer.from("RIFF....WAVEfmt fake-voice-bytes");
  const voiceUp = await uploadAttachment("语音.wav", wavBytes, adminToken);
  assert(voiceUp.status === 201 && voiceUp.json.file.mime === "audio/wav", "voice attachment upload");
  const voiceMsg = await api("POST", "/api/chat/messages", adminToken, {
    kind: "voice", file_id: voiceUp.json.file.id, duration_sec: 3,
    text: "语音说明", to_device_id: memberId,
  });
  assert(
    voiceMsg.status === 201 && voiceMsg.json.message.kind === "voice" &&
    voiceMsg.json.message.duration_sec === 3,
    "voice DM carries duration_sec",
  );
  const convVoice = await api("GET", "/api/chat/conversations", memberToken);
  const voiceConv = convVoice.json.conversations.find((c) => c.peer_device_id === adminId);
  assert(voiceConv.last_message.includes("[语音]"), "conversation preview shows [语音]");
  const voiceDl = await fetch(`${base}/api/chat/attachments/${voiceUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${memberToken}`, range: "bytes=0-3" },
  });
  assert(voiceDl.status === 206 && (await voiceDl.arrayBuffer()).byteLength === 4, "DM participant downloads attachment with Range");
  const voiceDlThird = await fetch(`${base}/api/chat/attachments/${voiceUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${thirdToken}` },
  });
  assert(voiceDlThird.status === 403, "non-participant cannot download DM attachment");

  // 私聊附件对非参与者管理员也不可见
  const dmImgUp = await uploadAttachment("私聊图.png", pngBytes, memberToken);
  const dmImgMsg = await api("POST", "/api/chat/messages", memberToken, {
    kind: "image", file_id: dmImgUp.json.file.id, to_device_id: thirdId,
  });
  assert(dmImgMsg.status === 201, "member sends DM image to third");
  const dmImgDlAdmin = await fetch(`${base}/api/chat/attachments/${dmImgUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert(dmImgDlAdmin.status === 403, "admin non-participant cannot download DM attachment");
  const dmImgDlThird = await fetch(`${base}/api/chat/attachments/${dmImgUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${thirdToken}` },
  });
  assert(dmImgDlThird.status === 200, "DM participant downloads image attachment");
  const groupImgDlThird = await fetch(`${base}/api/chat/attachments/${imgUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${thirdToken}` },
  });
  assert(groupImgDlThird.status === 200, "group attachment downloadable by any member");

  // 聊天附件必须与共享文件库 /api/files* 隔离（含列表、统计、下载、票据、删除）
  const filesListAfterChat = await api("GET", "/api/files", adminToken);
  const chatAttId = dmImgUp.json.file.id;
  assert(
    filesListAfterChat.json.ok &&
    !filesListAfterChat.json.files.some((f) => f.id === chatAttId || f.id === voiceUp.json.file.id || f.id === imgUp.json.file.id),
    "chat attachments hidden from GET /api/files",
  );
  const expectedSharedBytes = filesListAfterChat.json.files.reduce((s, f) => s + f.size, 0);
  assert(
    filesListAfterChat.json.total_bytes === expectedSharedBytes,
    "GET /api/files total_bytes excludes chat attachments",
  );
  for (const [tokLabel, tok] of [["member", memberToken], ["admin", adminToken]]) {
    const dlViaFiles = await fetch(`${base}/api/files/${chatAttId}/download`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert(dlViaFiles.status === 404, `${tokLabel} cannot download chat attachment via /api/files`);
    const tkViaFiles = await api("POST", `/api/files/${chatAttId}/ticket`, tok, {});
    assert(tkViaFiles.status === 404, `${tokLabel} cannot issue ticket for chat attachment via /api/files`);
    const delViaFiles = await api("DELETE", `/api/files/${chatAttId}`, tok);
    assert(delViaFiles.status === 404, `${tokLabel} cannot delete chat attachment via /api/files`);
  }

  // 归属校验：不能发别人上传的附件，管理员除外
  const stealSend = await api("POST", "/api/chat/messages", thirdToken, {
    kind: "image", file_id: imgUp.json.file.id,
  });
  assert(stealSend.status === 403, "cannot send other's attachment");
  const adminSendOther = await api("POST", "/api/chat/messages", adminToken, {
    kind: "image", file_id: dmImgUp.json.file.id, text: "管理员转发",
  });
  assert(adminSendOther.status === 201, "admin may send other's attachment");
  const noFileId = await api("POST", "/api/chat/messages", memberToken, { kind: "image" });
  assert(noFileId.status === 400, "image message without file_id rejected 400");
  const voiceWithImage = await api("POST", "/api/chat/messages", memberToken, {
    kind: "voice", file_id: imgUp.json.file.id,
  });
  assert(voiceWithImage.status === 400, "voice message with image file rejected 400");

  // 删消息不删附件实体：上传者仍可下载，他人因引用消失不可下载
  const delImgUp = await uploadAttachment("待删图.png", pngBytes, memberToken);
  const delImgMsg = await api("POST", "/api/chat/messages", memberToken, {
    kind: "image", file_id: delImgUp.json.file.id,
  });
  const delImg = await api("DELETE", `/api/chat/messages/${delImgMsg.json.message.id}`, memberToken);
  assert(delImg.json.ok === true, "member deletes own image message");
  const delImgDlOwner = await fetch(`${base}/api/chat/attachments/${delImgUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${memberToken}` },
  });
  assert(delImgDlOwner.status === 200, "attachment entity survives message deletion for uploader");
  const delImgDlThird = await fetch(`${base}/api/chat/attachments/${delImgUp.json.file.id}/download`, {
    headers: { authorization: `Bearer ${thirdToken}` },
  });
  assert(delImgDlThird.status === 403, "deleted message attachment no longer visible to others");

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
  const filesAfter = await api("GET", "/api/files", adminToken);
  assert(filesAfter.json.files.some((f) => f.name === "家庭资料.txt"), "shared files survive restart");
  const vaultAfter = await api("GET", "/api/vault/status", adminToken);
  assert(vaultAfter.json.initialized === true, "vault survives restart");
  const smartAfter = await api("GET", "/api/smarthome/devices", adminToken);
  assert(smartAfter.json.devices.length >= 2, "smart devices survive restart");

  const adminDel = await api("DELETE", `/api/chat/messages/${chat.json.message.id}`, adminToken);
  assert(adminDel.json.ok === true, "admin can delete member's chat message");
  const afterDel = await api("GET", "/api/chat/messages?since_id=0", memberToken);
  assert(afterDel.json.deleted_ids.includes(chat.json.message.id), "deleted_ids synced to other clients");

  const restored = await api("POST", `/api/admin/backups/${bak.json.backup.name}/restore`, adminToken, {});
  assert(restored.json.ok && restored.json.safety_backup, "backup restore succeeds and creates safety snapshot");

  const audit = await api("GET", "/api/admin/audit", adminToken);
  assert(audit.json.ok && audit.json.entries.some((e) => e.action === "restore_backup"), "audit log records actions");

  // 旧备份兼容：剥掉 v0.4.1 新字段的备份能恢复，字段补默认值
  {
    const stateNow = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
    for (const r of stateNow.reminders.items) {
      delete r.advance_minutes;
      delete r.repeat_until;
    }
    for (const m of stateNow.chat.messages) {
      delete m.kind;
      delete m.file_id;
      delete m.file_name;
      delete m.duration_sec;
    }
    delete stateNow.chat.reads;
    delete stateNow.auth.pairLocks;
    const oldBakName = "backup-20990102-000000-old.json";
    fs.writeFileSync(path.join(backupsDir, oldBakName), JSON.stringify(stateNow));
    const oldRestore = await api("POST", `/api/admin/backups/${oldBakName}/restore`, adminToken, {});
    assert(oldRestore.json.ok === true, "old-format backup restores");
    const msgsOld = await api("GET", "/api/chat/messages?since_id=0&limit=200", adminToken);
    assert(
      msgsOld.json.messages.every((m) => m.kind === "text" && m.file_id === null && m.duration_sec === null),
      "old chat messages normalized with attachment defaults",
    );
    const remsOld = await api("GET", "/api/reminders", adminToken);
    assert(
      remsOld.json.reminders.every((r) => r.advance_minutes === 0 && r.repeat_until === null),
      "old reminders normalized with advance/repeat_until defaults",
    );
  }

  // 令牌轮换：旧令牌立即失效、新令牌可用、审计不记令牌
  {
    const codeD = await api("POST", "/api/pairing-code", adminToken, {});
    const pair4 = await api("POST", "/api/pair", null, {
      code: codeD.json.code, device_name: "奶奶手机", user: "奶奶",
    });
    assert(pair4.json.ok === true, "fourth device pairs for token rotate test");
    const oldToken = pair4.json.token;
    // 先签发一张共享文件票据，轮换令牌后该票据必须立即失效
    const rotateFileUp = await fetch(`${base}/api/files/upload?name=${encodeURIComponent("轮换测试.txt")}`, {
      method: "POST",
      headers: { authorization: `Bearer ${oldToken}`, "content-type": "application/octet-stream" },
      body: Buffer.from("ticket revoke test", "utf8"),
    });
    const rotateFileJson = await rotateFileUp.json();
    assert(rotateFileUp.status === 201 && rotateFileJson.ok, "upload shared file before token rotate");
    const preRotateTicket = await api("POST", `/api/files/${rotateFileJson.file.id}/ticket`, oldToken, {});
    assert(preRotateTicket.json.ok && preRotateTicket.json.ticket, "file ticket issued before token rotate");
    const rotated = await api("POST", "/api/token/rotate", oldToken, {});
    assert(rotated.json.ok && rotated.json.token && rotated.json.token !== oldToken, "token rotate returns new token");
    const meOld = await api("GET", "/api/me", oldToken);
    assert(meOld.status === 401, "old token invalid immediately after rotate");
    const ticketAfterRotate = await fetch(
      `${base}/api/files/${rotateFileJson.file.id}/download?ticket=${encodeURIComponent(preRotateTicket.json.ticket)}`,
    );
    assert(ticketAfterRotate.status === 401, "file ticket revoked immediately after token rotate");
    const meNew = await api("GET", "/api/me", rotated.json.token);
    assert(meNew.json.ok && meNew.json.me.user === "奶奶", "new token works after rotate");
    const delRotateFile = await api("DELETE", `/api/files/${rotateFileJson.file.id}`, rotated.json.token);
    assert(delRotateFile.json.ok === true, "clean up rotate test file");
    const auditRotate = await api("GET", "/api/admin/audit", adminToken);
    assert(
      auditRotate.json.entries.some((e) => e.action === "rotate_token") &&
      !JSON.stringify(auditRotate.json.entries).includes(rotated.json.token),
      "audit records rotate without token value",
    );
  }

  // ---- 语音/视频通话信令（后端只信令，媒体点对点） ----
  {
    // 第三方设备（冒充校验用）
    const codeE = await api("POST", "/api/pairing-code", adminToken, {});
    const pair5 = await api("POST", "/api/pair", null, {
      code: codeE.json.code, device_name: "爷爷手机", user: "爷爷",
    });
    assert(pair5.json.ok === true, "fifth device pairs for call third-party tests");
    const grandpaToken = pair5.json.token;
    const grandpaId = pair5.json.device.id;

    async function callEvents(token, since, waitMs = 0) {
      const r = await api("GET", `/api/calls/events?since_seq=${since}&wait_ms=${waitMs}`, token);
      assert(r.json.ok === true, "call events poll ok");
      return r.json;
    }
    async function dmCallRecords(token, peerId) {
      const r = await api("GET", `/api/chat/messages?peer_id=${peerId}&limit=200`, token);
      return r.json.messages.filter((m) => m.kind === "call");
    }

    // config / call.html / 未授权
    const cfgNoAuth = await api("GET", "/api/calls/config", null);
    assert(cfgNoAuth.status === 401, "call config requires auth");
    const cfg = await api("GET", "/api/calls/config", adminToken);
    assert(
      cfg.json.ok && Array.isArray(cfg.json.ice_servers) &&
      cfg.json.ice_servers[0].urls.includes("stun:stun.l.google.com:19302") &&
      cfg.json.ring_timeout_sec === 1.5,
      "call config returns default STUN and ring timeout",
    );
    const pageResp = await fetch(`${base}/api/call.html?mode=outgoing&peer_id=${memberId}&media=video`);
    const pageText = await pageResp.text();
    assert(
      pageResp.status === 200 &&
      (pageResp.headers.get("content-type") || "").includes("text/html") &&
      pageResp.headers.get("x-content-type-options") === "nosniff" &&
      pageResp.headers.get("referrer-policy") === "no-referrer" &&
      (pageResp.headers.get("content-security-policy") || "").includes("frame-ancestors 'self'") &&
      pageText.includes("视频通话") && pageText.includes("接听") &&
      pageText.includes("挂断") && pageText.includes("__jtltHangup") &&
      pageText.includes("jtlt-call-close") && pageText.includes("isSecureContext") &&
      pageText.includes("butler_prefs_v1") &&
      !pageText.includes('postMessage(msg, "*")'),
      "call.html served with security headers, call UI and close hooks",
    );

    // 发起校验
    const callNoAuth = await api("POST", "/api/calls", null, { to_device_id: memberId, media: "audio" });
    assert(callNoAuth.status === 401, "create call requires auth");
    const callSelf = await api("POST", "/api/calls", adminToken, { to_device_id: adminId, media: "audio" });
    assert(callSelf.status === 400 && callSelf.json.error === "invalid_to_device_id", "call self rejected 400");
    const callMissing = await api("POST", "/api/calls", adminToken, { media: "audio" });
    assert(callMissing.status === 400 && callMissing.json.error === "invalid_to_device_id", "call without peer rejected 400");
    const callGhost = await api("POST", "/api/calls", adminToken, { to_device_id: 99999, media: "audio" });
    assert(callGhost.status === 404 && callGhost.json.error === "peer_not_found", "call unknown peer rejected 404");
    const callBadMedia = await api("POST", "/api/calls", adminToken, { to_device_id: memberId, media: "text" });
    assert(callBadMedia.status === 400 && callBadMedia.json.error === "invalid_media", "call invalid media rejected 400");
    const badSince = await api("GET", "/api/calls/events?since_seq=-1", adminToken);
    assert(badSince.status === 400, "call events invalid since_seq rejected 400");

    // 事件 seq 基线（之后只看新事件）
    let adminSeq = (await callEvents(adminToken, 0)).next_seq;
    let memberSeq = (await callEvents(memberToken, 0)).next_seq;

    // 发起视频通话 + 对方 incoming 事件
    const created = await api("POST", "/api/calls", adminToken, { to_device_id: memberId, media: "video" });
    assert(created.status === 201 && created.json.ok, "admin creates video call");
    const call1 = created.json.call;
    assert(
      typeof call1.id === "string" && call1.id.length > 0 &&
      call1.state === "ringing" && call1.media === "video" &&
      call1.caller_device_id === adminId && call1.callee_device_id === memberId &&
      call1.caller_name === "爸爸" && call1.callee_name === "妈妈" &&
      call1.answered_at === null && call1.ended_at === null &&
      call1.end_reason === null && call1.duration_sec === null,
      "call object fields complete",
    );
    const memberIncoming = await callEvents(memberToken, memberSeq, 5000);
    memberSeq = memberIncoming.next_seq;
    const incomingEv = memberIncoming.events.find((e) => e.type === "incoming" && e.call.id === call1.id);
    assert(
      incomingEv && incomingEv.from_device_id === adminId &&
      memberIncoming.active_call && memberIncoming.active_call.id === call1.id,
      "callee receives incoming event with active_call",
    );

    // 忙线：双方任一在通话中都不能再发起/被呼叫
    const busyCaller = await api("POST", "/api/calls", adminToken, { to_device_id: grandpaId, media: "audio" });
    assert(busyCaller.status === 409 && busyCaller.json.error === "call_busy" && busyCaller.json.message, "busy caller rejected 409 call_busy");
    const busyCallee = await api("POST", "/api/calls", grandpaToken, { to_device_id: memberId, media: "audio" });
    assert(busyCallee.status === 409 && busyCallee.json.error === "call_busy", "busy callee rejected 409 call_busy");

    // 第三方冒充：accept / signal / hangup 全 403；不存在的通话 404
    const thirdAccept = await api("POST", `/api/calls/${call1.id}/accept`, grandpaToken, {});
    assert(thirdAccept.status === 403 && thirdAccept.json.error === "forbidden", "third party accept rejected 403");
    const thirdSignal = await api("POST", `/api/calls/${call1.id}/signal`, grandpaToken, {
      kind: "ice", payload: { candidate: "candidate:fake" },
    });
    assert(thirdSignal.status === 403, "third party signal rejected 403");
    const thirdHangup = await api("POST", `/api/calls/${call1.id}/hangup`, grandpaToken, {});
    assert(thirdHangup.status === 403, "third party hangup rejected 403");
    const ghostAccept = await api("POST", "/api/calls/no-such-call/accept", adminToken, {});
    assert(ghostAccept.status === 404 && ghostAccept.json.error === "call_not_found", "unknown call accept rejected 404");

    // 信令角色与 payload 校验
    const calleeOffer = await api("POST", `/api/calls/${call1.id}/signal`, memberToken, {
      kind: "offer", payload: { type: "offer", sdp: "v=0 fake" },
    });
    assert(calleeOffer.status === 403, "callee offer rejected 403");
    const earlyAnswer = await api("POST", `/api/calls/${call1.id}/signal`, memberToken, {
      kind: "answer", payload: { type: "answer", sdp: "v=0 fake" },
    });
    assert(earlyAnswer.status === 409 && earlyAnswer.json.error === "invalid_call_state", "answer before accept rejected 409");
    const badSdp = await api("POST", `/api/calls/${call1.id}/signal`, adminToken, {
      kind: "offer", payload: { type: "offer" },
    });
    assert(badSdp.status === 400 && badSdp.json.error === "invalid_signal_payload", "offer without sdp rejected 400");
    const badIce = await api("POST", `/api/calls/${call1.id}/signal`, adminToken, {
      kind: "ice", payload: { candidate: 123 },
    });
    assert(badIce.status === 400, "ice with numeric candidate rejected 400");
    const badKind = await api("POST", `/api/calls/${call1.id}/signal`, adminToken, {
      kind: "bogus", payload: {},
    });
    assert(badKind.status === 400 && badKind.json.error === "invalid_signal_kind", "unknown signal kind rejected 400");

    // offer / ice 转发给对方，from 由服务端填
    const offerSent = await api("POST", `/api/calls/${call1.id}/signal`, adminToken, {
      kind: "offer", payload: { type: "offer", sdp: "v=0 fake-offer" },
    });
    assert(offerSent.json.ok === true, "caller offer signal accepted");
    const iceSent = await api("POST", `/api/calls/${call1.id}/signal`, adminToken, {
      kind: "ice", payload: { candidate: "candidate:1 udp", sdpMid: "0", sdpMLineIndex: 0 },
    });
    assert(iceSent.json.ok === true, "caller ice signal accepted");
    const memberSignals = await callEvents(memberToken, memberSeq, 5000);
    memberSeq = memberSignals.next_seq;
    const offerEv = memberSignals.events.find((e) => e.type === "signal" && e.signal.kind === "offer");
    const iceEv = memberSignals.events.find((e) => e.type === "signal" && e.signal.kind === "ice");
    assert(
      offerEv && offerEv.from_device_id === adminId && offerEv.signal.payload.sdp === "v=0 fake-offer" &&
      iceEv && iceEv.from_device_id === adminId && iceEv.signal.payload.candidate === "candidate:1 udp",
      "offer/ice forwarded to callee with server-filled from_device_id",
    );

    // 拨打方不能替对方接听；接听方 accept -> 拨打方 accepted 事件
    const callerAccept = await api("POST", `/api/calls/${call1.id}/accept`, adminToken, {});
    assert(callerAccept.status === 403, "caller accept rejected 403");
    const accepted = await api("POST", `/api/calls/${call1.id}/accept`, memberToken, {});
    assert(
      accepted.json.ok && accepted.json.call.state === "active" && accepted.json.call.answered_at,
      "callee accepts call",
    );
    const adminAccepted = await callEvents(adminToken, adminSeq, 5000);
    adminSeq = adminAccepted.next_seq;
    assert(
      adminAccepted.events.some((e) => e.type === "accepted" && e.call.id === call1.id && e.from_device_id === memberId),
      "caller receives accepted event",
    );

    // answer / ice 回转发 + 心跳
    const answerSent = await api("POST", `/api/calls/${call1.id}/signal`, memberToken, {
      kind: "answer", payload: { type: "answer", sdp: "v=0 fake-answer" },
    });
    assert(answerSent.json.ok === true, "callee answer signal accepted after accept");
    await api("POST", `/api/calls/${call1.id}/signal`, memberToken, {
      kind: "ice", payload: { candidate: null },
    });
    const adminSignals = await callEvents(adminToken, adminSeq, 5000);
    adminSeq = adminSignals.next_seq;
    assert(
      adminSignals.events.some((e) => e.type === "signal" && e.signal.kind === "answer" &&
        e.from_device_id === memberId && e.signal.payload.sdp === "v=0 fake-answer"),
      "answer forwarded to caller",
    );
    const hb = await api("POST", `/api/calls/${call1.id}/heartbeat`, adminToken, {});
    assert(hb.json.ok && hb.json.call.state === "active", "participant heartbeat ok");

    // 挂断（等满 1 秒让时长 >= 1）+ 重复挂断幂等 + 双方 ended 事件 + 通话记录
    await new Promise((r) => setTimeout(r, 1100));
    const hung = await api("POST", `/api/calls/${call1.id}/hangup`, adminToken, {});
    assert(
      hung.json.ok && hung.json.call.state === "ended" &&
      hung.json.call.end_reason === "hangup" && hung.json.call.duration_sec >= 1 &&
      hung.json.call.ended_at,
      "hangup ends active call with duration",
    );
    const hungAgain = await api("POST", `/api/calls/${call1.id}/hangup`, memberToken, {});
    assert(
      hungAgain.json.ok && hungAgain.json.call.state === "ended" &&
      hungAgain.json.call.duration_sec === hung.json.call.duration_sec,
      "repeat hangup idempotent",
    );
    const adminEnded = await callEvents(adminToken, adminSeq, 5000);
    adminSeq = adminEnded.next_seq;
    const memberEnded = await callEvents(memberToken, memberSeq, 5000);
    memberSeq = memberEnded.next_seq;
    assert(
      adminEnded.events.some((e) => e.type === "ended" && e.call.id === call1.id) &&
      memberEnded.events.some((e) => e.type === "ended" && e.call.id === call1.id) &&
      adminEnded.active_call === null,
      "both sides receive ended event, active_call cleared",
    );
    const records1 = await dmCallRecords(adminToken, memberId);
    assert(records1.length === 1, "exactly one call record written after hangup");
    assert(
      records1[0].device_id === adminId && records1[0].to_device_id === memberId &&
      records1[0].duration_sec >= 1 && records1[0].text.includes("视频通话 · 已接通"),
      "call record carries caller/callee/duration/text",
    );
    const convCall = await api("GET", "/api/chat/conversations", memberToken);
    const dmConvCall = convCall.json.conversations.find((c) => c.peer_device_id === adminId);
    assert(dmConvCall.last_message.includes("[通话]"), "conversation preview shows [通话]");

    // 拒接记录
    const created2 = await api("POST", "/api/calls", memberToken, { to_device_id: adminId, media: "audio" });
    assert(created2.status === 201, "member creates audio call");
    const rejected = await api("POST", `/api/calls/${created2.json.call.id}/reject`, adminToken, {});
    assert(
      rejected.json.ok && rejected.json.call.state === "ended" &&
      rejected.json.call.end_reason === "rejected" && rejected.json.call.duration_sec === null,
      "callee rejects ringing call",
    );
    const memberRejected = await callEvents(memberToken, memberSeq, 5000);
    memberSeq = memberRejected.next_seq;
    assert(
      memberRejected.events.some((e) => e.type === "rejected" && e.call.id === created2.json.call.id),
      "caller receives rejected event",
    );
    const records2 = await dmCallRecords(adminToken, memberId);
    assert(
      records2.length === 2 &&
      records2[1].device_id === memberId &&
      records2[1].text === "语音通话 · 对方已拒绝" && records2[1].duration_sec === null,
      "reject writes one 未接通 call record",
    );

    // 取消记录
    const created3 = await api("POST", "/api/calls", adminToken, { to_device_id: memberId, media: "audio" });
    assert(created3.status === 201, "admin creates audio call for cancel");
    const calleeCancel = await api("POST", `/api/calls/${created3.json.call.id}/cancel`, memberToken, {});
    assert(calleeCancel.status === 403, "callee cancel rejected 403");
    const cancelled = await api("POST", `/api/calls/${created3.json.call.id}/cancel`, adminToken, {});
    assert(
      cancelled.json.ok && cancelled.json.call.end_reason === "cancelled",
      "caller cancels ringing call",
    );
    const memberCancelled = await callEvents(memberToken, memberSeq, 5000);
    memberSeq = memberCancelled.next_seq;
    assert(
      memberCancelled.events.some((e) => e.type === "cancelled" && e.call.id === created3.json.call.id),
      "callee receives cancelled event",
    );
    const records3 = await dmCallRecords(adminToken, memberId);
    assert(
      records3.length === 3 && records3[2].text === "语音通话 · 已取消",
      "cancel writes one 已取消 call record",
    );

    // 响铃超时（CALL_RING_TIMEOUT_MS=1500）：长轮询等到 timeout 事件 + 未接记录
    const created4 = await api("POST", "/api/calls", adminToken, { to_device_id: memberId, media: "video" });
    assert(created4.status === 201, "admin creates video call for timeout");
    // 先收到 incoming，长轮询会被唤醒；循环续拉直到 timeout 事件（约 1.5 秒）
    let timeoutEv = null;
    const timeoutDeadline = Date.now() + 8000;
    while (!timeoutEv && Date.now() < timeoutDeadline) {
      const batch = await callEvents(memberToken, memberSeq, 8000);
      memberSeq = batch.next_seq;
      timeoutEv = batch.events.find((e) => e.type === "timeout" && e.call.id === created4.json.call.id);
    }
    assert(
      timeoutEv && timeoutEv.call.end_reason === "timeout" && timeoutEv.call.state === "ended",
      "ringing call times out with timeout event to callee",
    );
    const adminTimeout = await callEvents(adminToken, adminSeq, 5000);
    adminSeq = adminTimeout.next_seq;
    assert(
      adminTimeout.events.some((e) => e.type === "timeout" && e.call.id === created4.json.call.id) &&
      adminTimeout.active_call === null,
      "caller also receives timeout event",
    );
    const records4 = await dmCallRecords(adminToken, memberId);
    assert(
      records4.length === 4 && records4[3].text === "视频通话 · 未接来电" &&
      records4[3].duration_sec === null,
      "timeout writes one 未接来电 call record",
    );

    // 长轮询无事件等满返回空，next_seq 不回退
    const pollStart = Date.now();
    const emptyPoll = await callEvents(adminToken, adminSeq, 400);
    assert(
      emptyPoll.events.length === 0 && emptyPoll.next_seq === adminSeq &&
      Date.now() - pollStart >= 300,
      "long poll waits and returns empty with stable next_seq",
    );

    // gating：关掉 chat 服务后 /api/calls 403（先 401），恢复后可用
    const saveNoChat = await api("POST", "/api/admin/action", adminToken, {
      action: "install_service", confirmed: true,
      selected: ALL_SERVICES.filter((k) => k !== "chat"),
    });
    assert(saveNoChat.json.ok === true, "admin disables chat service for call gating test");
    const gatedCall = await api("GET", "/api/calls/config", adminToken);
    assert(gatedCall.status === 403 && gatedCall.json.error === "service_disabled", "calls API gated with chat service");
    const gatedCreate = await api("POST", "/api/calls", adminToken, { to_device_id: memberId, media: "audio" });
    assert(gatedCreate.status === 403 && gatedCreate.json.error === "service_disabled", "create call gated with chat service");
    const gatedNoAuth = await api("GET", "/api/calls/config", null);
    assert(gatedNoAuth.status === 401, "calls API requires auth before gating");
    const saveAllCalls = await api("POST", "/api/admin/action", adminToken, {
      action: "install_service", confirmed: true, selected: ALL_SERVICES,
    });
    assert(saveAllCalls.json.ok === true, "admin re-enables all services after call gating test");
    const cfgAfter = await api("GET", "/api/calls/config", adminToken);
    assert(cfgAfter.json.ok === true, "calls API works again after re-enabling chat");
  }

  // 未认证写请求返回 401（跳过状态快照回滚路径回归）
  {
    const unauthWrite = await api("POST", "/api/reminders", null, {
      target: "爸爸", matter: "未认证测试", trigger_at: trigger, confirmed: true,
    });
    assert(unauthWrite.status === 401, "unauthenticated POST /api/reminders returns 401");
  }

  // 落盘失败回滚：state.json 变成目录让保存失败，接口 500 且内存变更回滚
  {
    const statePath = path.join(dataDir, "state.json");
    fs.renameSync(statePath, `${statePath}.bak`);
    fs.mkdirSync(statePath);
    try {
      const failCreate = await api("POST", "/api/reminders", adminToken, {
        target: "爸爸", matter: "落盘失败测试", trigger_at: trigger, confirmed: true,
      });
      assert(
        failCreate.status === 500 && failCreate.json.error === "persist_failed",
        "persist failure returns 500 persist_failed",
      );
      const listAfterFail = await api("GET", "/api/reminders", adminToken);
      assert(
        !listAfterFail.json.reminders.some((r) => r.matter === "落盘失败测试"),
        "persist failure rolls back in-memory change",
      );
    } finally {
      fs.rmdirSync(statePath);
    }
    const recoverCreate = await api("POST", "/api/reminders", adminToken, {
      target: "爸爸", matter: "落盘恢复测试", trigger_at: trigger, confirmed: true,
    });
    assert(recoverCreate.status === 201, "writes recover after persist failure fixed");
    const listRecover = await api("GET", "/api/reminders", adminToken);
    assert(
      listRecover.json.reminders.some((r) => r.matter === "落盘恢复测试") &&
      !listRecover.json.reminders.some((r) => r.matter === "落盘失败测试"),
      "rolled-back change does not resurrect on next save",
    );
    fs.rmSync(`${statePath}.bak`, { force: true });
  }

  // 端口冲突必须非零退出（Express 5 app.listen 错误回调校验）
  const clashProc = spawn(process.execPath, ["server.ts"], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(PORT),
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "jtlt-clash-")),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const clashCode = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      clashProc.kill("SIGKILL");
      resolve(-1);
    }, 5000);
    clashProc.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  assert(clashCode !== 0 && clashCode !== -1, `server exits non-zero on EADDRINUSE (code=${clashCode})`);

  // 修改主密码频率限制（5 次/5 分钟，超限返回 429）
  const cmStatuses = [];
  for (let i = 0; i < 6; i++) {
    const cm = await api("POST", "/api/vault/change-master", adminToken, {
      old_master_password: "wrong-password",
      new_master_password: "new-password-1234",
    });
    cmStatuses.push(cm.status);
  }
  assert(cmStatuses.includes(429), "vault change-master rate limited with 429");


  // jtlt-config 解析：合法配置、非法字段、摘要不含密钥
  {
    const cfg = parseJtltConfig({
      version: 1,
      tailscale_auth_key: "tskey-auth-abc123",
      cloudflare_domain: "home.example.com",
      cloudflare_tunnel_token: "tok-secret",
      worker_ai: { account_id: "acc1", api_token: "ai-secret", model: "@cf/meta/llama-3.1-8b-instruct" },
      ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterial1234567890abcd user@pc",
      ssh_user: "wen",
    });
    assert(cfg.tailscale_auth_key === "tskey-auth-abc123", "jtlt-config parses tailscale key");
    const summary = jtltConfigSummary(cfg).join(" ");
    assert(
      summary.includes("Tailscale") && summary.includes("Worker AI") &&
      !summary.includes("tok-secret") && !summary.includes("ai-secret") &&
      !summary.includes("tskey-auth"),
      "jtlt-config summary lists items without secrets",
    );
    for (const [bad, label] of [
      [{ tailscale_auth_key: "not-a-key" }, "bad tailscale key rejected"],
      [{ ssh_public_key: "not a key" }, "bad ssh key rejected"],
      [{ cloudflare_domain: "not a domain" }, "bad domain rejected"],
      [{ worker_ai: { account_id: "bad id!" } }, "bad worker ai account rejected"],
      ["nope", "non-object config rejected"],
    ]) {
      let threw = false;
      try { parseJtltConfig(bad); } catch { threw = true; }
      assert(threw, label);
    }
    assert(
      jtltConfigSummary(parseJtltConfig({})).length === 0,
      "empty jtlt-config means all skipped",
    );
  }

  // Worker AI：未配置时 ai/chat 503、parse 回退规则；配置后 mock 成功/失败回退
  {
    const aiNoCfg = await api("POST", "/api/ai/chat", adminToken, { text: "你好" });
    assert(
      aiNoCfg.status === 503 && aiNoCfg.json.error === "worker_ai_not_configured",
      "ai chat without config returns 503 not fake answer",
    );
    const memberCfg = await api("GET", "/api/admin/worker-ai", memberToken);
    assert(memberCfg.status === 403, "worker ai config is admin only");

    // 本地 mock Workers AI：按 system 提示区分解析/聊天，token=bad 时返回 500
    let mockMode = "ok";
    const mock = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        if ((req.headers.authorization || "").includes("bad-token") || mockMode === "fail") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ success: false, errors: [{ message: "mock fail" }] }));
          return;
        }
        const isParse = body.includes("提醒解析器");
        const tomorrow = fmtLocal(new Date(Date.now() + 86400_000));
        const response = isParse
          ? JSON.stringify({
              target: "我", matter: "给花浇水",
              trigger_at: tomorrow, repeat: null,
            })
          : "你好，我是家庭管家助手。";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: true, result: { response } }));
      });
    });
    await new Promise((r) => mock.listen(0, "127.0.0.1", r));
    const mockPort = mock.address().port;
    // 重启后端指向 mock（WORKER_AI_API_BASE 只在进程启动时读）
    await stop(proc);
    process.env.WORKER_AI_API_BASE = `http://127.0.0.1:${mockPort}/client/v4`;
    proc = start();
    await waitHealth();
    try {
      const save = await api("POST", "/api/admin/worker-ai", adminToken, {
        enabled: true, account_id: "acc123", api_token: "good-token",
        model: "@cf/meta/llama-3.1-8b-instruct",
      });
      assert(save.json.ok && save.json.worker_ai.ready === true, "worker ai config saved ready");
      assert(
        !JSON.stringify(save.json).includes("good-token"),
        "worker ai status never echoes token",
      );
      const status = await api("GET", "/api/admin/worker-ai", adminToken);
      assert(
        status.json.worker_ai.has_token === true && status.json.worker_ai.account_id === "acc123",
        "worker ai status masked with has_token",
      );
      const aiOk = await api("POST", "/api/ai/chat", memberToken, { text: "你好" });
      assert(
        aiOk.json.ok && aiOk.json.answer.includes("家庭管家"),
        "ai chat answers via mock worker ai",
      );
      // 规则没听懂的说法走 AI 增强解析
      const aiParse = await api("POST", "/api/parse", adminToken, {
        text: "阳台那盆花别忘了浇啊",
      });
      assert(
        aiParse.json.ai_used === true && aiParse.json.result.action === "create" &&
        aiParse.json.result.matter === "给花浇水",
        "ai enhanced parse used when rule fails",
      );
      // 规则能听懂的不浪费 AI
      const ruleParse = await api("POST", "/api/parse", adminToken, {
        text: "明天早上提醒妈妈吃药",
      });
      assert(
        ruleParse.json.ai_used === false && ruleParse.json.result.action === "create",
        "rule parse preferred without ai call",
      );
      // AI 失败回退规则结果，不假装
      mockMode = "fail";
      const aiFail = await api("POST", "/api/parse", adminToken, {
        text: "阳台那盆花别忘了浇啊",
      });
      assert(
        aiFail.json.ai_used === false && aiFail.json.result.action !== "create",
        "ai failure falls back to rule result",
      );
      const chatFail = await api("POST", "/api/ai/chat", adminToken, { text: "你好" });
      assert(chatFail.status === 502, "ai chat failure returns 502");
      mockMode = "ok";
      // 停用后回退
      const off = await api("POST", "/api/admin/worker-ai", adminToken, { enabled: false });
      assert(off.json.worker_ai.ready === false, "worker ai can be disabled");
      const offChat = await api("POST", "/api/ai/chat", adminToken, { text: "你好" });
      assert(offChat.status === 503, "disabled worker ai chat returns 503");
      // 刷机预置的环境变量只是种子：管理员已停用，重启后不能被环境变量重新打开
      await stop(proc);
      process.env.CF_AI_ACCOUNT_ID = "env-acc";
      process.env.CF_AI_API_TOKEN = "env-token";
      proc = start();
      await waitHealth();
      const seededOff = await api("GET", "/api/admin/worker-ai", adminToken);
      assert(
        seededOff.json.worker_ai.ready === false &&
        seededOff.json.worker_ai.account_id === "acc123",
        "saved worker ai config wins over env seed after restart",
      );
      delete process.env.CF_AI_ACCOUNT_ID;
      delete process.env.CF_AI_API_TOKEN;
    } finally {
      mock.close();
      delete process.env.WORKER_AI_API_BASE;
    }
  }


  // 离线授权 + 访客只读 + 自动备份
  {
    const backups0 = await api("GET", "/api/admin/backups", adminToken);
    assert(backups0.json.auto_backup?.enabled === true, "auto backup enabled by default");
    assert(backups0.json.backups.some((b) => b.name.includes("-auto.")), "auto backup created on startup");
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    await stop(proc);
    process.env.LICENSE_PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    proc = start();
    await waitHealth();
    const st0 = await api("GET", "/api/license/status", adminToken);
    assert(st0.json.license.enabled === true && st0.json.license.activated === false, "license enabled not activated");
    const bad = await api("POST", "/api/license/activate", adminToken, { code: "abc.def" });
    assert(bad.status === 400, "invalid license code rejected");
    const payload = { v: 1, licensee: "测试家庭", plan: "standard", max_devices: 100, issued_at: new Date().toISOString(), expires_at: null, features: ["nas"] };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const code = body + "." + crypto.sign(null, Buffer.from(body), privateKey).toString("base64url");
    const act = await api("POST", "/api/license/activate", adminToken, { code });
    assert(act.json.ok && act.json.license.activated && act.json.license.licensee === "测试家庭", "license activated offline");
    const memberAct = await api("POST", "/api/license/activate", memberToken, { code });
    assert(memberAct.status === 403, "member cannot activate license");
    // 篡改磁盘上的 license.json 后重启，后端必须重新验签并拒绝加载
    const licFile = path.join(dataDir, "license.json");
    const savedLic = JSON.parse(fs.readFileSync(licFile, "utf8"));
    assert(typeof savedLic.code === "string" && savedLic.code.length > 0, "license.json stores signed code");
    const forgedPayload = { ...payload, max_devices: 999 };
    const forgedBody = Buffer.from(JSON.stringify(forgedPayload)).toString("base64url");
    fs.writeFileSync(licFile, JSON.stringify({ code: forgedBody + "." + savedLic.code.split(".")[1], payload: forgedPayload }));
    await stop(proc);
    proc = start();
    await waitHealth();
    const stTampered = await api("GET", "/api/license/status", adminToken);
    assert(stTampered.json.license.enabled === true && stTampered.json.license.activated === false, "tampered license.json rejected on restart");
    // 设备上限拦截：不泄漏给错误配对码，且正确配对码不被消耗
    const smallPayload = { v: 1, licensee: "上限测试", plan: "basic", max_devices: 1, issued_at: new Date().toISOString(), expires_at: null, features: [] };
    const smallBody = Buffer.from(JSON.stringify(smallPayload)).toString("base64url");
    const smallCode = smallBody + "." + crypto.sign(null, Buffer.from(smallBody), privateKey).toString("base64url");
    const actSmall = await api("POST", "/api/license/activate", adminToken, { code: smallCode });
    assert(actSmall.json.ok && actSmall.json.license.max_devices === 1, "small-limit license activated");
    const badCodeWhenFull = await api("POST", "/api/pair", null, { code: "000000", device_name: "探针", user: "探针用户" });
    assert(badCodeWhenFull.status === 401 && badCodeWhenFull.json.error === "invalid_code", "wrong code does not leak license limit");
    const fullCode = await api("POST", "/api/pairing-code", adminToken, {});
    const fullPairBlocked = await api("POST", "/api/pair", null, { code: fullCode.json.code, device_name: "超限手机", user: "超限用户" });
    assert(fullPairBlocked.status === 403 && fullPairBlocked.json.error === "license_device_limit", "valid code blocked by license device limit");
    // 升级授权码后，刚才被拦截的同一个配对码仍可使用（未被浪费）
    const actUpgrade = await api("POST", "/api/license/activate", adminToken, { code });
    assert(actUpgrade.json.ok === true, "license upgraded");
    // 访客只读 + 可申请只读播放票据 + 可轮换自身令牌
    const guestPair = await api("POST", "/api/pair", null, { code: fullCode.json.code, device_name: "访客手机", user: "访客甲" });
    assert(guestPair.json.ok, "guest device paired with unburned code after license upgrade");
    const setGuest = await api("POST", `/api/devices/${guestPair.json.device.id}/role`, adminToken, { role: "guest" });
    assert(setGuest.json.ok && setGuest.json.device.role === "guest", "role set to guest");
    const guestRead = await api("GET", "/api/family", guestPair.json.token);
    assert(guestRead.json.ok, "guest can read");
    const guestWrite = await api("POST", "/api/chat/messages", guestPair.json.token, { text: "访客发言" });
    assert(guestWrite.status === 403 && guestWrite.json.error === "guest_readonly", "guest write rejected readonly");
    const guestFiles = await api("GET", "/api/files", guestPair.json.token);
    if (guestFiles.json.files?.length > 0) {
      const guestTk = await api("POST", `/api/files/${guestFiles.json.files[0].id}/ticket`, guestPair.json.token, {});
      assert(guestTk.status === 200 && guestTk.json.ok && guestTk.json.ticket, "guest can issue read-only file ticket");
    }
    const deact = await api("DELETE", "/api/license", adminToken);
    assert(deact.json.ok && deact.json.license.activated === false, "admin can deactivate license");
    delete process.env.LICENSE_PUBLIC_KEY;
  }

  console.log("\nALL BACKEND SMOKE TESTS PASSED");
} finally {
  await stop(proc);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
