/**
 * NAS 服务：文件共享 / 家庭相册 / 影视库 / 密码保险箱 / 智能家居 / 下载机。
 * 全部纯 Node 内置模块，与提醒/聊天同一进程、同一 JSON 状态文件落盘。
 *
 * 文件类（files/album/media/downloads）实体存在数据目录子目录，元数据进
 * state.json 的 nas 分区；落盘文件名一律服务端随机生成，客户端文件名只作
 * 显示，杜绝路径穿越。读取前校验真实路径在所属目录内且不是符号链接。
 *
 * 密码保险箱：管理员首次设置主密码，scrypt 派生 256 位密钥，条目整体
 * JSON 用 AES-256-GCM 加密落盘（state.json 里只有密文）；解锁后服务端
 * 内存里保留 30 分钟会话密钥，过期/锁定即清。主密码丢失条目无法恢复，
 * 服务端不保存主密码与明文。
 */
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { nowLocalIso } from "./store.ts";

export type FileCategory = "files" | "album" | "media" | "downloads";
export const FILE_CATEGORIES: FileCategory[] = ["files", "album", "media", "downloads"];

export interface NasFileRecord {
  id: number;
  category: FileCategory;
  name: string; // 显示名（客户端原名，已清洗）
  stored_name: string; // 数据目录内的实际文件名（服务端生成或扫描到的原名）
  size: number;
  mime: string;
  owner_device_id: number | null; // null = 扫描/下载机等系统来源
  owner_name: string;
  created_at: string;
  scanned?: boolean;
  /** 聊天附件标记：禁止出现在 /api/files 共享文件列表与票据下载接口中。 */
  chat_attachment?: boolean;
}

export interface VaultEntryRecord {
  id: number;
  iv: string; // base64
  tag: string; // base64
  cipher: string; // base64，AES-256-GCM 加密的条目 JSON
  created_at: string;
  updated_at: string;
}

export interface VaultMeta {
  salt: string; // base64
  verifier_iv: string;
  verifier_tag: string;
  verifier_cipher: string; // 加密的固定明文，校验主密码
  created_at: string;
}

export interface SmartDeviceRecord {
  id: number;
  name: string;
  kind: "simulated" | "http";
  on_url: string | null;
  off_url: string | null;
  method: "GET" | "POST";
  state: "on" | "off" | "unknown";
  updated_at: string;
  last_error: string | null;
}

export interface DownloadRecord {
  id: number;
  url: string;
  name: string;
  status: "downloading" | "done" | "failed" | "cancelled";
  received: number;
  total: number | null;
  file_id: number | null;
  error: string | null;
  owner_device_id: number;
  owner_name: string;
  created_at: string;
  finished_at: string | null;
}

export interface NasSnapshot {
  nextFileId: number;
  nextVaultId: number;
  nextDeviceId: number;
  nextDownloadId: number;
  files: NasFileRecord[];
  vault: VaultMeta | null;
  vaultEntries: VaultEntryRecord[];
  smartDevices: SmartDeviceRecord[];
  downloads: DownloadRecord[];
}

const VAULT_VERIFIER = "family-butler-vault-v1";
const VAULT_SESSION_TTL_MS = 30 * 60_000;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export function mimeOf(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".heic": "image/heic", ".avif": "image/avif",
    ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime",
    ".webm": "video/webm", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac",
    ".m4a": "audio/mp4", ".ogg": "audio/ogg",
    ".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8", ".json": "application/json",
    ".zip": "application/zip", ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return map[ext] || "application/octet-stream";
}

export const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".heic", ".avif"]);
export const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi"]);

/** 清洗客户端文件名：只留 basename、去控制字符与路径分隔符，限长。 */
export function sanitizeDisplayName(raw: string): string {
  let name = raw.replace(/\\/g, "/").split("/").pop() || "";
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  name = name.replace(/^\.+/, "").trim();
  if (name.length > 200) {
    const ext = path.extname(name).slice(0, 16);
    name = name.slice(0, 200 - ext.length) + ext;
  }
  return name || "未命名文件";
}

