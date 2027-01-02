#!/usr/bin/env node
/**
 * 卖方授权签发工具（离线 Ed25519）。私钥只保存在卖方自己手里，
 * 绝不进仓库、不发给客户；客户小主机只配置公钥 LICENSE_PUBLIC_KEY。
 *
 * 生成密钥对： node scripts/issue-license.mjs --genkey --out ./license-keys
 * 签发授权码： node scripts/issue-license.mjs --issue --key ./license-keys/private.pem \
 *   --licensee "张三家庭" --plan standard --max-devices 8 [--expires 2028-12-31] [--features nas,call]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const val = args[i + 1];
  if (!val || val.startsWith("--")) {
    console.error(`参数 --${name} 缺少取值`);
    process.exit(1);
  }
  return val;
}

function parseExpiresDate(raw) {
  if (!raw) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) {
    console.error(`--expires 格式必须是 YYYY-MM-DD（收到：${raw}）`);
    process.exit(1);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d, 23, 59, 59));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) {
    console.error(`--expires 不是有效日期（收到：${raw}）`);
    process.exit(1);
  }
  return dt.toISOString();
}

if (args.includes("--genkey")) {
  const out = arg("out", "./license-keys");
  const privPath = path.join(out, "private.pem");
  const pubPath = path.join(out, "public.pem");
  if (fs.existsSync(privPath)) {
    console.error(`拒绝覆盖已有私钥：${privPath}（换钥匙会让已签发授权码全部失效）`);
    process.exit(1);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  try { fs.chmodSync(privPath, 0o600); } catch { /* Windows 等忽略 */ }
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  fs.writeFileSync(pubPath, pubPem);
  const pubB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  console.log(`私钥已保存（务必备份保管，不要发给任何人）：${privPath}`);
  console.log(`公钥文件：${pubPath}`);
  console.log(`客户小主机环境变量（二选一）：\nLICENSE_PUBLIC_KEY=${pubB64}`);
  process.exit(0);
}

if (args.includes("--issue")) {
  const keyPath = arg("key");
  const licensee = arg("licensee").trim();
  if (!keyPath || !licensee) {
    console.error("用法：--issue --key <private.pem> --licensee <名称> [--plan standard] [--max-devices 8] [--expires YYYY-MM-DD] [--features a,b]");
    process.exit(1);
  }
  if (licensee.length > 100) {
    console.error("--licensee 长度不能超过 100 字符");
    process.exit(1);
  }
  const plan = arg("plan", "standard").trim();
  if (plan.length > 50) {
    console.error("--plan 长度不能超过 50 字符");
    process.exit(1);
  }
  const maxDevices = Number.parseInt(arg("max-devices", "8"), 10);
  if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 1000) {
    console.error("--max-devices 必须是 1-1000 的整数");
    process.exit(1);
  }
  const expiresAt = parseExpiresDate(arg("expires"));
  const features = arg("features").split(",").map((s) => s.trim()).filter(Boolean);
  if (features.length > 50 || features.some((f) => f.length > 64)) {
    console.error("--features 最多 50 项，每项不超过 64 字符");
    process.exit(1);
  }
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, "utf8"));
  } catch (err) {
    console.error(`读取私钥失败（${keyPath}）：${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    console.error(`私钥必须是 Ed25519 类型（当前：${privateKey.asymmetricKeyType}）`);
    process.exit(1);
  }
  const payload = {
    v: 1,
    licensee,
    plan,
    max_devices: maxDevices,
    issued_at: new Date().toISOString(),
    expires_at: expiresAt,
    features,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64url");
  console.log(`${body}.${sig}`);
  process.exit(0);
}

console.error("用法：--genkey [--out 目录] 或 --issue --key <private.pem> --licensee <名称> ...");
process.exit(1);
