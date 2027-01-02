/** 提醒、按设备投递队列、家庭群聊/私聊与审计日志存储；状态可快照落盘（见 persist.ts）。 */
import { lunarTriggerAfterYear, solarToLunar } from "./lunar.ts";

export interface ReminderRecord {
  id: number;
  creator: string;
  creator_device_id?: number;
  /** 显示用昵称（创建时的目标昵称）；投递/权限以 target_device_id 为准。 */
  target: string;
  /** 目标设备 ID；null = 全家；undefined = 旧数据尚未迁移，回退昵称匹配。 */
  target_device_id?: number | null;
  matter: string;
  trigger_at: string;
  repeat: string | null;
  /** 提前提醒分钟数（0–10080，默认 0）：trigger-advance 到达即可投递/ack。 */
  advance_minutes: number;
  /** 重复截止时间（本地 ISO）；推进后的下一次晚于它则提醒结束（done）。 */
  repeat_until: string | null;
  status: string;
  created_at: string;
}

export type ChatMessageKind = "text" | "image" | "voice" | "call";

export interface ChatMessageRecord {
  id: number;
  device_id: number;
  to_device_id?: number | null; // null/undefined = 家庭群；number = 私聊对方设备 ID
  sender: string;
  /** 说明/标签：纯文本消息是正文，图片/语音可为空。 */
  text: string;
  kind: ChatMessageKind;
  /** 附件文件 ID（NasStore files 类别）；纯文本为 null。 */
  file_id: number | null;
  file_name: string | null;
  /** 语音/已接通通话时长（秒）；非语音、未接通通话为 null。 */
  duration_sec: number | null;
  created_at: string;
}

export interface ChatReadEntry {
  device_id: number;
  channel: string; // "group" 或 "dm:<a>:<b>"
  last_read_id: number;
}

export interface DeletedChatEntry {
  id: number;
  channel: string; // "group" 或 "dm:<a>:<b>"
}

export interface AuditEntry {
  id: number;
  action: string;
  actor_id: number | null;
  actor_name: string;
  detail: string;
  created_at: string;
}

const MAX_DELETED_IDS = 2000;
const MAX_AUDIT_ENTRIES = 200;
/** 每会话（家庭群 / 每个私聊）最多保留最近多少条聊天记录。 */
export const MAX_CHAT_MESSAGES_PER_CHANNEL = 2000;
/** 投递（ack）记录保留天数与条数上限，避免 state.json 无限膨胀。 */
const MAX_DELIVERY_AGE_MS = 90 * 24 * 3600 * 1000;
const MAX_DELIVERIES = 5000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function nowLocalIso(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(year, monthIndex0 + 1, 0).getDate();
}

export function dmChannel(a: number, b: number): string {
  return a < b ? `dm:${a}:${b}` : `dm:${b}:${a}`;
}

export function messageChannel(m: ChatMessageRecord): string {
  if (m.to_device_id !== undefined && m.to_device_id !== null) {
    return dmChannel(m.device_id, m.to_device_id);
  }
  return "group";
}

/** 提醒是否由该设备创建（旧数据无 creator_device_id 时回退昵称）。 */
export function reminderCreatedBy(
  r: ReminderRecord,
  deviceId: number,
  user?: string,
): boolean {
  if (r.creator_device_id !== undefined) return r.creator_device_id === deviceId;
  return user !== undefined && r.creator === user;
}

/**
 * 提醒是否投递给该设备：有 target_device_id 时只认 ID（null = 全家），
 * 改昵称不影响投递；旧数据无 ID 时回退昵称匹配（全家 / 本人昵称 / 「我」+创建人）。
 */
export function reminderTargetsDevice(
  r: ReminderRecord,
  deviceId: number,
  user?: string,
): boolean {
  if (r.target_device_id !== undefined) {
    return r.target_device_id === null || r.target_device_id === deviceId;
  }
  if (r.target === "全家") return true;
  if (user !== undefined && r.target === user) return true;
  if (r.target === "我") return reminderCreatedBy(r, deviceId, user);
  return false;
}

