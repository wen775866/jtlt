/**
 * 家庭AI管家 Express 后端服务（由原 server/app.py 迁移至 Node.js + TypeScript）。
 * 端口：process.env.PORT || 3000，绑定 0.0.0.0。
 * 鉴权：除 GET /api/health 和 POST /api/pair 外，所有 /api/* 均须带 Authorization: Bearer <令牌>。
 */
import express from "express";
import type { NextFunction, Request, Response } from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";

import { parseReminderText } from "./backend/parser.ts";
import {
  AuditStore,
  ChatStore,
  dmChannel,
  messageChannel,
  nowLocalIso,
  reminderCreatedBy,
  reminderTargetsDevice,
  ReminderStore,
} from "./backend/store.ts";
import type {
  AuditSnapshot,
  ChatSnapshot,
  ReminderRecord,
  ReminderSnapshot,
} from "./backend/store.ts";
import { AuthStore } from "./backend/auth.ts";
import type { AuthSnapshot } from "./backend/auth.ts";
import { JsonStateFile } from "./backend/persist.ts";
import type { PersistedState, SavedServiceConfig } from "./backend/persist.ts";
import { detectSystem, recommendServices, SERVICES } from "./backend/systemInfo.ts";
import { AsrError, asrStatus, transcribeWav } from "./backend/asr.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
const MAX_BODY_BYTES = 1024 * 1024;
// 可选离线语音：装 sherpa-onnx-node 并把 ASR_MODEL_DIR 指向模型目录才启用，
// 未启用时 /api/asr 明确返回 503，不假装识别（见 backend/asr.ts）。
const ASR_MODEL_DIR = process.env.ASR_MODEL_DIR || "";
const ALLOWED_CORS_ORIGINS = new Set(
  (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

const ADMIN_CONFIRM_ACTIONS = new Set([
  "restart_service",
  "install_service",
  "uninstall_service",
  "kick_member",
]);
const FORBIDDEN_ACTIONS = new Set([
  "delete_all_files",
  "change_admin_password",
  "open_remote_entry",
  "run_shell",
]);
const REMINDER_STATUSES = new Set([
  "pending",
  "confirmed",
  "triggered",
  "done",
  "cancelled",
  "history",
]);
const DELAY_KEYS: Record<string, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
  days: 86400,
};

// 数据落盘：默认 <项目>/data/state.json，可用 DATA_DIR / DATA_FILE 改位置
// （Termux 部署脚本把数据放在 ~/jtlt-data，更新代码不丢数据）。
const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(
      process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data"),
      "state.json",
    );
const stateFile = new JsonStateFile(DATA_FILE);
const savedState = stateFile.load();
let savedConfig: SavedServiceConfig | undefined = savedState.config;

let batchSaving = false;
/** 最近一次落盘失败的错误；wrap 据此把接口响应转成 500 persist_failed。 */
let lastSaveError: unknown = null;
function currentStateSnapshot(): PersistedState {
  return {
    version: 1,
    auth: authStore.snapshot(),
    reminders: reminderStore.snapshot(),
    chat: chatStore.snapshot(),
    audit: auditStore.snapshot(),
    config: savedConfig,
  };
}
function saveState(): void {
  if (batchSaving) return;
  try {
    stateFile.save(currentStateSnapshot());
    lastSaveError = null;
  } catch (err) {
    // 变更已先在内存里完成，这里抛错让接口明确报错（500 persist_failed），
    // 而不是假装保存成功；数据留在内存，下一次保存会整份重试落盘。
    lastSaveError = err;
    console.error("[persist] 保存数据失败:", err);
    throw err;
  }
}

const reminderStore = new ReminderStore(
  savedState.reminders as ReminderSnapshot | undefined,
  saveState,
);
const authStore = new AuthStore(savedState.auth as AuthSnapshot | undefined, saveState);
const chatStore = new ChatStore(savedState.chat as ChatSnapshot | undefined, saveState);
const auditStore = new AuditStore(savedState.audit as AuditSnapshot | undefined, saveState);

/** 昵称唯一匹配到未移除设备时返回其 ID；同名多个/不存在返回 undefined。 */
function uniqueDeviceIdByNickname(nickname: string): number | undefined {
  const matches = authStore.listFamily().filter((m) => m.user === nickname);
  return matches.length === 1 ? matches[0].id : undefined;
}

/**
 * 旧提醒迁移：target 昵称能唯一匹配的补 target_device_id（全家 = null，
 * 「我」= 创建设备）；同名多个或找不到的保留旧数据，投递时回退昵称匹配。
 * 启动加载与备份恢复后各跑一次。
 */
function migrateLegacyReminderTargets(): void {
  reminderStore.migrateLegacyTargets((r) => {
    if (r.target === "全家") return null;
    if (r.target === "我") {
      return r.creator_device_id ?? uniqueDeviceIdByNickname(r.creator);
    }
    return uniqueDeviceIdByNickname(r.target);
  });
}
try {
  migrateLegacyReminderTargets();
} catch (err) {
  // 落盘失败不阻止启动：迁移结果留在内存，下一次保存重试
  console.error("[persist] 启动迁移保存失败:", err);
}

type AuthedDevice = {
  id: number;
  device_name: string;
  user: string;
  role: "admin" | "member";
  created_at: string;
};

class BadRequest extends Error {
  code: number;
  errorCode: string;
  constructor(errorCode: string, code = 400) {
    super(errorCode);
    this.errorCode = errorCode;
    this.code = code;
  }
}

function requireStr(
  data: Record<string, unknown>,
  key: string,
  maxLen = 200,
  required = false,
): string | null {
  const v = data[key];
  if (v === undefined || v === null) {
    if (required) throw new BadRequest(`${key}_required`);
    return null;
  }
  if (typeof v !== "string" || v.length > maxLen || (required && !v.trim())) {
    throw new BadRequest(`invalid_${key}`);
  }
  return v;
}

function validateTriggerAt(value: unknown): string {
  if (typeof value !== "string") throw new BadRequest("invalid_trigger_at");
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new BadRequest("invalid_trigger_at");
  // 无时区的本地时间逐项核对，拒绝 2027-02-30 这类被 JS 滚动成 3 月的日期
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const [, y, mo, da, h, mi, se] = m.map(Number) as unknown as number[];
    if (
      d.getFullYear() !== y || d.getMonth() + 1 !== mo || d.getDate() !== da ||
      d.getHours() !== h || d.getMinutes() !== mi || d.getSeconds() !== (se || 0)
    ) throw new BadRequest("invalid_trigger_at");
  }
  // 统一规范化为小主机本地 ISO：带 Z/+08:00 的输入不再按字符串误判到期
  return nowLocalIso(d);
}

