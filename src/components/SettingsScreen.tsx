import { useEffect, useState } from "react";
import {
  ButlerApi,
  chineseBackendText,
  chineseError,
  clearPrefs,
  fromPrefs,
  loadPrefs,
  normalizeBaseUrl,
  savePrefs,
  type AuditEntryRow,
  type BackupMetaRow,
} from "../api/butlerApi";
import { InfoCard } from "./InfoCard";

interface ServiceOption {
  key: string;
  name: string;
  desc: string;
  memoryGb: number;
  recommended: boolean;
  /** false = 规划中，尚未提供，不可勾选。 */
  implemented: boolean;
}

const DEFAULT_OPTIONS: ServiceOption[] = [
  { key: "ai_reminder", name: "家庭AI管家（提醒）", desc: "规则引擎提醒，语音转文字已接通（需后端安装离线识别模型）", memoryGb: 0.35, recommended: true, implemented: true },
  { key: "chat", name: "家庭聊天", desc: "文字、图片和语音，记录不占手机空间", memoryGb: 0.3, recommended: true, implemented: true },
  { key: "files", name: "文件共享", desc: "说明书、通知、家庭资料", memoryGb: 0.15, recommended: true, implemented: true },
  { key: "password", name: "密码保险箱", desc: "家庭账号统一管理", memoryGb: 0.05, recommended: true, implemented: true },
  { key: "album", name: "家庭相册", desc: "手机照片备份", memoryGb: 0.2, recommended: true, implemented: true },
  { key: "media", name: "影视库", desc: "本地影视直播放", memoryGb: 0.2, recommended: true, implemented: true },
  { key: "smarthome", name: "智能家居", desc: "本地设备联动", memoryGb: 0.1, recommended: true, implemented: true },
  { key: "download", name: "下载机（可选）", desc: "后台下载到小主机", memoryGb: 0.15, recommended: true, implemented: true },
];

export function SettingsScreen({
  largeText,
  onToggleLargeText,
  notifyEnabled,
  onToggleNotify,
  onBindingChanged,
}: {
  largeText: boolean;
  onToggleLargeText: (next: boolean) => void;
  notifyEnabled: boolean;
  onToggleNotify: (next: boolean) => void;
  onBindingChanged?: () => void;
}) {
  const initial = loadPrefs();
  const [bound, setBound] = useState(Boolean(initial.base_url && initial.token));
  const [demoAdmin, setDemoAdmin] = useState(false);
  // 角色以 /api/me 最新结果为准：确认前先按普通成员处理，
  // 避免缓存里是管理员、实际已被降级时误显管理员区
  const [boundRole, setBoundRole] = useState("");
  const [roleChecked, setRoleChecked] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [adminUnlocked, setAdminUnlocked] = useState(false);

  const isAdmin = bound ? roleChecked && boundRole === "admin" : demoAdmin;

  useEffect(() => {
    if (!bound) {
      setAuthNotice(null);
      setRoleChecked(false);
      setBoundRole("");
      return;
    }
    let active = true;
    fromPrefs().me().then(({ data, error }) => {
      if (!active) return;
      const role = data?.me?.role ?? "";
      if (!error && data?.ok && (role === "admin" || role === "member" || role === "guest")) {
        savePrefs({
          role,
          user: data.me?.user ?? loadPrefs().user,
          device_id: data.me?.id ?? loadPrefs().device_id,
        });
        setBoundRole(role);
        setRoleChecked(true);
        if (role !== "admin") setAdminUnlocked(false);
        setAuthNotice(null);
      } else if (!error && data?.error === "unauthorized") {
        setRoleChecked(true);
        setBoundRole("");
        setAdminUnlocked(false);
        setAuthNotice("本机绑定已失效（可能已被管理员移除），请先解除绑定再重新绑定");
      } else {
        // 连不上时不拿缓存角色冒充：管理员区先隐藏，重进本页会再确认
        setRoleChecked(false);
        setAuthNotice("暂时连不上小主机，无法确认你的角色，管理员区先隐藏；检查连接后重进本页");
      }
    });
    return () => {
      active = false;
    };
  }, [bound]);

  return (
    <div className="h-full space-y-3 overflow-y-auto p-4">
      <h1 className="pb-1 text-[26px] font-bold text-m3-on-surface">设置</h1>

      {authNotice && <p className="text-[14px] text-m3-error">{authNotice}</p>}

      <PersonalSettingsCard
        bound={bound}
        largeText={largeText}
        onToggleLargeText={onToggleLargeText}
        notifyEnabled={notifyEnabled}
        onToggleNotify={onToggleNotify}
        onRenamed={() => onBindingChanged?.()}
      />

      <BindingCard
        confirmedRole={bound ? (roleChecked ? boundRole : "") : ""}
        onBindingChanged={(isNowBound, role) => {
          setBound(isNowBound);
          // 刚绑定时角色来自后端当次响应，可直接采用；刷新令牌不带角色时保留已确认的；
          // 之后进设置页仍会用 /api/me 复核
          if (!isNowBound) {
            setBoundRole("");
            setRoleChecked(false);
          } else if (role === "admin" || role === "member" || role === "guest") {
            setBoundRole(role);
            setRoleChecked(true);
          }
          if (!isNowBound) {
            setAdminUnlocked(false);
            setAuthNotice(null);
          }
          onBindingChanged?.();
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
            body="服务方案、成员权限、备份恢复、审计日志只在这里，避免家人误操作。"
            action="进入管理员配置"
            onAction={() => setAdminUnlocked(true)}
          />
        ) : (
          <div className="space-y-3">
            <LicenseCard />
            <WorkerAiCard />
            <UpdateCheckCard />
            <ServiceConfigCard />
            <MemberManageCard />
            <BackupCard onRestored={() => onBindingChanged?.()} />
            <AuditLogCard />
            <NetworkInfoCard />
          </div>
        ))}
    </div>
  );
}

