/**
 * 家庭小主机后端 API 客户端（由 ButlerApi.kt 迁移至 Web fetch + localStorage）。
 */

export interface ApiResult<T = Record<string, unknown>> {
  data: (T & { ok?: boolean; error?: string; message?: string; need?: string; question?: string }) | null;
  error: string | null;
  /** HTTP 状态码（拿不到时缺失），如 ASR 未就绪的 503。 */
  status?: number;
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
  /** daily / weekly / monthly:N / yearly:MM-DD / lunar:MM-DD */
  repeat?: string | null;
  /** 提前提醒分钟数，0 或缺失 = 不提前。 */
  advance_minutes?: number | null;
  /** 重复截止日期（ISO），缺失 = 一直重复。 */
  repeat_until?: string | null;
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
  /** 后端统计的未读数；旧后端缺失时前端回退本地已读游标判断。 */
  unread_count?: number;
  /** 私聊对方已读到的消息 ID。 */
  peer_read_up_to?: number;
}

export interface ReadReceipt {
  device_id: number;
  last_read_id: number;
}

export interface ChatAttachmentFile {
  id: number;
  name: string;
  size: number;
  mime: string;
}

export interface ChatMessageRow {
  id: number;
  device_id: number;
  to_device_id?: number | null;
  sender: string;
  text: string;
  /** 缺失时按 text 处理（旧数据）。call = 通话记录，text 为中文记录文案。 */
  kind?: "text" | "image" | "voice" | "call";
  file_id?: number | null;
  file_name?: string | null;
  duration_sec?: number | null;
  created_at: string;
}

export type CallMedia = "audio" | "video";
export type CallState = "ringing" | "active" | "ended";
export type CallEventType =
  | "incoming"
  | "accepted"
  | "rejected"
  | "cancelled"
  | "ended"
  | "timeout"
  | "signal";
export type CallSignalKind = "offer" | "answer" | "ice";
export type CallAction = "accept" | "reject" | "cancel" | "hangup" | "heartbeat";

export interface CallRow {
  id: string;
  caller_device_id: number;
  caller_name: string;
  callee_device_id: number;
  callee_name: string;
  media: CallMedia;
  state: CallState;
  created_at: string;
  answered_at?: string | null;
  ended_at?: string | null;
  end_reason?: string | null;
  duration_sec?: number | null;
}

export interface CallSignal {
  kind: CallSignalKind;
  /** offer/answer 为 RTCSessionDescriptionInit，ice 为 RTCIceCandidateInit。 */
  payload: unknown;
}

export interface CallEvent {
  seq: number;
  type: CallEventType;
  call: CallRow;
  from_device_id: number;
  signal?: CallSignal;
}

export interface BackupMetaRow {
  name: string;
  size_bytes: number;
  created_at: string;
}
export interface LicenseRow {
  enabled?: boolean; required?: boolean; activated?: boolean; expired?: boolean;
  licensee?: string | null; plan?: string | null; max_devices?: number | null;
  expires_at?: string | null; device_count?: number; features?: string[];
}

export interface AuditEntryRow {
  id: number;
  action: string;
  actor_id: number | null;
  actor_name: string;
  detail: string;
  created_at: string;
}


export interface NasFileRow {
  id: number;
  category: string;
  name: string;
  size: number;
  mime: string;
  owner_device_id: number | null;
  owner_name: string;
  created_at: string;
  scanned?: boolean;
}

export interface VaultEntryRow {
  id: number;
  title: string;
  username: string;
  url: string;
  updated_at: string;
}

export interface VaultEntryFull {
  id?: number;
  title: string;
  username: string;
  password: string;
  url: string;
  note: string;
}

export interface SmartDeviceRow {
  id: number;
  name: string;
  kind: string;
  on_url?: string | null;
  off_url?: string | null;
  method?: "GET" | "POST";
  state: string;
  last_error: string | null;
}