export interface ReminderSnapshot {
  nextId: number;
  items: ReminderRecord[];
  deliveries: [string, string][];
}

export class ReminderStore {
  private onChange?: () => void;
  private nextId = 1;
  private items = new Map<number, ReminderRecord>();
  private deliveries = new Map<string, string>(); // key: `${rid}:${deviceId}:${triggerAt}` -> acked_at

  constructor(
    snapshot?: ReminderSnapshot | null,
    onChange?: () => void,
  ) {
    this.onChange = onChange;
    if (snapshot) this.applySnapshot(snapshot);
  }

  private applySnapshot(snapshot?: ReminderSnapshot | null): void {
    this.nextId = 1;
    this.items.clear();
    this.deliveries.clear();
    if (snapshot) {
      this.nextId = snapshot.nextId || 1;
      for (const r of snapshot.items || []) {
        // 旧数据补新字段默认值，保证接口响应字段齐全
        this.items.set(r.id, {
          ...r,
          advance_minutes: typeof r.advance_minutes === "number" ? r.advance_minutes : 0,
          repeat_until: r.repeat_until ?? null,
        });
      }
      this.deliveries = new Map(snapshot.deliveries || []);
      this.pruneDeliveries();
    }
  }

  /** 清理 90 天前的投递记录，并把总数压到上限内（保留最近的）。 */
  private pruneDeliveries(nowMs = Date.now()): void {
    const cutoff = nowMs - MAX_DELIVERY_AGE_MS;
    for (const [key, ackedAt] of this.deliveries) {
      const t = new Date(ackedAt).getTime();
      if (!Number.isNaN(t) && t < cutoff) this.deliveries.delete(key);
    }
    if (this.deliveries.size > MAX_DELIVERIES) {
      const sorted = Array.from(this.deliveries.entries()).sort((a, b) =>
        a[1].localeCompare(b[1]),
      );
      this.deliveries = new Map(sorted.slice(-MAX_DELIVERIES));
    }
  }

  /**
   * 旧数据迁移：给尚无 target_device_id 的提醒补目标设备 ID。
   * resolve 返回设备 ID / null（全家）表示补上，返回 undefined 表示无法唯一
   * 确定（同名多个或找不到），保留旧数据走昵称回退。有改动才落盘。
   */
  migrateLegacyTargets(
    resolve: (r: ReminderRecord) => number | null | undefined,
  ): number {
    let migrated = 0;
    for (const r of this.items.values()) {
      if (r.target_device_id !== undefined) continue;
      const resolved = resolve({ ...r });
      if (resolved !== undefined) {
        r.target_device_id = resolved;
        migrated++;
      }
    }
    if (migrated > 0) this.changed();
    return migrated;
  }

  /** 清理 180 天前已完成/已取消提醒，防数据文件无限增长；未完成永不删。 */
  pruneOldFinished(nowMs = Date.now()): number {
    const cutoff = nowMs - 180 * 86400_000;
    let removed = 0;
    for (const [id, r] of this.items) {
      if (r.status !== "done" && r.status !== "cancelled" && r.status !== "history") continue;
      const t = new Date(r.trigger_at).getTime();
      if (!Number.isNaN(t) && t < cutoff) { this.items.delete(id); removed++; }
    }
    if (removed > 0) this.changed();
    return removed;
  }

  replaceFromSnapshot(snapshot?: ReminderSnapshot | null): void {
    this.applySnapshot(snapshot);
    this.changed();
  }

  snapshot(): ReminderSnapshot {
    return {
      nextId: this.nextId,
      items: Array.from(this.items.values()),
      deliveries: Array.from(this.deliveries.entries()),
    };
  }

  private changed(): void { this.onChange?.(); }