function storedNameFor(displayName: string): string {
  const ext = path.extname(displayName).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 16);
  return `${crypto.randomBytes(16).toString("hex")}${ext}`;
}

// ---------- IP 私网判断（下载机 SSRF 防护） ----------

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  return nums.some((n) => n < 0 || n > 255) ? null : nums;
}

/** 链路本地/元数据地址永远拒绝（即使 ALLOW_PRIVATE_DOWNLOADS）。 */
export function isAlwaysBlockedIp(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isAlwaysBlockedIp(mapped[1]);
  const v4 = ipv4Parts(lower);
  if (v4) return v4[0] === 169 && v4[1] === 254; // 含云元数据 169.254.169.254
  return lower.startsWith("fe8") || lower.startsWith("fe9") ||
    lower.startsWith("fea") || lower.startsWith("feb"); // fe80::/10
}

/** 构造兼容 Node 20/22 autoSelectFamily (opts.all) 的固定 IP lookup 函数。 */
function makePinnedLookup(pinnedIp: string) {
  const family = net.isIP(pinnedIp) || 4;
  return (
    _hostname: string,
    opts: unknown,
    cb: (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
  ) => {
    const wantAll = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
    if (wantAll) {
      cb(null, [{ address: pinnedIp, family }]);
    } else {
      cb(null, pinnedIp, family);
    }
  };
}

export const MAX_CONCURRENT_DOWNLOADS = 3;

export function isPrivateIp(ip: string): boolean {
  if (isAlwaysBlockedIp(ip)) return true;
  const v4 = ipv4Parts(ip);
  if (v4) {
    const [a, b] = v4;
    return a === 0 || a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) ||
      a >= 224;
  }
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7（粗判，含 fd）
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  return false;
}

export interface VaultEntryPlain {
  title: string;
  username: string;
  password: string;
  url: string;
  note: string;
}

interface VaultSession {
  deviceId: number;
  key: Buffer;
  expiresAt: number;
}

export class NasStore {
  private onChange?: () => void;
  readonly dataDir: string;
  private nextFileId = 1;
  private nextVaultId = 1;
  private nextDeviceId = 1;
  private nextDownloadId = 1;
  private files = new Map<number, NasFileRecord>();
  private vault: VaultMeta | null = null;
  private vaultEntries = new Map<number, VaultEntryRecord>();
  private smartDevices = new Map<number, SmartDeviceRecord>();
  private downloads = new Map<number, DownloadRecord>();
  private vaultSessions = new Map<string, VaultSession>();
  private activeDownloads = new Map<number, http.ClientRequest>();

  constructor(dataDir: string, snapshot?: NasSnapshot | null, onChange?: () => void) {
    this.dataDir = dataDir;
    this.onChange = onChange;
    if (snapshot) this.applySnapshot(snapshot);
    // 重启后未完成的下载标记失败（进程已不在下载）
    for (const d of this.downloads.values()) {
      if (d.status === "downloading") {
        d.status = "failed";
        d.error = "服务重启，下载中断";
        d.finished_at = nowLocalIso();
      }
    }
  }

  private applySnapshot(snapshot?: NasSnapshot | null): void {
    this.nextFileId = 1;
    this.nextVaultId = 1;
    this.nextDeviceId = 1;
    this.nextDownloadId = 1;
    this.files.clear();
    this.vault = null;
    this.vaultEntries.clear();
    this.smartDevices.clear();
    this.downloads.clear();
    if (snapshot) {
      this.nextFileId = snapshot.nextFileId || 1;
      this.nextVaultId = snapshot.nextVaultId || 1;
      this.nextDeviceId = snapshot.nextDeviceId || 1;
      this.nextDownloadId = snapshot.nextDownloadId || 1;
      for (const f of snapshot.files || []) this.files.set(f.id, { ...f });
      this.vault = snapshot.vault ?? null;
      for (const e of snapshot.vaultEntries || []) this.vaultEntries.set(e.id, { ...e });
      for (const d of snapshot.smartDevices || []) this.smartDevices.set(d.id, { ...d });
      for (const d of snapshot.downloads || []) this.downloads.set(d.id, { ...d });
    }
  }

