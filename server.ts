/**
 * 家庭AI管家 Express 后端服务（由原 server/app.py 迁移至 Node.js + TypeScript）。
 * 端口：process.env.PORT || 3000，绑定 0.0.0.0。
 * 鉴权：除 GET /api/health 和 POST /api/pair 外，所有 /api/* 均须带 Authorization: Bearer <令牌>。
 */
import express from "express";
import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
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
import { LicenseStore } from "./backend/license.ts";
import type { AuthSnapshot } from "./backend/auth.ts";
import { JsonStateFile } from "./backend/persist.ts";
import type { PersistedState, SavedServiceConfig } from "./backend/persist.ts";
import { detectSystem, recommendServices, SERVICES } from "./backend/systemInfo.ts";
import {
  CallError,
  CallManager,
  callConfigFromEnv,
  callRecordText,
} from "./backend/calls.ts";
import type { CallMedia, CallSignalKind } from "./backend/calls.ts";
import { CALL_PAGE_HTML } from "./backend/callPage.ts";
import { AsrError, asrStatus, transcribeWav } from "./backend/asr.ts";
import {
  aiChat,
  aiParseReminder,
  loadWorkerAiConfig,
  saveWorkerAiConfig,
  validateWorkerAiInput,
  workerAiPublicStatus,
  workerAiReady,
} from "./backend/workerAi.ts";
import {
  callSmartDevice,
  IMAGE_EXTS,
  MAX_CONCURRENT_DOWNLOADS,
  NasStore,
  sanitizeDisplayName,
  VIDEO_EXTS,
} from "./backend/nas.ts";
import type { FileCategory, NasSnapshot } from "./backend/nas.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
const STARTED_AT_MS = Date.now();
/** 当前版本读 package.json（health / 检查更新用），读不到时兜底 0.0.0。 */
const APP_VERSION = ((): string => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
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
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(DATA_DIR, "state.json");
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
    nas: nasStore.snapshot(),
    config: savedConfig,
  };
}
function saveState(): void {
  if (batchSaving) return;
  try {
    stateFile.save(currentStateSnapshot());
    lastSaveError = null;
  } catch (err) {
    // 抛错让 wrap() 在检测到 persist_failed 时回滚内存快照并返回 500，
    // 避免接口报错而内存状态已脏。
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
const nasStore = new NasStore(DATA_DIR, savedState.nas as NasSnapshot | undefined, saveState);
nasStore.ensureDirs();
const licenseStore = new LicenseStore(DATA_DIR);

// 语音/视频通话信令：状态只存内存（重启即结束，不进 state.json），
// 结束时往双方私聊写一条 kind:"call" 记录；写记录落盘失败只记日志，
// 不让信令接口崩（消息留在内存，下一次保存整份重试）。
const callConfig = callConfigFromEnv();
const callManager = new CallManager({
  ringTimeoutMs: callConfig.ringTimeoutMs,
  heartbeatTimeoutMs: callConfig.heartbeatTimeoutMs,
  onEnded: (call) => {
    try {
      chatStore.send(
        call.caller_device_id,
        call.caller_name,
        callRecordText(call),
        call.callee_device_id,
        {
          kind: "call",
          file_id: null,
          file_name: null,
          duration_sec: call.duration_sec,
        },
      );
    } catch (err) {
      console.error("[calls] 通话记录落盘失败（记录留在内存待下次保存）:", err);
    }
  },
});

/**
 * 已启用服务 = 管理员保存的方案；从未保存过则用推荐组合（全部已实现）。
 * 未勾选服务的 API 一律 403 service_disabled，管理员在设置里勾选保存后生效。
 */
function enabledServices(): string[] {
  if (savedConfig?.selected_services) {
    return savedConfig.selected_services.filter((k) => SERVICES[k]?.implemented);
  }
  return recommendServices(null).recommended;
}
function serviceEnabled(key: string): boolean {
  return enabledServices().includes(key);
}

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
  role: "admin" | "member" | "guest";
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
  if (typeof value !== "string") throw new BadRequest("invalid_repeat");
  if (/^(daily|weekly|monthly(:([1-9]|[12]\d|3[01]))?)$/.test(value)) return value;
  const yearly = /^yearly:(\d{2})-(\d{2})$/.exec(value);
  if (yearly) {
    const month = Number.parseInt(yearly[1], 10);
    const day = Number.parseInt(yearly[2], 10);
    const maxDay = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (month >= 1 && month <= 12 && day >= 1 && day <= maxDay) return value;
    throw new BadRequest("invalid_repeat");
  }
  const lunar = /^lunar:(\d{2})-(\d{2})$/.exec(value);
  if (lunar) {
    const month = Number.parseInt(lunar[1], 10);
    const day = Number.parseInt(lunar[2], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 30) return value;
    throw new BadRequest("invalid_repeat");
  }
  throw new BadRequest("invalid_repeat");
}

/** 提前提醒分钟数：整数 0–10080（0 = 不提前），缺省 0。 */
function validateAdvanceMinutes(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (
    typeof value !== "number" || !Number.isInteger(value) ||
    value < 0 || value > 10080
  ) {
    throw new BadRequest("invalid_advance_minutes");
  }
  return value;
}

/**
 * 重复截止：接受 YYYY-MM-DD 日期串（按当天 23:59:59 处理，网页表单传法）
 * 与完整本地 ISO，统一规范化为本地 ISO 存储；null/空 = 不截止。
 */
function validateRepeatUntil(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new BadRequest("invalid_repeat_until");
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (dateOnly) {
    const y = Number.parseInt(dateOnly[1], 10);
    const mo = Number.parseInt(dateOnly[2], 10);
    const da = Number.parseInt(dateOnly[3], 10);
    const d = new Date(y, mo - 1, da);
    if (d.getFullYear() !== y || d.getMonth() + 1 !== mo || d.getDate() !== da) {
      throw new BadRequest("invalid_repeat_until");
    }
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59`;
  }
  try {
    return validateTriggerAt(value);
  } catch {
    throw new BadRequest("invalid_repeat_until");
  }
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

/**
 * 落盘失败回滚：写请求执行前抓一份全量快照（深拷贝），persist_failed 时
 * 把各 store 与 savedConfig 回滚到请求前再返回 500，避免内存与磁盘不一致
 * （接口报失败、内存却已改，下一次保存还会把失败的变更写进磁盘）。
 * 流式上传/下载与 ASR 不走回滚：上传实体文件已写盘、ASR 不改状态。
 */
function isRollbackExempt(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return true;
  }
  if (req.path === "/api/asr") return true;
  // Worker AI 配置单独存文件、AI 调用不改落盘状态，不走全量快照回滚
  if (req.path === "/api/admin/worker-ai" || req.path === "/api/ai/chat") return true;
  // 通话信令状态只存内存、不改落盘状态（通话记录写入失败单独 catch 记日志），
  // 长轮询与高频 ICE 信令都不走全量快照回滚
  if (req.path === "/api/calls" || req.path.startsWith("/api/calls/")) return true;
  if (/^\/api\/(files|album|media)\/upload$/.test(req.path)) return true;
  if (req.path === "/api/chat/attachments") return true;
  if (/\/download$/.test(req.path) || /^\/api\/downloads\/\d+\/file$/.test(req.path)) {
    return true;
  }
  return false;
}

function rollbackToSnapshot(snapshot: PersistedState): void {
  batchSaving = true;
  try {
    authStore.replaceFromSnapshot(snapshot.auth as AuthSnapshot | undefined);
    reminderStore.replaceFromSnapshot(snapshot.reminders as ReminderSnapshot | undefined);
    chatStore.replaceFromSnapshot(snapshot.chat as ChatSnapshot | undefined);
    auditStore.replaceFromSnapshot(snapshot.audit as AuditSnapshot | undefined);
    nasStore.rollbackToSnapshot(snapshot.nas as NasSnapshot | undefined);
    savedConfig = snapshot.config;
  } finally {
    batchSaving = false;
  }
  lastSaveError = null;
}

function wrap(fn: (req: Request, res: Response) => void | Promise<void>) {
  return (req: Request, res: Response) => {
    // 未鉴权请求不抓全量快照（/api/pair 免令牌但会写入新设备，需抓快照）
    const shouldSnapshot =
      !isRollbackExempt(req) && (req.path === "/api/pair" || getDevice(req) !== null);
    const snapshot = shouldSnapshot ? structuredClone(currentStateSnapshot()) : null;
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
        if (snapshot) {
          try {
            rollbackToSnapshot(snapshot);
          } catch (rollbackErr) {
            console.error("[persist] 落盘失败后回滚也失败:", rollbackErr);
          }
        }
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

// 全局基础安全响应头（不设 X-Frame-Options，兼容内嵌预览与通话 iframe）
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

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

// 访客只读：guest 只能读（已读回执、到时提醒确认、自身令牌轮换、只读播放票据除外），所有写操作统一拒绝
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") { next(); return; }
  if (
    req.method === "POST" && (
      req.path === "/api/chat/read" ||
      req.path === "/api/token/rotate" ||
      /^\/api\/reminders\/\d+\/ack$/.test(req.path) ||
      /^\/api\/(files|album|media|downloads)\/\d+\/ticket$/.test(req.path)
    )
  ) { next(); return; }
  const device = getDevice(req);
  if (device?.role === "guest") {
    res.status(403).json({ ok: false, error: "guest_readonly", message: "访客账号只能查看，不能修改" });
    return;
  }
  next();
});

// 服务 gating：未勾选的服务 API 直接拒绝（先鉴权 401，再判启用 403）。
// 管理员保存方案/推荐/备份等配置接口不在此列，关掉服务也能重新打开。
const SERVICE_ROUTE_PREFIXES: Array<[string, string]> = [
  ["/api/chat", "chat"],
  // 通话信令随聊天服务走（/api/call.html 是静态页，不在此列，页内接口仍受 gating）
  ["/api/calls", "chat"],
  ["/api/reminders", "ai_reminder"],
  ["/api/parse", "ai_reminder"],
  ["/api/asr", "ai_reminder"],
  ["/api/files", "files"],
  ["/api/album", "album"],
  ["/api/media", "media"],
  ["/api/vault", "password"],
  ["/api/smarthome", "smarthome"],
  ["/api/downloads", "download"],
];
// 短时文件下载/播放票据：供浏览器 <video>/<a> 与 Android VideoView 直接走 Range 流式，
// 不把长期设备令牌放进 URL，过期或设备被移除立即失效。
interface FileTicket {
  category: FileCategory;
  fileId: number;
  deviceId: number;
  expiresAt: number;
}
const FILE_TICKET_TTL_MS = 15 * 60_000;
const fileTickets = new Map<string, FileTicket>();

function pruneFileTickets(): void {
  const now = Date.now();
  for (const [k, v] of fileTickets) {
    if (v.expiresAt <= now) fileTickets.delete(k);
  }
}

function issueFileTicket(category: FileCategory, fileId: number, deviceId: number): string {
  if (fileTickets.size > 200) pruneFileTickets();
  const ticket = crypto.randomBytes(24).toString("hex");
  fileTickets.set(ticket, {
    category,
    fileId,
    deviceId,
    expiresAt: Date.now() + FILE_TICKET_TTL_MS,
  });
  return ticket;
}

function revokeFileTicketsForDevice(deviceId: number): void {
  for (const [k, v] of fileTickets) {
    if (v.deviceId === deviceId) fileTickets.delete(k);
  }
}

function revokeFileTicketsForFile(category: FileCategory, fileId: number): void {
  for (const [k, v] of fileTickets) {
    if (v.category === category && v.fileId === fileId) fileTickets.delete(k);
  }
}

function isChatAttachment(rec: ReturnType<NasStore["listFiles"]>[number]): boolean {
  return rec.chat_attachment === true || chatStore.isFileReferenced(rec.id);
}

function verifyFileTicket(
  rawTicket: unknown,
  category: FileCategory,
  fileId: number,
): boolean {
  if (typeof rawTicket !== "string" || rawTicket.length < 32) return false;
  const entry = fileTickets.get(rawTicket);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    fileTickets.delete(rawTicket);
    return false;
  }
  if (entry.category !== category || entry.fileId !== fileId) return false;
  // 设备被移除后已签发的短时票据立即失效
  return authStore.listFamily().some((m) => m.id === entry.deviceId);
}

const ACTIVE_WEB_EXTS = new Set([
  ".html", ".htm", ".xhtml", ".svg", ".svgz", ".xml", ".js", ".mjs", ".cjs", ".css",
]);

app.use((req, res, next) => {
  const hit = SERVICE_ROUTE_PREFIXES.find(
    ([prefix]) => req.path === prefix || req.path.startsWith(`${prefix}/`),
  );
  if (!hit) {
    next();
    return;
  }
  // 流式下载/播放 GET 端点允许使用短时单文件票据免 Bearer 头
  const hasTicket =
    req.method === "GET" &&
    typeof req.query.ticket === "string" &&
    req.query.ticket.length > 0 &&
    (/^\/api\/(files|album|media)\/\d+\/download$/.test(req.path) ||
      /^\/api\/downloads\/\d+\/file$/.test(req.path));
  if (hasTicket) {
    let ok = false;
    const mNas = /^\/api\/(files|album|media)\/(\d+)\/download$/.exec(req.path);
    const mDl = /^\/api\/downloads\/(\d+)\/file$/.exec(req.path);
    if (mNas) {
      ok = verifyFileTicket(req.query.ticket, mNas[1] as FileCategory, Number.parseInt(mNas[2], 10));
    } else if (mDl) {
      const dl = nasStore.getDownload(Number.parseInt(mDl[1], 10));
      if (dl && dl.status === "done" && dl.file_id !== null) {
        ok = verifyFileTicket(req.query.ticket, "downloads", dl.file_id);
      }
    }
    if (!ok) {
      res.status(401).json({ ok: false, error: "invalid_ticket", message: "播放/下载链接已过期，请重试" });
      return;
    }
  } else {
    const device = requireAuth(req, res);
    if (!device) return;
  }
  if (!serviceEnabled(hit[1])) {
    res.status(403).json({
      ok: false,
      error: "service_disabled",
      message: `「${SERVICES[hit[1]].name}」未启用，请管理员在设置里勾选保存`,
    });
    return;
  }
  next();
});

// 健康检查（免令牌，不含任何家庭数据）：部署脚本/家人排查连通性用
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "family-butler",
    version: APP_VERSION,
    uptime_sec: Math.floor((Date.now() - STARTED_AT_MS) / 1000),
    port: PORT,
  });
});

/** 版本号比较：按数字段逐段比（忽略 v 前缀与预发布后缀）。 */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v.replace(/^v/i, "").split("-")[0].split(".")
      .map((x) => Number.parseInt(x, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// 检查更新（仅管理员）：只有管理员点「检查更新」时才联网查 GitHub 最新 Release，
// 平时后端不主动外连；5 秒超时，失败不报错（返回 update_available=false + 说明）。
app.get(
  "/api/admin/update-check",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const checkedAt = new Date().toISOString();
    let latestVersion: string | null = null;
    let message = "";
    try {
      const resp = await fetch(
        "https://api.github.com/repos/wen775866/jtlt/releases/latest",
        {
          headers: {
            accept: "application/vnd.github+json",
            "user-agent": `family-butler/${APP_VERSION}`,
          },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!resp.ok) {
        message = `检查更新失败：GitHub 返回 HTTP ${resp.status}，请稍后再试`;
      } else {
        const data = (await resp.json()) as { tag_name?: unknown };
        if (typeof data.tag_name === "string" && data.tag_name.trim()) {
          latestVersion = data.tag_name.trim().replace(/^v/i, "");
        } else {
          message = "检查更新失败：没有读到最新版本号";
        }
      }
    } catch {
      message = "检查更新失败：连不上 GitHub（网络问题），请稍后再试";
    }
    const updateAvailable =
      latestVersion !== null && compareVersions(latestVersion, APP_VERSION) > 0;
    if (!message) {
      message = updateAvailable
        ? `有新版本 v${latestVersion}，可在小主机/闲置手机上运行更新脚本升级`
        : "已是最新版本";
    }
    res.json({
      ok: true,
      current_version: APP_VERSION,
      latest_version: latestVersion,
      update_available: updateAvailable,
      checked_at: checkedAt,
      message,
    });
  }),
);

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
    // 配对失败锁定按来源 IP 计数，一个 IP 输错多次不连累其他家人
    const sourceIp = (req.ip || req.socket.remoteAddress || "")
      .replace(/^::ffff:/, "");
    const [token, result] = authStore.pair(
      code,
      deviceName,
      user,
      sourceIp,
      () => licenseStore.pairingBlock(authStore.listFamily().length),
    );
    if (token === null || typeof result === "string") {
      if (result === "license_device_limit" || result === "license_required") {
        res.status(403).json({
          ok: false,
          error: result,
          message: result === "license_device_limit"
            ? "已达到授权设备上限，请联系管理员移除旧设备或升级授权"
            : "软件尚未激活授权，请管理员先在设置里激活",
        });
        return;
      }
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
      `绑定设备：${result.device_name}（${result.role === "admin" ? "管理员" : result.role === "guest" ? "访客" : "成员"}）`,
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

// 轮换本设备令牌：旧令牌立即失效。令牌不设强制过期，怀疑泄露时主动轮换。
app.post(
  "/api/token/rotate",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    if (!allowRate("token_rotate", device.id, 10, 3600_000)) {
      rateLimited(res);
      return;
    }
    const token = authStore.rotateToken(device.id);
    if (!token) {
      res.status(404).json({ ok: false, error: "device_not_found" });
      return;
    }
    revokeFileTicketsForDevice(device.id);
    // 审计只记动作，绝不记录令牌本身
    auditStore.log("rotate_token", device.id, device.user, "轮换本设备令牌（旧令牌已失效）");
    res.json({ ok: true, token });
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
    if (role !== "admin" && role !== "member" && role !== "guest") throw new BadRequest("invalid_role");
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
      `将 ${dev.user}（#${dev.id}）角色设为${role === "admin" ? "管理员" : role === "guest" ? "访客（只读）" : "成员"}`,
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
    revokeFileTicketsForDevice(id);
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
    revokeFileTicketsForDevice(id);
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

/** 会话列表摘要文案：图片/语音用占位符，通话记录带 [通话] 前缀，正文不进摘要。 */
function chatPreview(m: { sender: string; text: string; kind: string } | null): string | null {
  if (!m) return null;
  if (m.kind === "image") return `${m.sender}：[图片]`;
  if (m.kind === "voice") return `${m.sender}：[语音]`;
  if (m.kind === "call") return `${m.sender}：[通话] ${m.text}`;
  return `${m.sender}：${m.text}`;
}

// 会话列表：家庭群 + 已绑定家人的私聊摘要（含未读数与对方已读位置）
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
      unread_count: number;
      peer_read_up_to: number | null;
    }> = [
      {
        key: "group",
        peer_device_id: null,
        name: "家庭群",
        last_id: groupLast?.id ?? 0,
        last_message: chatPreview(groupLast) ?? "暂无消息，点开聊聊",
        last_time: groupLast?.created_at ?? "",
        unread_count: chatStore.unreadCount(device.id, "group"),
        peer_read_up_to: null,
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
        last_message: chatPreview(last) ?? "发条私聊消息",
        last_time: last?.created_at ?? "",
        unread_count: chatStore.unreadCount(device.id, ch),
        peer_read_up_to: chatStore.lastReadId(m.id, ch),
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
    res.json({
      ok: true,
      messages,
      has_more: hasMore,
      deleted_ids: deletedIds,
      read_receipts: chatStore.readReceipts(channel),
    });
  }),
);

const CHAT_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const CHAT_AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".ogg"]);

