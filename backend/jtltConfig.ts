/**
 * jtlt-config.json：刷机工具（EXE「③ 远程与 AI 配置」页签）生成的预配置，
 * Debian 装好后由 linux/firstboot.sh 读取应用。全部字段可选，填了才启用：
 * - tailscale_auth_key：客户自己 tailnet 的 auth key，加入后 APK 可用
 *   Tailscale IP（100.x.x.x）绑定，异地也能连回家。
 * - cloudflare_tunnel_token：Cloudflare Tunnel token，域名在 Cloudflare
 *   后台建隧道时绑定，cloudflared 以 token 运行把域名指向本地 3000。
 * - cloudflare_domain：仅作记录/提示用（真正生效靠 tunnel token）。
 * - worker_ai：Cloudflare Workers AI 的 account_id/api_token/model。
 * - ssh_public_key：给远程维护者（如 Muse 操作者）的 SSH 公钥，
 *   填了才装 openssh-server 并写入 authorized_keys；不填默认不开 SSH。
 * - ssh_user：公钥写入哪个系统用户，默认当前安装用户由 firstboot 决定。
 *
 * ⚠ 配置文件含密钥：U 盘要保管好，装完建议删除 U 盘上的副本；
 * firstboot 应用后会把本机副本收紧为 0600 并提示删除。
 */
export interface JtltConfig {
  version: 1;
  tailscale_auth_key?: string;
  tailscale_hostname?: string;
  cloudflare_tunnel_token?: string;
  cloudflare_domain?: string;
  worker_ai?: {
    account_id?: string;
    api_token?: string;
    model?: string;
  };
  ssh_public_key?: string;
  ssh_user?: string;
}

const SSH_KEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/=]+(\s+\S.*)?$/;

export function isValidSshPublicKey(key: string): boolean {
  return SSH_KEY_RE.test(key.trim()) && !key.includes("\n");
}

/** 解析并校验 jtlt-config 内容；非法字段抛错并指出字段名，空字段视为未填。 */
export function parseJtltConfig(value: unknown): JtltConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("jtlt-config 不是 JSON 对象");
  }
  const raw = value as Record<string, unknown>;
  const out: JtltConfig = { version: 1 };
  const optStr = (key: string, max: number): string | undefined => {
    const v = raw[key];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string" || v.length > max || /[\r\n]/.test(v)) {
      throw new Error(`jtlt-config 字段 ${key} 格式不正确`);
    }
    return v.trim() || undefined;
  };
  out.tailscale_auth_key = optStr("tailscale_auth_key", 200);
  if (out.tailscale_auth_key && !/^tskey-[A-Za-z0-9-]+$/.test(out.tailscale_auth_key)) {
    throw new Error("jtlt-config 字段 tailscale_auth_key 格式不正确（应以 tskey- 开头）");
  }
  out.tailscale_hostname = optStr("tailscale_hostname", 63);
  if (out.tailscale_hostname && !/^[A-Za-z0-9-]+$/.test(out.tailscale_hostname)) {
    throw new Error("jtlt-config 字段 tailscale_hostname 只能含字母数字和连字符");
  }
  out.cloudflare_tunnel_token = optStr("cloudflare_tunnel_token", 2000);
  out.cloudflare_domain = optStr("cloudflare_domain", 253);
  if (out.cloudflare_domain && !/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(out.cloudflare_domain)) {
    throw new Error("jtlt-config 字段 cloudflare_domain 不是合法域名");
  }
  out.ssh_public_key = optStr("ssh_public_key", 2000);
  if (out.ssh_public_key && !isValidSshPublicKey(out.ssh_public_key)) {
    throw new Error("jtlt-config 字段 ssh_public_key 不是合法 SSH 公钥（一行，以 ssh-ed25519 等开头）");
  }
  out.ssh_user = optStr("ssh_user", 32);
  if (out.ssh_user && !/^[a-z_][a-z0-9_-]*$/.test(out.ssh_user)) {
    throw new Error("jtlt-config 字段 ssh_user 不是合法用户名");
  }
  if (raw.worker_ai !== undefined && raw.worker_ai !== null) {
    if (typeof raw.worker_ai !== "object" || Array.isArray(raw.worker_ai)) {
      throw new Error("jtlt-config 字段 worker_ai 格式不正确");
    }
    const wa = raw.worker_ai as Record<string, unknown>;
    const waStr = (key: string, max: number): string | undefined => {
      const v = wa[key];
      if (v === undefined || v === null || v === "") return undefined;
      if (typeof v !== "string" || v.length > max || /[\r\n]/.test(v)) {
        throw new Error(`jtlt-config 字段 worker_ai.${key} 格式不正确`);
      }
      return v.trim() || undefined;
    };
    const accountId = waStr("account_id", 64);
    if (accountId && !/^[A-Za-z0-9_-]+$/.test(accountId)) {
      throw new Error("jtlt-config 字段 worker_ai.account_id 格式不正确");
    }
    out.worker_ai = {
      account_id: accountId,
      api_token: waStr("api_token", 500),
      model: waStr("model", 200),
    };
    if (!out.worker_ai.account_id && !out.worker_ai.api_token && !out.worker_ai.model) {
      delete out.worker_ai;
    }
  }
  return out;
}

/** 摘要（不含任何密钥原文），日志/界面展示用。 */
export function jtltConfigSummary(cfg: JtltConfig): string[] {
  const items: string[] = [];
  if (cfg.tailscale_auth_key) items.push("Tailscale 组网");
  if (cfg.cloudflare_tunnel_token) {
    items.push(cfg.cloudflare_domain ? `Cloudflare 域名 ${cfg.cloudflare_domain}` : "Cloudflare Tunnel");
  }
  if (cfg.worker_ai?.account_id && cfg.worker_ai?.api_token) items.push("Worker AI");
  if (cfg.ssh_public_key) items.push("SSH 远程维护（公钥登录）");
  return items;
}