  create(
    creator: string,
    target: string,
    matter: string,
    triggerAt: string,
    repeat: string | null = null,
    confirmed = false,
    creatorDeviceId?: number,
    targetDeviceId?: number | null,
    advanceMinutes = 0,
    repeatUntil: string | null = null,
  ): ReminderRecord {
    const id = this.nextId++;
    const rec: ReminderRecord = {
      id,
      creator,
      creator_device_id: creatorDeviceId,
      target,
      target_device_id: targetDeviceId,
      matter,
      trigger_at: triggerAt,
      repeat,
      advance_minutes: advanceMinutes,
      repeat_until: repeatUntil,
      status: confirmed ? "confirmed" : "pending",
      created_at: nowLocalIso(),
    };
    this.items.set(id, rec);
    this.changed();
    return { ...rec };
  }

  update(
    rid: number,
    patch: {
      target?: string;
      target_device_id?: number | null;
      matter?: string;
      trigger_at?: string;
      repeat?: string | null;
      advance_minutes?: number;
      repeat_until?: string | null;
    },
  ): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    if (r.status === "cancelled" || r.status === "done") return { ...r };
    if (patch.target !== undefined) r.target = patch.target;
    if (patch.target_device_id !== undefined) r.target_device_id = patch.target_device_id;
    if (patch.matter !== undefined) r.matter = patch.matter;
    if (patch.trigger_at !== undefined && patch.trigger_at !== r.trigger_at) {
      r.trigger_at = patch.trigger_at;
      if (r.status === "triggered") r.status = "confirmed";
    }
    if (patch.repeat !== undefined) r.repeat = patch.repeat;
    if (patch.advance_minutes !== undefined) r.advance_minutes = patch.advance_minutes;
    if (patch.repeat_until !== undefined) r.repeat_until = patch.repeat_until;
    this.changed();
    return { ...r };
  }

  get(rid: number): ReminderRecord | null {
    const r = this.items.get(rid);
    return r ? { ...r } : null;
  }

  list(status?: string | null): ReminderRecord[] {
    const all = Array.from(this.items.values());
    if (status === "history") {
      const filtered = all.filter((r) => r.status === "done" || r.status === "cancelled");
      filtered.sort((a, b) => b.trigger_at.localeCompare(a.trigger_at));
      return filtered.map((r) => ({ ...r }));
    }
    const filtered = status
      ? all.filter((r) => r.status === status)
      : all.filter((r) => r.status !== "cancelled");
    filtered.sort((a, b) => a.trigger_at.localeCompare(b.trigger_at));
    return filtered.map((r) => ({ ...r }));
  }

  confirm(rid: number): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    if (r.status === "done" || r.status === "cancelled") return { ...r };
    r.status = "confirmed";
    this.changed();
    return { ...r };
  }

  cancel(rid: number): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    if (r.status === "done" || r.status === "cancelled") return { ...r };
    r.status = "cancelled";
    this.changed();
    return { ...r };
  }

  postpone(
    rid: number,
    triggerAt?: string | null,
    delay?: Record<string, number> | null,
  ): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    // 已完成/已取消不能推迟（接口层据此返回 409），原样返回不改状态
    if (r.status === "cancelled" || r.status === "done") return { ...r };
    let nextTrigger = triggerAt ?? r.trigger_at;
    if (delay) {
      // 逾期提醒从「现在」推迟，不是原定时间，否则推迟完仍立即到期
      const base = new Date(Math.max(new Date(r.trigger_at).getTime(), Date.now()));
      if (Number.isNaN(base.getTime())) throw new Error("invalid_stored_trigger_at");
      const deltaMs =
        (delay.seconds ?? 0) * 1000 +
        (delay.minutes ?? 0) * 60_000 +
        (delay.hours ?? 0) * 3_600_000 +
        (delay.days ?? 0) * 86_400_000;
      nextTrigger = nowLocalIso(new Date(base.getTime() + deltaMs));
    }
    r.trigger_at = nextTrigger;
    r.status = "confirmed";
    this.changed();
    return { ...r };
  }

  complete(rid: number): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    if (r.status === "done" || r.status === "cancelled") return { ...r };
    if (!r.repeat) {
      r.status = "done";
      this.changed();
      return { ...r };
    }
    const t = new Date(r.trigger_at);
    if (Number.isNaN(t.getTime())) throw new Error("invalid_stored_trigger_at");
    // 逾期很久才完成时，循环加周期直到推到未来，避免下一次还是过去时间反复弹
    const now = new Date();
    const monthlyDay = r.repeat.startsWith("monthly")
      ? r.repeat.includes(":")
        ? Number.parseInt(r.repeat.split(":")[1], 10)
        : t.getDate()
      : null;
    const yearly = /^yearly:(\d{2})-(\d{2})$/.exec(r.repeat);
    const lunar = /^lunar:(\d{2})-(\d{2})$/.exec(r.repeat);
    let next: Date | null = null;
    let guard = 0;
    if (yearly) {
      const month = Number.parseInt(yearly[1], 10);
      const day = Number.parseInt(yearly[2], 10);
      let y = t.getFullYear();
      do {
        y += 1;
        // 2 月 29 日在平年取 2 月 28 日（与农历小月缺日取最后一天同理）
        next = new Date(y, month - 1, Math.min(day, daysInMonth(y, month - 1)),
          t.getHours(), t.getMinutes(), t.getSeconds());
        guard++;
      } while (next <= now && guard < 500);
    } else if (lunar) {
      const month = Number.parseInt(lunar[1], 10);
      const day = Number.parseInt(lunar[2], 10);
      // 以当前触发日所在的农历年为基准逐年推进（闰月不区分、小月缺日取最后一天）
      let lunarYear = solarToLunar(t)?.year ?? t.getFullYear();
      do {
        next = lunarTriggerAfterYear(lunarYear, month, day, t);
        if (!next) break;
        lunarYear = solarToLunar(next)?.year ?? lunarYear + 1;
        guard++;
      } while (next <= now && guard < 500);
    } else {
      const cur = new Date(t.getTime());
      do {
        if (r.repeat === "daily") {
          cur.setDate(cur.getDate() + 1);
        } else if (r.repeat === "weekly") {
          cur.setDate(cur.getDate() + 7);
        } else if (monthlyDay !== null) {
          let y = cur.getFullYear();
          let m0 = cur.getMonth() + 1;
          if (m0 > 11) {
            m0 = 0;
            y += 1;
          }
          cur.setFullYear(y, m0, Math.min(monthlyDay, daysInMonth(y, m0)));
        } else {
          break;
        }
        guard++;
      } while (cur <= now && guard < 20000);
      next = cur;
    }
    if (!next || next.getTime() === t.getTime()) {
      // 未知 repeat 形式或农历超出支持年份：按一次性完成处理，不再无限排期
      r.status = "done";
      this.changed();
      return { ...r };
    }
    const nextIso = nowLocalIso(next);
    if (r.repeat_until && nextIso > r.repeat_until) {
      // 下一次已超过截止时间：本期完成即结束，trigger_at 保留本期时间进历史
      r.status = "done";
      this.changed();
      return { ...r };
    }
    r.trigger_at = nextIso;
    r.status = "confirmed";
    this.changed();
    return { ...r };
  }

  dueForDevice(deviceId: number, nowDate?: Date, user?: string): ReminderRecord[] {
    const nowIso = nowLocalIso(nowDate ?? new Date());
    const due: ReminderRecord[] = [];
    let dirty = false;
    for (const r of this.items.values()) {
      if (r.status !== "confirmed" && r.status !== "triggered") continue;
      // 提前提醒：trigger-advance 到达即可投递（advance 为 0 时即 trigger 本身）
      const advanceMs = (r.advance_minutes || 0) * 60_000;
      const effectiveDue = advanceMs > 0
        ? nowLocalIso(new Date(new Date(r.trigger_at).getTime() - advanceMs))
        : r.trigger_at;
      if (effectiveDue > nowIso) continue;
      // 按目标设备投递（避免给爸爸的提醒弹到妈妈手机）：有 target_device_id
      // 只认 ID；旧数据无 ID 时回退昵称匹配（需传入 user 才能判断）。
      if (r.target_device_id !== undefined || user !== undefined) {
        if (!reminderTargetsDevice(r, deviceId, user)) continue;
      }
      const key = `${r.id}:${deviceId}:${r.trigger_at}`;
      if (this.deliveries.has(key)) continue;
      if (r.status === "confirmed") {
        r.status = "triggered";
        dirty = true;
      }
      due.push({ ...r, status: "triggered" });
    }
    if (dirty) this.changed();
    due.sort((a, b) => a.trigger_at.localeCompare(b.trigger_at));
    return due;
  }

  ack(
    deviceId: number,
    rid: number,
    triggerAt?: string | null,
  ): ReminderRecord | null | "not_due" {
    const r = this.items.get(rid);
    if (!r) return null;
    // 只能确认「已到期且正是这一期」的投递：提前 ack 会永久抑制提醒，
    // 乱填 trigger_at 还能刷投递记录，一律拒绝。
    if (r.status !== "confirmed" && r.status !== "triggered") return "not_due";
    // 提前窗口内（trigger-advance 已到达）可 ack，更早拒绝，避免永久抑制投递
    const advanceMs = (r.advance_minutes || 0) * 60_000;
    const effectiveDue = advanceMs > 0
      ? nowLocalIso(new Date(new Date(r.trigger_at).getTime() - advanceMs))
      : r.trigger_at;
    if (effectiveDue > nowLocalIso()) return "not_due";
    if (triggerAt && triggerAt !== r.trigger_at) return "not_due";
    const key = `${rid}:${deviceId}:${r.trigger_at}`;
    if (!this.deliveries.has(key)) {
      this.deliveries.set(key, nowLocalIso());
      this.pruneDeliveries();
      this.changed();
    }
    return { ...r };
  }
}

