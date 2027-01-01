/** 配置检测与服务推荐：先检测再推荐，资源预算含 20% 预留。 */
import os from "node:os";
import fs from "node:fs";

export interface ServiceDef {
  name: string;
  mem_gb: number;
  note?: string;
}

export const SERVICES: Record<string, ServiceDef> = {
  ai_reminder: { name: "家庭AI管家（提醒）", mem_gb: 0.35, note: "语音转文字173MB+规则引擎" },
  chat: { name: "家庭聊天", mem_gb: 0.30 },
  files: { name: "文件共享", mem_gb: 0.30 },
  password: { name: "密码保险箱", mem_gb: 0.20 },
  album: { name: "家庭相册", mem_gb: 1.20 },
  media: { name: "影视库", mem_gb: 1.00 },
  smarthome: { name: "智能家居", mem_gb: 0.70 },
  download: { name: "下载机（可选）", mem_gb: 0.60 },
};

export const RECOMMENDED: Record<number, string[]> = {
  2: ["ai_reminder", "chat", "files"],
  4: ["ai_reminder", "chat", "files", "album", "password"],
  8: ["ai_reminder", "chat", "files", "album", "media", "smarthome", "password"],
  16: Object.keys(SERVICES),
};

const TIER_NAME: Record<number, string> = {
  2: "入门档",
  4: "入门档",
  8: "均衡档",
  16: "强劲档",
};

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function detectSystem() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const memTotalGb = totalBytes > 0 ? round(totalBytes / 1024 ** 3, 2) : null;
  const memAvailGb = freeBytes > 0 ? round(freeBytes / 1024 ** 3, 2) : null;

  let diskTotalGb: number | null = null;
  let diskFreeGb: number | null = null;
  try {
    const stat = fs.statfsSync("/");
    const blockSize = Number(stat.bsize);
    diskTotalGb = round((Number(stat.blocks) * blockSize) / 1e9, 1);
    diskFreeGb = round((Number(stat.bfree) * blockSize) / 1e9, 1);
  } catch {
    diskTotalGb = null;
    diskFreeGb = null;
  }

  return {
    cpu_cores: os.cpus().length || null,
    arch: os.arch(),
    mem_total_gb: memTotalGb,
    mem_available_gb: memAvailGb,
    disk_total_gb: diskTotalGb,
    disk_free_gb: diskFreeGb,
    os: `${os.type()} ${os.release()}`,
  };
}

export function tierOf(memGb: number): number {
  if (memGb < 3) return 2;
  if (memGb < 6) return 4;
  if (memGb < 12) return 8;
  return 16;
}

export function recommendServices(memGb?: number | null, selected?: string[] | null) {
  const resolvedMem = memGb ?? detectSystem().mem_total_gb ?? 4;
  const tier = tierOf(resolvedMem);
  const reserve = round(resolvedMem * 0.2, 2);
  const usable = round(resolvedMem - reserve, 2);
  const chosen = selected != null ? Array.from(new Set(selected)) : RECOMMENDED[tier];
  const unknown = chosen.filter((s) => !(s in SERVICES));
  const used = round(
    chosen.reduce((acc, s) => acc + (SERVICES[s]?.mem_gb ?? 0), 0),
    2,
  );
  return {
    mem_total_gb: resolvedMem,
    tier,
    tier_name: TIER_NAME[tier],
    reserve_gb: reserve,
    usable_gb: usable,
    selected: chosen,
    used_gb: used,
    over_budget: used > usable,
    unknown_services: unknown,
    recommended: RECOMMENDED[tier],
    catalog: SERVICES,
    advice:
      used > usable
        ? "超出安全预算，请取消部分服务或升级内存"
        : "组合在安全预算内，可以安装",
  };
}
