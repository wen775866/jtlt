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
  large_text: boolean;
  notify_enabled: boolean;
  read_cursors: Record<string, number>;
}

export interface ReminderItem {
  id: number;
  creator: string;
  creator_device_id?: number;
  target: string;
  /** 目标设备 ID；null = 全家；旧数据可能缺失。 */
  target_device_id?: number | null;
  matter: string;
  trigger_at: string;
  repeat?: string | null;
  status: string;
  created_at?: string;
}

export interface ConversationRow {
  key: string;
  peer_device_id: number | null;
  name: string;
  role?: string;
  last_id: number;
  last_message: string;
  last_time: string;
}

export interface ChatMessageRow {
  id: number;
  device_id: number;
  to_device_id?: number | null;
  sender: string;
  text: string;
  created_at: string;
}

export interface BackupMetaRow {
  name: string;
  size_bytes: number;
  created_at: string;
}

export interface AuditEntryRow {
  id: number;
  action: string;
  actor_id: number | null;
  actor_name: string;
  detail: string;
  created_at: string;
}

const STORAGE_KEY = "butler_prefs_v1";

export function loadPrefs(): BindingPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        base_url: "",
        token: "",
        user: "",
        role: "",
        device_id: 0,
        large_text: false,
        notify_enabled: false,
        read_cursors: {},
      };
    }
    const parsed = JSON.parse(raw) as Partial<BindingPrefs>;
    return {
      base_url: typeof parsed.base_url === "string" ? parsed.base_url : "",
      token: typeof parsed.token === "string" ? parsed.token : "",
      user: typeof parsed.user === "string" ? parsed.user : "",
      role: typeof parsed.role === "string" ? parsed.role : "",
      device_id: typeof parsed.device_id === "number" ? parsed.device_id : 0,
      large_text: Boolean(parsed.large_text),
      notify_enabled: Boolean(parsed.notify_enabled),
      read_cursors:
        parsed.read_cursors && typeof parsed.read_cursors === "object" && !Array.isArray(parsed.read_cursors)
          ? (parsed.read_cursors as Record<string, number>)
          : {},
    };
  } catch {
    return {
      base_url: "",
      token: "",
      user: "",
      role: "",
      device_id: 0,
      large_text: false,
      notify_enabled: false,
      read_cursors: {},
    };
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

export function setReadCursor(key: string, lastId: number): void {
  const prefs = loadPrefs();
  const cur = prefs.read_cursors[key] ?? 0;
  if (lastId > cur) {
    savePrefs({ read_cursors: { ...prefs.read_cursors, [key]: lastId } });
  }
}

export function clearPrefs(): void {
  const prefs = loadPrefs();
  try {
    // 解除绑定时保留大字模式等本机显示偏好，仅清除绑定身份与已读游标
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        base_url: "",
        token: "",
        user: "",
        role: "",
        device_id: 0,
        large_text: prefs.large_text,
        notify_enabled: prefs.notify_enabled,
        read_cursors: {},
      }),
    );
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
      // 后端半死时不能无限转圈：12 秒超时明确报错
      signal: AbortSignal.timeout(12_000),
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

  health() {
    return rawRequest<{ service?: string; port?: number }>(this.baseUrl, "", "GET", "/api/health");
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
    return this.req<{ reminders?: ReminderItem[] }>("GET", `/api/reminders${q}`);
  }

  dueReminders() {
    return this.req<{ due?: ReminderItem[] }>("GET", "/api/reminders/due");
  }

  ackReminder(id: number, triggerAt?: string | null) {
    const body: Record<string, unknown> = {};
    if (triggerAt) body.trigger_at = triggerAt;
    return this.req("POST", `/api/reminders/${id}/ack`, body);
  }

  createReminderByText(text: string) {
    return this.req<{
      reminder?: ReminderItem;
      result?: { action?: string; keyword?: string; delay?: Record<string, number>; trigger_at?: string | null };
    }>("POST", "/api/reminders", { text });
  }

  createReminder(payload: {
    target?: string;
    target_device_id?: number | null;
    matter: string;
    trigger_at: string;
    repeat?: string | null;
    confirmed?: boolean;
  }) {
    return this.req<{ reminder?: ReminderItem }>("POST", "/api/reminders", {
      ...payload,
      repeat: payload.repeat || null,
      confirmed: payload.confirmed ?? true,
    });
  }

  updateReminder(
    id: number,
    payload: {
      target?: string;
      target_device_id?: number | null;
      matter?: string;
      trigger_at?: string;
      repeat?: string | null;
    },
  ) {
    return this.req<{ reminder?: ReminderItem }>("PATCH", `/api/reminders/${id}`, payload);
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
      saved_selected?: string[] | null;
      saved_updated_at?: string | null;
      catalog?: Record<
        string,
        { name: string; mem_gb: number; note?: string; implemented: boolean }
      >;
      advice?: string;
    }>("POST", "/api/services/recommend", body);
  }

  adminAction(action: string, confirmed: boolean, selected?: string[]) {
    const body: Record<string, unknown> = { action, confirmed };
    if (selected) body.selected = selected;
    return this.req<{ status?: string; selected?: string[]; updated_at?: string }>(
      "POST",
      "/api/admin/action",
      body,
    );
  }

  auditLogs() {
    return this.req<{ entries?: AuditEntryRow[] }>("GET", "/api/admin/audit");
  }

  listBackups() {
    return this.req<{ backups?: BackupMetaRow[] }>("GET", "/api/admin/backups");
  }

  createBackup() {
    return this.req<{ backup?: BackupMetaRow }>("POST", "/api/admin/backups", {});
  }

  restoreBackup(name: string) {
    return this.req<{ restored?: string; safety_backup?: string }>(
      "POST",
      `/api/admin/backups/${encodeURIComponent(name)}/restore`,
      {},
    );
  }

  deleteBackup(name: string) {
    return this.req<{ deleted?: string }>(
      "DELETE",
      `/api/admin/backups/${encodeURIComponent(name)}`,
    );
  }

  async downloadBackup(name: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.isBound || !isAllowedBaseUrl(this.baseUrl)) {
      return { ok: false, error: "not_bound" };
    }
    try {
      const resp = await fetch(
        `${this.baseUrl}/api/admin/backups/${encodeURIComponent(name)}/download`,
        { headers: { Authorization: `Bearer ${this.token}` } },
      );
      if (!resp.ok) return { ok: false, error: `http_${resp.status}` };
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return { ok: true };
    } catch {
      return { ok: false, error: "network_error" };
    }
  }

  conversations() {
    return this.req<{ conversations?: ConversationRow[] }>("GET", "/api/chat/conversations");
  }

  chatMessages(
    sinceId: number | null,
    limit = 50,
    peerId: number | null = null,
    beforeId: number | null = null,
  ) {
    const clamped = Math.max(1, Math.min(200, limit));
    const params = new URLSearchParams({ limit: String(clamped) });
    if (sinceId !== null) params.set("since_id", String(sinceId));
    if (beforeId !== null) params.set("before_id", String(beforeId));
    if (peerId !== null) params.set("peer_id", String(peerId));
    return this.req<{
      messages?: ChatMessageRow[];
      has_more?: boolean;
      deleted_ids?: number[];
    }>("GET", `/api/chat/messages?${params.toString()}`);
  }

  sendChatMessage(text: string, toDeviceId: number | null = null) {
    const body: Record<string, unknown> = { text };
    if (toDeviceId !== null) body.to_device_id = toDeviceId;
    return this.req<{ message?: ChatMessageRow }>("POST", "/api/chat/messages", body);
  }

  deleteChatMessage(id: number) {
    return this.req("DELETE", `/api/chat/messages/${id}`);
  }

  createPairingCode() {
    return this.req<{ code?: string; active_count?: number }>("POST", "/api/pairing-code", {});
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

  renameDevice(id: number, user: string) {
    return this.req<{ device?: { id: number; user: string; role: string } }>(
      "POST",
      `/api/devices/${id}/rename`,
      { user },
    );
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
