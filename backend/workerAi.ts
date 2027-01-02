/**
 * Cloudflare Workers AI（可选增强）：管理员自备 Cloudflare 账号，
 * 后端用 REST 接口调用文本模型，帮规则引擎理解没听懂的提醒说法，
 * 也能当聊天助手回答。未配置/调用失败一律回退规则引擎，不假装成功。
 *
 * 配置存 DATA_DIR/worker-ai.json（权限 0600，不进 state.json、不进备份、
 * 不进仓库）；也可用环境变量 CF_AI_ACCOUNT_ID / CF_AI_API_TOKEN /
 * CF_AI_MODEL 预置（刷机配置预填）。环境变量只是种子：管理员在 APK/网页
 * 保存过一次后以配置文件为准，这样预置的 Worker AI 也能在设置里改/关。
 * API token 请用最小权限：只给 Workers AI（Account > Workers AI > Edit/Read），
 * 不要给域名/DNS 等其他权限。
 */
import fs from "node:fs";
import path from "node:path";
import type { ParseResult } from "./parser.ts";

export interface WorkerAiConfig {
  enabled: boolean;
  account_id: string;
  api_token: string;
  model: string;
}

// 默认模型可在设置里改，管理员按自己账号可用的 Workers AI 模型填写
export const SUGGESTED_MODEL = "@cf/meta/llama-3.1-8b-instruct";

const CONFIG_FILE = "worker-ai.json";

function configPath(dataDir: string): string {
  return path.join(dataDir, CONFIG_FILE);
}

function emptyConfig(): WorkerAiConfig {
  return { enabled: false, account_id: "", api_token: "", model: SUGGESTED_MODEL };
}

export function loadWorkerAiConfig(dataDir: string): WorkerAiConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(dataDir), "utf8")) as Partial<WorkerAiConfig>;
    // 管理员保存过的配置为准：刷机预置的环境变量不能盖掉设置里的改/关
    return {
      enabled: raw.enabled === true,
      account_id: typeof raw.account_id === "string" ? raw.account_id.trim() : "",
      api_token: typeof raw.api_token === "string" ? raw.api_token.trim() : "",
      model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : SUGGESTED_MODEL,
    };
  } catch {
    // 没配置文件/损坏不阻止后端启动，继续看环境变量预置
  }
  // 环境变量预置（刷机 firstboot 写入 /etc/jtlt.env 时走这里），仅作种子
  const envAccount = (process.env.CF_AI_ACCOUNT_ID || "").trim();
  const envToken = (process.env.CF_AI_API_TOKEN || "").trim();
  const envModel = (process.env.CF_AI_MODEL || "").trim();
  if (envAccount || envToken) {
    return {
      enabled: process.env.CF_AI_ENABLED !== "0",
      account_id: envAccount,
      api_token: envToken,
      model: envModel || SUGGESTED_MODEL,
    };
  }
  return emptyConfig();
}

export function saveWorkerAiConfig(dataDir: string, cfg: WorkerAiConfig): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = configPath(dataDir);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(cfg, null, 2) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* Windows/Termux 忽略 */ }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function workerAiReady(cfg: WorkerAiConfig): boolean {
  return cfg.enabled && cfg.account_id.length > 0 && cfg.api_token.length > 0 && cfg.model.length > 0;
}

/** 给管理员看的脱敏状态：永不回传 token 原文。 */
export function workerAiPublicStatus(cfg: WorkerAiConfig) {
  return {
    enabled: cfg.enabled,
    configured: cfg.account_id.length > 0 && cfg.api_token.length > 0,
    ready: workerAiReady(cfg),
    account_id: cfg.account_id,
    model: cfg.model,
    has_token: cfg.api_token.length > 0,
  };
}

export function validateWorkerAiInput(data: Record<string, unknown>, existing: WorkerAiConfig): WorkerAiConfig {
  const str = (key: string, max: number): string | undefined => {
    const v = data[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length > max) throw new Error(`invalid_${key}`);
    return v.trim();
  };
  const accountId = str("account_id", 64);
  if (accountId !== undefined && accountId !== "" && !/^[A-Za-z0-9_-]+$/.test(accountId)) {
    throw new Error("invalid_account_id");
  }
  const model = str("model", 200);
  if (model !== undefined && model !== "" && (!/^@?[A-Za-z0-9._\-/]+$/.test(model) || model.includes(".."))) {
    throw new Error("invalid_model");
  }
  // api_token 留空 = 保留已存的；传 null 或 clear_token=true = 清除
  let token = existing.api_token;
  if (data.clear_token === true || data.api_token === null) token = "";
  else {
    const t = str("api_token", 500);
    if (t) token = t;
  }
  return {
    enabled: typeof data.enabled === "boolean" ? data.enabled : existing.enabled,
    account_id: accountId !== undefined ? accountId : existing.account_id,
    api_token: token,
    model: model ? model : existing.model || SUGGESTED_MODEL,
  };
}