export interface ChatSnapshot {
  nextId: number;
  messages: ChatMessageRecord[];
  deleted?: DeletedChatEntry[];
  reads?: ChatReadEntry[];
}

export class ChatStore {
  private onChange?: () => void;
  private nextId = 1;
  private messages: ChatMessageRecord[] = [];
  private deleted: DeletedChatEntry[] = [];
  private reads: ChatReadEntry[] = [];

  constructor(
    snapshot?: ChatSnapshot | null,
    onChange?: () => void,
  ) {
    this.onChange = onChange;
    if (snapshot) this.applySnapshot(snapshot);
  }

  private applySnapshot(snapshot?: ChatSnapshot | null): void {
    this.nextId = 1;
    this.messages = [];
    this.deleted = [];
    this.reads = [];
    if (snapshot) {
      this.nextId = snapshot.nextId || 1;
      // 旧数据补附件字段默认值，保证接口响应字段齐全
      this.messages = (snapshot.messages || []).map((m) => ({
        ...m,
        kind: m.kind === "image" || m.kind === "voice" || m.kind === "call" ? m.kind : "text",
        file_id: typeof m.file_id === "number" ? m.file_id : null,
        file_name: typeof m.file_name === "string" ? m.file_name : null,
        duration_sec: typeof m.duration_sec === "number" ? m.duration_sec : null,
      }));
      this.deleted = (snapshot.deleted || []).slice(-MAX_DELETED_IDS);
      this.reads = (snapshot.reads || []).map((r) => ({ ...r }));
      // 旧数据可能超过保留上限，加载时按会话裁剪到最近若干条
      const channels = new Set(this.messages.map((m) => messageChannel(m)));
      for (const ch of channels) this.trimChannel(ch);
    }
  }