function validateRepeat(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    !/^(daily|weekly|monthly(:([1-9]|[12]\d|3[01]))?)$/.test(value)
  ) {
    throw new BadRequest("invalid_repeat");
  }
  return value;
}

function validateMemGb(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1024) {
    throw new BadRequest("invalid_mem_gb");
  }
  return value;
}

function validateDelay(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BadRequest("invalid_delay");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) throw new BadRequest("invalid_delay");
  let totalSeconds = 0;
  const result: Record<string, number> = {};
  for (const [k, v] of entries) {
    if (!(k in DELAY_KEYS) || typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new BadRequest("invalid_delay");
    }
    totalSeconds += v * DELAY_KEYS[k];
    result[k] = v;
  }
  if (totalSeconds <= 0 || totalSeconds > 30 * 86400) {
    throw new BadRequest("invalid_delay");
  }
  return result;
}

function canManageReminder(existing: ReminderRecord, device: AuthedDevice): boolean {
  if (device.role === "admin") return true;
  if (reminderCreatedBy(existing, device.id, device.user)) return true;
  // 发给自己的提醒可管理；全家提醒（target_device_id = null）不因此放开给所有人
  if (existing.target_device_id !== undefined) {
    return existing.target_device_id === device.id;
  }
  return existing.target === device.user;
}

/** 列表可见性：管理员全部；成员只看自己创建 / 发给自己 / 全家的提醒。 */
function canSeeReminder(existing: ReminderRecord, device: AuthedDevice): boolean {
  if (device.role === "admin") return true;
  // 未确认草稿只有创建人能看，目标不能替创建人确认/编辑
  if (existing.status === "pending") {
    return reminderCreatedBy(existing, device.id, device.user);
  }
  return (
    reminderCreatedBy(existing, device.id, device.user) ||
    reminderTargetsDevice(existing, device.id, device.user)
  );
}

/**
 * 解析提醒目标：优先 target_device_id（null = 全家，数字 = 指定设备），
 * 否则按 target 昵称解析（我 = 自己、全家 = null、昵称须唯一匹配未移除设备）。
 * 返回显示昵称与目标设备 ID；不存在 400 target_not_found，同名多个 400 ambiguous_target。
 */
function resolveReminderTarget(
  device: AuthedDevice,
  data: Record<string, unknown>,
  fallbackNickname?: string | null,
): { target: string; targetDeviceId: number | null } {
  if (data.target_device_id !== undefined) {
    const raw = data.target_device_id;
    if (raw === null) return { target: "全家", targetDeviceId: null };
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
      throw new BadRequest("invalid_target_device_id");
    }
    const peer = authStore.getDevice(raw);
    if (!peer || peer.revoked_at !== null) throw new BadRequest("target_not_found");
    return { target: peer.user, targetDeviceId: peer.id };
  }
  const nickname = ((requireStr(data, "target", 50) || "").trim() || fallbackNickname || "我").trim();
  if (nickname === "全家") return { target: "全家", targetDeviceId: null };
  if (nickname === "我") return { target: device.user, targetDeviceId: device.id };
  const matches = authStore.listFamily().filter((m) => m.user === nickname);
  if (matches.length === 0) throw new BadRequest("target_not_found");
  if (matches.length > 1) throw new BadRequest("ambiguous_target");
  return { target: nickname, targetDeviceId: matches[0].id };
}

// 内存滑动窗口频率限制（按设备）：聊天 10 秒最多 20 条，提醒创建 60 秒最多 30 个
const rateWindows = new Map<string, number[]>();
function allowRate(kind: string, deviceId: number, limit: number, windowMs: number): boolean {
  const key = `${kind}:${deviceId}`;
  const now = Date.now();
  const kept = (rateWindows.get(key) || []).filter((t) => now - t < windowMs);
  if (kept.length >= limit) {
    rateWindows.set(key, kept);
    return false;
  }
  kept.push(now);
  rateWindows.set(key, kept);
  return true;
}
function rateLimited(res: Response): void {
  res.status(429).json({
    ok: false,
    error: "rate_limited",
    message: "操作太频繁，请稍后再试",
  });
}

