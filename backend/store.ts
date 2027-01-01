/** 提醒、按设备投递队列与家庭群聊存储；状态可快照落盘（见 persist.ts），重启不丢。 */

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
  sender: string;
  text: string;
  created_at: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function nowLocalIso(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(year, monthIndex0 + 1, 0).getDate();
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
    if (snapshot) {
      this.nextId = snapshot.nextId || 1;
      for (const r of snapshot.items || []) this.items.set(r.id, r);
      this.deliveries = new Map(snapshot.deliveries || []);
    }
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

  get(rid: number): ReminderRecord | null {
    const r = this.items.get(rid);
    return r ? { ...r } : null;
  }

  list(status?: string | null): ReminderRecord[] {
    const all = Array.from(this.items.values());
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

  dueForDevice(deviceId: number, nowDate?: Date): ReminderRecord[] {
    const nowIso = nowLocalIso(nowDate ?? new Date());
    const due: ReminderRecord[] = [];
    let dirty = false;
    for (const r of this.items.values()) {
      if (r.status !== "confirmed" && r.status !== "triggered") continue;
      if (r.trigger_at > nowIso) continue;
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
}

export class ChatStore {
  private onChange?: () => void;
  private nextId = 1;
  private messages: ChatMessageRecord[] = [];

  constructor(
    snapshot?: ChatSnapshot | null,
    onChange?: () => void,
  ) {
    this.onChange = onChange;
    if (snapshot) {
      this.nextId = snapshot.nextId || 1;
      this.messages = snapshot.messages || [];
    }
  }

  snapshot(): ChatSnapshot {
    return { nextId: this.nextId, messages: this.messages };
  }

  private changed(): void { this.onChange?.(); }

  send(deviceId: number, sender: string, text: string): ChatMessageRecord {
    const msg: ChatMessageRecord = {
      id: this.nextId++,
      device_id: deviceId,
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

  list(sinceId?: number | null, limit = 50): ChatMessageRecord[] {
    if (sinceId !== null && sinceId !== undefined) {
      return this.messages
        .filter((m) => m.id > sinceId)
        .slice(0, limit)
        .map((m) => ({ ...m }));
    }
    return this.messages.slice(-limit).map((m) => ({ ...m }));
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
    this.messages.splice(idx, 1);
    this.changed();
    return [{ ...msg }, null];
  }
}