app.post(
  "/api/chat/messages",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const kind = data.kind === undefined || data.kind === null ? "text" : data.kind;
    if (kind !== "text" && kind !== "image" && kind !== "voice") {
      throw new BadRequest("invalid_kind");
    }
    // 纯文本 text 必填；图片/语音 text 是说明/标签，可空
    const text = kind === "text"
      ? requireStr(data, "text", 2000, true)!.trim()
      : (requireStr(data, "text", 2000) || "").trim();
    if (kind === "text" && !text) throw new BadRequest("text_required");
    let fileId: number | null = null;
    let fileName: string | null = null;
    let durationSec: number | null = null;
    if (kind === "image" || kind === "voice") {
      if (
        typeof data.file_id !== "number" || !Number.isInteger(data.file_id) ||
        data.file_id <= 0
      ) {
        throw new BadRequest("file_id_required");
      }
      const rec = nasStore.getFile(data.file_id);
      if (!rec || rec.category !== "files") {
        res.status(404).json({ ok: false, error: "file_not_found" });
        return;
      }
      // 归属校验：只能发自己上传的附件，管理员除外
      if (device.role !== "admin" && rec.owner_device_id !== device.id) {
        res.status(403).json({
          ok: false, error: "forbidden", message: "只能发送自己上传的附件",
        });
        return;
      }
      const ext = path.extname(rec.name).toLowerCase();
      const extOk = kind === "image" ? CHAT_IMAGE_EXTS.has(ext) : CHAT_AUDIO_EXTS.has(ext);
      if (!extOk) {
        throw new BadRequest(kind === "image" ? "not_an_image" : "not_an_audio");
      }
      fileId = rec.id;
      fileName = rec.name;
      if (kind === "voice" && data.duration_sec !== undefined && data.duration_sec !== null) {
        if (
          typeof data.duration_sec !== "number" ||
          !Number.isFinite(data.duration_sec) ||
          data.duration_sec < 0 || data.duration_sec > 3600
        ) {
          throw new BadRequest("invalid_duration_sec");
        }
        durationSec = data.duration_sec;
      }
    }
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
    const msg = chatStore.send(device.id, device.user, text, toDeviceId, {
      kind,
      file_id: fileId,
      file_name: fileName,
      duration_sec: durationSec,
    });
    res.status(201).json({ ok: true, message: msg });
  }),
);

