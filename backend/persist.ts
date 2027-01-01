/**
 * JSON 文件持久化（纯 Node 内置模块，无原生编译依赖）。
 * 闲置手机 Termux 与 Linux 小主机都能跑；写入用临时文件 + rename 原子替换，
 * 避免断电/被杀进程时写坏数据文件。数据量是家庭级（设备/提醒/群聊），
 * 全量快照足够，不需要 SQLite 原生模块。
 */
import fs from "node:fs";
import path from "node:path";

export interface PersistedState {
  version: 1;
  auth?: unknown;
  reminders?: unknown;
  chat?: unknown;
}

export class JsonStateFile {
  private file: string;
  constructor(file: string) {
    this.file = file;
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
}