function getDevice(req: Request): AuthedDevice | null {
  const header = req.headers.authorization || "";
  const idx = header.indexOf(" ");
  if (idx === -1) return null;
  const scheme = header.slice(0, idx).toLowerCase();
  const token = header.slice(idx + 1).trim();
  if (scheme !== "bearer" || !token) return null;
  return authStore.authenticate(token);
}

function requireAuth(req: Request, res: Response): AuthedDevice | null {
  const device = getDevice(req);
  if (!device) {
    res.status(401).json({
      ok: false,
      error: "unauthorized",
      message: "未绑定或令牌失效，请在设置里重新绑定小主机",
    });
    return null;
  }
  return device;
}

function requireAdmin(device: AuthedDevice, res: Response): boolean {
  if (device.role !== "admin") {
    res.status(403).json({
      ok: false,
      error: "admin_only",
      message: "普通成员不能做配置操作，请联系管理员",
    });
    return false;
  }
  return true;
}

function asBodyObj(req: Request): Record<string, unknown> {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  return {};
}

function wrap(fn: (req: Request, res: Response) => void | Promise<void>) {
  return (req: Request, res: Response) => {
    const onError = (err: unknown) => {
      if (res.headersSent) {
        console.error(`[error] ${req.method} ${req.path}（响应已发送）:`, err);
        return;
      }
      if (err instanceof BadRequest) {
        res.status(err.code).json({ ok: false, error: err.errorCode });
        return;
      }
      if (err instanceof AsrError) {
        res.status(err.status).json({ ok: false, error: err.code, message: err.message });
        return;
      }
      if (lastSaveError !== null && err === lastSaveError) {
        res.status(500).json({
          ok: false,
          error: "persist_failed",
          message: "数据保存到小主机失败，请检查磁盘空间后重试",
        });
        return;
      }
      console.error(`[error] ${req.method} ${req.path}:`, err);
      res.status(500).json({ ok: false, error: "internal_error" });
    };
    try {
      const result = fn(req, res);
      if (result instanceof Promise) result.catch(onError);
    } catch (err) {
      onError(err);
    }
  };
}

const app = express();

// 可选白名单 CORS（仅在显式配置 CORS_ORIGINS 时开启，绝不使用通配符 *）
// 放在 body 解析之前，413/JSON 错误响应也带 CORS 头，浏览器端能读到错误
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_CORS_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
  }
  next();
});

app.use(express.json({ limit: MAX_BODY_BYTES }));

// 处理 body-parser 的 JSON 错误 / 413 错误
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err && typeof err === "object") {
    const e = err as { type?: string; status?: number };
    if (e.type === "entity.too.large" || e.status === 413) {
      res.status(413).json({ ok: false, error: "body_too_large" });
      return;
    }
    if (e.type === "entity.parse.failed" || e.status === 400) {
      res.status(400).json({ ok: false, error: "invalid_json" });
      return;
    }
  }
  next(err);
});

// 健康检查（免令牌，不含任何家庭数据）：部署脚本/家人排查连通性用
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "family-butler", port: PORT });
});

/** 昵称唯一且不能占用保留词，防止冒充家人或让提醒目标解析失效。 */
function nicknameProblem(user: string, exceptId?: number): string | null {
  if (user === "全家" || user === "我") return "昵称不能用「全家」或「我」，换一个吧";
  const taken = authStore.listFamily().some((m) => m.user === user && m.id !== exceptId);
  return taken ? `已经有家人叫「${user}」了，换个昵称再绑定` : null;
}

// 唯一免令牌业务接口：配对换令牌
app.post(
  "/api/pair",
  wrap((req, res) => {
    const data = asBodyObj(req);
    const code = requireStr(data, "code", 20, true)!.trim();
    const deviceName = (requireStr(data, "device_name", 100) || "").trim() || "手机";
    const user = (requireStr(data, "user", 50) || "").trim() || "家人";
    const nickProblem = nicknameProblem(user);
    if (nickProblem) {
      res.status(409).json({ ok: false, error: "nickname_taken", message: nickProblem });
      return;
    }
    const [token, result] = authStore.pair(code, deviceName, user);
    if (token === null || typeof result === "string") {
      if (result === "pairing_locked") {
        res.status(429).json({
          ok: false,
          error: "pairing_locked",
          message: "配对码输错太多次，5 分钟后再试",
        });
        return;
      }
      res.status(401).json({
        ok: false,
        error: "invalid_code",
        message: "配对码不对或已过期，请核对后重试",
      });
      return;
    }
    auditStore.log(
      "pair_device",
      result.id,
      result.user,
      `绑定设备：${result.device_name}（${result.role === "admin" ? "管理员" : "成员"}）`,
    );
    res.json({
      ok: true,
      token,
      device: result,
      role: result.role,
      user: result.user,
    });
  }),
);

app.post(
  "/api/pairing-code",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const { code, expires } = authStore.createAdminCode(device.id);
    auditStore.log("create_pairing_code", device.id, device.user, "生成家人配对码（10 分钟有效）");
    res.json({
      ok: true,
      code,
      expires_at: expires.toISOString(),
      active_count: authStore.activeCodeCount(),
      message: "把配对码告诉家人，10 分钟内在设置里绑定，一次有效",
    });
  }),
);