// 标记已读：peer_id 为 null 是家庭群，数字是私聊对方；只前进不后退、落盘
app.post(
  "/api/chat/read",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    if (
      typeof data.last_read_id !== "number" ||
      !Number.isInteger(data.last_read_id) || data.last_read_id < 0
    ) {
      throw new BadRequest("invalid_last_read_id");
    }
    let peerId: number | null = null;
    let channel = "group";
    if (data.peer_id !== undefined && data.peer_id !== null) {
      if (
        typeof data.peer_id !== "number" || !Number.isInteger(data.peer_id) ||
        data.peer_id <= 0 || data.peer_id === device.id
      ) {
        throw new BadRequest("invalid_peer_id");
      }
      const peer = authStore.getDevice(data.peer_id);
      if (!peer || peer.revoked_at !== null) {
        res.status(404).json({ ok: false, error: "peer_not_found" });
        return;
      }
      peerId = peer.id;
      channel = dmChannel(device.id, peer.id);
    }
    const lastReadId = chatStore.markRead(device.id, channel, data.last_read_id);
    res.json({
      ok: true,
      peer_id: peerId,
      last_read_id: lastReadId,
      unread_count: chatStore.unreadCount(device.id, channel),
    });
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

// ---- 语音/视频通话信令（WebRTC 点对点，后端只转发信令不转发媒体） ----
// gating 归 chat 服务（见 SERVICE_ROUTE_PREFIXES，先 401 再 403）。

function sendCallError(res: Response, err: CallError): void {
  res.status(err.status).json({ ok: false, error: err.code, message: err.message });
}

app.get(
  "/api/calls/config",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({
      ok: true,
      ice_servers: callConfig.ice_servers,
      ring_timeout_sec: callConfig.ring_timeout_sec,
    });
  }),
);

