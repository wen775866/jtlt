/**
 * 家庭小主机后端 API 客户端（由 ButlerApi.kt 迁移至 Web fetch + localStorage）。
 */

export interface ApiResult<T = Record<string, unknown>> {
  data: (T & { ok?: boolean; error?: string; message?: string; need?: string; question?: string }) | null;
  error: string | null;
}

export interface BindingPrefs {
  base_url: string;
  token: string;
  user: string;
  role: string;
  device_id: number;
}

const STORAGE_KEY = "butler_prefs_v1";

export function loadPrefs(): BindingPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { base_url: "", token: "", user: "", role: "", device_id: 0 };
    const parsed = JSON.parse(raw) as Partial<BindingPrefs>;
    return {
      base_url: typeof parsed.base_url === "string" ? parsed.base_url : "",
      token: typeof parsed.token === "string" ? parsed.token : "",
      user: typeof parsed.user === "string" ? parsed.user : "",
      role: typeof parsed.role === "string" ? parsed.role : "",
      device_id: typeof parsed.device_id === "number" ? parsed.device_id : 0,
    };
  } catch {
    return { base_url: "", token: "", user: "", role: "", device_id: 0 };
  }
}

export function savePrefs(prefs: Partial<BindingPrefs>): BindingPrefs {
  const next = { ...loadPrefs(), ...prefs };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function clearPrefs(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://")
    ? trimmed
    : `http://${trimmed}`;
}

export function isAllowedBaseUrl(raw: string): boolean {
  const normalized = normalizeBaseUrl(raw);
  if (!normalized) return false;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.pathname && url.pathname !== "/") return false;
  if (url.search || url.hash) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net") ||
    (!host.includes(".") && !host.includes(":"))
  ) {
    return true;
  }
  if (
    host === "::1" ||
    host.startsWith("fe80:") ||
    (host.startsWith("fc") && host.includes(":")) ||
    (host.startsWith("fd") && host.includes(":"))
  ) {
    return true;
  }
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number.parseInt(p, 10) : -1));
  if (octets.some((o) => o < 0 || o > 255)) return false;
  const [a, b] = octets;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

async function rawRequest<T>(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: Record<string, unknown> | null,
): Promise<ApiResult<T>> {
  if (!isAllowedBaseUrl(baseUrl)) {
    return { data: null, error: "insecure_public_http" };
  }
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined && body !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    const resp = await fetch(baseUrl + path, {
      method,
      headers,
      body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
      redirect: "manual",
    });
    if (resp.type === "opaqueredirect" || resp.status === 0) {
      return { data: null, error: "redirect_blocked" };
    }
    const text = await resp.text();
    if (!text) return { data: {} as ApiResult<T>["data"], error: null };
    try {
      const json = JSON.parse(text);
      return { data: json, error: null };
    } catch {
      return { data: null, error: `http_${resp.status}_invalid_json` };
    }
  } catch (e) {
    return { data: null, error: e instanceof Error ? e.message : "network_error" };
  }
}

export class ButlerApi {
  readonly baseUrl: string;
  private readonly token: string;

  constructor(baseUrl: string, token = "") {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
  }

  get isBound(): boolean {
    return this.baseUrl.length > 0 && this.token.length > 0;
  }

  private req<T>(method: string, path: string, body?: Record<string, unknown> | null) {
    if (!this.isBound) return Promise.resolve<ApiResult<T>>({ data: null, error: "not_bound" });
    return rawRequest<T>(this.baseUrl, this.token, method, path, body);
  }

  status() {
    return this.req<{
      system?: {
        cpu_cores?: number | null;
        arch?: string;
        mem_available_gb?: number | null;
        mem_total_gb?: number | null;
        disk_free_gb?: number | null;
      };
      reminders_pending?: number;
    }>("GET", "/api/status");
  }

  reminders(status: string | null = null) {
    const q = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.req<{
      reminders?: Array<{
        id: number;
        target: string;
        matter: string;
        trigger_at: string;
        repeat?: string | null;
        status: string;
      }>;
    }>("GET", `/api/reminders${q}`);
  }

  dueReminders() {
    return this.req("GET", "/api/reminders/due");
  }

