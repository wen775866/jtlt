/**
 * JSON 文件持久化（纯 Node 内置模块，无原生编译依赖）。
 * 闲置手机 Termux 与 Linux 小主机都能跑；写入用临时文件 + rename 原子替换，
 * 避免断电/被杀进程时写坏数据文件。同时提供目录受限的手动备份与恢复。
 */
import fs from "node:fs";
import path from "node:path";

export interface SavedServiceConfig {
  selected_services: string[];
  updated_at: string;
}

export interface PersistedState {
  version: 1;
  auth?: unknown;
  reminders?: unknown;
  chat?: unknown;
  audit?: unknown;
  nas?: unknown;
  config?: SavedServiceConfig;
}

export interface BackupMeta {
  name: string;
  size_bytes: number;
  created_at: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isPosInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}
function isNonNegNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}
function isStr(v: unknown): v is string {
  return typeof v === "string";
}
function isStrOrNull(v: unknown): boolean {
  return v === null || typeof v === "string";
}
function isIdOrNullOrUndef(v: unknown): boolean {
  return v === undefined || v === null || isPosInt(v);
}

/** 校验 nextId（若存在）为正整数且大于所有已用 id，避免恢复后新记录撞号。 */
function checkNextId(section: Record<string, unknown>, key: string, ids: number[]): boolean {
  const next = section[key];
  if (next === undefined) {
    // 缺失计数器按最大 ID + 1 重建，避免恢复后新记录撞号覆盖旧记录
    section[key] = (ids.length ? Math.max(...ids) : 0) + 1;
    return true;
  }
  if (!isPosInt(next)) return false;
  return ids.every((id) => next > id);
}

const REMINDER_STATUSES = new Set(["pending", "confirmed", "triggered", "done", "cancelled"]);

/**
 * 备份恢复前的深度校验：version 与 auth/reminders/chat/audit/config
 * 的结构和字段类型逐项检查。缺失的分区视为旧备份（按空处理）；
 * 分区存在但结构不对则抛 invalid_backup_format，恢复接口据此拒绝且不改现有数据。
 */