app.post(
  "/api/calls",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    if (
      typeof data.to_device_id !== "number" ||
      !Number.isInteger(data.to_device_id) || data.to_device_id <= 0
    ) {
      res.status(400).json({
        ok: false, error: "invalid_to_device_id", message: "请选择要呼叫的家人",
      });
      return;
    }
    if (data.to_device_id === device.id) {
      res.status(400).json({
        ok: false, error: "invalid_to_device_id", message: "不能呼叫自己",
      });
      return;
    }
    if (data.media !== "audio" && data.media !== "video") {
      res.status(400).json({
        ok: false, error: "invalid_media", message: "通话类型不对，只能是语音或视频",
      });
      return;
    }
    const peer = authStore.getDevice(data.to_device_id);
    if (!peer || peer.revoked_at !== null) {
      res.status(404).json({
        ok: false, error: "peer_not_found", message: "对方不存在或已被移除",
      });
      return;
    }
    if (!allowRate("call_create", device.id, 20, 60_000)) {
      rateLimited(res);
      return;
    }
    try {
      const call = callManager.create(
        { id: device.id, name: device.user },
        { id: peer.id, name: peer.user },
        data.media as CallMedia,
      );
      res.status(201).json({ ok: true, call });
    } catch (err) {
      if (err instanceof CallError) {
        sendCallError(res, err);
        return;
      }
      throw err;
    }
  }),
);

// 事件长轮询：wait_ms 封顶 25 秒，无事件等满返回空；轮询即心跳
app.get(
  "/api/calls/events",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    let sinceSeq = 0;
    let waitMs = 0;
    if (req.query.since_seq !== undefined) {
      const raw = String(req.query.since_seq);
      if (!/^\d+$/.test(raw)) throw new BadRequest("invalid_since_seq");
      sinceSeq = Number.parseInt(raw, 10);
    }
    if (req.query.wait_ms !== undefined) {
      const raw = String(req.query.wait_ms);
      if (!/^\d+$/.test(raw)) throw new BadRequest("invalid_wait_ms");
      waitMs = Math.min(25_000, Number.parseInt(raw, 10));
    }
    const waiter = callManager.waitEvents(device.id, sinceSeq, waitMs);
    res.on("close", () => {
      if (!res.writableEnded) waiter.cancel();
    });
    const result = await waiter.promise;
    if (res.destroyed || res.writableEnded) return;
    res.json({ ok: true, ...result });
  }),
);

const CALL_ACTIONS = new Set(["accept", "reject", "cancel", "hangup", "heartbeat"]);

app.post(
  "/api/calls/:id/:action",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const callId = String(req.params.id);
    const action = String(req.params.action);
    if (action === "signal") {
      const data = asBodyObj(req);
      const kind = data.kind;
      if (kind !== "offer" && kind !== "answer" && kind !== "ice") {
        res.status(400).json({
          ok: false, error: "invalid_signal_kind", message: "信令类型不对",
        });
        return;
      }
      const payload = validateCallSignalPayload(kind, data.payload);
      if (!payload) {
        res.status(400).json({
          ok: false, error: "invalid_signal_payload", message: "信令内容不完整或过大",
        });
        return;
      }
      if (!allowRate("call_signal", device.id, 600, 60_000)) {
        rateLimited(res);
        return;
      }
      try {
        callManager.signal(callId, device.id, kind as CallSignalKind, payload);
        res.json({ ok: true });
      } catch (err) {
        if (err instanceof CallError) {
          sendCallError(res, err);
          return;
        }
        throw err;
      }
      return;
    }
    if (!CALL_ACTIONS.has(action)) {
      res.status(404).json({ ok: false, error: "not_found" });
      return;
    }
    try {
      const call = action === "accept"
        ? callManager.accept(callId, device.id)
        : action === "reject"
          ? callManager.reject(callId, device.id)
          : action === "cancel"
            ? callManager.cancel(callId, device.id)
            : action === "hangup"
              ? callManager.hangup(callId, device.id)
              : callManager.heartbeat(callId, device.id);
      res.json({ ok: true, call });
    } catch (err) {
      if (err instanceof CallError) {
        sendCallError(res, err);
        return;
      }
      throw err;
    }
  }),
);

/**
 * 信令 payload 校验并只保留 WebRTC 需要的字段（防队列被塞大对象）：
 * offer/answer 需 sdp 字符串 ≤64KB；ice 需 candidate 字符串 ≤4KB 或 null。
 */
function validateCallSignalPayload(
  kind: CallSignalKind,
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  if (kind === "offer" || kind === "answer") {
    if (typeof payload.sdp !== "string" || !payload.sdp || payload.sdp.length > 64 * 1024) {
      return null;
    }
    return { type: kind, sdp: payload.sdp };
  }
  if (payload.candidate !== null &&
      (typeof payload.candidate !== "string" || payload.candidate.length > 4 * 1024)) {
    return null;
  }
  const clean: Record<string, unknown> = { candidate: payload.candidate };
  if (payload.sdpMid !== undefined) {
    if (payload.sdpMid !== null &&
        (typeof payload.sdpMid !== "string" || payload.sdpMid.length > 256)) return null;
    clean.sdpMid = payload.sdpMid;
  }
  if (payload.sdpMLineIndex !== undefined) {
    if (payload.sdpMLineIndex !== null &&
        (typeof payload.sdpMLineIndex !== "number" ||
         !Number.isInteger(payload.sdpMLineIndex) || payload.sdpMLineIndex < 0)) return null;
    clean.sdpMLineIndex = payload.sdpMLineIndex;
  }
  if (payload.usernameFragment !== undefined) {
    if (payload.usernameFragment !== null &&
        (typeof payload.usernameFragment !== "string" ||
         payload.usernameFragment.length > 256)) return null;
    clean.usernameFragment = payload.usernameFragment;
  }
  return clean;
}

// 独立通话页（静态 HTML，无家庭数据；页内 /api/calls* 接口仍需令牌 + chat gating）。
// 网页 iframe 与 APK WebView 都加载这一页，参数见 backend/callPage.ts。
app.get("/api/call.html", (_req, res) => {
  res
    .status(200)
    .setHeader("Cache-Control", "no-store")
    .setHeader("X-Content-Type-Options", "nosniff")
    .setHeader("Referrer-Policy", "no-referrer")
    .setHeader("Content-Security-Policy", "frame-ancestors 'self'")
    .type("text/html; charset=utf-8")
    .send(CALL_PAGE_HTML);
});

/**
 * 提醒解析：先规则引擎；没听懂（ask_time/not_reminder）且配了 Worker AI 时
 * 让 AI 增强理解，AI 结果严格校验后才用，失败回退规则结果并标 ai_used。
 */
async function parseWithAiFallback(text: string) {
  const rule = parseReminderText(text);
  if (rule.action === "create" || rule.action === "postpone" || rule.action === "cancel") {
    return { result: rule, ai_used: false };
  }
  const cfg = loadWorkerAiConfig(DATA_DIR);
  if (!workerAiReady(cfg)) return { result: rule, ai_used: false };
  const ai = await aiParseReminder(
    cfg,
    text,
    authStore.listFamily().map((m) => m.user),
  );
  return ai ? { result: ai, ai_used: true } : { result: rule, ai_used: false };
}

app.post(
  "/api/parse",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const text = requireStr(data, "text", 1000, true)!;
    const { result, ai_used } = await parseWithAiFallback(text);
    res.json({ ok: true, result, ai_used });
  }),
);

// Worker AI 配置（仅管理员）：GET 脱敏状态，POST 保存（token 留空保留已存）
app.get(
  "/api/admin/worker-ai",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    res.json({ ok: true, worker_ai: workerAiPublicStatus(loadWorkerAiConfig(DATA_DIR)) });
  }),
);

app.post(
  "/api/admin/worker-ai",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    let cfg;
    try {
      cfg = validateWorkerAiInput(asBodyObj(req), loadWorkerAiConfig(DATA_DIR));
    } catch (err) {
      throw new BadRequest(err instanceof Error ? err.message : "invalid_worker_ai");
    }
    saveWorkerAiConfig(DATA_DIR, cfg);
    auditStore.log(
      "save_worker_ai",
      device.id,
      device.user,
      `保存 Worker AI 配置：${cfg.enabled ? "启用" : "停用"}，模型 ${cfg.model}`,
    );
    res.json({ ok: true, worker_ai: workerAiPublicStatus(cfg) });
  }),
);