  /** 把某会话裁剪到最近 MAX_CHAT_MESSAGES_PER_CHANNEL 条（删最旧的）。 */
  private trimChannel(channel: string): void {
    let count = 0;
    for (const m of this.messages) {
      if (messageChannel(m) === channel) count++;
    }
    let excess = count - MAX_CHAT_MESSAGES_PER_CHANNEL;
    if (excess <= 0) return;
    this.messages = this.messages.filter((m) => {
      if (excess > 0 && messageChannel(m) === channel) {
        excess--;
        return false;
      }
      return true;
    });
  }

  replaceFromSnapshot(snapshot?: ChatSnapshot | null): void {
    this.applySnapshot(snapshot);
    this.changed();
  }

  snapshot(): ChatSnapshot {
    return {
      nextId: this.nextId,
      messages: this.messages,
      deleted: this.deleted,
      reads: this.reads,
    };
  }

  private changed(): void { this.onChange?.(); }

  send(
    deviceId: number,
    sender: string,
    text: string,
    toDeviceId: number | null = null,
    attachment?: {
      kind: ChatMessageKind;
      file_id: number | null;
      file_name: string | null;
      duration_sec: number | null;
    },
  ): ChatMessageRecord {
    const msg: ChatMessageRecord = {
      id: this.nextId++,
      device_id: deviceId,
      to_device_id: toDeviceId,
      sender,
      text,
      kind: attachment?.kind ?? "text",
      file_id: attachment?.file_id ?? null,
      file_name: attachment?.file_name ?? null,
      duration_sec: attachment?.duration_sec ?? null,
      created_at: nowLocalIso(),
    };
    this.messages.push(msg);
    this.trimChannel(messageChannel(msg));
    this.changed();
    return { ...msg };
  }