app.get(
  "/api/me",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({ ok: true, me: { id: device.id, user: device.user, role: device.role } });
  }),
);

app.get(
  "/api/family",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({ ok: true, family: authStore.listFamily(), me: device.id });
  }),
);

app.get(
  "/api/devices",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    res.json({ ok: true, devices: authStore.listDevices() });
  }),
);

app.post(
  "/api/devices/:id/role",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const data = asBodyObj(req);
    const role = data.role;
    if (role !== "admin" && role !== "member") throw new BadRequest("invalid_role");
    const rawId = String(req.params.id);
    if (!/^\d+$/.test(rawId)) throw new BadRequest("invalid_device_id");
    const id = Number.parseInt(rawId, 10);
    const [dev, err] = authStore.setRole(id, role);
    if (err || !dev) {
      res.status(err === "last_admin" ? 409 : 404).json({ ok: false, error: err || "device_not_found" });
      return;
    }
    auditStore.log(
      "change_role",
      device.id,
      device.user,
      `将 ${dev.user}（#${dev.id}）角色设为${role === "admin" ? "管理员" : "成员"}`,
    );
    res.json({ ok: true, device: dev });
  }),
);

app.post(
  "/api/devices/:id/rename",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const rawId = String(req.params.id);
    if (!/^\d+$/.test(rawId)) throw new BadRequest("invalid_device_id");
    const id = Number.parseInt(rawId, 10);
    if (device.role !== "admin" && device.id !== id) {
      res.status(403).json({ ok: false, error: "forbidden", message: "只能修改自己的昵称" });
      return;
    }
    const data = asBodyObj(req);
    const user = requireStr(data, "user", 50, true)!.trim();
    if (!user) throw new BadRequest("invalid_user");
    const nickProblem = nicknameProblem(user, id);
    if (nickProblem) {
      res.status(409).json({ ok: false, error: "nickname_taken", message: nickProblem });
      return;
    }
    const prev = authStore.getDevice(id);
    const [dev, err] = authStore.rename(id, user);
    if (err || !dev) {
      res.status(404).json({ ok: false, error: err || "device_not_found" });
      return;
    }
    auditStore.log(
      "rename_device",
      device.id,
      device.user,
      `修改昵称：${prev?.user ?? ""} -> ${dev.user}（#${dev.id}）`,
    );
    res.json({ ok: true, device: dev });
  }),
);

app.post(
  "/api/devices/:id/revoke",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const rawId = String(req.params.id);
    if (!/^\d+$/.test(rawId)) throw new BadRequest("invalid_device_id");
    const id = Number.parseInt(rawId, 10);
    const [dev, err] = authStore.revoke(id);
    if (err || !dev) {
      res.status(err === "last_admin" ? 409 : 404).json({ ok: false, error: err || "device_not_found" });
      return;
    }
    auditStore.log("revoke_device", device.id, device.user, `移除设备：${dev.user}（${dev.device_name}）`);
    res.json({ ok: true, device: dev });
  }),
);

app.delete(
  "/api/devices/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const rawId = String(req.params.id);
    if (!/^\d+$/.test(rawId)) throw new BadRequest("invalid_device_id");
    const id = Number.parseInt(rawId, 10);
    const [dev, err] = authStore.revoke(id);
    if (err || !dev) {
      res.status(err === "last_admin" ? 409 : 404).json({ ok: false, error: err || "device_not_found" });
      return;
    }
    auditStore.log("revoke_device", device.id, device.user, `移除设备：${dev.user}（${dev.device_name}）`);
    res.json({ ok: true, device: dev });
  }),
);

app.get(
  "/api/status",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const visible = [...reminderStore.list("confirmed"), ...reminderStore.list("triggered")]
      .filter((r) => canSeeReminder(r, device));
    res.json({
      ok: true,
      // 主机系统信息只给管理员；普通成员只看与自己相关的待处理数量
      system: device.role === "admin" ? detectSystem() : null,
      reminders_pending: visible.length,
      device,
    });
  }),
);

// 会话列表：家庭群 + 已绑定家人的私聊摘要
app.get(
  "/api/chat/conversations",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const groupLast = chatStore.lastMessage("group");
    const list: Array<{
      key: string;
      peer_device_id: number | null;
      name: string;
      role?: string;
      last_id: number;
      last_message: string;
      last_time: string;
    }> = [
      {
        key: "group",
        peer_device_id: null,
        name: "家庭群",
        last_id: groupLast?.id ?? 0,
        last_message: groupLast ? `${groupLast.sender}：${groupLast.text}` : "暂无消息，点开聊聊",
        last_time: groupLast?.created_at ?? "",
      },
    ];
    for (const m of authStore.listFamily()) {
      if (m.id === device.id) continue;
      const ch = dmChannel(device.id, m.id);
      const last = chatStore.lastMessage(ch);
      list.push({
        key: `dm:${m.id}`,
        peer_device_id: m.id,
        name: m.user,
        role: m.role,
        last_id: last?.id ?? 0,
        last_message: last ? `${last.sender}：${last.text}` : "发条私聊消息",
        last_time: last?.created_at ?? "",
      });
    }
    res.json({ ok: true, conversations: list });
  }),
);