// AI 聊天助手（需已配置 Worker AI；未配置明确 503，不假装回答）
app.post(
  "/api/ai/chat",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const text = requireStr(asBodyObj(req), "text", 1000, true)!;
    const cfg = loadWorkerAiConfig(DATA_DIR);
    if (!workerAiReady(cfg)) {
      res.status(503).json({
        ok: false,
        error: "worker_ai_not_configured",
        message: "AI 助手还没配置：请管理员在设置里填 Cloudflare Workers AI 的账号和令牌",
      });
      return;
    }
    if (!allowRate("ai_chat", device.id, 20, 60_000)) {
      rateLimited(res);
      return;
    }
    const answer = await aiChat(cfg, text);
    if (!answer) {
      res.status(502).json({
        ok: false,
        error: "worker_ai_failed",
        message: "AI 助手暂时连不上（网络或额度问题），请稍后再试",
      });
      return;
    }
    res.json({ ok: true, answer });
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
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const text = requireStr(data, "text", 1000);
    const parsed = text ? (await parseWithAiFallback(text)).result : null;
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
    // advance_minutes / repeat_until：请求显式传了以请求为准，否则透传解析结果
    const advanceMinutes = validateAdvanceMinutes(
      data.advance_minutes !== undefined ? data.advance_minutes : parsed?.advance_minutes,
    );
    const repeatUntil = validateRepeatUntil(
      data.repeat_until !== undefined ? data.repeat_until : parsed?.repeat_until,
    );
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
      advanceMinutes,
      repeatUntil,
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
    advance_minutes?: number;
    repeat_until?: string | null;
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
  if (data.advance_minutes !== undefined) {
    patch.advance_minutes = validateAdvanceMinutes(data.advance_minutes);
  }
  if (data.repeat_until !== undefined) {
    patch.repeat_until = validateRepeatUntil(data.repeat_until);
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

// 软件授权（离线校验）：状态已登录可见，激活/停用仅管理员
app.get("/api/license/status", wrap((req, res) => {
  const device = requireAuth(req, res);
  if (!device) return;
  res.json({ ok: true, license: licenseStore.status(authStore.listFamily().length) });
}));
app.post("/api/license/activate", wrap((req, res) => {
  const device = requireAuth(req, res);
  if (!device || !requireAdmin(device, res)) return;
  if (!allowRate("license_activate", device.id, 20, 600_000)) {
    rateLimited(res);
    return;
  }
  const code = requireStr(asBodyObj(req), "code", 4096, true)!.trim();
  const err = licenseStore.activate(code);
  if (err) {
    const messages: Record<string, string> = {
      license_not_enabled: "本机未启用授权校验（未配置公钥），无需激活",
      invalid_license_code: "授权码无效，请核对后重试",
      license_expired: "授权码已过期，请联系卖方续期",
    };
    res.status(400).json({ ok: false, error: err, message: messages[err] || "授权码无效" });
    return;
  }
  const st = licenseStore.status(authStore.listFamily().length);
  auditStore.log("license_activate", device.id, device.user, `激活授权：${st.licensee}（${st.plan}，上限 ${st.max_devices} 台）`);
  res.json({ ok: true, license: st });
}));
app.delete("/api/license", wrap((req, res) => {
  const device = requireAuth(req, res);
  if (!device || !requireAdmin(device, res)) return;
  licenseStore.deactivate();
  auditStore.log("license_deactivate", device.id, device.user, "停用软件授权");
  res.json({ ok: true, license: licenseStore.status(authStore.listFamily().length) });
}));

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
    res.json({
      ok: true,
      backups: stateFile.listBackups(),
      auto_backup: {
        interval_hours: AUTO_BACKUP_HOURS,
        keep: AUTO_BACKUP_KEEP,
        enabled: AUTO_BACKUP_HOURS > 0,
      },
    });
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
      nasStore.replaceFromSnapshot(snapshot.nas as NasSnapshot | undefined);
      savedConfig = snapshot.config;
    } finally {
      batchSaving = false;
    }
    // 恢复的是旧备份时同样补 target_device_id（落盘失败会抛 persist_failed）
    migrateLegacyReminderTargets();
    fileTickets.clear();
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

// ---------- NAS 服务：文件共享 / 相册 / 影视 / 保险箱 / 智能家居 / 下载机 ----------
// 鉴权与服务 gating 由上面的中间件统一处理；这里再做归属/角色校验。

const UPLOAD_LIMITS: Record<FileCategory, number> = {
  files: 512 * 1024 * 1024,
  album: 50 * 1024 * 1024,
  media: 2 * 1024 * 1024 * 1024,
  downloads: 0,
};

function publicFile(f: ReturnType<NasStore["listFiles"]>[number]) {
  return {
    id: f.id,
    category: f.category,
    name: f.name,
    size: f.size,
    mime: f.mime,
    owner_device_id: f.owner_device_id,
    owner_name: f.owner_name,
    created_at: f.created_at,
    scanned: f.scanned === true,
  };
}

/**
 * 流式上传：原始请求体直写临时文件（调用方已校验类型/声明大小），
 * 超限立即中断。返回已收字节数与是否超限；中断/出错抛错，临时文件由调用方删。
 * 落盘文件名服务端随机生成（NasStore.registerUploadedFile），防路径穿越。
 */
async function streamUploadToTmp(
  req: Request,
  tmpPath: string,
  limit: number,
): Promise<{ received: number; tooLarge: boolean }> {
  let received = 0;
  let tooLarge = false;
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
    req.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > limit) {
        tooLarge = true;
        req.destroy();
        out.destroy();
        resolve();
      }
    });
    req.pipe(out);
    out.on("finish", resolve);
    out.on("error", reject);
    req.on("error", (e) => {
      if (tooLarge) resolve();
      else reject(e);
    });
    req.on("aborted", () => reject(new Error("upload_aborted")));
  });
  return { received, tooLarge };
}

function handleUpload(category: FileCategory) {
  return wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const rawName = typeof req.query.name === "string" ? req.query.name : "";
    const displayName = sanitizeDisplayName(rawName);
    const ext = path.extname(displayName).toLowerCase();
    if (category === "album" && !IMAGE_EXTS.has(ext)) {
      res.status(400).json({ ok: false, error: "not_an_image", message: "相册只接受图片文件" });
      req.resume();
      return;
    }
    if (category === "media" && !VIDEO_EXTS.has(ext)) {
      res.status(400).json({ ok: false, error: "not_a_video", message: "影视库只接受视频文件" });
      req.resume();
      return;
    }
    if (!allowRate(`upload_${category}`, device.id, 60, 3600_000)) {
      rateLimited(res);
      req.resume();
      return;
    }
    const limit = UPLOAD_LIMITS[category];
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      res.status(413).json({
        ok: false, error: "file_too_large",
        message: `文件超过上限 ${Math.round(limit / 1024 / 1024)}MB`,
      });
      req.resume();
      return;
    }
    const tmpPath = nasStore.newTmpPath(category);
    let received: number;
    let tooLarge: boolean;
    try {
      ({ received, tooLarge } = await streamUploadToTmp(req, tmpPath, limit));
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      if (!res.headersSent) {
        res.status(400).json({ ok: false, error: "upload_failed", message: "上传中断，请重试" });
      }
      return;
    }
    if (tooLarge) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      if (!res.headersSent) {
        res.status(413).json({
          ok: false, error: "file_too_large",
          message: `文件超过上限 ${Math.round(limit / 1024 / 1024)}MB`,
        });
      }
      return;
    }
    if (received === 0) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      res.status(400).json({ ok: false, error: "empty_file", message: "文件是空的" });
      return;
    }
    const rec = nasStore.registerUploadedFile(
      category, displayName, tmpPath, received, device.id, device.user,
    );
    auditStore.log(
      `upload_${category}`, device.id, device.user,
      `上传到${SERVICES[category === "files" ? "files" : category].name}：${displayName}`,
    );
    res.status(201).json({ ok: true, file: publicFile(rec) });
  });
}

const CHAT_ATTACHMENT_LIMIT = 10 * 1024 * 1024;

