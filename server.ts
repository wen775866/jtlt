/**
 * 家庭AI管家 Express 后端服务（由原 server/app.py 迁移至 Node.js + TypeScript）。
 * 端口：process.env.PORT || 3000，绑定 0.0.0.0。
 * 鉴权：除 POST /api/pair 外，所有 /api/* 均须带 Authorization: Bearer <令牌>。
 */
import express from "express";
import type { NextFunction, Request, Response } from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";

import { parseReminderText } from "./backend/parser.ts";
import { ChatStore, ReminderStore } from "./backend/store.ts";
import type { ChatSnapshot, ReminderSnapshot } from "./backend/store.ts";
import { AuthStore } from "./backend/auth.ts";
import type { AuthSnapshot } from "./backend/auth.ts";
import { JsonStateFile } from "./backend/persist.ts";
import { detectSystem, recommendServices } from "./backend/systemInfo.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
const MAX_BODY_BYTES = 1024 * 1024;
const ASR_AUDIO_DIR = process.env.ASR_AUDIO_DIR || "";
const ASR_MODEL_DIR = process.env.ASR_MODEL_DIR || "";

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
const REMINDER_STATUSES = new Set(["pending", "confirmed", "triggered", "done", "cancelled"]);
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
function saveState(): void {
  try {
    stateFile.save({
      version: 1,
      auth: authStore.snapshot(),
      reminders: reminderStore.snapshot(),
      chat: chatStore.snapshot(),
    });
  } catch (err) {
    console.error("[persist] 保存数据失败:", err);
  }
}
const reminderStore = new ReminderStore(
  savedState.reminders as ReminderSnapshot | undefined,
  saveState,
);
const authStore = new AuthStore(savedState.auth as AuthSnapshot | undefined, saveState);
const chatStore = new ChatStore(savedState.chat as ChatSnapshot | undefined, saveState);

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
  return value;
}

function validateRepeat(value: unknown): string | null {
  if (value === undefined || value === null) return null;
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

function wrap(fn: (req: Request, res: Response) => void) {
  return (req: Request, res: Response) => {
    try {
      fn(req, res);
    } catch (err) {
      if (err instanceof BadRequest) {
        res.status(err.code).json({ ok: false, error: err.errorCode });
        return;
      }
      console.error(`[error] ${req.method} ${req.path}:`, err);
      res.status(500).json({ ok: false, error: "internal_error" });
    }
  };
}

const app = express();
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

// 唯一免令牌接口：配对换令牌
app.post(
  "/api/pair",
  wrap((req, res) => {
    const data = asBodyObj(req);
    const code = requireStr(data, "code", 20, true)!.trim();
    const deviceName = (requireStr(data, "device_name", 100) || "").trim() || "手机";
    const user = (requireStr(data, "user", 50) || "").trim() || "家人";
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
    res.json({
      ok: true,
      code,
      expires_at: expires.toISOString(),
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
    if (err) {
      res.status(err === "last_admin" ? 409 : 404).json({ ok: false, error: err });
      return;
    }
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
    if (err) {
      res.status(err === "last_admin" ? 409 : 404).json({ ok: false, error: err });
      return;
    }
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
    if (err) {
      res.status(err === "last_admin" ? 409 : 404).json({ ok: false, error: err });
      return;
    }
    res.json({ ok: true, device: dev });
  }),
);

app.get(
  "/api/status",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const pendingCount =
      reminderStore.list("confirmed").length + reminderStore.list("triggered").length;
    res.json({
      ok: true,
      system: detectSystem(),
      reminders_pending: pendingCount,
      device,
    });
  }),
);

app.get(
  "/api/chat/messages",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    let sinceId: number | null = null;
    let limit = 50;
    if (req.query.since_id !== undefined) {
      const raw = String(req.query.since_id);
      if (!/^\d+$/.test(raw)) {
        throw new BadRequest("invalid_since_id");
      }
      sinceId = Number.parseInt(raw, 10);
    }
    if (req.query.limit !== undefined) {
      const raw = String(req.query.limit);
      if (!/^\d+$/.test(raw)) {
        throw new BadRequest("invalid_limit");
      }
      const parsed = Number.parseInt(raw, 10);
      if (parsed < 1 || parsed > 200) {
        throw new BadRequest("invalid_limit");
      }
      limit = parsed;
    }
    res.json({ ok: true, messages: chatStore.list(sinceId, limit) });
  }),
);

