/** 设备令牌鉴权：一次性配对码 -> 设备令牌，角色由令牌决定。 */
import crypto from "node:crypto";
import { nowLocalIso } from "./store.ts";

const INITIAL_CODE_TTL_MIN = 30;
const ADMIN_CODE_TTL_MIN = 10;
const MAX_PAIR_FAILURES = 5;
const PAIR_LOCK_SECONDS = 300;
const MAX_ACTIVE_ADMIN_CODES = 5;

export interface DeviceRecord {
  id: number;
  token_hash: string;
  device_name: string;
  user: string;
  role: "admin" | "member" | "guest";
  created_at: string;
  revoked_at: string | null;
}

export interface PublicDevice {
  id: number;
  device_name: string;
  user: string;
  role: "admin" | "member" | "guest";
  created_at: string;
  revoked_at: string | null;
}

export interface FamilyMemberRow {
  id: number;
  user: string;
  role: "admin" | "member" | "guest";
}

interface PairingCodeRecord {
  id: number;
  code_hash: string;
  created_by: number | null;
  created_at: string;
  expires_at: number; // epoch ms
  used_at: string | null;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function toPublicDevice(d: DeviceRecord): PublicDevice {
  return {
    id: d.id,
    device_name: d.device_name,
    user: d.user,
    role: d.role,
    created_at: d.created_at,
    revoked_at: d.revoked_at,
  };
}

export interface AuthSnapshot {
  nextDeviceId: number;
  nextCodeId: number;
  devices: DeviceRecord[];
  codes: PairingCodeRecord[];
  /** 旧版全局配对锁定截止（epoch ms）；新版按来源 IP 锁定，见 pairLocks。 */
  lockedUntilMs: number;
  /** 按来源 IP 的配对锁定：[ip, lockedUntilMs]，只落盘未过期的锁定。 */
  pairLocks?: Array<[string, number]>;
}

export class AuthStore {
  private onChange?: () => void;
  private nextDeviceId = 1;
  private nextCodeId = 1;
  private devices = new Map<number, DeviceRecord>();
  private codes: PairingCodeRecord[] = [];
  /** 配对失败按来源 IP 分开计数/锁定：一个 IP 输错多次不连累其他家人。 */
  private failuresByIp = new Map<string, number[]>();
  private lockedUntilByIp = new Map<string, number>();

  constructor(
    snapshot?: AuthSnapshot | null,
    onChange?: () => void,
  ) {
    this.onChange = onChange;
    if (snapshot) this.applySnapshot(snapshot);
  }

  private applySnapshot(snapshot?: AuthSnapshot | null): void {
    this.nextDeviceId = 1;
    this.nextCodeId = 1;
    this.devices.clear();
    this.codes = [];
    this.failuresByIp.clear();
    this.lockedUntilByIp.clear();
    if (snapshot) {
      this.nextDeviceId = snapshot.nextDeviceId || 1;
      this.nextCodeId = snapshot.nextCodeId || 1;
      for (const d of snapshot.devices || []) this.devices.set(d.id, { ...d, revoked_at: d.revoked_at ?? null });
      this.codes = snapshot.codes || [];
      const now = Date.now();
      for (const [ip, until] of snapshot.pairLocks || []) {
        if (typeof ip === "string" && typeof until === "number" && until > now) {
          this.lockedUntilByIp.set(ip, until);
        }
      }
      // 旧备份的全局锁定只迁移到「未知来源」一档，不再连累所有 IP
      if ((snapshot.lockedUntilMs || 0) > now && !this.lockedUntilByIp.has("")) {
        this.lockedUntilByIp.set("", snapshot.lockedUntilMs);
      }
    }
  }

  replaceFromSnapshot(snapshot?: AuthSnapshot | null): void {
    this.applySnapshot(snapshot);
    this.changed();
  }

  snapshot(): AuthSnapshot {
    const now = Date.now();
    const pairLocks = Array.from(this.lockedUntilByIp.entries())
      .filter(([, until]) => until > now);
    return {
      nextDeviceId: this.nextDeviceId,
      nextCodeId: this.nextCodeId,
      devices: Array.from(this.devices.values()),
      codes: this.codes,
      lockedUntilMs: this.lockedUntilByIp.get("") || 0,
      pairLocks,
    };
  }

  private changed(): void { this.onChange?.(); }

  private newCode(
    createdBy: number | null,
    ttlMin: number,
    fixedCode?: string | null,
    keepActive = false,
  ): { code: string; expires: Date } {
    const usedIso = nowLocalIso();
    const nowMs = Date.now();
    const code = fixedCode || String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const expires = new Date(nowMs + ttlMin * 60_000);
    const rec: PairingCodeRecord = {
      id: this.nextCodeId++,
      code_hash: sha256(code),
      created_by: createdBy,
      created_at: usedIso,
      expires_at: expires.getTime(),
      used_at: null,
    };
    if (keepActive) {
      // 允许管理员同时保留最多 5 个未过期未使用的配对码，方便多位家人同时加入
      const active = this.codes.filter((c) => c.used_at === null && c.expires_at > nowMs);
      this.codes = [...active.slice(-(MAX_ACTIVE_ADMIN_CODES - 1)), rec];
    } else {
      // 首次初始化码只保留当前有效码，避免 state.json 膨胀
      this.codes = [rec];
    }
    this.changed();
    return { code, expires };
  }

  ensureInitialCode(): { code: string; expires: Date } | null {
    if (this.devices.size > 0) return null;
    const rawFixed = process.env.PAIRING_CODE?.trim() || "";
    let fixed: string | null = null;
    if (rawFixed) {
      if (/^\d{6}$/.test(rawFixed)) {
        fixed = rawFixed;
      } else {
        console.warn("[auth] PAIRING_CODE 必须是 6 位数字，已忽略并改为随机生成");
      }
    }
    return this.newCode(null, INITIAL_CODE_TTL_MIN, fixed, false);
  }