// 聊天附件上传：原始流，图片（jpg/png/gif/webp）或音频（wav/mp3/m4a/ogg），≤10MB。
// 存 NasStore files 类别，但 gating 走 chat 服务（不要求 files 服务启用），
// 下载走 /api/chat/attachments/:id/download 的消息可见性校验，不走文件共享列表权限。
app.post(
  "/api/chat/attachments",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const rawName = typeof req.query.name === "string" ? req.query.name : "";
    const displayName = sanitizeDisplayName(rawName);
    const ext = path.extname(displayName).toLowerCase();
    if (!CHAT_IMAGE_EXTS.has(ext) && !CHAT_AUDIO_EXTS.has(ext)) {
      res.status(400).json({
        ok: false,
        error: "unsupported_attachment_type",
        message: "聊天附件只接受图片（jpg/png/gif/webp）或语音（wav/mp3/m4a/ogg）",
      });
      req.resume();
      return;
    }
    if (!allowRate("upload_chat_attachment", device.id, 60, 3600_000)) {
      rateLimited(res);
      req.resume();
      return;
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > CHAT_ATTACHMENT_LIMIT) {
      res.status(413).json({
        ok: false, error: "file_too_large", message: "附件超过上限 10MB",
      });
      req.resume();
      return;
    }
    const tmpPath = nasStore.newTmpPath("files");
    let received: number;
    let tooLarge: boolean;
    try {
      ({ received, tooLarge } = await streamUploadToTmp(req, tmpPath, CHAT_ATTACHMENT_LIMIT));
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      if (!res.headersSent) {
        res.status(400).json({ ok: false, error: "upload_failed", message: "上传中断，请重试" });
      }
      return;
    }
    if (tooLarge) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      if (!res.headersSent) {
        res.status(413).json({
          ok: false, error: "file_too_large", message: "附件超过上限 10MB",
        });
      }
      return;
    }
    if (received === 0) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      res.status(400).json({ ok: false, error: "empty_file", message: "文件是空的" });
      return;
    }
    const rec = nasStore.registerUploadedFile(
      "files", displayName, tmpPath, received, device.id, device.user,
      { chatAttachment: true },
    );
    auditStore.log(
      "upload_chat_attachment", device.id, device.user, `上传聊天附件：${displayName}`,
    );
    res.status(201).json({
      ok: true,
      file: { id: rec.id, name: rec.name, size: rec.size, mime: rec.mime },
    });
  }),
);

/**
 * 文件流式输出：支持 Range（视频拖动进度、断点续传/语音拖动）。
 * 主动网页文件（html/svg/js 等）强制 attachment + octet-stream，防同源脚本执行。
 */
function serveFile(
  req: Request,
  res: Response,
  rec: ReturnType<NasStore["getFile"]> & object,
  wantInlineRequested: boolean,
): void {
  const full = nasStore.resolveFilePath(rec);
  if (!full) {
    res.status(404).json({ ok: false, error: "file_not_found", message: "文件不在小主机上了" });
    return;
  }
  const stat = fs.statSync(full);
  const ext = path.extname(rec.name).toLowerCase();
  const isActiveWeb = ACTIVE_WEB_EXTS.has(ext);
  const wantInline = !isActiveWeb && wantInlineRequested;
  res.setHeader("Content-Type", isActiveWeb ? "application/octet-stream" : rec.mime);
  res.setHeader(
    "Content-Disposition",
    `${wantInline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(rec.name)}`,
  );
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (wantInline) {
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; media-src 'self'");
  }
  res.setHeader("Referrer-Policy", "no-referrer");
  const range = req.headers.range;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] !== "" || m[2] !== "")) {
    let start: number;
    let end: number;
    if (m[1] === "") {
      const suffix = Number.parseInt(m[2], 10);
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = Number.parseInt(m[1], 10);
      end = m[2] === "" ? stat.size - 1 : Math.min(Number.parseInt(m[2], 10), stat.size - 1);
    }
    if (start > end || start >= stat.size) {
      res.setHeader("Content-Range", `bytes */${stat.size}`);
      res.status(416).json({ ok: false, error: "range_not_satisfiable" });
      return;
    }
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
    res.setHeader("Content-Length", end - start + 1);
    fs.createReadStream(full, { start, end }).pipe(res);
    return;
  }
  res.setHeader("Content-Length", stat.size);
  fs.createReadStream(full).pipe(res);
}

/** 下载/在线播放：支持 Range，支持短时单文件票据。 */
function handleFileDownload(category: FileCategory) {
  return wrap((req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    const hasValidTicket =
      Number.isInteger(id) && verifyFileTicket(req.query.ticket, category, id);
    if (!hasValidTicket) {
      const device = requireAuth(req, res);
      if (!device) return;
    }
    const rec = Number.isInteger(id) ? nasStore.getFile(id) : null;
    if (!rec || rec.category !== category || (category === "files" && isChatAttachment(rec))) {
      res.status(404).json({ ok: false, error: "file_not_found" });
      return;
    }
    const inline =
      category !== "files" &&
      category !== "downloads";
    const wantInline = inline || (category === "files" && req.query.inline === "1");
    serveFile(req, res, rec, wantInline);
  });
}

// 聊天附件下载：仅上传者本人，或附件被当前设备可见消息引用时可下载
// （群聊全员、私聊仅双方，管理员对私聊附件也不可见除非是参与者）。
// 删消息不删附件实体：消息删了引用消失，他人随即不可下载，上传者本人仍可。
app.get(
  "/api/chat/attachments/:id/download",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getFile(id) : null;
    if (!rec || rec.category !== "files") {
      res.status(404).json({ ok: false, error: "file_not_found" });
      return;
    }
    const isUploader = rec.owner_device_id === device.id;
    if (!isUploader && !chatStore.attachmentVisibleTo(rec.id, device.id)) {
      res.status(403).json({
        ok: false, error: "forbidden", message: "这个附件不是发给你的",
      });
      return;
    }
    serveFile(req, res, rec, true);
  }),
);

function handleFileDelete(category: FileCategory) {
  return wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getFile(id) : null;
    if (!rec || rec.category !== category || (category === "files" && isChatAttachment(rec))) {
      res.status(404).json({ ok: false, error: "file_not_found" });
      return;
    }
    // 本人上传的本人可删；扫描/系统来源与他人文件只有管理员可删
    if (device.role !== "admin" && rec.owner_device_id !== device.id) {
      res.status(403).json({
        ok: false, error: "forbidden", message: "只能删除自己上传的文件",
      });
      return;
    }
    nasStore.deleteFile(id);
    revokeFileTicketsForFile(category, id);
    auditStore.log(`delete_${category}`, device.id, device.user, `删除文件：${rec.name}`);
    res.json({ ok: true, deleted: id });
  });
}

for (const category of ["files", "album", "media"] as FileCategory[]) {
  app.get(
    `/api/${category}`,
    wrap((req, res) => {
      const device = requireAuth(req, res);
      if (!device) return;
      if (category === "media") nasStore.scanMediaDir();
      const rawFiles = nasStore.listFiles(category);
      const visibleFiles = category === "files"
        ? rawFiles.filter((f) => !isChatAttachment(f))
        : rawFiles;
      const totalBytes = category === "files"
        ? visibleFiles.reduce((sum, f) => sum + f.size, 0)
        : nasStore.totalBytes(category);
      res.json({
        ok: true,
        files: visibleFiles.map(publicFile),
        total_bytes: totalBytes,
      });
    }),
  );
  app.post(`/api/${category}/upload`, handleUpload(category));
  app.post(
    `/api/${category}/:id/ticket`,
    wrap((req, res) => {
      const device = requireAuth(req, res);
      if (!device) return;
      const id = Number.parseInt(String(req.params.id), 10);
      const rec = Number.isInteger(id) ? nasStore.getFile(id) : null;
      if (!rec || rec.category !== category || (category === "files" && isChatAttachment(rec))) {
        res.status(404).json({ ok: false, error: "file_not_found" });
        return;
      }
      const ticket = issueFileTicket(category, id, device.id);
      res.json({ ok: true, ticket, expires_in_sec: Math.floor(FILE_TICKET_TTL_MS / 1000) });
    }),
  );
  app.get(`/api/${category}/:id/download`, handleFileDownload(category));
  app.delete(`/api/${category}/:id`, handleFileDelete(category));
}