  get(mid: number): ChatMessageRecord | null {
    const found = this.messages.find((m) => m.id === mid);
    return found ? { ...found } : null;
  }

  list(
    sinceId?: number | null,
    limit = 50,
    channel = "group",
    beforeId?: number | null,
  ): { messages: ChatMessageRecord[]; hasMore: boolean; deletedIds: number[] } {
    const scoped = this.messages.filter((m) => messageChannel(m) === channel);
    const deletedIds = this.deleted
      .filter((d) => d.channel === channel)
      .map((d) => d.id);

    if (sinceId !== null && sinceId !== undefined) {
      const newer = scoped.filter((m) => m.id > sinceId);
      return {
        messages: newer.slice(0, limit).map((m) => ({ ...m })),
        hasMore: newer.length > limit,
        deletedIds,
      };
    }

    if (beforeId !== null && beforeId !== undefined) {
      const older = scoped.filter((m) => m.id < beforeId);
      const slice = older.slice(-limit);
      return {
        messages: slice.map((m) => ({ ...m })),
        hasMore: older.length > limit,
        deletedIds,
      };
    }

    const slice = scoped.slice(-limit);
    return {
      messages: slice.map((m) => ({ ...m })),
      hasMore: scoped.length > limit,
      deletedIds,
    };
  }

