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
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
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
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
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
  const licensee = arg("licensee");
  if (!keyPath || !licensee) {
    console.error("用法：--issue --key <private.pem> --licensee <名称> [--plan standard] [--max-devices 8] [--expires YYYY-MM-DD] [--features a,b]");
    process.exit(1);
  }
  const maxDevices = Number.parseInt(arg("max-devices", "8"), 10);
  if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 1000) {
    console.error("--max-devices 必须是 1-1000 的整数");
    process.exit(1);
  }
  const expires = arg("expires");
  const payload = {
    v: 1,
    licensee,
    plan: arg("plan", "standard"),
    max_devices: maxDevices,
    issued_at: new Date().toISOString(),
    expires_at: expires ? new Date(`${expires}T23:59:59`).toISOString() : null,
    features: arg("features").split(",").map((s) => s.trim()).filter(Boolean),
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, "utf8"));
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64url");
  console.log(`${body}.${sig}`);
  process.exit(0);
}

console.error("用法：--genkey [--out 目录] 或 --issue --key <private.pem> --licensee <名称> ...");
process.exit(1);