// 已启用服务清单（成员可读，客户端据此显示入口；不含主机信息）
app.get(
  "/api/services",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({
      ok: true,
      enabled: enabledServices(),
      catalog: Object.fromEntries(
        Object.entries(SERVICES).map(([k, v]) => [k, { name: v.name, implemented: v.implemented }]),
      ),
    });
  }),
);

// ---------- 密码保险箱 ----------
// 主密码只在请求里出现一次，服务端 scrypt 派生密钥、条目 AES-256-GCM
// 加密落盘；解锁会话令牌走 X-Vault-Session 头，30 分钟滑动过期。

function vaultToken(req: Request): string {
  const v = req.headers["x-vault-session"];
  return typeof v === "string" ? v : "";
}

function vaultLocked(res: Response): void {
  res.status(423).json({
    ok: false, error: "vault_locked", message: "保险箱未解锁，请先输入主密码",
  });
}

app.get(
  "/api/vault/status",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({
      ok: true,
      initialized: nasStore.vaultInitialized(),
      unlocked: nasStore.vaultSessionValid(vaultToken(req), device.id),
    });
  }),
);

app.post(
  "/api/vault/init",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    if (!allowRate("vault_init", device.id, 5, 600_000)) {
      rateLimited(res);
      return;
    }
    const data = asBodyObj(req);
    const master = requireStr(data, "master_password", 200, true)!;
    if (master.length < 8) {
      res.status(400).json({
        ok: false, error: "master_too_short", message: "主密码至少 8 位",
      });
      return;
    }
    if (!nasStore.initVault(master)) {
      res.status(409).json({
        ok: false, error: "vault_already_initialized",
        message: "保险箱已设置主密码，改主密码请用改密接口",
      });
      return;
    }
    auditStore.log("vault_init", device.id, device.user, "设置保险箱主密码");
    const token = nasStore.unlockVault(master, device.id);
    res.status(201).json({ ok: true, vault_session: token });
  }),
);

app.post(
  "/api/vault/unlock",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    if (!allowRate("vault_unlock", device.id, 10, 300_000)) {
      rateLimited(res);
      return;
    }
    const data = asBodyObj(req);
    const master = requireStr(data, "master_password", 200, true)!;
    if (!nasStore.vaultInitialized()) {
      res.status(409).json({
        ok: false, error: "vault_not_initialized",
        message: "保险箱还没设置主密码，请管理员先设置",
      });
      return;
    }
    const token = nasStore.unlockVault(master, device.id);
    if (!token) {
      res.status(401).json({
        ok: false, error: "wrong_master_password", message: "主密码不对",
      });
      return;
    }
    res.json({ ok: true, vault_session: token });
  }),
);

app.post(
  "/api/vault/lock",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    nasStore.lockVault(vaultToken(req));
    res.json({ ok: true });
  }),
);

app.post(
  "/api/vault/change-master",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    if (!allowRate("vault_change_master", device.id, 5, 300_000)) {
      rateLimited(res);
      return;
    }
    const data = asBodyObj(req);
    const oldMaster = requireStr(data, "old_master_password", 200, true)!;
    const newMaster = requireStr(data, "new_master_password", 200, true)!;
    if (newMaster.length < 8) {
      res.status(400).json({
        ok: false, error: "master_too_short", message: "新主密码至少 8 位",
      });
      return;
    }
    if (!nasStore.changeMasterPassword(oldMaster, newMaster)) {
      res.status(401).json({
        ok: false, error: "wrong_master_password", message: "原主密码不对",
      });
      return;
    }
    auditStore.log("vault_change_master", device.id, device.user, "修改保险箱主密码");
    res.json({ ok: true, message: "主密码已修改，请重新解锁" });
  }),
);

app.get(
  "/api/vault/entries",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const entries = nasStore.listVaultEntries(vaultToken(req), device.id);
    if (entries === null) {
      vaultLocked(res);
      return;
    }
    res.json({ ok: true, entries });
  }),
);

function parseVaultEntryBody(data: Record<string, unknown>) {
  return {
    title: requireStr(data, "title", 200, true)!.trim(),
    username: (requireStr(data, "username", 200) || "").trim(),
    password: requireStr(data, "password", 1000) || "",
    url: (requireStr(data, "url", 500) || "").trim(),
    note: requireStr(data, "note", 2000) || "",
  };
}

app.post(
  "/api/vault/entries",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const entry = parseVaultEntryBody(asBodyObj(req));
    if (!entry.title) throw new BadRequest("title_required");
    const id = nasStore.saveVaultEntry(vaultToken(req), device.id, entry);
    if (id === "locked") {
      vaultLocked(res);
      return;
    }
    auditStore.log("vault_add_entry", device.id, device.user, "保险箱新增条目");
    res.status(201).json({ ok: true, id });
  }),
);

app.get(
  "/api/vault/entries/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const entry = Number.isInteger(id)
      ? nasStore.getVaultEntry(vaultToken(req), device.id, id)
      : null;
    if (entry === "locked") {
      vaultLocked(res);
      return;
    }
    if (!entry) {
      res.status(404).json({ ok: false, error: "entry_not_found" });
      return;
    }
    res.json({ ok: true, entry });
  }),
);

app.put(
  "/api/vault/entries/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const entry = parseVaultEntryBody(asBodyObj(req));
    if (!entry.title) throw new BadRequest("title_required");
    const saved = Number.isInteger(id)
      ? nasStore.saveVaultEntry(vaultToken(req), device.id, entry, id)
      : null;
    if (saved === "locked") {
      vaultLocked(res);
      return;
    }
    if (saved === null) {
      res.status(404).json({ ok: false, error: "entry_not_found" });
      return;
    }
    auditStore.log("vault_update_entry", device.id, device.user, "保险箱修改条目");
    res.json({ ok: true, id: saved });
  }),
);

app.delete(
  "/api/vault/entries/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const deleted = Number.isInteger(id)
      ? nasStore.deleteVaultEntry(vaultToken(req), device.id, id)
      : false;
    if (deleted === "locked") {
      vaultLocked(res);
      return;
    }
    if (!deleted) {
      res.status(404).json({ ok: false, error: "entry_not_found" });
      return;
    }
    auditStore.log("vault_delete_entry", device.id, device.user, `保险箱删除条目 #${id}`);
    res.json({ ok: true, deleted: id });
  }),
);

// ---------- 智能家居 ----------
// 设备由管理员添加（模拟设备或局域网 HTTP 设备开关 URL），成员可开关。
// HTTP 设备 URL 是管理员显式配置的局域网地址，这是功能本身；只允许
// http/https、不带账号密码、5 秒超时，成员不能新增设备防 SSRF 滥用。

function validateSmartUrl(value: unknown, key: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 1000) throw new BadRequest(`invalid_${key}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequest(`invalid_${key}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BadRequest(`invalid_${key}`);
  }
  if (url.username || url.password) throw new BadRequest(`invalid_${key}`);
  return url.toString();
}

app.get(
  "/api/smarthome/devices",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({ ok: true, devices: nasStore.listSmartDevices() });
  }),
);

app.post(
  "/api/smarthome/devices",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const data = asBodyObj(req);
    const name = requireStr(data, "name", 100, true)!.trim();
    if (!name) throw new BadRequest("name_required");
    const onUrl = validateSmartUrl(data.on_url, "on_url");
    const offUrl = validateSmartUrl(data.off_url, "off_url");
    const method = data.method === "POST" ? "POST" : "GET";
    const rec = nasStore.addSmartDevice({ name, onUrl, offUrl, method });
    auditStore.log(
      "smarthome_add", device.id, device.user,
      `添加智能设备：${name}（${rec.kind === "http" ? "HTTP 设备" : "模拟设备"}）`,
    );
    res.status(201).json({ ok: true, device: rec });
  }),
);