  lastMessage(channel: string): ChatMessageRecord | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (messageChannel(m) === channel) return { ...m };
    }
    return null;
  }

  /** 某设备在某会话的已读位置（无记录为 0）。 */
  lastReadId(deviceId: number, channel: string): number {
    const entry = this.reads.find(
      (r) => r.device_id === deviceId && r.channel === channel,
    );
    return entry ? entry.last_read_id : 0;
  }

  /**
   * 标记已读：只前进不后退，并封顶到该会话现有最大消息 ID
   * （客户端乱填大数不会把未来消息也标成已读）。返回落盘后的已读位置。
   */
  markRead(deviceId: number, channel: string, lastReadId: number): number {
    let maxId = 0;
    for (const m of this.messages) {
      if (messageChannel(m) === channel && m.id > maxId) maxId = m.id;
    }
    const target = Math.min(lastReadId, maxId);
    const entry = this.reads.find(
      (r) => r.device_id === deviceId && r.channel === channel,
    );
    if (entry) {
      if (target <= entry.last_read_id) return entry.last_read_id;
      entry.last_read_id = target;
    } else {
      if (target <= 0) return 0;
      this.reads.push({ device_id: deviceId, channel, last_read_id: target });
    }
    this.changed();
    return target;
  }

  /** 未读数：会话里别人发的、ID 大于自己已读位置的消息条数。 */
  unreadCount(deviceId: number, channel: string): number {
    const readUpTo = this.lastReadId(deviceId, channel);
    let n = 0;
    for (const m of this.messages) {
      if (
        messageChannel(m) === channel &&
        m.id > readUpTo &&
        m.device_id !== deviceId
      ) n++;
    }
    return n;
  }

  /** 会话的全部已读回执（群聊含所有标过已读的家人，私聊含双方）。 */
  readReceipts(channel: string): Array<{ device_id: number; last_read_id: number }> {
    return this.reads
      .filter((r) => r.channel === channel)
      .map((r) => ({ device_id: r.device_id, last_read_id: r.last_read_id }))
      .sort((a, b) => a.device_id - b.device_id);
  }

  /**
   * 附件可见性：附件被当前设备可见的消息引用才可下载——群聊消息全员可见，
   * 私聊消息仅双方可见（管理员不是参与者也不可见）。删消息后引用消失，
   * 附件实体仍在（上传者本人仍可下载，见接口层）。
   */
  attachmentVisibleTo(fileId: number, deviceId: number): boolean {
    for (const m of this.messages) {
      if (m.file_id !== fileId) continue;
      if (m.to_device_id === undefined || m.to_device_id === null) return true;
      if (m.device_id === deviceId || m.to_device_id === deviceId) return true;
    }
    return false;
  }

  /** 文件是否被任一聊天消息引用（兼容旧数据，避免私聊附件出现在共享文件列表）。 */
  isFileReferenced(fileId: number): boolean {
    return this.messages.some((m) => m.file_id === fileId);
  }

  delete(
    mid: number,
    deviceId: number,
    isAdmin: boolean,
  ): [ChatMessageRecord | null, string | null] {
    const idx = this.messages.findIndex((m) => m.id === mid);
    if (idx === -1) return [null, "not_found"];
    const msg = this.messages[idx];
    if (msg.device_id !== deviceId && !isAdmin) return [null, "forbidden"];
    const ch = messageChannel(msg);
    this.messages.splice(idx, 1);
    this.deleted.push({ id: msg.id, channel: ch });
    if (this.deleted.length > MAX_DELETED_IDS) {
      this.deleted = this.deleted.slice(-MAX_DELETED_IDS);
    }
    this.changed();
    return [{ ...msg }, null];
  }
}

export interface AuditSnapshot {
  nextId: number;
  entries: AuditEntry[];
}

export class AuditStore {
  private onChange?: () => void;
  private nextId = 1;
  private entries: AuditEntry[] = [];

  constructor(snapshot?: AuditSnapshot | null, onChange?: () => void) {
    this.onChange = onChange;
    if (snapshot) this.applySnapshot(snapshot);
  }

  private applySnapshot(snapshot?: AuditSnapshot | null): void {
    this.nextId = 1;
    this.entries = [];
    if (snapshot) {
      this.nextId = snapshot.nextId || 1;
      this.entries = snapshot.entries || [];
    }
  }

  replaceFromSnapshot(snapshot?: AuditSnapshot | null): void {
    this.applySnapshot(snapshot);
    this.changed();
  }

  snapshot(): AuditSnapshot {
    return { nextId: this.nextId, entries: this.entries };
  }

  private changed(): void { this.onChange?.(); }

  log(action: string, actorId: number | null, actorName: string, detail: string): void {
    this.entries.push({
      id: this.nextId++,
      action,
      actor_id: actorId,
      actor_name: actorName,
      detail,
      created_at: nowLocalIso(),
    });
    if (this.entries.length > MAX_AUDIT_ENTRIES) {
      this.entries = this.entries.slice(-MAX_AUDIT_ENTRIES);
    }
    this.changed();
  }

  list(limit = 100): AuditEntry[] {
    return this.entries.slice(-limit).reverse().map((e) => ({ ...e }));
  }
}