  replaceFromSnapshot(snapshot?: NasSnapshot | null): void {
    for (const id of Array.from(this.activeDownloads.keys())) this.cancelDownload(id);
    this.vaultSessions.clear();
    this.applySnapshot(snapshot);
    this.changed();
  }

  /**
   * 落盘失败回滚专用：只恢复元数据，不取消正在进行的下载、不清保险箱会话，
   * 也不触发落盘（调用方 wrap 已保证磁盘仍是回滚前状态）。
   */
  rollbackToSnapshot(snapshot?: NasSnapshot | null): void {
    this.applySnapshot(snapshot);
  }

  snapshot(): NasSnapshot {
    return {
      nextFileId: this.nextFileId,
      nextVaultId: this.nextVaultId,
      nextDeviceId: this.nextDeviceId,
      nextDownloadId: this.nextDownloadId,
      files: Array.from(this.files.values()),
      vault: this.vault,
      vaultEntries: Array.from(this.vaultEntries.values()),
      smartDevices: Array.from(this.smartDevices.values()),
      downloads: Array.from(this.downloads.values()),
    };
  }

  private changed(): void { this.onChange?.(); }

  categoryDir(category: FileCategory): string {
    return path.join(this.dataDir, category);
  }

  ensureDirs(): void {
    for (const c of FILE_CATEGORIES) {
      fs.mkdirSync(this.categoryDir(c), { recursive: true });
    }
  }