app.get(
  "/api/chat/messages",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    let sinceId: number | null = null;
    let beforeId: number | null = null;
    let limit = 50;
    let channel = "group";

    if (req.query.peer_id !== undefined && req.query.peer_id !== "") {
      const rawPeer = String(req.query.peer_id);
      if (!/^\d+$/.test(rawPeer)) throw new BadRequest("invalid_peer_id");
      const peerId = Number.parseInt(rawPeer, 10);
      if (peerId === device.id) throw new BadRequest("invalid_peer_id");
      const peer = authStore.getDevice(peerId);
      if (!peer || peer.revoked_at !== null) {
        // 对方已被移除：不再提供私聊历史读取
        res.status(404).json({ ok: false, error: "peer_not_found" });
        return;
      }
      channel = dmChannel(device.id, peerId);
    }

    if (req.query.since_id !== undefined) {
      const raw = String(req.query.since_id);
      if (!/^\d+$/.test(raw)) throw new BadRequest("invalid_since_id");
      sinceId = Number.parseInt(raw, 10);
    }
    if (req.query.before_id !== undefined) {
      const raw = String(req.query.before_id);
      if (!/^\d+$/.test(raw)) throw new BadRequest("invalid_before_id");
      beforeId = Number.parseInt(raw, 10);
    }
    if (req.query.limit !== undefined) {
      const raw = String(req.query.limit);
      if (!/^\d+$/.test(raw)) throw new BadRequest("invalid_limit");
      const parsed = Number.parseInt(raw, 10);
      if (parsed < 1 || parsed > 200) throw new BadRequest("invalid_limit");
      limit = parsed;
    }
    const { messages, hasMore, deletedIds } = chatStore.list(sinceId, limit, channel, beforeId);
    res.json({ ok: true, messages, has_more: hasMore, deleted_ids: deletedIds });
  }),
);

app.post(
  "/api/chat/messages",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const text = requireStr(data, "text", 2000, true)!;
    let toDeviceId: number | null = null;
    if (data.to_device_id !== undefined && data.to_device_id !== null) {
      if (typeof data.to_device_id !== "number" || !Number.isInteger(data.to_device_id) || data.to_device_id <= 0) {
        throw new BadRequest("invalid_to_device_id");
      }
      if (data.to_device_id === device.id) throw new BadRequest("invalid_to_device_id");
      const peer = authStore.getDevice(data.to_device_id);
      if (!peer || peer.revoked_at !== null) {
        res.status(404).json({ ok: false, error: "peer_not_found" });
        return;
      }
      toDeviceId = peer.id;
    }
    if (!allowRate("chat", device.id, 20, 10_000)) {
      rateLimited(res);
      return;
    }
    const msg = chatStore.send(device.id, device.user, text.trim(), toDeviceId);
    res.status(201).json({ ok: true, message: msg });
  }),
);

app.delete(
  "/api/chat/messages/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const rawId = String(req.params.id);
    if (!/^\d+$/.test(rawId)) throw new BadRequest("not_found", 404);
    const id = Number.parseInt(rawId, 10);
    const existing = chatStore.get(id);
    if (existing && messageChannel(existing) !== "group") {
      const isParticipant =
        existing.device_id === device.id || existing.to_device_id === device.id;
      if (!isParticipant && device.role !== "admin") {
        res.status(403).json({ ok: false, error: "forbidden" });
        return;
      }
    }
    const [msg, err] = chatStore.delete(id, device.id, device.role === "admin");
    if (err || !msg) {
      res.status(err === "forbidden" ? 403 : 404).json({ ok: false, error: err || "not_found" });
      return;
    }
    if (msg.device_id !== device.id) {
      auditStore.log("delete_other_chat", device.id, device.user, `删除了 ${msg.sender} 的消息（#${msg.id}）`);
    }
    res.json({ ok: true, message: msg });
  }),
);

app.post(
  "/api/parse",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const text = requireStr(data, "text", 1000, true)!;
    res.json({ ok: true, result: parseReminderText(text) });
  }),
);

app.get(
  "/api/reminders",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const status = req.query.status !== undefined ? String(req.query.status) : null;
    if (status !== null && !REMINDER_STATUSES.has(status)) {
      throw new BadRequest("invalid_status");
    }
    const reminders = reminderStore
      .list(status)
      .filter((r) => canSeeReminder(r, device));
    res.json({ ok: true, reminders });
  }),
);

app.get(
  "/api/reminders/due",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({ ok: true, due: reminderStore.dueForDevice(device.id, undefined, device.user) });
  }),
);

app.post(
  "/api/reminders",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const text = requireStr(data, "text", 1000);
    const parsed = text ? parseReminderText(text) : null;
    if (parsed && parsed.action === "ask_time") {
      res.json({ ok: false, need: "ask_time", question: parsed.question, result: parsed });
      return;
    }
    if (parsed && parsed.action !== "create") {
      res.json({ ok: false, need: parsed.action, result: parsed });
      return;
    }
    const { target, targetDeviceId } = resolveReminderTarget(device, data, parsed?.target);
    const matterVal = requireStr(data, "matter", 500) ?? parsed?.matter ?? "";
    if (!matterVal.trim()) throw new BadRequest("matter_required");
    const triggerRaw = data.trigger_at || parsed?.trigger_at;
    if (!triggerRaw) throw new BadRequest("trigger_at_required");
    const trigger = validateTriggerAt(triggerRaw);
    const repeat = validateRepeat(data.repeat || parsed?.repeat);
    const confirmed = data.confirmed === true;
    if (!allowRate("reminder_create", device.id, 30, 60_000)) {
      rateLimited(res);
      return;
    }
    const rem = reminderStore.create(
      device.user,
      target,
      matterVal.trim(),
      trigger,
      repeat,
      confirmed,
      device.id,
      targetDeviceId,
    );
    res.status(201).json({ ok: true, reminder: rem, need_confirm: !confirmed });
  }),
);