function apiBase(): string {
  // 测试用 mock 覆盖；生产默认 Cloudflare 官方接口
  return (process.env.WORKER_AI_API_BASE || "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
}

/** 调用 Workers AI 文本模型，成功返回回复文本，失败返回 null（调用方回退）。 */
export async function callWorkerAi(
  cfg: WorkerAiConfig,
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
  timeoutMs = 15000,
): Promise<string | null> {
  if (!workerAiReady(cfg)) return null;
  try {
    const resp = await fetch(
      `${apiBase()}/accounts/${encodeURIComponent(cfg.account_id)}/ai/run/${cfg.model}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfg.api_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ messages, max_tokens: 512 }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      success?: boolean;
      result?: { response?: unknown };
    };
    if (data.success === false) return null;
    const text = data.result?.response;
    return typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}
function toLocalIso(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * AI 增强提醒解析：只在规则引擎没听懂时调用。
 * 要求模型只输出 JSON，逐项严格校验（时间合法、事项非空、目标在家人名单内），
 * 校验不过返回 null 回退规则结果，绝不拿 AI 的瞎编直接建提醒。
 */
export async function aiParseReminder(
  cfg: WorkerAiConfig,
  text: string,
  familyNames: string[],
  now = new Date(),
): Promise<ParseResult | null> {
  const names = ["我", "全家", ...familyNames.filter((n) => n !== "我" && n !== "全家")];
  const reply = await callWorkerAi(cfg, [
    {
      role: "system",
      content:
        "你是家庭提醒解析器。把用户的话解析成提醒，只输出一个 JSON 对象，不要解释。" +
        `当前时间 ${toLocalIso(now)}（本地时间）。家人名单：${names.join("、")}。` +
        '格式：{"target":"我","matter":"吃药","trigger_at":"2027-01-03T08:00:00","repeat":null}' +
        "trigger_at 必须是未来的本地时间 YYYY-MM-DDTHH:mm:ss；repeat 只能是 null、daily、weekly、monthly。" +
        "如果这句话不是提醒、或时间实在定不下来，输出 {\"target\":null}。",
    },
    { role: "user", content: text.slice(0, 500) },
  ]);
  if (!reply) return null;
  const jsonText = reply.match(/\{[\s\S]*\}/)?.[0];
  if (!jsonText) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return null;
  }
  const target = typeof obj.target === "string" ? obj.target.trim() : "";
  const matter = typeof obj.matter === "string" ? obj.matter.trim() : "";
  const triggerRaw = typeof obj.trigger_at === "string" ? obj.trigger_at.trim() : "";
  if (!names.includes(target) || !matter || matter.length > 200) return null;
  const m = triggerRaw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const d = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6] || 0),
  );
  if (
    d.getFullYear() !== Number(m[1]) || d.getMonth() + 1 !== Number(m[2]) ||
    d.getDate() !== Number(m[3]) || d.getTime() <= now.getTime() - 60_000 ||
    d.getTime() > now.getTime() + 366 * 86400_000
  ) return null;
  const repeat = obj.repeat === "daily" || obj.repeat === "weekly" || obj.repeat === "monthly"
    ? obj.repeat
    : null;
  return {
    action: "create",
    target,
    matter,
    trigger_at: toLocalIso(d),
    repeat,
    advance_minutes: 0,
    repeat_until: null,
    need_confirm: true,
    question: null,
    raw: text,
  };
}

/** 聊天助手：回答家人问题，失败返回 null。 */
export async function aiChat(cfg: WorkerAiConfig, text: string): Promise<string | null> {
  return callWorkerAi(cfg, [
    {
      role: "system",
      content: "你是家庭 AI 管家助手，用简体中文简短回答，适合老人看。不知道就直说不知道。",
    },
    { role: "user", content: text.slice(0, 1000) },
  ]);
}
