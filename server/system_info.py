"""配置检测与服务推荐：先检测再推荐，资源预算含20%预留。"""
import os, shutil, platform

# 服务资源估算（峰值内存 GB）。AI提醒档：ASR模型峰值173MB + 规则引擎与运行时余量。
SERVICES = {
    "ai_reminder": {"name": "家庭AI管家（提醒）", "mem_gb": 0.35, "note": "语音转文字173MB+规则引擎"},
    "chat":        {"name": "家庭聊天", "mem_gb": 0.30},
    "files":       {"name": "文件共享", "mem_gb": 0.30},
    "password":    {"name": "密码保险箱", "mem_gb": 0.20},
    "album":       {"name": "家庭相册", "mem_gb": 1.20},
    "media":       {"name": "影视库", "mem_gb": 1.00},
    "smarthome":   {"name": "智能家居", "mem_gb": 0.70},
    "download":    {"name": "下载机（可选）", "mem_gb": 0.60},
}
RECOMMENDED = {
    2:  ["ai_reminder", "chat", "files"],
    4:  ["ai_reminder", "chat", "files", "album", "password"],
    8:  ["ai_reminder", "chat", "files", "album", "media", "smarthome", "password"],
    16: list(SERVICES.keys()),
}
TIER_NAME = {2: "入门档", 4: "入门档", 8: "均衡档", 16: "强劲档"}

def detect():
    mem_total = mem_avail = None
    try:
        info = {}
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                info[k] = int(v.split()[0]) / 1024 / 1024  # GB
        mem_total, mem_avail = info.get("MemTotal"), info.get("MemAvailable")
    except Exception:
        pass
    disk = shutil.disk_usage("/")
    return {
        "cpu_cores": os.cpu_count(),
        "arch": platform.machine(),
        "mem_total_gb": round(mem_total, 2) if mem_total else None,
        "mem_available_gb": round(mem_avail, 2) if mem_avail else None,
        "disk_total_gb": round(disk.total / 1e9, 1),
        "disk_free_gb": round(disk.free / 1e9, 1),
        "os": platform.system() + " " + platform.release(),
    }

def tier_of(mem_gb):
    if mem_gb < 3: return 2
    if mem_gb < 6: return 4
    if mem_gb < 12: return 8
    return 16

def recommend(mem_gb=None, selected=None):
    """mem_gb 不传则用本机检测；selected 传则校验所选组合是否超预算。"""
    if mem_gb is None:
        mem_gb = detect()["mem_total_gb"] or 4
    tier = tier_of(mem_gb)
    reserve = round(mem_gb * 0.20, 2)          # 20%预留
    usable = round(mem_gb - reserve, 2)
    chosen = list(dict.fromkeys(selected)) if selected is not None else RECOMMENDED[tier]
    unknown = [s for s in chosen if s not in SERVICES]
    used = round(sum(SERVICES[s]["mem_gb"] for s in chosen if s in SERVICES), 2)
    return {
        "mem_total_gb": mem_gb, "tier": tier, "tier_name": TIER_NAME[tier],
        "reserve_gb": reserve, "usable_gb": usable,
        "selected": chosen, "used_gb": used,
        "over_budget": used > usable, "unknown_services": unknown,
        "recommended": RECOMMENDED[tier],
        "catalog": SERVICES,
        "advice": ("超出安全预算，请取消部分服务或升级内存" if used > usable
                   else "组合在安全预算内，可以安装"),
    }