export function validatePersistedState(value: unknown): PersistedState {
  const bad = (): never => {
    throw new Error("invalid_backup_format");
  };
  if (!isPlainObject(value) || value.version !== 1) bad();
  const state = value as Record<string, unknown>;

  if (state.auth !== undefined) {
    if (!isPlainObject(state.auth)) bad();
    const auth = state.auth as Record<string, unknown>;
    if (!Array.isArray(auth.devices)) bad();
    const deviceIds: number[] = [];
    for (const d of auth.devices as unknown[]) {
      if (!isPlainObject(d)) bad();
      const dev = d as Record<string, unknown>;
      if (
        !isPosInt(dev.id) ||
        !isStr(dev.token_hash) || dev.token_hash.length === 0 ||
        !isStr(dev.device_name) ||
        !isStr(dev.user) ||
        (dev.role !== "admin" && dev.role !== "member" && dev.role !== "guest") ||
        !isStr(dev.created_at) ||
        !(dev.revoked_at === undefined || isStrOrNull(dev.revoked_at))
      ) bad();
      deviceIds.push(dev.id as number);
    }
    if (new Set(deviceIds).size !== deviceIds.length) bad();
    if (!checkNextId(auth, "nextDeviceId", deviceIds)) bad();
    if (auth.codes !== undefined) {
      if (!Array.isArray(auth.codes)) bad();
      const codeIds: number[] = [];
      for (const c of auth.codes as unknown[]) {
        if (!isPlainObject(c)) bad();
        const code = c as Record<string, unknown>;
        if (
          !isPosInt(code.id) ||
          !isStr(code.code_hash) ||
          !(code.created_by === null || isPosInt(code.created_by)) ||
          !isStr(code.created_at) ||
          !isNonNegNumber(code.expires_at) ||
          !isStrOrNull(code.used_at)
        ) bad();
        codeIds.push(code.id as number);
      }
      if (!checkNextId(auth, "nextCodeId", codeIds)) bad();
    }
    if (auth.lockedUntilMs !== undefined && !isNonNegNumber(auth.lockedUntilMs)) bad();
    if (auth.pairLocks !== undefined) {
      if (!Array.isArray(auth.pairLocks)) bad();
      for (const pair of auth.pairLocks as unknown[]) {
        if (
          !Array.isArray(pair) || pair.length !== 2 ||
          !isStr(pair[0]) || !isNonNegNumber(pair[1])
        ) bad();
      }
    }
  }

  if (state.reminders !== undefined) {
    if (!isPlainObject(state.reminders)) bad();
    const reminders = state.reminders as Record<string, unknown>;
    if (!Array.isArray(reminders.items)) bad();
    const ids: number[] = [];
    for (const r of reminders.items as unknown[]) {
      if (!isPlainObject(r)) bad();
      const rem = r as Record<string, unknown>;
      if (
        !isPosInt(rem.id) ||
        !isStr(rem.creator) ||
        !(rem.creator_device_id === undefined || isPosInt(rem.creator_device_id)) ||
        !isStr(rem.target) ||
        !isIdOrNullOrUndef(rem.target_device_id) ||
        !isStr(rem.matter) ||
        !isStr(rem.trigger_at) ||
        Number.isNaN(new Date(rem.trigger_at as string).getTime()) ||
        !(rem.repeat === undefined || isStrOrNull(rem.repeat)) ||
        (typeof rem.repeat === "string" && rem.repeat !== "" &&
          !/^(daily|weekly|monthly(:([1-9]|[12]\d|3[01]))?|yearly:(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])|lunar:(0[1-9]|1[0-2])-(0[1-9]|[12]\d|30))$/.test(rem.repeat)) ||
        !(rem.advance_minutes === undefined ||
          (typeof rem.advance_minutes === "number" &&
            Number.isInteger(rem.advance_minutes) &&
            rem.advance_minutes >= 0 && rem.advance_minutes <= 10080)) ||
        !(rem.repeat_until === undefined || isStrOrNull(rem.repeat_until)) ||
        (typeof rem.repeat_until === "string" &&
          Number.isNaN(new Date(rem.repeat_until).getTime())) ||
        !isStr(rem.status) || !REMINDER_STATUSES.has(rem.status as string) ||
        !isStr(rem.created_at)
      ) bad();
      ids.push(rem.id as number);
    }
    if (new Set(ids).size !== ids.length) bad();
    if (!checkNextId(reminders, "nextId", ids)) bad();
    if (reminders.deliveries !== undefined) {
      if (!Array.isArray(reminders.deliveries)) bad();
      for (const pair of reminders.deliveries as unknown[]) {
        if (
          !Array.isArray(pair) || pair.length !== 2 ||
          !isStr(pair[0]) || !isStr(pair[1])
        ) bad();
      }
    }
  }

  if (state.chat !== undefined) {
    if (!isPlainObject(state.chat)) bad();
    const chat = state.chat as Record<string, unknown>;
    if (!Array.isArray(chat.messages)) bad();
    const ids: number[] = [];
    for (const m of chat.messages as unknown[]) {
      if (!isPlainObject(m)) bad();
      const msg = m as Record<string, unknown>;
      if (
        !isPosInt(msg.id) ||
        !isPosInt(msg.device_id) ||
        !isIdOrNullOrUndef(msg.to_device_id) ||
        !isStr(msg.sender) ||
        !isStr(msg.text) ||
        !(msg.kind === undefined || msg.kind === "text" || msg.kind === "image" || msg.kind === "voice" || msg.kind === "call") ||
        !isIdOrNullOrUndef(msg.file_id) ||
        !(msg.file_name === undefined || isStrOrNull(msg.file_name)) ||
        !(msg.duration_sec === undefined || msg.duration_sec === null || isNonNegNumber(msg.duration_sec)) ||
        !isStr(msg.created_at)
      ) bad();
      ids.push(msg.id as number);
    }
    if (new Set(ids).size !== ids.length) bad();
    if (!checkNextId(chat, "nextId", ids)) bad();
    if (chat.deleted !== undefined) {
      if (!Array.isArray(chat.deleted)) bad();
      for (const d of chat.deleted as unknown[]) {
        if (!isPlainObject(d)) bad();
        const entry = d as Record<string, unknown>;
        if (!isPosInt(entry.id) || !isStr(entry.channel)) bad();
      }
    }
    if (chat.reads !== undefined) {
      if (!Array.isArray(chat.reads)) bad();
      for (const r of chat.reads as unknown[]) {
        if (!isPlainObject(r)) bad();
        const entry = r as Record<string, unknown>;
        if (
          !isPosInt(entry.device_id) || !isStr(entry.channel) ||
          !(typeof entry.last_read_id === "number" &&
            Number.isInteger(entry.last_read_id) && entry.last_read_id >= 0)
        ) bad();
      }
    }
  }

  if (state.audit !== undefined) {
    if (!isPlainObject(state.audit)) bad();
    const audit = state.audit as Record<string, unknown>;
    if (!Array.isArray(audit.entries)) bad();
    const ids: number[] = [];
    for (const e of audit.entries as unknown[]) {
      if (!isPlainObject(e)) bad();
      const entry = e as Record<string, unknown>;
      if (
        !isPosInt(entry.id) ||
        !isStr(entry.action) ||
        !(entry.actor_id === null || isPosInt(entry.actor_id)) ||
        !isStr(entry.actor_name) ||
        !isStr(entry.detail) ||
        !isStr(entry.created_at)
      ) bad();
      ids.push(entry.id as number);
    }
    if (new Set(ids).size !== ids.length) bad();
    if (!checkNextId(audit, "nextId", ids)) bad();
  }

  if (state.nas !== undefined) {
    if (!isPlainObject(state.nas)) bad();
    const nas = state.nas as Record<string, unknown>;
    const checkList = (
      key: string,
      nextKey: string,
      check: (row: Record<string, unknown>) => boolean,
    ) => {
      if (nas[key] === undefined) return;
      if (!Array.isArray(nas[key])) bad();
      const ids: number[] = [];
      for (const row of nas[key] as unknown[]) {
        if (!isPlainObject(row)) bad();
        const r = row as Record<string, unknown>;
        if (!isPosInt(r.id) || !check(r)) bad();
        ids.push(r.id as number);
      }
      if (new Set(ids).size !== ids.length) bad();
      if (!checkNextId(nas, nextKey, ids)) bad();
    };
    checkList("files", "nextFileId", (r) =>
      ["files", "album", "media", "downloads"].includes(r.category as string) &&
      isStr(r.name) && isStr(r.stored_name) &&
      r.stored_name !== "." && r.stored_name !== ".." &&
      !(r.stored_name as string).includes("/") && !(r.stored_name as string).includes("\\") &&
      isNonNegNumber(r.size) && isStr(r.mime) &&
      isIdOrNullOrUndef(r.owner_device_id) && isStr(r.owner_name) && isStr(r.created_at) &&
      (r.chat_attachment === undefined || typeof r.chat_attachment === "boolean"));
    checkList("vaultEntries", "nextVaultId", (r) =>
      isStr(r.iv) && isStr(r.tag) && isStr(r.cipher) &&
      isStr(r.created_at) && isStr(r.updated_at));
    checkList("smartDevices", "nextDeviceId", (r) =>
      isStr(r.name) && (r.kind === "simulated" || r.kind === "http") &&
      isStrOrNull(r.on_url) && isStrOrNull(r.off_url) &&
      (r.method === "GET" || r.method === "POST") &&
      ["on", "off", "unknown"].includes(r.state as string) &&
      isStr(r.updated_at) && isStrOrNull(r.last_error));
    checkList("downloads", "nextDownloadId", (r) =>
      isStr(r.url) && isStr(r.name) &&
      ["downloading", "done", "failed", "cancelled"].includes(r.status as string) &&
      isNonNegNumber(r.received) &&
      (r.total === null || isNonNegNumber(r.total)) &&
      isIdOrNullOrUndef(r.file_id) && isStrOrNull(r.error) &&
      isPosInt(r.owner_device_id) && isStr(r.owner_name) &&
      isStr(r.created_at) && isStrOrNull(r.finished_at));
    if (nas.vault !== undefined && nas.vault !== null) {
      if (!isPlainObject(nas.vault)) bad();
      const v = nas.vault as Record<string, unknown>;
      if (
        !isStr(v.salt) || !isStr(v.verifier_iv) ||
        !isStr(v.verifier_tag) || !isStr(v.verifier_cipher) ||
        !isStr(v.created_at)
      ) bad();
    }
  }


  if (state.config !== undefined) {
    if (!isPlainObject(state.config)) bad();
    const config = state.config as Record<string, unknown>;
    if (
      !Array.isArray(config.selected_services) ||
      !(config.selected_services as unknown[]).every((s) => isStr(s)) ||
      !isStr(config.updated_at)
    ) bad();
  }

  return value as PersistedState;
}