  ackReminder(id: number, triggerAt?: string | null) {
    const body: Record<string, unknown> = {};
    if (triggerAt) body.trigger_at = triggerAt;
    return this.req("POST", `/api/reminders/${id}/ack`, body);
  }

  createReminderByText(text: string) {
    return this.req<{
      reminder?: { id: number; target: string; matter: string; trigger_at: string };
    }>("POST", "/api/reminders", { text });
  }

  confirmReminder(id: number) {
    return this.req("POST", `/api/reminders/${id}/confirm`, {});
  }

  completeReminder(id: number) {
    return this.req("POST", `/api/reminders/${id}/complete`, {});
  }

  postponeReminder(id: number, delayMinutes: number) {
    return this.req("POST", `/api/reminders/${id}/postpone`, {
      delay: { minutes: delayMinutes },
    });
  }

  cancelReminder(id: number) {
    return this.req("POST", `/api/reminders/${id}/cancel`, {});
  }

  recommendServices(memGb?: number | null, selected?: string[] | null) {
    const body: Record<string, unknown> = {};
    if (memGb !== undefined && memGb !== null) body.mem_gb = memGb;
    if (selected !== undefined && selected !== null) body.selected = selected;
    return this.req<{
      mem_total_gb?: number;
      tier_name?: string;
      recommended?: string[];
      catalog?: Record<string, { name: string; mem_gb: number; note?: string }>;
      advice?: string;
    }>("POST", "/api/services/recommend", body);
  }

  adminAction(action: string, confirmed: boolean) {
    return this.req("POST", "/api/admin/action", { action, confirmed });
  }

  chatMessages(sinceId: number | null, limit = 50) {
    const clamped = Math.max(1, Math.min(200, limit));
    const q = sinceId !== null ? `?limit=${clamped}&since_id=${sinceId}` : `?limit=${clamped}`;
    return this.req<{
      messages?: Array<{
        id: number;
        device_id: number;
        sender: string;
        text: string;
        created_at: string;
      }>;
    }>("GET", `/api/chat/messages${q}`);
  }

  sendChatMessage(text: string) {
    return this.req<{
      message?: {
        id: number;
        device_id: number;
        sender: string;
        text: string;
        created_at: string;
      };
    }>("POST", "/api/chat/messages", { text });
  }

  deleteChatMessage(id: number) {
    return this.req("DELETE", `/api/chat/messages/${id}`);
  }

  createPairingCode() {
    return this.req<{ code?: string }>("POST", "/api/pairing-code", {});
  }

  family() {
    return this.req<{
      family?: Array<{ id: number; user: string; role: string }>;
      me?: number;
    }>("GET", "/api/family");
  }

  me() {
    return this.req<{ me?: { id: number; user: string; role: string } }>("GET", "/api/me");
  }

  devices() {
    return this.req<{
      devices?: Array<{
        id: number;
        user: string;
        device_name: string;
        role: string;
        created_at: string;
        revoked_at: string | null;
      }>;
    }>("GET", "/api/devices");
  }

  setDeviceRole(id: number, role: "admin" | "member") {
    return this.req("POST", `/api/devices/${id}/role`, { role });
  }

  revokeDevice(id: number) {
    return this.req("POST", `/api/devices/${id}/revoke`, {});
  }

  static pair(baseUrl: string, code: string, deviceName: string, user: string) {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) return Promise.resolve<ApiResult>({ data: null, error: "empty_address" });
    if (!isAllowedBaseUrl(base)) {
      return Promise.resolve<ApiResult>({ data: null, error: "insecure_public_http" });
    }
    return rawRequest<{
      token?: string;
      user?: string;
      role?: string;
      device?: { id?: number };
    }>(base, "", "POST", "/api/pair", {
      code: code.trim(),
      device_name: deviceName,
      user: user.trim(),
    });
  }
}

export function fromPrefs(prefs: BindingPrefs = loadPrefs()): ButlerApi {
  return new ButlerApi(prefs.base_url, prefs.token);
}

export function chatTime(createdAt: string): string {
  return createdAt.length >= 16 ? createdAt.slice(11, 16) : "";
}