  createAdminCode(adminDeviceId: number): { code: string; expires: Date } {
    return this.newCode(adminDeviceId, ADMIN_CODE_TTL_MIN, null, true);
  }

  activeCodeCount(): number {
    const now = Date.now();
    return this.codes.filter((c) => c.used_at === null && c.expires_at > now).length;
  }

  pair(
    code: string,
    deviceName: string,
    user: string,
    sourceIp = "",
    beforeCommit?: () => string | null,
  ): [string | null, PublicDevice | string] {
    const now = Date.now();
    const ip = sourceIp || "";
    if (now < (this.lockedUntilByIp.get(ip) || 0)) {
      return [null, "pairing_locked"];
    }
    const candidateHash = sha256(code);
    let matched: PairingCodeRecord | null = null;
    for (let i = this.codes.length - 1; i >= 0; i--) {
      const c = this.codes[i];
      if (c.used_at === null && c.expires_at > now && safeEqualHex(c.code_hash, candidateHash)) {
        matched = c;
        break;
      }
    }

    if (!matched) {
      const failures = (this.failuresByIp.get(ip) || [])
        .filter((t) => now - t < PAIR_LOCK_SECONDS * 1000);
      failures.push(now);
      if (failures.length >= MAX_PAIR_FAILURES) {
        this.lockedUntilByIp.set(ip, now + PAIR_LOCK_SECONDS * 1000);
        this.failuresByIp.delete(ip);
        this.changed();
        return [null, "pairing_locked"];
      }
      this.failuresByIp.set(ip, failures);
      return [null, "invalid_code"];
    }

    // 授权校验放在配对码验证之后、消耗之前：无效配对码不泄漏授权状态，被拦截也不浪费一次性配对码
    const blockErr = beforeCommit?.();
    if (blockErr) {
      return [null, blockErr];
    }

    this.failuresByIp.delete(ip);
    this.lockedUntilByIp.delete(ip);
    matched.used_at = nowLocalIso();
    // 清理已使用/过期配对码
    this.codes = this.codes.filter((c) => c.used_at === null && c.expires_at > now);

    const role: "admin" | "member" | "guest" = this.devices.size === 0 ? "admin" : "member";
    const token = crypto.randomBytes(32).toString("base64url");
    const id = this.nextDeviceId++;
    const dev: DeviceRecord = {
      id,
      token_hash: sha256(token),
      device_name: deviceName,
      user,
      role,
      created_at: nowLocalIso(),
      revoked_at: null,
    };
    this.devices.set(id, dev);
    this.changed();
    return [token, toPublicDevice(dev)];
  }

  authenticate(token: string): Omit<PublicDevice, "revoked_at"> | null {
    if (!token) return null;
    const hash = sha256(token);
    for (const d of this.devices.values()) {
      if (d.revoked_at === null && safeEqualHex(d.token_hash, hash)) {
        return {
          id: d.id,
          device_name: d.device_name,
          user: d.user,
          role: d.role,
          created_at: d.created_at,
        };
      }
    }
    return null;
  }

  /**
   * 轮换本设备令牌：生成新令牌并立即作废旧令牌（哈希直接替换）。
   * 令牌不设强制过期，怀疑泄露时由本人在设置里主动轮换。
   * 设备不存在/已移除返回 null。
   */
  rotateToken(deviceId: number): string | null {
    const d = this.devices.get(deviceId);
    if (!d || d.revoked_at !== null) return null;
    const token = crypto.randomBytes(32).toString("base64url");
    d.token_hash = sha256(token);
    this.changed();
    return token;
  }

  getDevice(deviceId: number): PublicDevice | null {
    const d = this.devices.get(deviceId);
    return d ? toPublicDevice(d) : null;
  }

  listDevices(): PublicDevice[] {
    return Array.from(this.devices.values())
      .sort((a, b) => a.id - b.id)
      .map(toPublicDevice);
  }

  listFamily(): FamilyMemberRow[] {
    return Array.from(this.devices.values())
      .filter((d) => d.revoked_at === null)
      .sort((a, b) => a.id - b.id)
      .map((d) => ({ id: d.id, user: d.user, role: d.role }));
  }

  private activeAdminCount(): number {
    let n = 0;
    for (const d of this.devices.values()) {
      if (d.role === "admin" && d.revoked_at === null) n++;
    }
    return n;
  }

  setRole(deviceId: number, role: "admin" | "member" | "guest"): [PublicDevice | null, string | null] {
    const d = this.devices.get(deviceId);
    if (!d || d.revoked_at !== null) return [null, "device_not_found"];
    if (d.role === "admin" && role !== "admin" && this.activeAdminCount() <= 1) {
      return [null, "last_admin"];
    }
    d.role = role;
    this.changed();
    return [toPublicDevice(d), null];
  }

  rename(deviceId: number, user: string): [PublicDevice | null, string | null] {
    const d = this.devices.get(deviceId);
    if (!d || d.revoked_at !== null) return [null, "device_not_found"];
    d.user = user;
    this.changed();
    return [toPublicDevice(d), null];
  }

  revoke(deviceId: number): [PublicDevice | null, string | null] {
    const d = this.devices.get(deviceId);
    if (!d || d.revoked_at !== null) return [null, "device_not_found"];
    if (d.role === "admin" && this.activeAdminCount() <= 1) {
      return [null, "last_admin"];
    }
    d.revoked_at = nowLocalIso();
    this.changed();
    return [toPublicDevice(d), null];
  }
}
