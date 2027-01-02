/**
 * 离线授权码（Ed25519 签名，卖方私钥签发、后端公钥校验，不联网）。
 * 公钥经环境变量 LICENSE_PUBLIC_KEY 注入（PEM 或 base64 DER SPKI），
 * 未配置时授权校验未启用，不阻断现有用户；REQUIRE_LICENSE=1 时
 * 未激活/已过期拒绝新增配对（首个管理员配对放行，以便进设置激活）。
 * 激活信息存 DATA_DIR/license.json（0600），不进 state.json/备份。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface LicensePayload {
  v: 1;
  licensee: string;
  plan: string;
  max_devices: number;
  issued_at: string;
  expires_at: string | null;
  features: string[];
}

export interface LicenseStatus {
  enabled: boolean;
  required: boolean;
  activated: boolean;
  expired: boolean;
  licensee: string | null;
  plan: string | null;
  max_devices: number | null;
  expires_at: string | null;
  features: string[];
}

function loadPublicKey(): crypto.KeyObject | null {
  const raw = (process.env.LICENSE_PUBLIC_KEY || "").trim();
  if (!raw) return null;
  try {
    if (raw.includes("BEGIN")) return crypto.createPublicKey(raw);
    return crypto.createPublicKey({
      key: Buffer.from(raw, "base64"),
      format: "der",
      type: "spki",
    });
  } catch {
    console.error("[license] LICENSE_PUBLIC_KEY 无法解析，授权校验未启用");
    return null;
  }
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_LICENSE_CODE_LEN = 4096;

function writeFileAtomic0600(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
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
    try { fs.chmodSync(file, 0o600); } catch { /* Windows 等无权限位 */ }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export class LicenseStore {
  private file: string;
  private publicKey: crypto.KeyObject | null;
  readonly required: boolean;
  private payload: LicensePayload | null = null;

  constructor(dataDir: string, publicKey?: crypto.KeyObject | null) {
    this.file = path.join(dataDir, "license.json");
    this.publicKey = publicKey !== undefined ? publicKey : loadPublicKey();
    this.required = process.env.REQUIRE_LICENSE === "1";
    if (this.publicKey) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as {
          code?: unknown;
        };
        if (typeof parsed.code === "string") {
          const verified = this.verifyCode(parsed.code);
          if (verified) {
            this.payload = verified;
          } else {
            console.warn("[license] 已存授权文件签名校验失败或公钥已变更，需要重新激活");
          }
        } else {
          console.warn("[license] 已存授权文件缺少签名字段，需要重新激活");
        }
      } catch { /* 未激活 */ }
    }
  }

  get enabled(): boolean { return this.publicKey !== null; }

  private validPayload(p: unknown): p is LicensePayload {
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    const o = p as Record<string, unknown>;
    return o.v === 1 &&
      typeof o.licensee === "string" && o.licensee.length > 0 && o.licensee.length <= 100 &&
      typeof o.plan === "string" && o.plan.length <= 50 &&
      typeof o.max_devices === "number" && Number.isInteger(o.max_devices) &&
      o.max_devices >= 1 && o.max_devices <= 1000 &&
      typeof o.issued_at === "string" && !Number.isNaN(Date.parse(o.issued_at)) &&
      (o.expires_at === null ||
        (typeof o.expires_at === "string" && !Number.isNaN(Date.parse(o.expires_at)))) &&
      Array.isArray(o.features) && o.features.length <= 50 &&
      o.features.every((f) => typeof f === "string" && f.length <= 64);
  }

  private verifyCode(code: string): LicensePayload | null {
    if (!this.publicKey) return null;
    const trimmed = code.trim();
    if (!trimmed || trimmed.length > MAX_LICENSE_CODE_LEN) return null;
    const parts = trimmed.split(".");
    if (parts.length !== 2 || !BASE64URL_RE.test(parts[0]) || !BASE64URL_RE.test(parts[1])) {
      return null;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    } catch { return null; }
    if (!this.validPayload(payload)) return null;
    let ok = false;
    try {
      ok = crypto.verify(
        null,
        Buffer.from(parts[0], "utf8"),
        this.publicKey,
        Buffer.from(parts[1], "base64url"),
      );
    } catch { ok = false; }
    return ok ? payload : null;
  }

  private expired(p: LicensePayload): boolean {
    return p.expires_at !== null && Date.parse(p.expires_at) <= Date.now();
  }

  status(deviceCount: number): LicenseStatus & { device_count: number } {
    const p = this.payload;
    return {
      enabled: this.enabled,
      required: this.required,
      activated: p !== null,
      expired: p ? this.expired(p) : false,
      licensee: p?.licensee ?? null,
      plan: p?.plan ?? null,
      max_devices: p?.max_devices ?? null,
      expires_at: p?.expires_at ?? null,
      features: p?.features ?? [],
      device_count: deviceCount,
    };
  }

  /** 校验并激活授权码；返回错误码字符串或 null（成功）。 */
  activate(code: string): string | null {
    if (!this.publicKey) return "license_not_enabled";
    const trimmed = code.trim();
    const payload = this.verifyCode(trimmed);
    if (!payload) return "invalid_license_code";
    if (this.expired(payload)) return "license_expired";
    writeFileAtomic0600(this.file, JSON.stringify({ code: trimmed, payload }, null, 2));
    this.payload = payload;
    return null;
  }

  deactivate(): void {
    this.payload = null;
    try { fs.unlinkSync(this.file); } catch { /* 不存在 */ }
  }

  /**
   * 新设备配对许可：返回错误码或 null。
   * 首个设备（管理员）永远放行；未启用校验放行；
   * 已激活未过期按 max_devices 限；未激活/过期仅 REQUIRE_LICENSE 时拒绝。
   */
  pairingBlock(deviceCount: number): string | null {
    if (deviceCount === 0 || !this.enabled) return null;
    const p = this.payload;
    if (p && !this.expired(p)) {
      return deviceCount >= p.max_devices ? "license_device_limit" : null;
    }
    return this.required ? "license_required" : null;
  }
}