// 编辑提醒（创建人、目标对象或管理员）
const handleUpdateReminder = wrap((req, res) => {
  const device = requireAuth(req, res);
  if (!device) return;
  const idRaw = String(req.params.id);
  if (!/^\d+$/.test(idRaw)) {
    res.status(404).json({ ok: false, error: "not_found" });
    return;
  }
  const rid = Number.parseInt(idRaw, 10);
  const existing = reminderStore.get(rid);
  if (!existing) {
    res.status(404).json({ ok: false, error: "reminder_not_found" });
    return;
  }
  if (!canManageReminder(existing, device)) {
    res.status(403).json({
      ok: false,
      error: "forbidden",
      message: "只能操作自己创建或发给自己的提醒",
    });
    return;
  }
  if (existing.status === "done" || existing.status === "cancelled") {
    res.status(409).json({ ok: false, error: "reminder_closed", message: "这条提醒已完成或已取消，不能编辑" });
    return;
  }
  const data = asBodyObj(req);
  const patch: {
    target?: string;
    target_device_id?: number | null;
    matter?: string;
    trigger_at?: string;
    repeat?: string | null;
  } = {};
  if (data.target !== undefined || data.target_device_id !== undefined) {
    if (data.target !== undefined && data.target_device_id === undefined) {
      requireStr(data, "target", 50, true);
    }
    const resolved = resolveReminderTarget(device, data);
    patch.target = resolved.target;
    patch.target_device_id = resolved.targetDeviceId;
  }
  if (data.matter !== undefined) {
    patch.matter = requireStr(data, "matter", 500, true)!.trim();
  }
  if (data.trigger_at !== undefined) {
    patch.trigger_at = validateTriggerAt(data.trigger_at);
  }
  if (data.repeat !== undefined) {
    patch.repeat = validateRepeat(data.repeat);
  }
  const updated = reminderStore.update(rid, patch);
  res.json({ ok: true, reminder: updated });
});
app.patch("/api/reminders/:id", handleUpdateReminder);
app.put("/api/reminders/:id", handleUpdateReminder);

app.post(
  "/api/reminders/:id/:action",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const idRaw = String(req.params.id);
    if (!/^\d+$/.test(idRaw)) {
      res.status(404).json({ ok: false, error: "not_found" });
      return;
    }
    const rid = Number.parseInt(idRaw, 10);
    const action = String(req.params.action);
    const data = asBodyObj(req);

    // 归属校验：确认/完成/取消/推迟只能操作自己创建或发给自己的提醒，管理员除外。
    // ack 是投递确认：只有目标设备 / 全家提醒的任一成员 / 管理员可以 ack，
    // 不能替别人确认收到。
    const existing = reminderStore.get(rid);
    if (action === "ack") {
      if (
        existing &&
        device.role !== "admin" &&
        !reminderTargetsDevice(existing, device.id, device.user)
      ) {
        res.status(403).json({
          ok: false,
          error: "forbidden",
          message: "这条提醒不是发给你的，不能替别人确认",
        });
        return;
      }
    } else if (existing && !canManageReminder(existing, device)) {
      res.status(403).json({
        ok: false,
        error: "forbidden",
        message: "只能操作自己创建或发给自己的提醒",
      });
      return;
    }
    if (
      existing &&
      (existing.status === "done" || existing.status === "cancelled") &&
      ["postpone", "confirm", "complete", "cancel"].includes(action)
    ) {
      res.status(409).json({
        ok: false,
        error: "reminder_closed",
        message: "这条提醒已完成或已取消，不能再操作",
      });
      return;
    }
    // 确认草稿只能创建人/管理员，目标不能替创建人确认
    if (
      action === "confirm" && existing && device.role !== "admin" &&
      !reminderCreatedBy(existing, device.id, device.user)
    ) {
      res.status(403).json({ ok: false, error: "forbidden", message: "只有创建人能确认这条提醒" });
      return;
    }

    let rem = null;
    if (action === "ack") {
      const triggerAt =
        data.trigger_at !== undefined && data.trigger_at !== null
          ? validateTriggerAt(data.trigger_at)
          : null;
      const acked = reminderStore.ack(device.id, rid, triggerAt);
      if (acked === "not_due") {
        res.status(409).json({
          ok: false,
          error: "reminder_not_due",
          message: "这条提醒还没到时间或已处理，不能提前确认",
        });
        return;
      }
      rem = acked;
    } else if (action === "confirm") {
      rem = reminderStore.confirm(rid);
    } else if (action === "complete") {
      rem = reminderStore.complete(rid);
    } else if (action === "cancel") {
      rem = reminderStore.cancel(rid);
    } else if (action === "postpone") {
      const hasTrigger = Boolean(data.trigger_at);
      const hasDelay = Boolean(data.delay);
      if (hasTrigger === hasDelay) {
        throw new BadRequest("postpone_needs_trigger_at_or_delay");
      }
      const triggerAt = hasTrigger ? validateTriggerAt(data.trigger_at) : null;
      if (triggerAt && triggerAt <= nowLocalIso()) {
        throw new BadRequest("postpone_to_past");
      }
      const delay = hasDelay ? validateDelay(data.delay) : null;
      rem = reminderStore.postpone(rid, triggerAt, delay);
    } else {
      res.status(404).json({ ok: false, error: "unknown_action" });
      return;
    }

    if (!rem) {
      res.status(404).json({ ok: false, error: "reminder_not_found" });
      return;
    }
    res.json({ ok: true, reminder: rem });
  }),
);