  /**
   * 解析记录对应的真实文件路径：必须在所属分类目录内、不是符号链接、
   * 是普通文件。任何异常返回 null（调用方 404，不泄露细节）。
   */
  resolveFilePath(rec: NasFileRecord): string | null {
    const dir = path.resolve(this.categoryDir(rec.category));
    const full = path.resolve(dir, rec.stored_name);
    if (!full.startsWith(dir + path.sep)) return null;
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const real = fs.realpathSync(full);
      if (!real.startsWith(fs.realpathSync(dir) + path.sep)) return null;
      return full;
    } catch {
      return null;
    }
  }

  listFiles(category: FileCategory): NasFileRecord[] {
    return Array.from(this.files.values())
      .filter((f) => f.category === category)
      .sort((a, b) => b.id - a.id)
      .map((f) => ({ ...f }));
  }

  getFile(id: number): NasFileRecord | null {
    const f = this.files.get(id);
    return f ? { ...f } : null;
  }

  totalBytes(category: FileCategory): number {
    let n = 0;
    for (const f of this.files.values()) if (f.category === category) n += f.size;
    return n;
  }

  /**
   * 把已写好的临时文件登记为正式文件（调用方负责流式写入 tmpPath 并限大小）。
   * tmpPath 必须在同一分类目录内，rename 到随机 stored_name。
   */
  registerUploadedFile(
    category: FileCategory,
    displayName: string,
    tmpPath: string,
    size: number,
    ownerDeviceId: number | null,
    ownerName: string,
    options?: { chatAttachment?: boolean },
  ): NasFileRecord {
    const dir = this.categoryDir(category);
    fs.mkdirSync(dir, { recursive: true });
    const stored = storedNameFor(displayName);
    fs.renameSync(tmpPath, path.join(dir, stored));
    const rec: NasFileRecord = {
      id: this.nextFileId++,
      category,
      name: displayName,
      stored_name: stored,
      size,
      mime: mimeOf(displayName),
      owner_device_id: ownerDeviceId,
      owner_name: ownerName,
      created_at: nowLocalIso(),
      ...(options?.chatAttachment ? { chat_attachment: true } : {}),
    };
    this.files.set(rec.id, rec);
    this.changed();
    return { ...rec };
  }

  newTmpPath(category: FileCategory): string {
    const dir = this.categoryDir(category);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `.upload-${crypto.randomBytes(8).toString("hex")}.tmp`);
  }

  deleteFile(id: number): NasFileRecord | null {
    const rec = this.files.get(id);
    if (!rec) return null;
    const full = this.resolveFilePath(rec);
    this.files.delete(id);
    this.changed();
    if (full) {
      try { fs.rmSync(full, { force: true }); } catch { /* 记录已删，文件残留可手动清 */ }
    }
    return { ...rec };
  }

  /**
   * 扫描媒体目录：管理员把视频直接拷进 DATA_DIR/media 后，列表时自动登记。
   * 只登记普通文件（跳过符号链接与隐藏文件），已登记的不重复。
   */
  scanMediaDir(): number {
    const dir = this.categoryDir("media");
    let added = 0;
    let entries: string[] = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      entries = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    const known = new Set(
      Array.from(this.files.values())
        .filter((f) => f.category === "media")
        .map((f) => f.stored_name),
    );
    for (const name of entries) {
      if (name.startsWith(".") || known.has(name)) continue;
      if (!VIDEO_EXTS.has(path.extname(name).toLowerCase())) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const rec: NasFileRecord = {
          id: this.nextFileId++,
          category: "media",
          name: sanitizeDisplayName(name),
          stored_name: name,
          size: st.size,
          mime: mimeOf(name),
          owner_device_id: null,
          owner_name: "媒体目录",
          created_at: nowLocalIso(st.mtime),
          scanned: true,
        };
        this.files.set(rec.id, rec);
        added++;
      } catch { /* 跳过读不了的文件 */ }
    }
    if (added > 0) this.changed();
    return added;
  }

  // ---------- 密码保险箱 ----------

  vaultInitialized(): boolean {
    return this.vault !== null;
  }

  private deriveKey(masterPassword: string, saltB64: string): Buffer {
    return crypto.scryptSync(masterPassword, Buffer.from(saltB64, "base64"), 32, {
      N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
    });
  }

  private encryptWith(key: Buffer, plain: string): { iv: string; tag: string; cipher: string } {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      cipher: data.toString("base64"),
    };
  }

  private decryptWith(
    key: Buffer,
    ivB64: string,
    tagB64: string,
    cipherB64: string,
  ): string | null {
    try {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm", key, Buffer.from(ivB64, "base64"),
      );
      decipher.setAuthTag(Buffer.from(tagB64, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(cipherB64, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return null;
    }
  }

  /** 首次设置主密码（管理员）。已初始化时返回 false。 */
  initVault(masterPassword: string): boolean {
    if (this.vault) return false;
    const salt = crypto.randomBytes(16).toString("base64");
    const key = this.deriveKey(masterPassword, salt);
    const v = this.encryptWith(key, VAULT_VERIFIER);
    this.vault = {
      salt,
      verifier_iv: v.iv,
      verifier_tag: v.tag,
      verifier_cipher: v.cipher,
      created_at: nowLocalIso(),
    };
    this.changed();
    return true;
  }

  /** 用主密码解锁，成功返回会话令牌（30 分钟，绑定设备）。 */
  unlockVault(masterPassword: string, deviceId: number): string | null {
    if (!this.vault) return null;
    const key = this.deriveKey(masterPassword, this.vault.salt);
    const plain = this.decryptWith(
      key, this.vault.verifier_iv, this.vault.verifier_tag, this.vault.verifier_cipher,
    );
    if (plain !== VAULT_VERIFIER) return null;
    const token = crypto.randomBytes(32).toString("base64url");
    this.vaultSessions.set(token, {
      deviceId,
      key,
      expiresAt: Date.now() + VAULT_SESSION_TTL_MS,
    });
    return token;
  }

  lockVault(token: string): void {
    const s = this.vaultSessions.get(token);
    if (s) s.key.fill(0);
    this.vaultSessions.delete(token);
  }

  private sessionKey(token: string, deviceId: number): Buffer | null {
    const s = this.vaultSessions.get(token);
    if (!s) return null;
    if (s.deviceId !== deviceId || s.expiresAt < Date.now()) {
      this.lockVault(token);
      return null;
    }
    s.expiresAt = Date.now() + VAULT_SESSION_TTL_MS; // 滑动续期
    return s.key;
  }

  vaultSessionValid(token: string, deviceId: number): boolean {
    return this.sessionKey(token, deviceId) !== null;
  }

  /** 条目列表只返回标题/账号等非密码字段（仍需解锁会话解密读取）。 */
  listVaultEntries(token: string, deviceId: number):
    | Array<{ id: number; title: string; username: string; url: string; updated_at: string }>
    | null {
    const key = this.sessionKey(token, deviceId);
    if (!key) return null;
    const out = [];
    for (const e of this.vaultEntries.values()) {
      const plain = this.decryptWith(key, e.iv, e.tag, e.cipher);
      if (!plain) continue;
      try {
        const p = JSON.parse(plain) as VaultEntryPlain;
        out.push({
          id: e.id, title: p.title, username: p.username, url: p.url,
          updated_at: e.updated_at,
        });
      } catch { /* 跳过损坏条目 */ }
    }
    out.sort((a, b) => a.title.localeCompare(b.title, "zh"));
    return out;
  }

  getVaultEntry(token: string, deviceId: number, id: number):
    | (VaultEntryPlain & { id: number; updated_at: string })
    | null
    | "locked" {
    const key = this.sessionKey(token, deviceId);
    if (!key) return "locked";
    const e = this.vaultEntries.get(id);
    if (!e) return null;
    const plain = this.decryptWith(key, e.iv, e.tag, e.cipher);
    if (!plain) return null;
    try {
      return { ...(JSON.parse(plain) as VaultEntryPlain), id: e.id, updated_at: e.updated_at };
    } catch {
      return null;
    }
  }

  saveVaultEntry(
    token: string,
    deviceId: number,
    entry: VaultEntryPlain,
    id?: number,
  ): number | null | "locked" {
    const key = this.sessionKey(token, deviceId);
    if (!key) return "locked";
    const enc = this.encryptWith(key, JSON.stringify(entry));
    const now = nowLocalIso();
    if (id !== undefined) {
      const existing = this.vaultEntries.get(id);
      if (!existing) return null;
      existing.iv = enc.iv;
      existing.tag = enc.tag;
      existing.cipher = enc.cipher;
      existing.updated_at = now;
      this.changed();
      return id;
    }
    const rec: VaultEntryRecord = {
      id: this.nextVaultId++,
      ...enc,
      created_at: now,
      updated_at: now,
    };
    this.vaultEntries.set(rec.id, rec);
    this.changed();
    return rec.id;
  }

  deleteVaultEntry(token: string, deviceId: number, id: number): boolean | "locked" {
    const key = this.sessionKey(token, deviceId);
    if (!key) return "locked";
    if (!this.vaultEntries.delete(id)) return false;
    this.changed();
    return true;
  }

  /** 改主密码：验旧密码后全部条目用新密钥重新加密，旧会话全部失效。 */
  changeMasterPassword(oldPassword: string, newPassword: string): boolean {
    if (!this.vault) return false;
    const oldKey = this.deriveKey(oldPassword, this.vault.salt);
    const plain = this.decryptWith(
      oldKey, this.vault.verifier_iv, this.vault.verifier_tag, this.vault.verifier_cipher,
    );
    if (plain !== VAULT_VERIFIER) return false;
    const newSalt = crypto.randomBytes(16).toString("base64");
    const newKey = this.deriveKey(newPassword, newSalt);
    // 先全部解密成功才动手，避免中途失败把条目写坏
    const plains = new Map<number, string>();
    for (const e of this.vaultEntries.values()) {
      const p = this.decryptWith(oldKey, e.iv, e.tag, e.cipher);
      if (p === null) return false;
      plains.set(e.id, p);
    }
    for (const e of this.vaultEntries.values()) {
      const enc = this.encryptWith(newKey, plains.get(e.id)!);
      e.iv = enc.iv;
      e.tag = enc.tag;
      e.cipher = enc.cipher;
      e.updated_at = nowLocalIso();
    }
    const v = this.encryptWith(newKey, VAULT_VERIFIER);
    this.vault = {
      salt: newSalt,
      verifier_iv: v.iv,
      verifier_tag: v.tag,
      verifier_cipher: v.cipher,
      created_at: this.vault.created_at,
    };
    for (const token of Array.from(this.vaultSessions.keys())) this.lockVault(token);
    this.changed();
    return true;
  }

  // ---------- 智能家居 ----------

  listSmartDevices(): SmartDeviceRecord[] {
    return Array.from(this.smartDevices.values())
      .sort((a, b) => a.id - b.id)
      .map((d) => ({ ...d }));
  }

  addSmartDevice(input: {
    name: string;
    onUrl: string | null;
    offUrl: string | null;
    method: "GET" | "POST";
  }): SmartDeviceRecord {
    const rec: SmartDeviceRecord = {
      id: this.nextDeviceId++,
      name: input.name,
      kind: input.onUrl || input.offUrl ? "http" : "simulated",
      on_url: input.onUrl,
      off_url: input.offUrl,
      method: input.method,
      state: "off",
      updated_at: nowLocalIso(),
      last_error: null,
    };
    this.smartDevices.set(rec.id, rec);
    this.changed();
    return { ...rec };
  }

  updateSmartDevice(
    id: number,
    input: {
      name?: string;
      onUrl?: string | null;
      offUrl?: string | null;
      method?: "GET" | "POST";
    },
  ): SmartDeviceRecord | null {
    const d = this.smartDevices.get(id);
    if (!d) return null;
    if (input.name !== undefined) d.name = input.name;
    if (input.onUrl !== undefined) d.on_url = input.onUrl;
    if (input.offUrl !== undefined) d.off_url = input.offUrl;
    if (input.method !== undefined) d.method = input.method;
    d.kind = d.on_url || d.off_url ? "http" : "simulated";
    d.updated_at = nowLocalIso();
    this.changed();
    return { ...d };
  }

  deleteSmartDevice(id: number): boolean {
    if (!this.smartDevices.delete(id)) return false;
    this.changed();
    return true;
  }

  getSmartDevice(id: number): SmartDeviceRecord | null {
    const d = this.smartDevices.get(id);
    return d ? { ...d } : null;
  }

  setSmartState(id: number, state: "on" | "off" | "unknown", error: string | null): void {
    const d = this.smartDevices.get(id);
    if (!d) return;
    d.state = state;
    d.last_error = error;
    d.updated_at = nowLocalIso();
    this.changed();
  }

  // ---------- 下载机 ----------

  activeDownloadCount(): number {
    let count = 0;
    for (const d of this.downloads.values()) {
      if (d.status === "downloading") count++;
    }
    return count;
  }

  listDownloads(): DownloadRecord[] {
    return Array.from(this.downloads.values())
      .sort((a, b) => b.id - a.id)
      .map((d) => ({ ...d }));
  }

  getDownload(id: number): DownloadRecord | null {
    const d = this.downloads.get(id);
    return d ? { ...d } : null;
  }

  deleteDownload(id: number): boolean {
    const d = this.downloads.get(id);
    if (!d) return false;
    if (d.status === "downloading") this.cancelDownload(id);
    if (d.file_id !== null) this.deleteFile(d.file_id);
    this.downloads.delete(id);
    this.changed();
    return true;
  }

  cancelDownload(id: number): boolean {
    const req = this.activeDownloads.get(id);
    const d = this.downloads.get(id);
    if (!d || d.status !== "downloading") return false;
    d.status = "cancelled";
    d.finished_at = nowLocalIso();
    this.changed();
    if (req) req.destroy(new Error("cancelled"));
    this.activeDownloads.delete(id);
    return true;
  }

  /**
   * 后台下载：SSRF 防护——只允许 http/https、拒绝内网/保留地址
   * （ALLOW_PRIVATE_DOWNLOADS=1 时放行局域网，但链路本地/元数据永远拒绝）、
   * DNS 解析后校验并把连接钉在已校验 IP 上防 DNS rebinding、重定向逐跳复检。
   */
  startDownload(
    rawUrl: string,
    displayName: string,
    ownerDeviceId: number,
    ownerName: string,
  ): DownloadRecord {
    const rec: DownloadRecord = {
      id: this.nextDownloadId++,
      url: rawUrl,
      name: displayName,
      status: "downloading",
      received: 0,
      total: null,
      file_id: null,
      error: null,
      owner_device_id: ownerDeviceId,
      owner_name: ownerName,
      created_at: nowLocalIso(),
      finished_at: null,
    };
    this.downloads.set(rec.id, rec);
    this.changed();
    void this.runDownload(rec.id, rawUrl, displayName, ownerDeviceId, ownerName);
    return { ...rec };
  }

  private async runDownload(
    id: number,
    rawUrl: string,
    displayName: string,
    ownerDeviceId: number,
    ownerName: string,
  ): Promise<void> {
    const rec = this.downloads.get(id);
    if (!rec) return;
    const tmpPath = this.newTmpPath("downloads");
    const fail = (message: string) => {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      const d = this.downloads.get(id);
      if (d && d.status === "downloading") {
        d.status = "failed";
        d.error = message;
        d.finished_at = nowLocalIso();
        this.changed();
      }
      this.activeDownloads.delete(id);
    };
    try {
      let url = new URL(rawUrl);
      let response: http.IncomingMessage | null = null;
      for (let hop = 0; hop <= 5; hop++) {
        response = await this.fetchValidated(id, url);
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (hop === 5) return fail("重定向次数过多");
          url = new URL(response.headers.location, url);
          continue;
        }
        break;
      }
      if (!response) return fail("下载失败");
      const status = response.statusCode || 0;
      if (status < 200 || status >= 300) {
        response.resume();
        return fail(`对方服务器返回 HTTP ${status}`);
      }
      const totalHeader = Number(response.headers["content-length"]);
      if (Number.isFinite(totalHeader) && totalHeader > 0) {
        if (totalHeader > MAX_DOWNLOAD_BYTES) {
          response.resume();
          return fail("文件超过 2GB 上限");
        }
        rec.total = totalHeader;
      }
      const out = fs.createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
      let received = 0;
      let lastSave = 0;
      await new Promise<void>((resolve, reject) => {
        response!.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_DOWNLOAD_BYTES) {
            out.destroy();
            response!.destroy(new Error("too_large"));
            return;
          }
          const d = this.downloads.get(id);
          if (d) {
            d.received = received;
            // 进度落盘节流：最多每秒一次，避免 state.json 被刷爆
            if (Date.now() - lastSave > 1000) {
              lastSave = Date.now();
              try { this.changed(); } catch { /* 进度保存失败不中断下载 */ }
            }
          }
        });
        response!.pipe(out);
        out.on("finish", resolve);
        out.on("error", reject);
        response!.on("error", (err) => {
          out.destroy();
          reject(err);
        });
      });
      const d = this.downloads.get(id);
      if (!d || d.status !== "downloading") {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        return;
      }
      const file = this.registerUploadedFile(
        "downloads", displayName, tmpPath, received, ownerDeviceId, ownerName,
      );
      d.status = "done";
      d.received = received;
      d.total = d.total ?? received;
      d.file_id = file.id;
      d.finished_at = nowLocalIso();
      this.activeDownloads.delete(id);
      this.changed();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "cancelled") {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        this.activeDownloads.delete(id);
        return;
      }
      fail(message === "too_large" ? "文件超过 2GB 上限" : `下载失败：${message}`);
    }
  }

  /** 校验 URL 并发起请求；连接钉在已校验的解析 IP 上。 */
  private fetchValidated(id: number, url: URL): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        reject(new Error("只允许 http/https 链接"));
        return;
      }
      if (url.username || url.password) {
        reject(new Error("链接不能带账号密码"));
        return;
      }
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      const allowPrivate = process.env.ALLOW_PRIVATE_DOWNLOADS === "1";
      if (
        host === "localhost" || host.endsWith(".local") ||
        host.endsWith(".internal") || host.endsWith(".lan")
      ) {
        if (!allowPrivate) {
          reject(new Error("不允许下载内网地址"));
          return;
        }
      }
      const validateIp = (ip: string): boolean => {
        if (isAlwaysBlockedIp(ip)) return false;
        if (!allowPrivate && isPrivateIp(ip)) return false;
        return true;
      };
      const doRequest = (pinnedIp: string | null) => {
        const lib = url.protocol === "https:" ? https : http;
        const req = lib.request(
          url,
          {
            method: "GET",
            headers: { "user-agent": "family-butler-download/0.5", accept: "*/*" },
            timeout: 30_000,
            // 自定义 lookup：兼容 Node 22 opts.all，只返回已校验 IP 防 DNS rebinding
            lookup: pinnedIp ? (makePinnedLookup(pinnedIp) as never) : undefined,
          },
          (res) => resolve(res),
        );
        this.activeDownloads.set(id, req);
        req.on("timeout", () => req.destroy(new Error("连接超时")));
        req.on("error", reject);
        req.end();
      };
      if (net.isIP(host)) {
        if (!validateIp(host)) {
          reject(new Error("不允许下载内网/保留地址"));
          return;
        }
        doRequest(host);
        return;
      }
      dns.lookup(host, { all: true, verbatim: true }, (err, addresses) => {
        if (err || !addresses || addresses.length === 0) {
          reject(new Error("域名解析失败"));
          return;
        }
        // 任一解析结果是内网就拒绝（防混合解析绕过）
        if (!addresses.every((a) => validateIp(a.address))) {
          reject(new Error("不允许下载内网/保留地址"));
          return;
        }
        doRequest((addresses.find((a) => a.family === 4) || addresses[0]).address);
      });
    });
  }
}

