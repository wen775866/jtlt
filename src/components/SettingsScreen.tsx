import { useEffect, useState } from "react";
import {
  ButlerApi,
  clearPrefs,
  fromPrefs,
  loadPrefs,
  normalizeBaseUrl,
  savePrefs,
} from "../api/butlerApi";
import { InfoCard } from "./InfoCard";

interface ServiceOption {
  key: string;
  name: string;
  desc: string;
  memoryGb: number;
  recommended: boolean;
}

const DEFAULT_OPTIONS: ServiceOption[] = [
  { key: "ai_reminder", name: "家庭AI管家（提醒）", desc: "语音转文字173MB+规则引擎", memoryGb: 0.35, recommended: true },
  { key: "chat", name: "家庭聊天", desc: "纯文本，记录不占手机空间", memoryGb: 0.3, recommended: true },
  { key: "files", name: "文件共享", desc: "说明书、通知、家庭资料", memoryGb: 0.3, recommended: true },
  { key: "password", name: "密码保险箱", desc: "家庭账号统一管理", memoryGb: 0.2, recommended: true },
  { key: "album", name: "家庭相册", desc: "手机照片自动备份", memoryGb: 1.2, recommended: true },
  { key: "media", name: "影视库", desc: "本地影视直播放", memoryGb: 1.0, recommended: false },
  { key: "smarthome", name: "智能家居", desc: "本地设备联动", memoryGb: 0.7, recommended: false },
  { key: "download", name: "下载机（可选）", desc: "追剧下载，可选服务", memoryGb: 0.6, recommended: false },
];

export function SettingsScreen() {
  const initial = loadPrefs();
  const [bound, setBound] = useState(Boolean(initial.base_url && initial.token));
  const [demoAdmin, setDemoAdmin] = useState(true);
  const [boundRole, setBoundRole] = useState(initial.role);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [adminUnlocked, setAdminUnlocked] = useState(false);

  const isAdmin = bound ? boundRole === "admin" : demoAdmin;

  useEffect(() => {
    if (!bound) {
      setAuthNotice(null);
      return;
    }
    let active = true;
    fromPrefs().me().then(({ data, error }) => {
      if (!active) return;
      const role = data?.me?.role ?? "";
      if (!error && data?.ok && (role === "admin" || role === "member")) {
        savePrefs({ role });
        setBoundRole(role);
        setAuthNotice(null);
      } else if (!error && data?.error === "unauthorized") {
        setAuthNotice("本机绑定已失效（可能已被管理员移除），请先解除绑定再重新绑定");
      }
    });
    return () => {
      active = false;
    };
  }, [bound]);

  return (
    <div className="h-full overflow-y-auto p-4 space-y-3">
      <h1 className="pb-1 text-[26px] font-bold text-m3-on-surface">设置</h1>

      {authNotice && <p className="text-[14px] text-m3-error">{authNotice}</p>}

      <InfoCard title="个人设置" body="大字模式、我的提醒、关于。" />

      <BindingCard
        onBindingChanged={(isNowBound, role) => {
          setBound(isNowBound);
          setBoundRole(role);
          if (!isNowBound) {
            setAdminUnlocked(false);
            setAuthNotice(null);
          }
        }}
      />

      {!bound && (
        <label className="flex cursor-pointer items-center justify-between px-1 py-1 text-[15px] text-m3-on-surface">
          <span>演示视角：管理员（未绑定）</span>
          <input
            type="checkbox"
            checked={demoAdmin}
            onChange={(e) => setDemoAdmin(e.target.checked)}
            className="h-4 w-4 accent-m3-primary"
          />
        </label>
      )}

      {isAdmin &&
        (!adminUnlocked ? (
          <InfoCard
            title="管理员配置"
            body="服务、远程访问、备份、安全等配置只在这里，避免家人乱点。"
            action="进入管理员配置"
            onAction={() => setAdminUnlocked(true)}
          />
        ) : (
          <div className="space-y-3">
            <ServiceConfigCard />
            <MemberManageCard />
            <InfoCard
              title="远程访问"
              body="Tailscale 已连接；Cloudflare Tunnel 未配置。"
              action="配置远程访问"
            />
            <InfoCard
              title="备份与恢复"
              body="上次备份：今天 03:00，状态正常。"
              action="立即备份"
            />
            <InfoCard
              title="安全设置"
              body="管理员密码、生物识别、设备管理、审计日志。"
            />
            <InfoCard
              title="临时售后支持"
              body="管理员生成一次性支持码，默认只读，自动过期。"
              action="生成支持码"
            />
          </div>
        ))}
    </div>
  );
}