app.get(
  "/api/services/recommend",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    let mem: number | null = null;
    if (req.query.mem_gb !== undefined) {
      mem = validateMemGb(Number(req.query.mem_gb));
    }
    res.json({
      ok: true,
      ...recommendServices(mem),
      saved_selected: savedConfig?.selected_services ?? null,
      saved_updated_at: savedConfig?.updated_at ?? null,
    });
  }),
);

app.post(
  "/api/services/recommend",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const data = asBodyObj(req);
    const mem =
      data.mem_gb !== undefined && data.mem_gb !== null ? validateMemGb(data.mem_gb) : null;
    let selected: string[] | null = null;
    if (data.selected !== undefined && data.selected !== null) {
      if (!Array.isArray(data.selected) || !data.selected.every((s) => typeof s === "string")) {
        throw new BadRequest("invalid_selected");
      }
      selected = data.selected as string[];
    }
    res.json({
      ok: true,
      ...recommendServices(mem, selected),
      saved_selected: savedConfig?.selected_services ?? null,
      saved_updated_at: savedConfig?.updated_at ?? null,
    });
  }),
);

app.post(
  "/api/admin/action",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const action = requireStr(data, "action", 100, true)!;
    if (FORBIDDEN_ACTIONS.has(action)) {
      res.status(403).json({
        ok: false,
        error: "forbidden",
        message: "该动作AI永不执行，只能管理员在设置里手动操作",
      });
      return;
    }
    if (!requireAdmin(device, res)) return;
    if (!ADMIN_CONFIRM_ACTIONS.has(action)) throw new BadRequest("unknown_action");

    let selectedServices: string[] | null = null;
    if (action === "install_service" && data.selected !== undefined && data.selected !== null) {
      if (
        !Array.isArray(data.selected) ||
        !data.selected.every((s) => typeof s === "string")
      ) {
        throw new BadRequest("invalid_selected");
      }
      const unique = Array.from(new Set(data.selected as string[]));
      const unknown = unique.filter((s) => !(s in SERVICES));
      if (unknown.length > 0) throw new BadRequest("unknown_service");
      const notImpl = unique.filter((s) => !SERVICES[s].implemented);
      if (notImpl.length > 0) {
        res.status(400).json({
          ok: false,
          error: "service_not_implemented",
          message: "所选服务包含规划中项目，暂未实现，请取消勾选后再保存",
        });
        return;
      }
      const rec = recommendServices(null, unique);
      if (rec.over_budget) {
        res.status(400).json({
          ok: false,
          error: "over_budget",
          message: "所选服务超出安全内存预算，请取消部分服务后再保存",
        });
        return;
      }
      selectedServices = unique;
    }

    if (!data.confirmed) {
      res.json({
        ok: false,
        need: "confirm",
        message:
          action === "install_service" && selectedServices
            ? `确认保存并提交这 ${selectedServices.length} 项服务配置吗？`
            : `确认要执行 ${action} 吗？`,
      });
      return;
    }

    if (action === "install_service" && selectedServices) {
      savedConfig = {
        selected_services: selectedServices,
        updated_at: nowLocalIso(),
      };
      saveState();
      auditStore.log(
        "save_service_config",
        device.id,
        device.user,
        `保存服务方案：${selectedServices.join(", ")}`,
      );
      res.json({
        ok: true,
        action,
        status: "saved_plan",
        selected: selectedServices,
        updated_at: savedConfig.updated_at,
      });
      return;
    }

    // restart_service / uninstall_service / kick_member / 无 selected 的
    // install_service 尚未真正实现，明确返回未实现，不假装成功。
    auditStore.log("admin_action_not_implemented", device.id, device.user, `未实现动作：${action}`);
    res.status(501).json({
      ok: false,
      action,
      status: "not_implemented",
      message: "该动作尚未实现，未执行任何操作",
    });
  }),
);

// 管理员审计日志
app.get(
  "/api/admin/audit",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    res.json({ ok: true, entries: auditStore.list(100) });
  }),
);

// 管理员数据备份与恢复
app.get(
  "/api/admin/backups",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    res.json({ ok: true, backups: stateFile.listBackups() });
  }),
);

app.post(
  "/api/admin/backups",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const backup = stateFile.createBackup(currentStateSnapshot());
    auditStore.log("create_backup", device.id, device.user, `手动备份：${backup.name}`);
    res.status(201).json({ ok: true, backup });
  }),
);