app.patch(
  "/api/smarthome/devices/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const existing = Number.isInteger(id) ? nasStore.getSmartDevice(id) : null;
    if (!existing) {
      res.status(404).json({ ok: false, error: "device_not_found" });
      return;
    }
    const data = asBodyObj(req);
    const patch: {
      name?: string;
      onUrl?: string | null;
      offUrl?: string | null;
      method?: "GET" | "POST";
    } = {};
    if (data.name !== undefined) {
      const name = requireStr(data, "name", 100, true)!.trim();
      if (!name) throw new BadRequest("name_required");
      patch.name = name;
    }
    if (data.on_url !== undefined) patch.onUrl = validateSmartUrl(data.on_url, "on_url");
    if (data.off_url !== undefined) patch.offUrl = validateSmartUrl(data.off_url, "off_url");
    if (data.method !== undefined) {
      if (data.method !== "GET" && data.method !== "POST") throw new BadRequest("invalid_method");
      patch.method = data.method;
    }
    const updated = nasStore.updateSmartDevice(id, patch);
    auditStore.log("smarthome_update", device.id, device.user, `修改智能设备：${updated?.name ?? existing.name}`);
    res.json({ ok: true, device: updated });
  }),
);

app.delete(
  "/api/smarthome/devices/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device || !requireAdmin(device, res)) return;
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || !nasStore.deleteSmartDevice(id)) {
      res.status(404).json({ ok: false, error: "device_not_found" });
      return;
    }
    auditStore.log("smarthome_delete", device.id, device.user, `删除智能设备 #${id}`);
    res.json({ ok: true, deleted: id });
  }),
);

app.post(
  "/api/smarthome/devices/:id/switch",
  wrap(async (req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getSmartDevice(id) : null;
    if (!rec) {
      res.status(404).json({ ok: false, error: "device_not_found" });
      return;
    }
    const data = asBodyObj(req);
    if (data.state !== "on" && data.state !== "off") throw new BadRequest("invalid_state");
    const state = data.state as "on" | "off";
    if (!allowRate("smarthome_switch", device.id, 60, 60_000)) {
      rateLimited(res);
      return;
    }
    const url = state === "on" ? rec.on_url : rec.off_url;
    if (rec.kind === "http" && url) {
      try {
        await callSmartDevice(url, rec.method);
      } catch (err) {
        const message = err instanceof Error ? err.message : "设备控制失败";
        nasStore.setSmartState(id, "unknown", message);
        res.status(502).json({ ok: false, error: "device_unreachable", message });
        return;
      }
    }
    nasStore.setSmartState(id, state, null);
    auditStore.log(
      "smarthome_switch", device.id, device.user,
      `${state === "on" ? "打开" : "关闭"}智能设备：${rec.name}`,
    );
    res.json({ ok: true, device: nasStore.getSmartDevice(id) });
  }),
);

// ---------- 下载机 ----------

app.get(
  "/api/downloads",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({ ok: true, downloads: nasStore.listDownloads() });
  }),
);

app.post(
  "/api/downloads",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const rawUrl = requireStr(data, "url", 2000, true)!.trim();
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new BadRequest("invalid_url");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      res.status(400).json({
        ok: false, error: "invalid_url", message: "只允许 http/https 链接",
      });
      return;
    }
    if (!allowRate("download_create", device.id, 20, 3600_000)) {
      rateLimited(res);
      return;
    }
    if (nasStore.activeDownloadCount() >= MAX_CONCURRENT_DOWNLOADS) {
      res.status(429).json({
        ok: false,
        error: "too_many_downloads",
        message: `同时最多 ${MAX_CONCURRENT_DOWNLOADS} 个下载任务，请等当前任务完成或先取消一个`,
      });
      return;
    }
    const fromPath = sanitizeDisplayName(decodeURIComponent(url.pathname.split("/").pop() || ""));
    const name = sanitizeDisplayName(
      (requireStr(data, "name", 200) || "").trim() || fromPath || "下载文件",
    );
    const rec = nasStore.startDownload(rawUrl, name, device.id, device.user);
    auditStore.log("download_create", device.id, device.user, `新建下载：${name}`);
    res.status(201).json({ ok: true, download: rec });
  }),
);

app.post(
  "/api/downloads/:id/cancel",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getDownload(id) : null;
    if (!rec) {
      res.status(404).json({ ok: false, error: "download_not_found" });
      return;
    }
    if (device.role !== "admin" && rec.owner_device_id !== device.id) {
      res.status(403).json({ ok: false, error: "forbidden", message: "只能取消自己的下载" });
      return;
    }
    if (!nasStore.cancelDownload(id)) {
      res.status(409).json({ ok: false, error: "not_downloading", message: "这个下载不在进行中" });
      return;
    }
    res.json({ ok: true, download: nasStore.getDownload(id) });
  }),
);

app.delete(
  "/api/downloads/:id",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getDownload(id) : null;
    if (!rec) {
      res.status(404).json({ ok: false, error: "download_not_found" });
      return;
    }
    if (device.role !== "admin" && rec.owner_device_id !== device.id) {
      res.status(403).json({ ok: false, error: "forbidden", message: "只能删除自己的下载" });
      return;
    }
    if (rec.file_id !== null) revokeFileTicketsForFile("downloads", rec.file_id);
    nasStore.deleteDownload(id);
    auditStore.log("download_delete", device.id, device.user, `删除下载：${rec.name}`);
    res.json({ ok: true, deleted: id });
  }),
);

app.post(
  "/api/downloads/:id/ticket",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getDownload(id) : null;
    if (!rec || rec.status !== "done" || rec.file_id === null) {
      res.status(404).json({ ok: false, error: "download_not_ready", message: "下载还没完成" });
      return;
    }
    const ticket = issueFileTicket("downloads", rec.file_id, device.id);
    res.json({ ok: true, ticket, expires_in_sec: Math.floor(FILE_TICKET_TTL_MS / 1000) });
  }),
);

app.get(
  "/api/downloads/:id/file",
  wrap((req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    const rec = Number.isInteger(id) ? nasStore.getDownload(id) : null;
    const hasValidTicket =
      rec && rec.status === "done" && rec.file_id !== null &&
      verifyFileTicket(req.query.ticket, "downloads", rec.file_id);
    if (!hasValidTicket) {
      const device = requireAuth(req, res);
      if (!device) return;
    }
    if (!rec || rec.status !== "done" || rec.file_id === null) {
      res.status(404).json({ ok: false, error: "download_not_ready", message: "下载还没完成" });
      return;
    }
    // 复用文件下载逻辑（Range/附件头）：把 file_id 塞回 params
    req.params.id = String(rec.file_id);
    handleFileDownload("downloads")(req, res);
  }),
);

app.use("/api", (_req, res) => {
  res.status(404).json({ ok: false, error: "not_found" });
});

const AUTO_BACKUP_HOURS = Math.max(0, Number.parseFloat(process.env.AUTO_BACKUP_HOURS || "24") || 0);
const AUTO_BACKUP_KEEP = Math.min(100, Math.max(1, Number.parseInt(process.env.AUTO_BACKUP_KEEP || "14", 10) || 14));
function runMaintenance(): void {
  try {
    const removed = reminderStore.pruneOldFinished();
    if (removed > 0) console.log(`[maintenance] 清理 ${removed} 条过期已完成/已取消提醒`);
  } catch (err) { console.error("[maintenance] 提醒清理失败:", err); }
  if (AUTO_BACKUP_HOURS <= 0) return;
  try {
    const backups = stateFile.listBackups();
    const autoBackups = backups.filter((b) => /-auto\d*\.json$/.test(b.name));
    const latestAuto = autoBackups.reduce(
      (max, b) => Math.max(max, Date.parse(b.created_at) || 0),
      0,
    );
    if (Date.now() - latestAuto >= AUTO_BACKUP_HOURS * 3600_000) {
      const backup = stateFile.createBackup(
        currentStateSnapshot(),
        "auto",
        Math.max(20, AUTO_BACKUP_KEEP + 6),
      );
      console.log(`[maintenance] 自动备份 ${backup.name}`);
      const autos = stateFile.listBackups().filter((b) => /-auto\d*\.json$/.test(b.name));
      for (const old of autos.slice(AUTO_BACKUP_KEEP)) stateFile.deleteBackup(old.name);
    }
  } catch (err) { console.error("[maintenance] 自动备份失败:", err); }
}
runMaintenance();
setInterval(runMaintenance, 3600_000).unref();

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
  app.listen(PORT, "0.0.0.0", (err?: Error) => {
    if (err) {
      console.error(`服务启动失败（端口 ${PORT}）:`, err);
      process.exit(1);
    }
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