export interface DownloadRow {
  id: number;
  name: string;
  status: string;
  received: number;
  total: number | null;
  error: string | null;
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
  extraHeaders?: Record<string, string>,
  timeoutMs?: number,
): Promise<ApiResult<T>> {
  if (!isAllowedBaseUrl(baseUrl)) {
    return { data: null, error: "insecure_public_http" };
  }
  try {
    const headers: Record<string, string> = { ...(extraHeaders || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined && body !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    const resp = await fetch(baseUrl + path, {
      method,
      headers,
      body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
      redirect: "manual",
      // 后端半死时不能无限转圈：默认 12 秒超时明确报错；长轮询可传更长
      signal: AbortSignal.timeout(timeoutMs ?? 12_000),
    });
    if (resp.type === "opaqueredirect" || resp.status === 0) {
      return { data: null, error: "redirect_blocked" };
    }
    const text = await resp.text();
    if (!text) return { data: {} as ApiResult<T>["data"], error: null, status: resp.status };
    try {
      const json = JSON.parse(text);
      return { data: json, error: null, status: resp.status };
    } catch {
      return { data: null, error: `http_${resp.status}_invalid_json`, status: resp.status };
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

  private req<T>(
    method: string,
    path: string,
    body?: Record<string, unknown> | null,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ) {
    if (!this.isBound) return Promise.resolve<ApiResult<T>>({ data: null, error: "not_bound" });
    return rawRequest<T>(this.baseUrl, this.token, method, path, body, extraHeaders, timeoutMs);
  }

  health() {
    return rawRequest<{ service?: string; port?: number; version?: string }>(
      this.baseUrl, "", "GET", "/api/health",
    );
  }

  /** 刷新本机令牌：返回新令牌，旧令牌立即失效。 */
  rotateToken() {
    return this.req<{ token?: string }>("POST", "/api/token/rotate", {});
  }

  /** 管理员检查后端更新。 */
  updateCheck() {
    return this.req<{
      current_version?: string;
      latest_version?: string;
      update_available?: boolean;
    }>("GET", "/api/admin/update-check");
  }

  /** Worker AI 配置状态（管理员，脱敏不含 token）。 */
  workerAiStatus() {
    return this.req<{
      worker_ai?: {
        enabled?: boolean; configured?: boolean; ready?: boolean;
        account_id?: string; model?: string; has_token?: boolean;
      };
    }>("GET", "/api/admin/worker-ai");
  }

  saveWorkerAi(payload: {
    enabled: boolean; account_id: string; api_token?: string; model: string;
  }) {
    return this.req<{ worker_ai?: { ready?: boolean } }>(
      "POST", "/api/admin/worker-ai", payload,
    );
  }

  /** AI 聊天助手（未配置后端返回 503 + message）。 */
  aiChat(text: string) {
    return this.req<{ answer?: string }>("POST", "/api/ai/chat", { text }, undefined, 30000);
  }

  asrStatus() {
    return this.req<{ ready?: boolean; reason?: string }>("GET", "/api/asr/status");
  }

  /** 语音转文字：audio_base64 为 16kHz PCM16 WAV 的 base64；未就绪返回 503 + message。 */
  asrTranscribe(audioBase64: string) {
    return this.req<{ text?: string }>("POST", "/api/asr", { audio_base64: audioBase64 });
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
    advance_minutes?: number | null;
    repeat_until?: string | null;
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
      advance_minutes?: number | null;
      repeat_until?: string | null;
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
    return this.req<{ backups?: BackupMetaRow[]; auto_backup?: { enabled?: boolean; interval_hours?: number; keep?: number } }>("GET", "/api/admin/backups");
  }

  licenseStatus() {
    return this.req<{ license?: LicenseRow }>("GET", "/api/license/status");
  }
  activateLicense(code: string) {
    return this.req<{ license?: LicenseRow }>("POST", "/api/license/activate", { code });
  }
  deactivateLicense() {
    return this.req<{ license?: LicenseRow }>("DELETE", "/api/license");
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
        {
          headers: { Authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(30_000),
          redirect: "manual",
        },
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
      read_receipts?: ReadReceipt[];
    }>("GET", `/api/chat/messages?${params.toString()}`);
  }

  sendChatMessage(text: string, toDeviceId: number | null = null) {
    const body: Record<string, unknown> = { text, kind: "text" };
    if (toDeviceId !== null) body.to_device_id = toDeviceId;
    return this.req<{ message?: ChatMessageRow }>("POST", "/api/chat/messages", body);
  }

  /** 发图片/语音消息（附件先经 uploadChatAttachment 上传）。 */
  sendChatAttachmentMessage(payload: {
    kind: "image" | "voice";
    fileId: number;
    durationSec?: number | null;
    toDeviceId?: number | null;
    text?: string;
  }) {
    const body: Record<string, unknown> = { kind: payload.kind, file_id: payload.fileId };
    if (payload.text) body.text = payload.text;
    if (payload.durationSec != null) body.duration_sec = payload.durationSec;
    if (payload.toDeviceId != null) body.to_device_id = payload.toDeviceId;
    return this.req<{ message?: ChatMessageRow }>("POST", "/api/chat/messages", body);
  }

  /** 标记会话已读（peerId 为 null = 家庭群）。 */
  markChatRead(peerId: number | null, lastReadId: number) {
    return this.req("POST", "/api/chat/read", { peer_id: peerId, last_read_id: lastReadId });
  }

  /** 上传聊天附件（图片或音频，原始流，≤10MB）。 */
  async uploadChatAttachment(
    blob: Blob,
    name: string,
  ): Promise<ApiResult<{ file?: ChatAttachmentFile }>> {
    if (!this.isBound || !isAllowedBaseUrl(this.baseUrl)) {
      return { data: null, error: "not_bound" };
    }
    try {
      const resp = await fetch(
        `${this.baseUrl}/api/chat/attachments?name=${encodeURIComponent(name)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": blob.type || "application/octet-stream",
          },
          body: blob,
          redirect: "manual",
          signal: AbortSignal.timeout(60_000),
        },
      );
      if (resp.type === "opaqueredirect" || resp.status === 0) {
        return { data: null, error: "redirect_blocked", status: resp.status };
      }
      const text = await resp.text();
      if (!text) return { data: {}, error: null, status: resp.status };
      try {
        return { data: JSON.parse(text), error: null, status: resp.status };
      } catch {
        return { data: null, error: `http_${resp.status}_invalid_json`, status: resp.status };
      }
    } catch (e) {
      const timedOut = e instanceof Error && e.name === "TimeoutError";
      return { data: null, error: timedOut ? "timeout" : "network_error" };
    }
  }

  /** 带令牌下载聊天附件为 Blob（图片显示/语音播放用）。 */
  async downloadChatAttachment(
    fileId: number,
  ): Promise<{ blob: Blob | null; error?: string }> {
    if (!this.isBound || !isAllowedBaseUrl(this.baseUrl)) {
      return { blob: null, error: "not_bound" };
    }
    try {
      const resp = await fetch(`${this.baseUrl}/api/chat/attachments/${fileId}/download`, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(30_000),
        redirect: "manual",
      });
      if (!resp.ok) return { blob: null, error: `http_${resp.status}` };
      return { blob: await resp.blob() };
    } catch {
      return { blob: null, error: "network_error" };
    }
  }

  deleteChatMessage(id: number) {
    return this.req("DELETE", `/api/chat/messages/${id}`);
  }

  // ---------- 语音/视频通话（WebRTC 信令经后端转发） ----------

  /** 发起通话；对方或自己忙线时后端返回 409 call_busy。 */
  createCall(toDeviceId: number, media: CallMedia) {
    return this.req<{ call?: CallRow }>("POST", "/api/calls", {
      to_device_id: toDeviceId,
      media,
    });
  }

  /** 长轮询通话事件（后端封顶 25 秒）；fetch 超时给 wait + 5 秒余量。 */
  callEvents(sinceSeq: number, waitMs: number) {
    const params = new URLSearchParams({
      since_seq: String(Math.max(0, sinceSeq)),
      wait_ms: String(Math.max(0, waitMs)),
    });
    return this.req<{
      events?: CallEvent[];
      next_seq?: number;
      active_call?: CallRow | null;
    }>("GET", `/api/calls/events?${params.toString()}`, null, undefined, waitMs + 5_000);
  }

  callConfig() {
    return this.req<{ ice_servers?: RTCIceServer[]; ring_timeout_sec?: number }>(
      "GET",
      "/api/calls/config",
    );
  }

  callAction(id: string, action: CallAction) {
    return this.req<{ call?: CallRow }>("POST", `/api/calls/${encodeURIComponent(id)}/${action}`, {});
  }

  callSignal(id: string, kind: CallSignalKind, payload: unknown) {
    return this.req<{ call?: CallRow }>("POST", `/api/calls/${encodeURIComponent(id)}/signal`, { kind, payload });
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

  setDeviceRole(id: number, role: "admin" | "member" | "guest") {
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


  // ---------- NAS 服务 ----------

  enabledServices() {
    return this.req<{ enabled?: string[] }>("GET", "/api/services");
  }

  nasList(category: string) {
    return this.req<{ files?: NasFileRow[]; total_bytes?: number }>("GET", `/api/${category}`);
  }

  nasDelete(category: string, id: number) {
    return this.req("DELETE", `/api/${category}/${id}`);
  }

  nasUpload(
    category: string,
    file: File,
    onProgress?: (pct: number) => void,
  ): Promise<ApiResult<{ file?: NasFileRow }>> {
    if (!this.isBound || !isAllowedBaseUrl(this.baseUrl)) {
      return Promise.resolve({ data: null, error: "not_bound" });
    }
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        "POST",
        `${this.baseUrl}/api/${category}/upload?name=${encodeURIComponent(file.name)}`,
      );
      xhr.timeout = 180_000;
      xhr.setRequestHeader("Authorization", `Bearer ${this.token}`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (onProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && e.total > 0) {
            onProgress(Math.min(100, Math.round((e.loaded * 100) / e.total)));
          }
        };
      }
      xhr.onload = () => {
        if (xhr.status === 413) {
          resolve({ data: { ok: false, error: "too_large", message: "文件超过上限" }, error: null });
          return;
        }
        try {
          const parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
          resolve({ data: parsed, error: null });
        } catch {
          resolve({ data: null, error: xhr.status >= 400 ? `http_${xhr.status}` : "invalid_response" });
        }
      };
      xhr.onerror = () => resolve({ data: null, error: "network_error" });
      xhr.ontimeout = () => resolve({ data: null, error: "timeout" });
      xhr.send(file);
    });
  }

  nasTicket(category: string, id: number) {
    return this.req<{ ticket?: string; expires_in?: number }>(
      "POST",
      `/api/${category}/${id}/ticket`,
      {},
    );
  }

  downloadTicket(id: number) {
    return this.req<{ ticket?: string; expires_in?: number }>(
      "POST",
      `/api/downloads/${id}/ticket`,
      {},
    );
  }

  ticketUrl(path: string, ticket: string): string {
    return `${this.baseUrl}${path}?ticket=${encodeURIComponent(ticket)}`;
  }

  /** 带令牌拉文件为 Blob URL（小文件/兼容回退用） */
  async nasBlobUrl(path: string): Promise<{ url: string | null; error?: string }> {
    if (!this.isBound || !isAllowedBaseUrl(this.baseUrl)) {
      return { url: null, error: "not_bound" };
    }
    try {
      const resp = await fetch(this.baseUrl + path, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(30_000),
        redirect: "manual",
      });
      if (!resp.ok) return { url: null, error: `http_${resp.status}` };
      return { url: URL.createObjectURL(await resp.blob()) };
    } catch {
      return { url: null, error: "network_error" };
    }
  }

  private vaultHeaders(session: string): Record<string, string> {
    return session ? { "X-Vault-Session": session } : {};
  }

  vaultStatus(session: string) {
    return this.req<{ initialized?: boolean; unlocked?: boolean }>(
      "GET", "/api/vault/status", null, this.vaultHeaders(session),
    );
  }

  vaultInit(master: string) {
    return this.req<{ vault_session?: string }>("POST", "/api/vault/init", {
      master_password: master,
    });
  }

  vaultUnlock(master: string) {
    return this.req<{ vault_session?: string }>("POST", "/api/vault/unlock", {
      master_password: master,
    });
  }

  vaultLock(session: string) {
    return this.req("POST", "/api/vault/lock", {}, this.vaultHeaders(session));
  }

  vaultChangeMaster(oldMaster: string, newMaster: string) {
    return this.req("POST", "/api/vault/change-master", {
      old_master_password: oldMaster,
      new_master_password: newMaster,
    });
  }

  vaultEntries(session: string) {
    return this.req<{ entries?: VaultEntryRow[] }>(
      "GET", "/api/vault/entries", null, this.vaultHeaders(session),
    );
  }

  vaultEntry(session: string, id: number) {
    return this.req<{ entry?: VaultEntryFull }>(
      "GET", `/api/vault/entries/${id}`, null, this.vaultHeaders(session),
    );
  }

  vaultSaveEntry(session: string, id: number | null, entry: VaultEntryFull) {
    const body = {
      title: entry.title, username: entry.username, password: entry.password,
      url: entry.url, note: entry.note,
    };
    return id === null
      ? this.req<{ id?: number }>("POST", "/api/vault/entries", body, this.vaultHeaders(session))
      : this.req<{ id?: number }>("PUT", `/api/vault/entries/${id}`, body, this.vaultHeaders(session));
  }

  vaultDeleteEntry(session: string, id: number) {
    return this.req("DELETE", `/api/vault/entries/${id}`, null, this.vaultHeaders(session));
  }

  smartDevices() {
    return this.req<{ devices?: SmartDeviceRow[] }>("GET", "/api/smarthome/devices");
  }

  smartAddDevice(name: string, onUrl: string, offUrl: string, method: "GET" | "POST" = "GET") {
    const body: Record<string, unknown> = { name, method };
    if (onUrl.trim()) body.on_url = onUrl.trim();
    if (offUrl.trim()) body.off_url = offUrl.trim();
    return this.req<{ device?: SmartDeviceRow }>("POST", "/api/smarthome/devices", body);
  }

  smartUpdateDevice(
    id: number,
    patch: { name?: string; on_url?: string; off_url?: string; method?: "GET" | "POST" },
  ) {
    return this.req<{ device?: SmartDeviceRow }>(
      "PATCH",
      `/api/smarthome/devices/${id}`,
      patch,
    );
  }

  smartDeleteDevice(id: number) {
    return this.req("DELETE", `/api/smarthome/devices/${id}`);
  }

  smartSwitch(id: number, on: boolean) {
    return this.req<{ device?: SmartDeviceRow }>(
      "POST", `/api/smarthome/devices/${id}/switch`, { state: on ? "on" : "off" },
    );
  }

  downloads() {
    return this.req<{ downloads?: DownloadRow[] }>("GET", "/api/downloads");
  }

  downloadCreate(url: string) {
    return this.req<{ download?: DownloadRow }>("POST", "/api/downloads", { url: url.trim() });
  }

  downloadCancel(id: number) {
    return this.req("POST", `/api/downloads/${id}/cancel`, {});
  }

  downloadDelete(id: number) {
    return this.req("DELETE", `/api/downloads/${id}`);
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

const ERROR_CODE_TEXT: Record<string, string> = {
  unauthorized: "登录已失效，请去「设置」重新绑定小主机",
  admin_only: "只有管理员能做这个操作",
  forbidden: "没有权限做这个操作",
  not_found: "要找的内容不存在，可能已被删除",
  not_bound: "还没绑定小主机，去「设置」绑定",
  insecure_public_http: "公网地址必须用 https；局域网/Tailscale 地址可用 http",
  redirect_blocked: "小主机地址发生了跳转，已拦截，请核对绑定地址",
  network_error: "小主机连不上，请检查局域网或远程连接",
  timeout: "请求超时，请检查网络后重试",
  rate_limited: "操作太频繁，请稍后再试",
  too_large: "文件超过上限（最大 10MB）",
  invalid_text: "消息内容为空或太长（最多 2000 字）",
  invalid_file: "文件类型不支持，只支持图片和语音",
  unsupported_type: "文件类型不支持，只支持图片和语音",
  service_disabled: "这个服务未启用，请管理员在设置里勾选",
  vault_locked: "保险箱已锁定，请重新输入主密码",
  nickname_taken: "昵称已被占用或为保留词，请换一个",
  target_not_found: "提醒对象还没绑定设备，请先让家人绑定后再选",
  ambiguous_target: "有同名家人，分不清提醒谁，请先改成不同昵称",
  reminder_closed: "这条提醒已完成或已取消",
  last_admin: "这是最后一个管理员，不能这样操作",
  pairing_locked: "配对码输错太多次，5 分钟后再试",
  asr_not_ready: "语音识别还没准备好，请管理员在小主机上安装离线识别模型",
  service_not_implemented: "所选服务包含规划中项目，暂未实现",
  over_budget: "所选服务超出安全内存预算",
  too_many_downloads: "同时进行的下载已达上限，请等完成后再试",
  guest_readonly: "访客账号只能查看，不能修改",
  invalid_license_code: "授权码无效，请核对后重试",
  license_expired: "授权码已过期，请联系卖方续期",
  license_device_limit: "已达到授权设备上限",
  license_required: "软件尚未激活授权，请管理员先激活",
  invalid_backup_format: "备份文件损坏或格式不合法，已拒绝恢复，现有数据未受影响",
  call_busy: "对方正在通话中（忙线），稍后再打",
  call_not_found: "这通电话已不存在，可能已结束",
  invalid_call_state: "通话状态已变化，这一步做不了了",
  peer_not_found: "对方设备不存在，可能已被移除",
  invalid_media: "通话类型不对，只能是语音或视频",
  empty_address: "请先填写小主机地址",
  invalid_response: "小主机返回了无法识别的内容，请确认后端版本",
};

/** 把后端错误码/网络错误映射成中文；后端 message 本身是中文时优先展示它。 */
export function chineseError(
  data: { error?: string; message?: string } | null | undefined,
  error: string | null | undefined,
  fallback = "操作失败，请稍后重试",
): string {
  if (data?.message && /[\u4e00-\u9fff]/.test(data.message)) return data.message;
  const code = data?.error || error || "";
  if (ERROR_CODE_TEXT[code]) return ERROR_CODE_TEXT[code];
  if (code.startsWith("http_413")) return ERROR_CODE_TEXT.too_large;
  if (code.startsWith("http_401") || code.startsWith("http_403")) return ERROR_CODE_TEXT.unauthorized;
  if (code.startsWith("http_404")) return ERROR_CODE_TEXT.not_found;
  if (code.startsWith("http_503")) return "小主机上的服务还没准备好，请稍后重试";
  if (code.startsWith("http_")) return "小主机返回异常，请稍后重试";
  // fetch 的英文网络错误（Failed to fetch 等）统一按连不上处理，不裸展示
  if (error) return ERROR_CODE_TEXT.network_error;
  return fallback;
}

/** 设备/下载等后端自由文本：中文原样展示，英文裸错误换成中文说明。 */
export function chineseBackendText(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;
  return ERROR_CODE_TEXT[raw] ?? fallback;
}
