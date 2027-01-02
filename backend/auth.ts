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
  role: "admin" | "member";
  created_at: string;
  revoked_at: string | null;
}

export interface PublicDevice {
  id: number;
  device_name: string;
  user: string;
  role: "admin" | "member";
  created_at: string;
  revoked_at: string | null;
}

export interface FamilyMemberRow {
  id: number;
  user: string;
  role: "admin" | "member";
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
  lockedUntilMs: number;
}

export class AuthStore {
  private onChange?: () => void;
  private nextDeviceId = 1;
  private nextCodeId = 1;
  private devices = new Map<number, DeviceRecord>();
  private codes: PairingCodeRecord[] = [];
  private failures: number[] = [];
  private lockedUntilMs = 0;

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
    this.failures = [];
    this.lockedUntilMs = 0;
    if (snapshot) {
      this.nextDeviceId = snapshot.nextDeviceId || 1;
      this.nextCodeId = snapshot.nextCodeId || 1;
      for (const d of snapshot.devices || []) this.devices.set(d.id, { ...d, revoked_at: d.revoked_at ?? null });
      this.codes = snapshot.codes || [];
      this.lockedUntilMs = snapshot.lockedUntilMs || 0;
    }
  }

  replaceFromSnapshot(snapshot?: AuthSnapshot | null): void {
    this.applySnapshot(snapshot);
    this.changed();
  }

  snapshot(): AuthSnapshot {
    return {
      nextDeviceId: this.nextDeviceId,
      nextCodeId: this.nextCodeId,
      devices: Array.from(this.devices.values()),
      codes: this.codes,
      lockedUntilMs: this.lockedUntilMs,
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
  ): [string | null, PublicDevice | string] {
    const now = Date.now();
    if (now < this.lockedUntilMs) {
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
      this.failures = this.failures.filter((t) => now - t < PAIR_LOCK_SECONDS * 1000);
      this.failures.push(now);
      if (this.failures.length >= MAX_PAIR_FAILURES) {
        this.lockedUntilMs = now + PAIR_LOCK_SECONDS * 1000;
        this.failures = [];
        this.changed();
        return [null, "pairing_locked"];
      }
      return [null, "invalid_code"];
    }

    this.failures = [];
    matched.used_at = nowLocalIso();
    // 清理已使用/过期配对码
    this.codes = this.codes.filter((c) => c.used_at === null && c.expires_at > now);

    const role: "admin" | "member" = this.devices.size === 0 ? "admin" : "member";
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

  setRole(deviceId: number, role: "admin" | "member"): [PublicDevice | null, string | null] {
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
