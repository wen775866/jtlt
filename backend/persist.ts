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
  config?: SavedServiceConfig;
}

export interface BackupMeta {
  name: string;
  size_bytes: number;
  created_at: string;
}

const BACKUP_NAME_RE = /^backup-\d{8}-\d{6}(?:-[a-z0-9]{1,8})?\.json$/;
const MAX_BACKUPS = 20;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatBackupStamp(d = new Date()): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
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
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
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
    const tmp = `${this.file}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  resolveBackupPath(name: string): string | null {
    if (!BACKUP_NAME_RE.test(name)) return null;
    const baseDir = path.resolve(this.backupDir);
    const resolved = path.resolve(baseDir, name);
    if (!resolved.startsWith(baseDir + path.sep)) return null;
    return resolved;
  }

  createBackup(state: PersistedState, suffix?: string): BackupMeta {
    fs.mkdirSync(this.backupDir, { recursive: true });
    const cleanSuffix = suffix ? `-${suffix.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}` : "";
    let name = `backup-${formatBackupStamp()}${cleanSuffix}.json`;
    let fullPath = path.join(this.backupDir, name);
    let seq = 1;
    while (fs.existsSync(fullPath) && seq < 100) {
      name = `backup-${formatBackupStamp()}-${seq}.json`;
      fullPath = path.join(this.backupDir, name);
      seq++;
    }
    const content = JSON.stringify(state, null, 2);
    const tmp = `${fullPath}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, content, { mode: 0o600 });
      fs.renameSync(tmp, fullPath);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
    this.pruneBackups();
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
    const parsed = JSON.parse(raw) as PersistedState;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1) {
      throw new Error("invalid_backup_format");
    }
    return parsed;
  }

  deleteBackup(name: string): boolean {
    const fullPath = this.resolveBackupPath(name);
    if (!fullPath || !fs.existsSync(fullPath)) return false;
    fs.rmSync(fullPath, { force: true });
    return true;
  }

  private pruneBackups(): void {
    const list = this.listBackups();
    for (const old of list.slice(MAX_BACKUPS)) {
      const fullPath = this.resolveBackupPath(old.name);
      if (fullPath) {
        try { fs.rmSync(fullPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}