const BACKUP_NAME_RE = /^backup-\d{8}-\d{6}(?:-[a-z0-9]{1,8})?\.json$/;
const MAX_BACKUPS = 20;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatBackupStamp(d = new Date()): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

/** 临时文件（随机后缀、排他创建）+ fsync 文件 + rename + fsync 目录：
 *  断电后已确认的数据不回退。 */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* 部分文件系统不支持目录 fsync，忽略 */ }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export class JsonStateFile {
  private file: string;
  readonly backupDir: string;

  constructor(file: string) {
    this.file = file;
    this.backupDir = path.join(path.dirname(file), "backups");
  }

  load(): PersistedState {
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      // 语义损坏（结构不对/版本不符）也隔离原文件，禁止以空状态覆盖
      return validatePersistedState(parsed);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // 数据文件损坏时先备份再从空状态启动，避免直接覆盖丢数据
        const backup = `${this.file}.corrupt-${Date.now()}`;
        try { fs.renameSync(this.file, backup); } catch { /* ignore */ }
        console.error(`[persist] 数据文件读取失败，已备份到 ${backup}:`, err);
      }
    }
    return { version: 1 };
  }

  save(state: PersistedState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify(state));
  }

  resolveBackupPath(name: string): string | null {
    if (!BACKUP_NAME_RE.test(name)) return null;
    const baseDir = path.resolve(this.backupDir);
    const resolved = path.resolve(baseDir, name);
    if (!resolved.startsWith(baseDir + path.sep)) return null;
    try {
      if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) return null;
    } catch { return null; }
    return resolved;
  }

  createBackup(state: PersistedState, suffix?: string, maxBackups = MAX_BACKUPS): BackupMeta {
    fs.mkdirSync(this.backupDir, { recursive: true });
    const rawSuffix = suffix ? suffix.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) : "";
    const cleanSuffix = rawSuffix ? `-${rawSuffix}` : "";
    const stamp = formatBackupStamp();
    let name = `backup-${stamp}${cleanSuffix}.json`;
    let fullPath = path.join(this.backupDir, name);
    let seq = 1;
    while (fs.existsSync(fullPath) && seq < 100) {
      const seqSuffix = rawSuffix ? `-${rawSuffix.slice(0, 6)}${seq}` : `-${seq}`;
      name = `backup-${stamp}${seqSuffix}.json`;
      fullPath = path.join(this.backupDir, name);
      seq++;
    }
    writeFileAtomic(fullPath, JSON.stringify(state, null, 2));
    this.pruneBackups(maxBackups);
    const stat = fs.statSync(fullPath);
    return {
      name,
      size_bytes: stat.size,
      created_at: stat.mtime.toISOString(),
    };
  }

  listBackups(): BackupMeta[] {
    try {
      if (!fs.existsSync(this.backupDir)) return [];
      const entries = fs.readdirSync(this.backupDir);
      const result: BackupMeta[] = [];
      for (const name of entries) {
        const fullPath = this.resolveBackupPath(name);
        if (!fullPath) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;
          result.push({
            name,
            size_bytes: stat.size,
            created_at: stat.mtime.toISOString(),
          });
        } catch { /* ignore unreadable */ }
      }
      result.sort((a, b) => b.name.localeCompare(a.name));
      return result;
    } catch {
      return [];
    }
  }

  readBackup(name: string): PersistedState | null {
    const fullPath = this.resolveBackupPath(name);
    if (!fullPath || !fs.existsSync(fullPath)) return null;
    const raw = fs.readFileSync(fullPath, "utf8");
    // JSON 损坏或结构深度校验不合格都抛错，恢复接口据此 400 且不改现有数据
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("invalid_backup_format");
    }
    return validatePersistedState(parsed);
  }

  deleteBackup(name: string): boolean {
    const fullPath = this.resolveBackupPath(name);
    if (!fullPath || !fs.existsSync(fullPath)) return false;
    fs.rmSync(fullPath, { force: true });
    return true;
  }

  private pruneBackups(maxBackups = MAX_BACKUPS): void {
    const limit = Math.max(MAX_BACKUPS, maxBackups);
    const list = this.listBackups();
    for (const old of list.slice(limit)) {
      const fullPath = this.resolveBackupPath(old.name);
      if (fullPath) {
        try { fs.rmSync(fullPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}