/** 智能家居 HTTP 设备控制：管理员配置的局域网设备 URL，永远拦截元数据/链路本地地址，超时 5 秒、响应丢弃。 */
export function callSmartDevice(url: string, method: "GET" | "POST"): Promise<void> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error("设备地址无效"));
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error("设备地址只允许 http/https"));
      return;
    }
    if (parsed.username || parsed.password) {
      reject(new Error("设备地址不能带账号密码"));
      return;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const send = (pinnedIp: string) => {
      const lib = parsed.protocol === "https:" ? https : http;
      const body = method === "POST" ? JSON.stringify({ source: "family-butler" }) : null;
      const req = lib.request(
        parsed,
        {
          method,
          timeout: 5000,
          lookup: makePinnedLookup(pinnedIp) as never,
          headers: body
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
            : {},
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            const status = res.statusCode || 0;
            if (status >= 200 && status < 400) resolve();
            else reject(new Error(`设备返回 HTTP ${status}`));
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("设备连接超时")));
      req.on("error", (e) => reject(new Error(`设备连接失败：${e.message}`)));
      if (body) req.write(body);
      req.end();
    };
    if (net.isIP(host)) {
      if (isAlwaysBlockedIp(host)) {
        reject(new Error("不允许访问元数据或链路本地地址"));
        return;
      }
      send(host);
      return;
    }
    dns.lookup(host, { all: true, verbatim: true }, (err, addresses) => {
      if (err || !addresses || addresses.length === 0) {
        reject(new Error("设备域名解析失败"));
        return;
      }
      if (!addresses.every((a) => !isAlwaysBlockedIp(a.address))) {
        reject(new Error("不允许访问元数据或链路本地地址"));
        return;
      }
      send((addresses.find((a) => a.family === 4) || addresses[0]).address);
    });
  });
}