function PersonalSettingsCard({
  bound,
  largeText,
  onToggleLargeText,
  notifyEnabled,
  onToggleNotify,
  onRenamed,
}: {
  bound: boolean;
  largeText: boolean;
  onToggleLargeText: (next: boolean) => void;
  notifyEnabled: boolean;
  onToggleNotify: (next: boolean) => void;
  onRenamed: () => void;
}) {
  const prefs = loadPrefs();
  const [nickname, setNickname] = useState(prefs.user);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setNickname(loadPrefs().user);
  }, [bound]);

  const handleNotifyToggle = async (want: boolean) => {
    if (!want) {
      onToggleNotify(false);
      setNotice("已关闭浏览器系统通知（应用内到时弹窗仍会显示）");
      return;
    }
    if (typeof Notification === "undefined") {
      setNotice("当前浏览器不支持系统通知，但应用内到时弹窗仍会工作");
      onToggleNotify(false);
      return;
    }
    const perm =
      Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
    if (perm === "granted") {
      onToggleNotify(true);
      setNotice("已开启浏览器到时通知");
    } else {
      onToggleNotify(false);
      setNotice("未获得通知权限，请在浏览器设置中允许通知");
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">个人设置</div>

      <label className="flex cursor-pointer items-center justify-between text-[15px] text-m3-on-surface">
        <span>大字模式（方便长辈阅读）</span>
        <input
          type="checkbox"
          checked={largeText}
          onChange={(e) => onToggleLargeText(e.target.checked)}
          className="h-4 w-4 accent-m3-primary"
        />
      </label>

      <label className="flex cursor-pointer items-center justify-between text-[15px] text-m3-on-surface">
        <span>提醒到时系统通知</span>
        <input
          type="checkbox"
          checked={notifyEnabled}
          onChange={(e) => void handleNotifyToggle(e.target.checked)}
          className="h-4 w-4 accent-m3-primary"
        />
      </label>

      {bound && prefs.device_id > 0 && (
        <div className="flex gap-2 pt-1">
          <input
            type="text"
            value={nickname}
            maxLength={50}
            onChange={(e) => setNickname(e.target.value)}
            placeholder="修改我的昵称"
            className="h-10 flex-1 rounded-md border border-m3-outline bg-transparent px-3 text-[14px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
          />
          <button
            type="button"
            disabled={busy || !nickname.trim()}
            onClick={async () => {
              setBusy(true);
              const { data, error } = await fromPrefs().renameDevice(
                prefs.device_id,
                nickname.trim(),
              );
              setBusy(false);
              if (!error && data?.ok && data.device) {
                savePrefs({ user: data.device.user });
                setNotice(`昵称已改为「${data.device.user}」`);
                onRenamed();
              } else if (data?.error === "nickname_taken") {
                setNotice(chineseError(data, error, "昵称已被占用或为保留词，请换一个"));
              } else if (data?.error === "unauthorized") {
                setNotice("登录已失效，请重新绑定设备");
              } else {
                setNotice(chineseError(data, error, "修改昵称失败，请检查小主机连接"));
              }
            }}
            className="rounded-full border border-m3-outline px-4 py-1.5 text-sm font-medium text-m3-primary disabled:opacity-50"
          >
            改名
          </button>
        </div>
      )}

      <div className="text-[12px] text-m3-on-surface-variant">
        家庭 AI 管家 v0.7.0 · 所有提醒和聊天仅保存在家里设备上，不经第三方平台。
      </div>

      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

function BindingCard({
  confirmedRole,
  onBindingChanged,
}: {
  /** /api/me 确认过的角色；"" = 还没确认（先按成员显示，不露管理员入口）。 */
  confirmedRole: string;
  onBindingChanged: (isNowBound: boolean, role: string) => void;
}) {
  const prefs = loadPrefs();
  const [boundBase, setBoundBase] = useState(prefs.base_url);
  const [boundToken, setBoundToken] = useState(prefs.token);
  const [boundUser, setBoundUser] = useState(prefs.user);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const boundRole = confirmedRole;
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [nickname, setNickname] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [familyCode, setFamilyCode] = useState<string | null>(null);

  const isBound = Boolean(boundBase && boundToken);

  return (
    <div className="space-y-2.5 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">绑定小主机</div>

      {isBound ? (
        <>
          <div className="whitespace-pre-line text-[14px] text-m3-on-surface">
            {`已绑定：${boundBase}\n${boundUser} · ${boundRole === "admin" ? "管理员" : boundRole === "guest" ? "访客（只读）" : boundRole === "member" ? "成员" : "正在确认角色…"}`}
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
                    const countHint =
                      data.active_count && data.active_count > 1
                        ? `（当前共有 ${data.active_count} 个有效配对码）`
                        : "";
                    setNotice(`把配对码告诉家人，10 分钟内绑定，一次有效${countHint}`);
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

          {confirmRotate ? (
            <div className="space-y-2 rounded-xl border border-m3-primary/40 bg-m3-surface-container p-3">
              <p className="text-[14px] text-m3-on-surface">
                确认刷新令牌？刷新后旧令牌立即失效，本机自动换用新令牌；如果旧令牌被别人拿到了，这样就能让它作废。
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    const { data, error } = await new ButlerApi(boundBase, boundToken).rotateToken();
                    setBusy(false);
                    setConfirmRotate(false);
                    if (!error && data?.ok && data.token) {
                      savePrefs({ token: data.token });
                      setBoundToken(data.token);
                      setNotice("令牌已刷新，旧令牌已失效，本机已自动换用新令牌");
                      onBindingChanged(true, boundRole);
                    } else {
                      setNotice(
                        `刷新令牌失败：${chineseError(data, error, "请检查小主机连接后重试")}`,
                      );
                    }
                  }}
                  className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                >
                  确认刷新
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRotate(false)}
                  className="rounded-full border border-m3-outline px-5 py-2 text-sm font-medium text-m3-primary"
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmRotate(true)}
              className="w-full rounded-full border border-m3-outline py-2.5 text-sm font-medium text-m3-primary disabled:opacity-50"
            >
              刷新令牌（旧令牌立即失效）
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              clearPrefs();
              setBoundBase("");
              setBoundToken("");
              setBoundUser("");
              setFamilyCode(null);
              setConfirmRotate(false);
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
            maxLength={50}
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
              } else if (data?.error === "nickname_taken") {
                setNotice(chineseError(data, error, "昵称已被家人占用，换一个再绑定"));
              } else if (data?.ok) {
                const base = normalizeBaseUrl(address);
                const token = String(data.token ?? "");
                const deviceIdCheck = (data.device as { id?: number } | undefined)?.id ?? 0;
                if (!token || !deviceIdCheck) {
                  setNotice("绑定返回不完整（没拿到令牌），请重试；还不行就重启后端再绑");
                  return;
                }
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
                setCode("");
                onBindingChanged(true, role);
                setNotice(`绑定成功，你是${role === "admin" ? "管理员" : role === "guest" ? "访客（只读）" : "成员"}`);
              } else if (data?.error === "pairing_locked") {
                setNotice("配对码输错太多次，5 分钟后再试");
              } else {
                setNotice(chineseError(data, error, "配对码不对或已过期，请核对后重试"));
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
  const [renamingId, setRenamingId] = useState(0);
  const [renameText, setRenameText] = useState("");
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
    <div className="space-y-2.5 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">成员与权限</div>

      {!api.isBound ? (
        <p className="text-[14px] text-m3-on-surface-variant">
          演示：绑定小主机后，这里显示已绑定的家人设备，管理员可改昵称、改角色、移除设备。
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
                  {dev.id === myId ? "（本机）" : ""} · {dev.role === "admin" ? "管理员" : dev.role === "guest" ? "访客（只读）" : "成员"}
                  {revoked ? " · 已移除" : ""}
                </div>
                <div className="text-[13px] text-m3-on-surface-variant">
                  {dev.device_name} · 绑定于 {dev.created_at.slice(0, 10)}
                </div>
                {!revoked && renamingId === dev.id && (
                  <div className="flex gap-2 pt-1">
                    <input
                      type="text"
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      placeholder="新昵称"
                      className="h-9 flex-1 rounded-md border border-m3-outline bg-m3-surface px-2.5 text-[14px]"
                    />
                    <button
                      type="button"
                      disabled={busy || !renameText.trim()}
                      onClick={async () => {
                        setBusy(true);
                        const { data, error } = await api.renameDevice(dev.id, renameText.trim());
                        setBusy(false);
                        if (!error && data?.ok) {
                          setRenamingId(0);
                          setNotice("已修改昵称");
                          if (dev.id === myId && data.device) savePrefs({ user: data.device.user });
                          reload();
                        } else if (data?.error === "nickname_taken") {
                          setNotice(chineseError(data, error, "昵称已被占用或为保留词，请换一个"));
                        } else if (data?.error === "unauthorized") {
                          setNotice("登录已失效，请重新绑定设备");
                        } else {
                          setNotice(chineseError(data, error, "修改昵称失败"));
                        }
                      }}
                      className="rounded-full bg-m3-primary px-3 py-1 text-xs font-medium text-m3-on-primary disabled:opacity-50"
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingId(0)}
                      className="rounded-full border border-m3-outline px-3 py-1 text-xs text-m3-primary"
                    >
                      取消
                    </button>
                  </div>
                )}
                {!revoked && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setRenamingId(dev.id);
                        setRenameText(dev.user);
                      }}
                      className="rounded-full border border-m3-outline px-3.5 py-1 text-sm font-medium text-m3-primary disabled:opacity-50"
                    >
                      改昵称
                    </button>
                    {dev.id !== myId && (
                      <>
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
                          className="rounded-full border border-m3-outline px-3.5 py-1 text-sm font-medium text-m3-primary disabled:opacity-50"
                        >
                          {dev.role === "admin" ? "降为成员" : "升为管理员"}
                        </button>

                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            const target = dev.role === "guest" ? "member" : "guest";
                            const { data, error } = await api.setDeviceRole(dev.id, target);
                            setBusy(false);
                            if (!error && data?.ok) setNotice(target === "guest" ? "已设为访客（只读）" : "已恢复为成员");
                            else setNotice("改角色失败，检查小主机连接");
                            reload();
                          }}
                          className="rounded-full border border-m3-outline px-3.5 py-1 text-sm font-medium text-m3-primary disabled:opacity-50"
                        >
                          {dev.role === "guest" ? "恢复成员" : "设为访客"}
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
                              className="rounded-full bg-m3-primary px-3.5 py-1 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                            >
                              确认移除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRevokeId(0)}
                              className="rounded-full border border-m3-outline px-3.5 py-1 text-sm font-medium text-m3-primary"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmRevokeId(dev.id)}
                            className="rounded-full border border-m3-outline px-3.5 py-1 text-sm font-medium text-m3-error disabled:opacity-50"
                          >
                            移除
                          </button>
                        )}
                      </>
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
  const [checkedKeys, setCheckedKeys] = useState<string[]>(["ai_reminder", "chat", "files", "password", "album", "media", "smarthome", "download"]);
  const [totalMemory, setTotalMemory] = useState(8.0);
  const [tierName, setTierName] = useState("均衡档（演示）");
  const [savedAt, setSavedAt] = useState<string | null>(null);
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
      const implementedKeys = new Set(
        DEFAULT_OPTIONS.filter((o) => o.implemented).map((o) => o.key),
      );
      if (catalog && Object.keys(catalog).length > 0) {
        const mapped = Object.entries(catalog).map(([k, obj]) => ({
          key: k,
          name: obj.name ?? k,
          desc: obj.note ?? "可选家庭服务",
          memoryGb: obj.mem_gb ?? 0,
          recommended: recSet.has(k),
          // 旧后端没返回 implemented 时按本地已知已实现服务兜底
          implemented: obj.implemented ?? implementedKeys.has(k),
        }));
        setOptions(mapped);
        implementedKeys.clear();
        for (const o of mapped) if (o.implemented) implementedKeys.add(o.key);
      }
      if (data.saved_selected && data.saved_selected.length > 0) {
        // 旧方案里可能存了规划中服务，勾选状态只保留已实现的
        setCheckedKeys(data.saved_selected.filter((k) => implementedKeys.has(k)));
        setSavedAt(data.saved_updated_at ?? null);
      } else if (recSet.size > 0) {
        setCheckedKeys(Array.from(recSet).filter((k) => implementedKeys.has(k)));
      }
      setNotice(data.advice || null);
    } else if (data?.error === "unauthorized") {
      setNotice("登录已失效，请去上方重新绑定");
    } else {
      setNotice("检测失败，小主机连不上，先显示默认估算");
    }
  };

  useEffect(() => {
    void detect();
  }, [api.isBound]);

  const reserved = totalMemory * 0.2;
  const usable = totalMemory - reserved;
  const used = options
    .filter((o) => checkedKeys.includes(o.key))
    .reduce((sum, o) => sum + o.memoryGb, 0);
  const ratio = Math.max(0, Math.min(100, ((used + reserved) / totalMemory) * 100));
  const overLimit = used > usable;

  return (
    <div className="space-y-2 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">服务与配置检测</div>
      <div className="text-[14px] text-m3-on-surface-variant">
        已检测：{totalMemory.toFixed(1)}GB 内存 · {tierName}
      </div>
      {savedAt && (
        <div className="text-[12px] text-m3-primary">
          已保存方案：{savedAt.replace("T", " ").slice(0, 16)}
        </div>
      )}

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
          const checked = option.implemented && checkedKeys.includes(option.key);
          return (
            <label
              key={option.key}
              className={`flex items-start gap-2.5 py-0.5 ${
                option.implemented ? "cursor-pointer" : "cursor-not-allowed opacity-60"
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={!option.implemented}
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
                  {option.implemented
                    ? option.recommended
                      ? " · 推荐"
                      : ""
                    : " · 规划中"}
                </div>
                <div className="text-[13px] text-m3-on-surface-variant">
                  {option.implemented
                    ? `${option.desc} · 预计内存 ${option.memoryGb}GB`
                    : `${option.desc} · 规划中，尚未提供`}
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
              const { data, error } = await api.adminAction("install_service", true, checkedKeys);
              setBusy(false);
              setPendingInstallConfirm(false);
              if (!error && data?.ok) {
                setSavedAt(data.updated_at ?? null);
                setNotice(
                  `已保存 ${data.selected?.length ?? checkedKeys.length} 项服务方案，未勾选的服务已停用`,
                );
              } else if (data?.error === "service_not_implemented") {
                setNotice("所选服务包含规划中项目，暂未实现，请取消勾选后再保存");
              } else if (data?.error === "over_budget") {
                setNotice("所选服务超出安全内存预算，请取消部分服务后再保存");
              } else if (data?.error === "unauthorized") {
                setNotice("登录已失效，请重新绑定");
              } else if (data?.error === "admin_only") {
                setNotice("只有管理员能保存服务配置");
              } else {
                setNotice("保存失败，请检查小主机连接");
              }
            }}
            className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
          >
            确认保存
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
              setNotice("演示视角：请先绑定小主机后再保存服务方案");
              return;
            }
            setBusy(true);
            const { data, error } = await api.adminAction("install_service", false, checkedKeys);
            setBusy(false);
            if (!error && data?.need === "confirm") {
              setPendingInstallConfirm(true);
              setNotice(chineseBackendText(data.message, "确认要保存所选服务方案吗？"));
            } else if (data?.error === "service_not_implemented") {
              setNotice("所选服务包含规划中项目，暂未实现");
            } else if (data?.error === "over_budget") {
              setNotice("所选服务超出安全内存预算");
            } else if (data?.error === "unauthorized") {
              setNotice("登录已失效，请重新绑定");
            } else if (data?.error === "admin_only") {
              setNotice("只有管理员能保存服务配置");
            } else {
              setNotice("请求失败，请检查小主机连接");
            }
          }}
          className="w-full rounded-full bg-m3-primary py-2.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
        >
          {overLimit ? "资源不足，不能保存" : "保存所选服务方案"}
        </button>
      )}

      <button
        type="button"
        disabled={busy}
        onClick={() => void detect()}
        className="w-full rounded-full border border-m3-outline py-2.5 text-sm font-medium text-m3-primary disabled:opacity-50"
      >
        {busy ? "检测中…" : "重新检测配置"}
      </button>

      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

function BackupCard({ onRestored }: { onRestored: () => void }) {
  const api = fromPrefs();
  const [backups, setBackups] = useState<BackupMetaRow[]>([]);
  const [backupsLoaded, setBackupsLoaded] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = async () => {
    if (!api.isBound) return;
    const { data, error } = await api.listBackups();
    setBackupsLoaded(true);
    if (!error && data?.ok && data.backups) {
      setBackups(data.backups);
    } else if (!error && data?.error === "unauthorized") {
      setNotice("登录已失效，请重新绑定");
    } else {
      setNotice("拉取备份列表失败");
    }
  };

  useEffect(() => {
    void reload();
  }, [api.isBound]);

  return (
    <div className="space-y-2.5 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">备份与恢复</div>
      <p className="text-[13px] text-m3-on-surface-variant">
        备份保存在小主机数据目录 backups/ 下，每天自动备份一份（保留最近 14 份自动备份），恢复前会自动保留一份当前快照。文件实体请另行备份整个数据目录。
      </p>

      {!api.isBound ? (
        <p className="text-[13px] text-m3-on-surface-variant">绑定小主机后可手动创建、下载和恢复备份。</p>
      ) : (
        <>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const { data, error } = await api.createBackup();
                setBusy(false);
                if (!error && data?.ok && data.backup) {
                  setNotice(`已创建备份：${data.backup.name}`);
                  void reload();
                } else {
                  setNotice("备份失败，请检查小主机磁盘空间与连接");
                }
              }}
              className="flex-1 rounded-full bg-m3-primary py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
            >
              立即备份
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void reload()}
              className="rounded-full border border-m3-outline px-4 py-2 text-sm font-medium text-m3-primary"
            >
              刷新
            </button>
          </div>

          {backups.length === 0 ? (
            <p className="text-[13px] text-m3-on-surface-variant">
              {backupsLoaded ? "暂无备份文件，点「立即备份」创建第一份。" : "正在拉取备份列表…"}
            </p>
          ) : (
            <div className="space-y-2">
              {backups.slice(0, 8).map((b) => (
                <div key={b.name} className="space-y-1 border-b border-m3-outline-variant/50 pb-2 last:border-b-0">
                  <div className="truncate text-[13px] font-medium text-m3-on-surface">{b.name}</div>
                  <div className="text-[12px] text-m3-on-surface-variant">
                    {(b.size_bytes / 1024).toFixed(1)} KB · {b.created_at.slice(0, 16).replace("T", " ")}
                  </div>
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        const res = await api.downloadBackup(b.name);
                        setNotice(res.ok ? "已开始下载备份" : "下载失败");
                      }}
                      className="rounded-full border border-m3-outline px-3 py-1 text-xs text-m3-primary"
                    >
                      下载
                    </button>
                    {confirmRestore === b.name ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            const { data, error } = await api.restoreBackup(b.name);
                            setBusy(false);
                            setConfirmRestore(null);
                            if (!error && data?.ok) {
                              setNotice(`已从 ${b.name} 恢复，安全备份：${data.safety_backup}`);
                              onRestored();
                              void reload();
                            } else if (data?.error === "invalid_backup_format") {
                              setNotice("备份文件损坏或格式不合法，已拒绝恢复，现有数据未受影响");
                            } else {
                              setNotice("恢复失败，请检查备份文件是否完整");
                            }
                          }}
                          className="rounded-full bg-m3-primary px-3 py-1 text-xs text-m3-on-primary"
                        >
                          确认恢复
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRestore(null)}
                          className="rounded-full border border-m3-outline px-3 py-1 text-xs text-m3-primary"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmRestore(b.name)}
                        className="rounded-full border border-m3-outline px-3 py-1 text-xs text-m3-primary"
                      >
                        恢复
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        const { data, error } = await api.deleteBackup(b.name);
                        setBusy(false);
                        if (!error && data?.ok) {
                          setNotice(`已删除 ${b.name}`);
                          void reload();
                        } else {
                          setNotice("删除失败");
                        }
                      }}
                      className="rounded-full border border-m3-outline px-3 py-1 text-xs text-m3-error"
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

function AuditLogCard() {
  const api = fromPrefs();
  const [entries, setEntries] = useState<AuditEntryRow[]>([]);
  const [entriesLoaded, setEntriesLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = async () => {
    if (!api.isBound) return;
    const { data, error } = await api.auditLogs();
    setEntriesLoaded(true);
    if (!error && data?.ok && data.entries) {
      setEntries(data.entries);
      setNotice(null);
    } else {
      setNotice("审计日志拉取失败");
    }
  };

  useEffect(() => {
    void reload();
  }, [api.isBound]);

  return (
    <div className="space-y-2 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <div className="text-[18px] font-semibold text-m3-on-surface">安全审计日志</div>
        {api.isBound && (
          <button
            type="button"
            onClick={() => void reload()}
            className="text-xs font-medium text-m3-primary"
          >
            刷新
          </button>
        )}
      </div>
      {!api.isBound ? (
        <p className="text-[13px] text-m3-on-surface-variant">
          绑定小主机后，配对、改角色、踢人、改名、备份恢复等关键操作都会记录在这里。
        </p>
      ) : entries.length === 0 ? (
        <p className="text-[13px] text-m3-on-surface-variant">
          {notice ?? (entriesLoaded ? "暂无记录。" : "正在拉取审计日志…")}
        </p>
      ) : (
        <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
          {entries.slice(0, 30).map((e) => (
            <div key={e.id} className="border-b border-m3-outline-variant/40 pb-1.5 text-[12px] last:border-b-0">
              <div className="text-m3-on-surface">{e.detail}</div>
              <div className="text-m3-on-surface-variant">
                {e.actor_name} · {e.created_at.replace("T", " ").slice(0, 16)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}


function LicenseCard() {
  const api = fromPrefs();
  const [lic, setLic] = useState<import("../api/butlerApi").LicenseRow | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const reload = () => {
    if (!api.isBound) return;
    setLoadErr(null);
    api.licenseStatus().then(({ data, error }) => {
      if (!error && data?.ok && data.license) {
        setLic(data.license);
      } else {
        setLoadErr(chineseError(data, error, "授权状态拉取失败，请检查小主机连接"));
      }
    });
  };
  useEffect(reload, [api.isBound]);
  const limitReached = Boolean(
    lic?.activated &&
    typeof lic.max_devices === "number" &&
    typeof lic.device_count === "number" &&
    lic.device_count >= lic.max_devices,
  );
  return (
    <div className="space-y-2.5 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <div className="text-[18px] font-semibold text-m3-on-surface">软件授权</div>
        {api.isBound && (
          <button
            type="button"
            disabled={busy}
            onClick={reload}
            className="text-xs font-medium text-m3-primary disabled:opacity-50"
          >
            刷新
          </button>
        )}
      </div>
      {!api.isBound ? (
        <p className="text-[14px] text-m3-on-surface-variant">绑定小主机后可查看授权状态。</p>
      ) : lic === null ? (
        <p className="text-[14px] text-m3-on-surface-variant">{loadErr ?? "正在拉取授权状态…"}</p>
      ) : !lic.enabled ? (
        <p className="text-[14px] text-m3-on-surface-variant">本机未启用授权校验，无需激活。</p>
      ) : lic.activated ? (
        <div className="space-y-2">
          <p className="text-[14px] text-m3-on-surface-variant">
            已激活：{lic.licensee} · {lic.plan} · 设备 {lic.device_count}/{lic.max_devices}
            {lic.expires_at ? ` · 到期 ${lic.expires_at.slice(0, 10)}` : " · 永久"}
            {lic.expired ? "（已过期）" : ""}
            {limitReached ? "（已达设备上限）" : ""}
          </p>
          {confirmDeactivate ? (
            <div className="flex items-center gap-2">
              <span className="text-[13px] text-m3-error">
                {lic.required ? "停用后将无法新增家人设备，确定停用？" : "确定停用本机授权？"}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  const { data, error } = await api.deactivateLicense();
                  setBusy(false);
                  setConfirmDeactivate(false);
                  if (!error && data?.ok) {
                    setNotice("已停用本机授权");
                    reload();
                  } else {
                    setNotice(chineseError(data, error, "停用授权失败，请重试"));
                  }
                }}
                className="rounded-full bg-m3-error px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
              >
                确认停用
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeactivate(false)}
                className="rounded-full border border-m3-outline px-3 py-1 text-xs text-m3-primary"
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmDeactivate(true)}
              className="rounded-full border border-m3-outline px-3.5 py-1 text-xs font-medium text-m3-error disabled:opacity-50"
            >
              停用授权
            </button>
          )}
        </div>
      ) : (
        <p className="text-[14px] text-m3-on-surface-variant">
          尚未激活{lic.required ? "，激活前不能新增家人设备" : ""}。把卖方给的授权码粘贴到下面激活（离线校验，不联网）。
        </p>
      )}
      {api.isBound && lic?.enabled && (
        <div className="flex gap-2">
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={lic.activated ? "粘贴新授权码以更换/续期" : "粘贴授权码"}
            aria-label="授权码"
            className="h-10 flex-1 rounded-md border border-m3-outline bg-transparent px-3 text-[14px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
          />
          <button
            type="button"
            disabled={busy || !code.trim()}
            onClick={async () => {
              setBusy(true);
              const { data, error } = await api.activateLicense(code.trim());
              setBusy(false);
              if (!error && data?.ok) {
                setNotice("授权激活成功");
                setCode("");
                setConfirmDeactivate(false);
                reload();
              } else {
                setNotice(chineseError(data, error, "授权码无效，请核对后重试"));
              }
            }}
            className="rounded-full bg-m3-primary px-4 py-1.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
          >
            激活
          </button>
        </div>
      )}
      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

function WorkerAiCard() {
  const api = fromPrefs();
  const [enabled, setEnabled] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [token, setToken] = useState("");
  const [model, setModel] = useState("@cf/meta/llama-3.1-8b-instruct");
  const [hasToken, setHasToken] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!api.isBound) return;
    api.workerAiStatus().then(({ data }) => {
      const w = data?.worker_ai;
      if (!w) return;
      setEnabled(Boolean(w.enabled));
      setAccountId(w.account_id ?? "");
      setModel(w.model || "@cf/meta/llama-3.1-8b-instruct");
      setHasToken(Boolean(w.has_token));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const inputCls =
    "w-full rounded-lg border border-m3-outline-variant/60 bg-m3-surface px-3 py-2 text-sm text-m3-on-surface";
  return (
    <div className="space-y-2.5 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">Worker AI（可选）</div>
      <p className="text-[13px] text-m3-on-surface-variant">
        用你自己的 Cloudflare Workers AI 增强提醒理解和聊天助手。令牌只存在小主机本地，
        请在 Cloudflare 建最小权限令牌（只给 Workers AI）。不填也能用，提醒走规则引擎。
      </p>
      <label className="flex items-center gap-2 text-sm text-m3-on-surface">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        启用 Worker AI
      </label>
      <input className={inputCls} placeholder="Cloudflare Account ID" value={accountId}
        onChange={(e) => setAccountId(e.target.value)} />
      <input className={inputCls} type="password"
        placeholder={hasToken ? "API Token（已保存，留空不改）" : "API Token"}
        value={token} onChange={(e) => setToken(e.target.value)} />
      <input className={inputCls} placeholder="模型名，如 @cf/meta/llama-3.1-8b-instruct" value={model}
        onChange={(e) => setModel(e.target.value)} />
      <button
        type="button"
        disabled={busy || !api.isBound}
        onClick={async () => {
          setBusy(true);
          const { data, error } = await api.saveWorkerAi({
            enabled, account_id: accountId.trim(),
            api_token: token.trim() || undefined, model: model.trim(),
          });
          setBusy(false);
          if (!error && data?.ok) {
            setToken("");
            setHasToken(hasToken || Boolean(token.trim()));
            setNotice(data.worker_ai?.ready ? "已保存，Worker AI 已启用" : "已保存（未启用或还没填全）");
          } else {
            setNotice(`保存失败：${chineseError(data, error, "请检查填写后重试")}`);
          }
        }}
        className="w-full rounded-full bg-m3-primary py-2.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
      >
        {busy ? "保存中…" : "保存 Worker AI 配置"}
      </button>
      {notice && <p className="text-[13px] text-m3-on-surface-variant">{notice}</p>}
    </div>
  );
}

function UpdateCheckCard() {
  const api = fromPrefs();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  return (
    <div className="space-y-2.5 rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-4 shadow-sm">
      <div className="text-[18px] font-semibold text-m3-on-surface">版本与更新</div>
      <p className="text-[13px] text-m3-on-surface-variant">
        网页前端 v0.7.0。点下面按钮查看小主机后端版本和是否有新版。
      </p>
      <button
        type="button"
        disabled={busy || !api.isBound}
        onClick={async () => {
          setBusy(true);
          setResult("正在检查更新…");
          const { data, error } = await api.updateCheck();
          setBusy(false);
          if (!error && data?.ok) {
            const current = data.current_version || "未知";
            const latest = data.latest_version || "";
            const lines = [`后端当前版本：${current}`];
            if (latest) {
              lines.push(`最新版本：${latest}`);
              lines.push(
                data.update_available
                  ? "有新版本可用，请按部署说明更新小主机后端"
                  : "已经是最新版本",
              );
            } else if (data.update_available) {
              lines.push("有新版本可用，请按部署说明更新小主机后端");
            }
            if (data.message) lines.push(data.message);
            else if (!latest && !data.update_available) lines.push("暂时没查到最新版本信息");
            setResult(lines.join("\n"));
          } else {
            setResult(`检查更新失败：${chineseError(data, error, "请检查小主机连接后重试")}`);
          }
        }}
        className="w-full rounded-full bg-m3-primary py-2.5 text-sm font-medium text-m3-on-primary disabled:opacity-50"
      >
        {busy ? "检查中…" : "检查更新"}
      </button>
      {!api.isBound && (
        <p className="text-[13px] text-m3-on-surface-variant">绑定小主机后才能检查后端更新。</p>
      )}
      {result && (
        <p className="whitespace-pre-line text-[13px] text-m3-on-surface-variant">{result}</p>
      )}
    </div>
  );
}

function NetworkInfoCard() {
  const api = fromPrefs();
  const [healthText, setHealthText] = useState("尚未检测");

  return (
    <InfoCard
      title="连接与远程访问"
      body={`当前地址：${api.isBound ? api.baseUrl : "未绑定"}\n健康状态：${healthText}\n建议只在家里局域网或 Tailscale 私网使用，不要把端口直接暴露到公网。`}
      action={api.isBound ? "检测连通性" : null}
      onAction={() => {
        api.health().then(({ data, error }) => {
          if (!error && data?.ok) {
            setHealthText(data.version ? `正常在线（后端 v${data.version}）` : "正常在线");
          } else {
            setHealthText("连不上后端");
          }
        });
      }}
    />
  );
}