function BindingCard({
  onBindingChanged,
}: {
  onBindingChanged: (isNowBound: boolean, role: string) => void;
}) {
  const prefs = loadPrefs();
  const [boundBase, setBoundBase] = useState(prefs.base_url);
  const [boundToken, setBoundToken] = useState(prefs.token);
  const [boundUser, setBoundUser] = useState(prefs.user);
  const [boundRole, setBoundRole] = useState(prefs.role);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [nickname, setNickname] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [familyCode, setFamilyCode] = useState<string | null>(null);

  const isBound = Boolean(boundBase && boundToken);

  return (
    <div className="rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm space-y-2.5">
      <div className="text-[18px] font-semibold text-m3-on-surface">绑定小主机</div>

      {isBound ? (
        <>
          <div className="whitespace-pre-line text-[14px] text-m3-on-surface">
            {`已绑定：${boundBase}\n${boundUser} · ${boundRole === "admin" ? "管理员" : "成员"}`}
          </div>

          {boundRole === "admin" && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  const { data, error } = await new ButlerApi(boundBase, boundToken).createPairingCode();
                  setBusy(false);
                  if (!error && data?.ok && data.code) {
                    setFamilyCode(data.code);
                    setNotice("把配对码告诉家人，10 分钟内绑定，一次有效");
                  } else if (data?.error === "unauthorized") {
                    setFamilyCode(null);
                    setNotice("登录已失效，请先解除绑定再重新绑定");
                  } else if (data?.error === "admin_only") {
                    setFamilyCode(null);
                    setNotice("只有管理员能生成家人配对码");
                  } else {
                    setFamilyCode(null);
                    setNotice("生成配对码失败，检查小主机连接");
                  }
                }}
                className="w-full rounded-full bg-m3-primary py-2.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
              >
                生成家人配对码
              </button>
              {familyCode && (
                <div className="text-center text-[32px] font-bold tracking-widest text-m3-on-surface">
                  {familyCode}
                </div>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => {
              clearPrefs();
              setBoundBase("");
              setBoundToken("");
              setBoundUser("");
              setBoundRole("");
              setFamilyCode(null);
              onBindingChanged(false, "");
              setNotice("已解除绑定，本机令牌已清除");
            }}
            className="w-full rounded-full border border-m3-outline py-2.5 text-sm font-medium text-m3-primary"
          >
            解除绑定
          </button>
        </>
      ) : (
        <>
          <p className="text-[14px] text-m3-on-surface-variant">
            地址填后端设备（小主机或闲置手机）的局域网 IP 和端口，如 192.168.1.10:3000；配对码看后端启动时屏幕/控制台打印的 6 位数字，或让管理员在他的设置里生成。
          </p>
          <input
            type="text"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="后端地址，如 192.168.1.10:3000"
            className="h-11 w-full rounded-md border border-m3-outline bg-transparent px-3 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
          />
          <input
            type="text"
            inputMode="numeric"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="6 位配对码"
            className="h-11 w-full rounded-md border border-m3-outline bg-transparent px-3 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
          />
          <input
            type="text"
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder="你的昵称，如：妈妈"
            className="h-11 w-full rounded-md border border-m3-outline bg-transparent px-3 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
          />
          <button
            type="button"
            disabled={busy || !address.trim() || code.length !== 6 || !nickname.trim()}
            onClick={async () => {
              setBusy(true);
              setNotice(null);
              const { data, error } = await ButlerApi.pair(address, code, "Web浏览器", nickname);
              setBusy(false);
              if (error === "insecure_public_http") {
                setNotice("公网地址必须用 https；局域网/Tailscale 地址可用 http");
              } else if (error) {
                setNotice("连不上小主机，检查地址和 Wi-Fi 是否同一局域网");
              } else if (data?.ok) {
                const base = normalizeBaseUrl(address);
                const token = String(data.token ?? "");
                const user = String(data.user ?? nickname);
                const role = String(data.role ?? "member");
                const deviceObj = data.device as { id?: number } | undefined;
                savePrefs({
                  base_url: base,
                  token,
                  user,
                  role,
                  device_id: deviceObj?.id ?? 0,
                });
                setBoundBase(base);
                setBoundToken(token);
                setBoundUser(user);
                setBoundRole(role);
                setCode("");
                onBindingChanged(true, role);
                setNotice(`绑定成功，你是${role === "admin" ? "管理员" : "成员"}`);
              } else if (data?.error === "pairing_locked") {
                setNotice("配对码输错太多次，5 分钟后再试");
              } else {
                setNotice("配对码不对或已过期，请核对后重试");
              }
            }}
            className="w-full rounded-full bg-m3-primary py-2.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
          >
            {busy ? "绑定中…" : "绑定"}
          </button>
        </>
      )}

      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

interface DeviceRow {
  id: number;
  user: string;
  device_name: string;
  role: string;
  created_at: string;
  revoked_at: string | null;
}

function MemberManageCard() {
  const prefs = loadPrefs();
  const api = fromPrefs(prefs);
  const myId = prefs.device_id;
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState(0);
  const [busy, setBusy] = useState(false);

  const reload = () => {
    if (!api.isBound) return;
    api.devices().then(({ data, error }) => {
      const arr = data?.devices;
      if (!error && data?.ok && arr) {
        setDevices(arr);
      } else if (data?.error === "unauthorized") {
        setNotice("登录已失效，请去上方解除绑定后重新绑定");
      } else if (data?.error === "admin_only") {
        setNotice("只有管理员能看设备列表");
      } else {
        setNotice("小主机连不上，设备列表拉不到");
      }
    });
  };

  useEffect(() => {
    reload();
  }, [api.isBound]);

  return (
    <div className="rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm space-y-2.5">
      <div className="text-[18px] font-semibold text-m3-on-surface">成员与权限</div>

      {!api.isBound ? (
        <p className="text-[14px] text-m3-on-surface-variant">
          演示：绑定小主机后，这里显示已绑定的家人设备，管理员可改角色、移除设备；邀请家人用上面绑定卡生成的配对码。
        </p>
      ) : devices === null ? (
        <p className="text-[14px] text-m3-on-surface-variant">{notice ?? "正在拉取设备列表…"}</p>
      ) : (
        <>
          {devices.map((dev) => {
            const revoked = Boolean(dev.revoked_at);
            return (
              <div key={dev.id} className="space-y-1.5 border-b border-m3-outline-variant/50 pb-2.5 last:border-b-0">
                <div className="font-semibold text-m3-on-surface">
                  {dev.user}
                  {dev.id === myId ? "（本机）" : ""} · {dev.role === "admin" ? "管理员" : "成员"}
                  {revoked ? " · 已移除" : ""}
                </div>
                <div className="text-[13px] text-m3-on-surface-variant">
                  {dev.device_name} · 绑定于 {dev.created_at.slice(0, 10)}
                </div>
                {!revoked && dev.id !== myId && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        const target = dev.role === "admin" ? "member" : "admin";
                        const { data, error } = await api.setDeviceRole(dev.id, target);
                        setBusy(false);
                        if (!error && data?.ok) setNotice("已改角色");
                        else if (data?.error === "unauthorized") setNotice("登录已失效，请重新绑定");
                        else if (data?.error === "last_admin") setNotice("这是最后一个管理员，不能降级");
                        else setNotice("改角色失败，检查小主机连接");
                        reload();
                      }}
                      className="rounded-full border border-m3-outline px-4 py-1.5 text-sm font-medium text-m3-primary disabled:opacity-50"
                    >
                      {dev.role === "admin" ? "降为成员" : "升为管理员"}
                    </button>

                    {confirmRevokeId === dev.id ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            const { data, error } = await api.revokeDevice(dev.id);
                            setBusy(false);
                            setConfirmRevokeId(0);
                            if (!error && data?.ok) setNotice("已移除，该设备令牌已失效");
                            else if (data?.error === "unauthorized") setNotice("登录已失效，请重新绑定");
                            else if (data?.error === "last_admin") setNotice("这是最后一个管理员，不能移除");
                            else setNotice("移除失败，检查小主机连接");
                            reload();
                          }}
                          className="rounded-full bg-m3-primary px-4 py-1.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                        >
                          确认移除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(0)}
                          className="rounded-full border border-m3-outline px-4 py-1.5 text-sm font-medium text-m3-primary"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmRevokeId(dev.id)}
                        className="rounded-full border border-m3-outline px-4 py-1.5 text-sm font-medium text-m3-primary disabled:opacity-50"
                      >
                        移除设备
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          <button
            type="button"
            onClick={reload}
            className="w-full rounded-full border border-m3-outline py-2 text-sm font-medium text-m3-primary"
          >
            刷新列表
          </button>
        </>
      )}

      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

function ServiceConfigCard() {
  const api = fromPrefs();
  const [options, setOptions] = useState<ServiceOption[]>(DEFAULT_OPTIONS);
  const [checkedKeys, setCheckedKeys] = useState<string[]>([
    "ai_reminder",
    "chat",
    "files",
    "password",
    "album",
  ]);
  const [totalMemory, setTotalMemory] = useState(8.0);
  const [tierName, setTierName] = useState("均衡档（演示）");
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingInstallConfirm, setPendingInstallConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const detect = async () => {
    setPendingInstallConfirm(false);
    if (!api.isBound) {
      setNotice("演示视角：未绑定小主机，显示默认估算");
      return;
    }
    setBusy(true);
    const { data, error } = await api.recommendServices(null, null);
    setBusy(false);
    if (!error && data?.ok) {
      const mem = data.mem_total_gb ?? totalMemory;
      if (mem > 0) setTotalMemory(mem);
      setTierName(data.tier_name ?? "已检测");
      const recSet = new Set(data.recommended ?? []);
      const catalog = data.catalog;
      if (catalog && Object.keys(catalog).length > 0) {
        setOptions(
          Object.entries(catalog).map(([k, obj]) => ({
            key: k,
            name: obj.name ?? k,
            desc: obj.note ?? "可选家庭服务",
            memoryGb: obj.mem_gb ?? 0,
            recommended: recSet.has(k),
          })),
        );
      }
      if (recSet.size > 0) setCheckedKeys(Array.from(recSet));
      setNotice(data.advice || null);
    } else if (data?.error === "unauthorized") {
      setNotice("登录已失效，请去上方重新绑定");
    } else {
      setNotice("检测失败，小主机连不上，先显示默认估算");
    }
  };

  useEffect(() => {
    detect();
  }, [api.isBound]);

  const reserved = totalMemory * 0.2;
  const usable = totalMemory - reserved;
  const used = options
    .filter((o) => checkedKeys.includes(o.key))
    .reduce((sum, o) => sum + o.memoryGb, 0);
  const ratio = Math.max(0, Math.min(100, ((used + reserved) / totalMemory) * 100));
  const overLimit = used > usable;

  return (
    <div className="rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm space-y-2">
      <div className="text-[18px] font-semibold text-m3-on-surface">服务与配置检测</div>
      <div className="text-[14px] text-m3-on-surface-variant">
        已检测：{totalMemory.toFixed(1)}GB 内存 · {tierName}
      </div>

      <div className="h-2 w-full overflow-hidden rounded-full bg-m3-surface-variant">
        <div
          className={`h-full transition-all ${overLimit ? "bg-m3-error" : "bg-m3-primary"}`}
          style={{ width: `${ratio}%` }}
        />
      </div>

      <div className="text-[14px] text-m3-on-surface">
        {overLimit
          ? `超出安全预算（可用 ${usable.toFixed(1)}GB），请取消部分服务。`
          : `预计占用 ${used.toFixed(2)}GB / 可用 ${usable.toFixed(1)}GB（已预留 20%）。`}
      </div>

      <div className="space-y-1.5 pt-1">
        {options.map((option) => {
          const checked = checkedKeys.includes(option.key);
          return (
            <label
              key={option.key}
              className="flex cursor-pointer items-start gap-2.5 py-0.5"
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => {
                  const want = e.target.checked;
                  setCheckedKeys((prev) =>
                    want
                      ? prev.includes(option.key)
                        ? prev
                        : [...prev, option.key]
                      : prev.filter((k) => k !== option.key),
                  );
                  setPendingInstallConfirm(false);
                }}
                className="mt-1 h-4 w-4 accent-m3-primary"
              />
              <div className="flex-1">
                <div className="font-semibold text-m3-on-surface">
                  {option.name}
                  {option.recommended ? " · 推荐" : ""}
                </div>
                <div className="text-[13px] text-m3-on-surface-variant">
                  {option.desc} · 预计内存 {option.memoryGb}GB
                </div>
              </div>
            </label>
          );
        })}
      </div>

      {pendingInstallConfirm ? (
        <div className="flex gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const { data, error } = await api.adminAction("install_service", true);
              setBusy(false);
              setPendingInstallConfirm(false);
              if (!error && data?.ok) {
                setNotice("已提交安装请求（后端暂未接入自动 Docker 执行器）");
              } else if (data?.error === "unauthorized") {
                setNotice("登录已失效，请重新绑定");
              } else if (data?.error === "admin_only") {
                setNotice("只有管理员能执行安装操作");
              } else {
                setNotice("提交失败，请检查小主机连接");
              }
            }}
            className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
          >
            确认提交
          </button>
          <button
            type="button"
            onClick={() => setPendingInstallConfirm(false)}
            className="rounded-full border border-m3-outline px-5 py-2 text-sm font-medium text-m3-primary"
          >
            取消
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={overLimit || busy || checkedKeys.length === 0}
          onClick={async () => {
            if (!api.isBound) {
              setNotice("演示视角：请先绑定小主机后再提交服务配置");
              return;
            }
            setBusy(true);
            const { data, error } = await api.adminAction("install_service", false);
            setBusy(false);
            if (!error && data?.need === "confirm") {
              setPendingInstallConfirm(true);
              setNotice(data.message || "确认要提交安装吗？");
            } else if (data?.error === "unauthorized") {
              setNotice("登录已失效，请重新绑定");
            } else if (data?.error === "admin_only") {
              setNotice("只有管理员能执行安装操作");
            } else {
              setNotice("请求失败，请检查小主机连接");
            }
          }}
          className="w-full rounded-full bg-m3-primary py-2.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
        >
          {overLimit ? "资源不足，不能安装" : "安装所选服务"}
        </button>
      )}

      <button
        type="button"
        disabled={busy}
        onClick={detect}
        className="w-full rounded-full border border-m3-outline py-2.5 text-sm font-medium text-m3-primary disabled:opacity-50"
      >
        {busy ? "检测中…" : "重新检测配置"}
      </button>

      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}
