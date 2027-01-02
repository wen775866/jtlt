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

  console.log("\nALL BACKEND SMOKE TESTS PASSED");
} finally {
  await stop(proc);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