app.post(
  "/api/chat/messages",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    const text = requireStr(data, "text", 2000, true)!;
    const msg = chatStore.send(device.id, device.user, text.trim());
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
    const [msg, err] = chatStore.delete(id, device.id, device.role === "admin");
    if (err) {
      res.status(err === "forbidden" ? 403 : 404).json({ ok: false, error: err });
      return;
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
    res.json({ ok: true, reminders: reminderStore.list(status) });
  }),
);

app.get(
  "/api/reminders/due",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    res.json({ ok: true, due: reminderStore.dueForDevice(device.id) });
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
    const target = (requireStr(data, "target", 50) || "").trim() || parsed?.target || "我";
    const matterVal = requireStr(data, "matter", 500) ?? parsed?.matter ?? "";
    if (!matterVal.trim()) throw new BadRequest("matter_required");
    const triggerRaw = data.trigger_at || parsed?.trigger_at;
    if (!triggerRaw) throw new BadRequest("trigger_at_required");
    const trigger = validateTriggerAt(triggerRaw);
    const repeat = validateRepeat(data.repeat || parsed?.repeat);
    const confirmed = Boolean(data.confirmed);
    const rem = reminderStore.create(
      device.user,
      target,
      matterVal.trim(),
      trigger,
      repeat,
      confirmed,
      device.id,
    );
    res.status(201).json({ ok: true, reminder: rem, need_confirm: !confirmed });
  }),
);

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
    // ack 是本机投递确认，不在此列。
    if (action !== "ack") {
      const existing = reminderStore.get(rid);
      if (existing && device.role !== "admin") {
        const mine =
          existing.creator_device_id === device.id ||
          (existing.creator_device_id === undefined && existing.creator === device.user) ||
          existing.target === device.user;
        if (!mine) {
          res.status(403).json({
            ok: false,
            error: "forbidden",
            message: "只能操作自己创建或发给自己的提醒",
          });
          return;
        }
      }
    }

    let rem = null;
    if (action === "ack") {
      const triggerAt =
        data.trigger_at !== undefined && data.trigger_at !== null
          ? validateTriggerAt(data.trigger_at)
          : null;
      rem = reminderStore.ack(device.id, rid, triggerAt);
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
    if (!device) return;
    let mem: number | null = null;
    if (req.query.mem_gb !== undefined) {
      mem = validateMemGb(Number(req.query.mem_gb));
    }
    res.json({ ok: true, ...recommendServices(mem) });
  }),
);

app.post(
  "/api/services/recommend",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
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
    res.json({ ok: true, ...recommendServices(mem, selected) });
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
    if (!data.confirmed) {
      res.json({
        ok: false,
        need: "confirm",
        message: `确认要执行 ${action} 吗？`,
      });
      return;
    }
    res.json({ ok: true, action, status: "accepted" });
  }),
);

app.post(
  "/api/asr",
  wrap((req, res) => {
    const device = requireAuth(req, res);
    if (!device) return;
    const data = asBodyObj(req);
    requireStr(data, "audio_path", 500, true);
    if (!ASR_AUDIO_DIR) {
      res.status(503).json({
        ok: false,
        error: "audio_dir_not_configured",
        message: "语音上传目录未配置",
      });
      return;
    }
    if (!ASR_MODEL_DIR) {
      res.status(503).json({
        ok: false,
        error: "model_not_configured",
        message: "未配置语音模型：请设置 ASR_MODEL_DIR 指向 paraformer-zh-small int8 模型目录",
      });
      return;
    }
    res.status(503).json({
      ok: false,
      error: "sherpa_onnx_not_installed",
      message: "Web 环境暂未内置 sherpa-onnx 离线语音引擎，先用文字输入",
    });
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
  const isProd =
    process.env.NODE_ENV === "production" ||
    (hasDist && process.env.npm_lifecycle_event !== "dev");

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

  const initial = authStore.ensureInitialCode();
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