app.get(
  "/api/admin/backups/:name/download",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const name = String(req.params.name);
    const fullPath = stateFile.resolveBackupPath(name);
    if (!fullPath || !fs.existsSync(fullPath)) {
      res.status(404).json({ ok: false, error: "backup_not_found" });
      return;
    }
    res.download(fullPath, name);
  }),
);

app.post(
  "/api/admin/backups/:name/restore",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const name = String(req.params.name);
    if (!stateFile.resolveBackupPath(name)) {
      res.status(400).json({ ok: false, error: "invalid_backup_name" });
      return;
    }
    let snapshot: PersistedState | null = null;
    try {
      snapshot = stateFile.readBackup(name);
    } catch {
      res.status(400).json({ ok: false, error: "invalid_backup_format" });
      return;
    }
    if (!snapshot) {
      res.status(404).json({ ok: false, error: "backup_not_found" });
      return;
    }
    // 恢复前先自动留一份当前快照，防止误恢复
    const safety = stateFile.createBackup(currentStateSnapshot(), "pre");
    batchSaving = true;
    try {
      authStore.replaceFromSnapshot(snapshot.auth as AuthSnapshot | undefined);
      reminderStore.replaceFromSnapshot(snapshot.reminders as ReminderSnapshot | undefined);
      chatStore.replaceFromSnapshot(snapshot.chat as ChatSnapshot | undefined);
      auditStore.replaceFromSnapshot(snapshot.audit as AuditSnapshot | undefined);
      savedConfig = snapshot.config;
    } finally {
      batchSaving = false;
    }
    // 恢复的是旧备份时同样补 target_device_id（落盘失败会抛 persist_failed）
    migrateLegacyReminderTargets();
    auditStore.log("restore_backup", device.id, device.user, `从 ${name} 恢复（已预留 ${safety.name}）`);
    saveState();
    res.json({ ok: true, restored: name, safety_backup: safety.name });
  }),
);

app.delete(
  "/api/admin/backups/:name",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const name = String(req.params.name);
    if (!stateFile.resolveBackupPath(name)) {
      res.status(400).json({ ok: false, error: "invalid_backup_name" });
      return;
    }
    const deleted = stateFile.deleteBackup(name);
    if (!deleted) {
      res.status(404).json({ ok: false, error: "backup_not_found" });
      return;
    }
    auditStore.log("delete_backup", device.id, device.user, `删除备份：${name}`);
    res.json({ ok: true, deleted: name });
  }),
);

app.get(
  "/api/asr/status",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const status = await asrStatus(ASR_MODEL_DIR);
    res.json({ ok: true, ...status });
  }),
);

app.post(
  "/api/asr",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    // 语音识别吃 CPU/内存：每设备 60 秒最多 10 次，低配机防刷爆
    if (!allowRate("asr", device.id, 10, 60_000)) {
      rateLimited(res);
      return;
    }
    const data = asBodyObj(req);
    const audioBase64 = requireStr(data, "audio_base64", 900_000, true);
    const wav = Buffer.from(audioBase64!, "base64");
    if (wav.length === 0) throw new BadRequest("invalid_audio");
    const { text } = await transcribeWav(ASR_MODEL_DIR, wav);
    res.json({ ok: true, text });
  }),
);

app.use("/api", (_req, res) => {
  res.status(404).json({ ok: false, error: "not_found" });
});

async function startServer() {
  const distPath = path.join(__dirname, "dist");
  const hasDist = fs.existsSync(path.join(distPath, "index.html"));
  // 生产模式（小主机/Termux）不依赖 vite 等 devDependency：
  // 有 dist 就托管网页前端，没有就只跑 API（APK 直连即可）。
  // 只有显式开发（npm run dev / NODE_ENV=development）才加载 vite；
  // 其余一律生产模式，Windows 上 npm start / 直接 node server.ts 都能跑，
  // 没装 devDependency、没有 dist 时也不会去 import vite 而崩。
  const isDev =
    process.env.npm_lifecycle_event === "dev" ||
    process.env.NODE_ENV === "development";
  const isProd = !isDev;

  if (isProd) {
    if (hasDist) {
      app.use(express.static(distPath));
      app.get("/{*splat}", (_req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    } else {
      app.get("/", (_req, res) => {
        res.type("text/plain; charset=utf-8").send(
          "家庭AI管家后端运行中（API 模式）。请在 APK 设置里填本机局域网 IP 和端口绑定。",
        );
      });
    }
  } else {
    // 仅本地开发时动态加载 vite，生产环境没装 devDependency 也能启动
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  let initial: { code: string; expires: Date } | null = null;
  try {
    initial = authStore.ensureInitialCode();
  } catch (err) {
    console.error("[persist] 首次配对码保存失败，服务继续启动:", err);
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`家庭AI管家后端启动，端口 ${PORT}，数据文件 ${DATA_FILE}`);
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) {
        if (a.family === "IPv4" && !a.internal) {
          console.log(`局域网地址 http://${a.address}:${PORT}（APK 设置里填 ${a.address}:${PORT}）`);
        }
      }
    }
    if (initial) {
      const hh = String(initial.expires.getHours()).padStart(2, "0");
      const mm = String(initial.expires.getMinutes()).padStart(2, "0");
      console.log(`首次绑定配对码：${initial.code}（${hh}:${mm} 前有效，一次有效）`);
    }
  });
}

startServer().catch((err) => {
  console.error("服务启动失败:", err);
  process.exit(1);
});
