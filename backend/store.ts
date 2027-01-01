/** 提醒、按设备投递队列、家庭群聊/私聊与审计日志存储；状态可快照落盘（见 persist.ts）。 */

export interface ReminderRecord {
  id: number;
  creator: string;
  creator_device_id?: number;
  target: string;
  matter: string;
  trigger_at: string;
  repeat: string | null;
  status: string;
  created_at: string;
}

export interface ChatMessageRecord {
  id: number;
  device_id: number;
  to_device_id?: number | null; // null/undefined = 家庭群；number = 私聊对方设备 ID
  sender: string;
  text: string;
  created_at: string;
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

const MAX_DELETED_IDS = 200;
const MAX_AUDIT_ENTRIES = 200;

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
      for (const r of snapshot.items || []) this.items.set(r.id, r);
      this.deliveries = new Map(snapshot.deliveries || []);
    }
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
  ): ReminderRecord {
    const id = this.nextId++;
    const rec: ReminderRecord = {
      id,
      creator,
      creator_device_id: creatorDeviceId,
      target,
      matter,
      trigger_at: triggerAt,
      repeat,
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
      matter?: string;
      trigger_at?: string;
      repeat?: string | null;
    },
  ): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    if (r.status === "cancelled" || r.status === "done") return { ...r };
    if (patch.target !== undefined) r.target = patch.target;
    if (patch.matter !== undefined) r.matter = patch.matter;
    if (patch.trigger_at !== undefined && patch.trigger_at !== r.trigger_at) {
      r.trigger_at = patch.trigger_at;
      if (r.status === "triggered") r.status = "confirmed";
    }
    if (patch.repeat !== undefined) r.repeat = patch.repeat;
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
    if (r.status === "cancelled") return { ...r };
    let nextTrigger = triggerAt ?? r.trigger_at;
    if (delay) {
      const base = new Date(r.trigger_at);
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
    if (r.repeat === "daily") {
      t.setDate(t.getDate() + 1);
    } else if (r.repeat === "weekly") {
      t.setDate(t.getDate() + 7);
    } else if (r.repeat.startsWith("monthly")) {
      const day = r.repeat.includes(":") ? Number.parseInt(r.repeat.split(":")[1], 10) : t.getDate();
      let y = t.getFullYear();
      let m0 = t.getMonth() + 1;
      if (m0 > 11) {
        m0 = 0;
        y += 1;
      }
      t.setFullYear(y, m0, Math.min(day, daysInMonth(y, m0)));
    }
    r.trigger_at = nowLocalIso(t);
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
      if (r.trigger_at > nowIso) continue;
      // 如果传入了 user，则按目标对象投递（避免给爸爸的提醒弹到妈妈手机）
      if (user !== undefined) {
        const isCreator =
          r.creator_device_id === deviceId ||
          (r.creator_device_id === undefined && r.creator === user);
        const matchesTarget =
          r.target === user ||
          r.target === "全家" ||
          (r.target === "我" && isCreator);
        if (!matchesTarget) continue;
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

  ack(deviceId: number, rid: number, triggerAt?: string | null): ReminderRecord | null {
    const r = this.items.get(rid);
    if (!r) return null;
    const key = `${rid}:${deviceId}:${triggerAt ?? r.trigger_at}`;
    if (!this.deliveries.has(key)) {
      this.deliveries.set(key, nowLocalIso());
      this.changed();
    }
    return { ...r };
  }
}

export interface ChatSnapshot {
  nextId: number;
  messages: ChatMessageRecord[];
  deleted?: DeletedChatEntry[];
}

export class ChatStore {
  private onChange?: () => void;
  private nextId = 1;
  private messages: ChatMessageRecord[] = [];
  private deleted: DeletedChatEntry[] = [];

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
    if (snapshot) {
      this.nextId = snapshot.nextId || 1;
      this.messages = snapshot.messages || [];
      this.deleted = snapshot.deleted || [];
    }
  }

  replaceFromSnapshot(snapshot?: ChatSnapshot | null): void {
    this.applySnapshot(snapshot);
    this.changed();
  }

  snapshot(): ChatSnapshot {
    return { nextId: this.nextId, messages: this.messages, deleted: this.deleted };
  }

  private changed(): void { this.onChange?.(); }

  send(
    deviceId: number,
    sender: string,
    text: string,
    toDeviceId: number | null = null,
  ): ChatMessageRecord {
    const msg: ChatMessageRecord = {
      id: this.nextId++,
      device_id: deviceId,
      to_device_id: toDeviceId,
      sender,
      text,
      created_at: nowLocalIso(),
    };
    this.messages.push(msg);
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
