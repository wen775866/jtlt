import { useCallback, useEffect, useRef, useState } from "react";
import {
  chineseBackendText,
  chineseError,
  fromPrefs,
  loadPrefs,
  savePrefs,
  type DownloadRow,
  type NasFileRow,
  type SmartDeviceRow,
  type VaultEntryFull,
  type VaultEntryRow,
} from "../api/butlerApi";

const SECTIONS = [
  { key: "files", label: "文件" },
  { key: "album", label: "相册" },
  { key: "media", label: "影视" },
  { key: "password", label: "保险箱" },
  { key: "smarthome", label: "家居" },
  { key: "download", label: "下载" },
] as const;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function errText(data: { message?: string; error?: string } | null, error: string | null): string {
  // 统一中文映射，不把英文错误码/网络报错裸展示给家人
  if (error === "timeout" && !data?.error) return "上传超时，请检查网络后重试";
  return chineseError(data, error, "操作失败，请检查小主机连接后重试");
}

function isHttpUrl(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  return s.startsWith("http://") || s.startsWith("https://");
}

function triggerTicketDownload(url: string, name: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const cardCls = "rounded-2xl bg-m3-surface-container p-4 space-y-2";
const btnCls =
  "rounded-full bg-m3-primary px-4 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50";
const ghostBtnCls =
  "rounded-full border border-m3-outline px-3 py-1 text-sm text-m3-primary disabled:opacity-50";
const dangerBtnCls =
  "rounded-full bg-m3-error px-3 py-1 text-sm font-medium text-m3-on-primary disabled:opacity-50";
const inputCls =
  "w-full rounded-xl border border-m3-outline bg-m3-surface px-3 py-2 text-m3-on-surface";

export function ServicesScreen({ bindingVersion = 0 }: { bindingVersion?: number }) {
  const api = fromPrefs();
  const [isAdmin, setIsAdmin] = useState<boolean>(loadPrefs().role === "admin");
  const [section, setSection] = useState<string>("files");
  const [enabled, setEnabled] = useState<Set<string> | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setIsAdmin(loadPrefs().role === "admin");
    if (!api.isBound) {
      setNotice("还没绑定小主机，去「设置」绑定后这里就是家里的 NAS。");
      return;
    }
    let active = true;
    api.me().then(({ data, error }) => {
      if (!active || error || !data?.ok || !data.me) return;
      const role = data.me.role === "admin" ? "admin" : "member";
      setIsAdmin(role === "admin");
      savePrefs({ role, user: data.me.user, device_id: data.me.id });
    });
    api.enabledServices().then(({ data, error }) => {
      if (!active) return;
      if (!error && data?.ok && data.enabled) {
        setEnabled(new Set(data.enabled));
        setNotice(null);
      } else {
        setNotice(errText(data, error));
      }
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.isBound, api.baseUrl, bindingVersion]);

  return (
    <div className="h-full space-y-3 overflow-y-auto p-4">
      <div>
        <h1 className="text-[26px] font-bold text-m3-on-surface">家庭服务</h1>
        <p className="text-sm text-m3-on-surface-variant">
          文件、相册、影视都存在家里设备上，不占手机空间。
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {SECTIONS.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => setSection(s.key)}
            className={`rounded-full px-3 py-1 text-sm ${
              section === s.key
                ? "bg-m3-secondary-container font-semibold text-m3-on-primary-container"
                : "border border-m3-outline text-m3-on-surface-variant"
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>
      {notice && <p className="text-sm text-m3-on-surface-variant">{notice}</p>}
      {api.isBound && enabled !== null && !enabled.has(section) ? (
        <div className={cardCls}>
          <p className="font-semibold text-m3-on-surface">这个服务还没启用</p>
          <p className="text-sm text-m3-on-surface-variant">
            {isAdmin ? "去「设置」勾选这个服务并保存，就能用了。" : "请管理员在设置里勾选启用。"}
          </p>
        </div>
      ) : api.isBound ? (
        <>
          {(section === "files" || section === "album" || section === "media") && (
            <NasFiles key={section} category={section} />
          )}
          {section === "password" && <Vault isAdmin={isAdmin} />}
          {section === "smarthome" && <SmartHome isAdmin={isAdmin} />}
          {section === "download" && <Downloads />}
        </>
      ) : null}
    </div>
  );
}

function NasFiles({ category }: { category: string }) {
  const api = fromPrefs();
  const [files, setFiles] = useState<NasFileRow[]>([]);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    const { data, error } = await api.nasList(category);
    setFilesLoaded(true);
    if (!error && data?.ok && data.files) {
      setFiles(data.files);
      setNotice(data.files.length === 0 ? "还没有内容，点下面按钮上传。" : null);
    } else {
      setNotice(errText(data, error));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const accept = category === "album" ? "image/*" : category === "media" ? "video/*" : undefined;
  const uploadLabel =
    category === "album" ? "上传照片" : category === "media" ? "上传视频" : "上传文件";

  async function onPick(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setUploadPct(0);
    setNotice("上传中 0%…");
    const { data, error } = await api.nasUpload(category, file, (pct) => {
      setUploadPct(pct);
      setNotice(`上传中 ${pct}%…`);
    });
    setBusy(false);
    setUploadPct(null);
    if (!error && data?.ok) {
      setNotice("上传成功");
      void reload();
    } else {
      setNotice(errText(data, error));
    }
  }

  async function openFile(row: NasFileRow) {
    setBusy(true);
    const { data, error } = await api.nasTicket(category, row.id);
    setBusy(false);
    const ticket = data?.ticket;
    if (error || !data?.ok || !ticket) {
      setNotice(errText(data, error));
      return;
    }
    const url = api.ticketUrl(`/api/${category}/${row.id}/download`, ticket);
    if (category === "files") {
      triggerTicketDownload(url, row.name);
    } else {
      setPreview({ url, name: row.name });
    }
  }

  return (
    <div className="space-y-3">
      <input
        ref={fileInput}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          void onPick(picked);
        }}
      />
      <button
        type="button"
        disabled={busy}
        className={`${btnCls} w-full`}
        onClick={() => fileInput.current?.click()}
      >
        {uploadPct !== null ? `上传中 ${uploadPct}%…` : busy ? "处理中…" : uploadLabel}
      </button>
      {notice && <p className="text-sm text-m3-on-surface-variant">{notice}</p>}
      {!filesLoaded && !notice && (
        <p className="text-sm text-m3-on-surface-variant">正在拉取内容…</p>
      )}
      {preview && (
        <div className={cardCls}>
          <p className="font-semibold text-m3-on-surface">{preview.name}</p>
          {category === "album" ? (
            <img src={preview.url} alt={preview.name} className="w-full rounded-xl" />
          ) : (
            <video src={preview.url} controls autoPlay className="w-full rounded-xl" />
          )}
          <button type="button" className={ghostBtnCls} onClick={() => setPreview(null)}>
            关闭
          </button>
        </div>
      )}
      {files.map((row) => (
        <div key={row.id} className={cardCls}>
          <p className="font-semibold text-m3-on-surface">{row.name}</p>
          <p className="text-[13px] text-m3-on-surface-variant">
            {formatSize(row.size)} · {row.owner_name} ·{" "}
            {row.created_at.replace("T", " ").slice(0, 16)}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className={ghostBtnCls}
              onClick={() => void openFile(row)}
            >
              {category === "album" ? "查看" : category === "media" ? "播放" : "下载"}
            </button>
            {confirmDeleteId === row.id ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  className={dangerBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.nasDelete(category, row.id);
                    setConfirmDeleteId(null);
                    if (!error && data?.ok) {
                      setNotice("已删除");
                      if (preview?.name === row.name) setPreview(null);
                      void reload();
                    } else setNotice(errText(data, error));
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={() => setConfirmDeleteId(null)}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                className={ghostBtnCls}
                onClick={() => setConfirmDeleteId(row.id)}
              >
                删除
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function Vault({ isAdmin }: { isAdmin: boolean }) {
  const api = fromPrefs();
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [session, setSession] = useState("");
  const [master, setMaster] = useState("");
  const [entries, setEntries] = useState<VaultEntryRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<VaultEntryFull | null>(null);
  const [formPwVisible, setFormPwVisible] = useState(false);
  const [viewing, setViewing] = useState<VaultEntryFull | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [showChangeMaster, setShowChangeMaster] = useState(false);
  const [oldMaster, setOldMaster] = useState("");
  const [newMaster, setNewMaster] = useState("");

  const clearSensitive = useCallback(() => {
    setSession("");
    setEntries([]);
    setViewing(null);
    setForm(null);
    setShowPass(false);
    setFormPwVisible(false);
    setConfirmDeleteId(null);
    setShowChangeMaster(false);
    setOldMaster("");
    setNewMaster("");
  }, []);

  const loadEntries = useCallback(
    async (sess: string) => {
      const { data, error } = await api.vaultEntries(sess);
      if (!error && data?.ok && data.entries) setEntries(data.entries);
      else if (data?.error === "vault_locked") {
        clearSensitive();
        setNotice("保险箱已锁定，请重新输入主密码");
      } else setNotice(errText(data, error));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearSensitive],
  );

  useEffect(() => {
    api.vaultStatus("").then(({ data, error }) => {
      if (!error && data?.ok) setInitialized(Boolean(data.initialized));
      else setNotice(errText(data, error));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 打开密码详情后 15 秒自动隐藏，减少旁人误看风险
  useEffect(() => {
    if (!showPass) return;
    const timer = setTimeout(() => setShowPass(false), 15_000);
    return () => clearTimeout(timer);
  }, [showPass, viewing]);

  async function initOrUnlock() {
    setBusy(true);
    const { data, error } =
      initialized === false ? await api.vaultInit(master) : await api.vaultUnlock(master);
    setBusy(false);
    if (!error && data?.ok && data.vault_session) {
      setInitialized(true);
      setSession(data.vault_session);
      setMaster("");
      setNotice(null);
      void loadEntries(data.vault_session);
    } else {
      setNotice(errText(data, error));
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-m3-on-surface-variant">
        条目用主密码加密保存在小主机上，主密码忘了无法恢复，请记好。
      </p>
      {notice && <p className="text-sm text-m3-on-surface-variant">{notice}</p>}
      {!session ? (
        <div className={cardCls}>
          <p className="font-semibold text-m3-on-surface">
            {initialized === false ? "首次设置主密码" : "输入主密码解锁"}
          </p>
          {initialized === false && !isAdmin ? (
            <p className="text-sm text-m3-on-surface-variant">
              请管理员先在自己的手机上设置主密码。
            </p>
          ) : (
            <>
              <input
                type="password"
                value={master}
                onChange={(e) => setMaster(e.target.value)}
                placeholder={initialized === false ? "主密码（至少 8 位）" : "主密码"}
                className={inputCls}
              />
              <button
                type="button"
                disabled={busy || (initialized === false ? master.length < 8 : !master)}
                className={btnCls}
                onClick={() => void initOrUnlock()}
              >
                {initialized === false ? "设置主密码" : "解锁"}
              </button>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={btnCls}
              onClick={() => {
                setFormPwVisible(false);
                setForm({ title: "", username: "", password: "", url: "", note: "" });
              }}
            >
              新增条目
            </button>
            {isAdmin && (
              <button
                type="button"
                className={ghostBtnCls}
                onClick={() => setShowChangeMaster((v) => !v)}
              >
                改主密码
              </button>
            )}
            <button
              type="button"
              className={ghostBtnCls}
              onClick={async () => {
                await api.vaultLock(session);
                clearSensitive();
                setNotice("已锁定");
              }}
            >
              锁定
            </button>
          </div>
          {showChangeMaster && isAdmin && (
            <div className={cardCls}>
              <p className="font-semibold text-m3-on-surface">修改主密码</p>
              <input
                type="password"
                value={oldMaster}
                onChange={(e) => setOldMaster(e.target.value)}
                placeholder="当前主密码"
                className={inputCls}
              />
              <input
                type="password"
                value={newMaster}
                onChange={(e) => setNewMaster(e.target.value)}
                placeholder="新主密码（至少 8 位）"
                className={inputCls}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || !oldMaster || newMaster.length < 8}
                  className={btnCls}
                  onClick={async () => {
                    setBusy(true);
                    const { data, error } = await api.vaultChangeMaster(oldMaster, newMaster);
                    setBusy(false);
                    if (!error && data?.ok) {
                      clearSensitive();
                      setNotice("主密码已修改，请用新主密码重新解锁");
                    } else if (data?.error === "vault_locked") {
                      clearSensitive();
                      setNotice("保险箱已锁定，请重新解锁");
                    } else {
                      setNotice(errText(data, error));
                    }
                  }}
                >
                  确认修改
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={() => {
                    setShowChangeMaster(false);
                    setOldMaster("");
                    setNewMaster("");
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          )}
          {form && (
            <div className={cardCls}>
              <p className="font-semibold text-m3-on-surface">
                {form.id ? "编辑条目" : "新增条目"}
              </p>
              <input
                value={form.title}
                placeholder="名称（如 路由器后台）"
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                className={inputCls}
              />
              <input
                value={form.username}
                placeholder="账号"
                onChange={(e) => setForm({ ...form, username: e.target.value })}
                className={inputCls}
              />
              <div className="flex gap-2">
                <input
                  type={formPwVisible ? "text" : "password"}
                  value={form.password}
                  placeholder="密码"
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  className={inputCls}
                />
                <button
                  type="button"
                  className={`${ghostBtnCls} shrink-0`}
                  onClick={() => setFormPwVisible((v) => !v)}
                >
                  {formPwVisible ? "隐藏" : "显示"}
                </button>
              </div>
              <input
                value={form.url}
                placeholder="网址（可选）"
                onChange={(e) => setForm({ ...form, url: e.target.value })}
                className={inputCls}
              />
              <input
                value={form.note}
                placeholder="备注（可选）"
                onChange={(e) => setForm({ ...form, note: e.target.value })}
                className={inputCls}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || !form.title.trim()}
                  className={btnCls}
                  onClick={async () => {
                    setBusy(true);
                    const { data, error } = await api.vaultSaveEntry(
                      session,
                      form.id ?? null,
                      form,
                    );
                    setBusy(false);
                    if (!error && data?.ok) {
                      setForm(null);
                      setFormPwVisible(false);
                      setNotice("已保存");
                      void loadEntries(session);
                    } else if (data?.error === "vault_locked") {
                      clearSensitive();
                      setNotice("保险箱已锁定，请重新输入主密码");
                    } else setNotice(errText(data, error));
                  }}
                >
                  保存
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={() => {
                    setForm(null);
                    setFormPwVisible(false);
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          )}
          {viewing && (
            <div className={cardCls}>
              <p className="font-semibold text-m3-on-surface">{viewing.title}</p>
              <p className="text-sm">账号：{viewing.username}</p>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>密码：{showPass ? viewing.password : "••••••••"}</span>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={() => setShowPass((v) => !v)}
                >
                  {showPass ? "隐藏" : "显示"}
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(viewing.password);
                      setNotice("密码已复制");
                    } catch {
                      setNotice("复制失败，请点显示后手动复制");
                    }
                  }}
                >
                  复制
                </button>
              </div>
              {viewing.url && <p className="text-sm">网址：{viewing.url}</p>}
              {viewing.note && <p className="text-sm">备注：{viewing.note}</p>}
              <button
                type="button"
                className={ghostBtnCls}
                onClick={() => {
                  setViewing(null);
                  setShowPass(false);
                }}
              >
                关闭
              </button>
            </div>
          )}
          {entries.length === 0 && (
            <p className="text-sm text-m3-on-surface-variant">
              暂无条目，点「新增条目」把家里账号存进来。
            </p>
          )}
          {entries.map((row) => (
            <div key={row.id} className={cardCls}>
              <p className="font-semibold text-m3-on-surface">{row.title}</p>
              {row.username && (
                <p className="text-sm text-m3-on-surface-variant">{row.username}</p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.vaultEntry(session, row.id);
                    if (!error && data?.ok && data.entry) {
                      setShowPass(false);
                      setViewing(data.entry);
                    } else if (data?.error === "vault_locked") {
                      clearSensitive();
                      setNotice("保险箱已锁定，请重新输入主密码");
                    } else setNotice(errText(data, error));
                  }}
                >
                  查看密码
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.vaultEntry(session, row.id);
                    if (!error && data?.ok && data.entry) {
                      setFormPwVisible(false);
                      setForm(data.entry);
                    } else if (data?.error === "vault_locked") {
                      clearSensitive();
                      setNotice("保险箱已锁定，请重新输入主密码");
                    } else setNotice(errText(data, error));
                  }}
                >
                  编辑
                </button>
                {confirmDeleteId === row.id ? (
                  <>
                    <button
                      type="button"
                      className={dangerBtnCls}
                      onClick={async () => {
                        const { data, error } = await api.vaultDeleteEntry(session, row.id);
                        setConfirmDeleteId(null);
                        if (!error && data?.ok) {
                          setNotice("已删除");
                          if (viewing?.id === row.id) {
                            setViewing(null);
                            setShowPass(false);
                          }
                          void loadEntries(session);
                        } else if (data?.error === "vault_locked") {
                          clearSensitive();
                          setNotice("保险箱已锁定，请重新输入主密码");
                        } else setNotice(errText(data, error));
                      }}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      className={ghostBtnCls}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={ghostBtnCls}
                    onClick={() => setConfirmDeleteId(row.id)}
                  >
                    删除
                  </button>
                )}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function SmartHome({ isAdmin }: { isAdmin: boolean }) {
  const api = fromPrefs();
  const [devices, setDevices] = useState<SmartDeviceRow[]>([]);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [onUrl, setOnUrl] = useState("");
  const [offUrl, setOffUrl] = useState("");
  const [method, setMethod] = useState<"GET" | "POST">("GET");
  const [editing, setEditing] = useState<{
    id: number;
    name: string;
    onUrl: string;
    offUrl: string;
    method: "GET" | "POST";
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const { data, error } = await api.smartDevices();
    setDevicesLoaded(true);
    if (!error && data?.ok && data.devices) setDevices(data.devices);
    else setNotice(errText(data, error));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-m3-on-surface-variant">
        管理员添加设备：填局域网开关地址就是真设备，不填是演示设备。
      </p>
      {notice && <p className="text-sm text-m3-on-surface-variant">{notice}</p>}
      {isAdmin && (
        <div className={cardCls}>
          <p className="font-semibold text-m3-on-surface">添加设备</p>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="设备名（如 客厅灯）"
            className={inputCls}
          />
          <input
            value={onUrl}
            onChange={(e) => setOnUrl(e.target.value)}
            placeholder="打开地址（可选）http://192.168.1.x/on"
            className={inputCls}
          />
          <input
            value={offUrl}
            onChange={(e) => setOffUrl(e.target.value)}
            placeholder="关闭地址（可选）"
            className={inputCls}
          />
          <div className="flex items-center gap-2 text-sm text-m3-on-surface-variant">
            <span>请求方式：</span>
            {(["GET", "POST"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMethod(m)}
                className={`rounded-full px-3 py-1 text-xs ${
                  method === m
                    ? "bg-m3-secondary-container font-semibold text-m3-on-primary-container"
                    : "border border-m3-outline text-m3-on-surface-variant"
                }`}
              >
                {m}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={busy || !name.trim()}
            className={btnCls}
            onClick={async () => {
              setBusy(true);
              const { data, error } = await api.smartAddDevice(name.trim(), onUrl, offUrl, method);
              setBusy(false);
              if (!error && data?.ok) {
                setName("");
                setOnUrl("");
                setOffUrl("");
                setMethod("GET");
                setNotice("已添加");
                void reload();
              } else setNotice(errText(data, error));
            }}
          >
            添加
          </button>
        </div>
      )}
      {devicesLoaded && devices.length === 0 && (
        <p className="text-sm text-m3-on-surface-variant">
          {isAdmin ? "暂无设备，在上面添加第一个（如客厅灯）。" : "暂无设备，请管理员添加。"}
        </p>
      )}
      {!devicesLoaded && !notice && (
        <p className="text-sm text-m3-on-surface-variant">正在拉取设备列表…</p>
      )}
      {devices.map((row) => (
        <div key={row.id} className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="font-semibold text-m3-on-surface">{row.name}</p>
              <p className="text-[13px] text-m3-on-surface-variant">
                {row.kind === "http" ? `局域网设备 (${row.method ?? "GET"})` : "演示设备"} ·{" "}
                {row.state === "on" ? "已打开" : row.state === "off" ? "已关闭" : "状态未知"}
                {row.last_error
                  ? ` · ${chineseBackendText(row.last_error, "上次操作失败，请检查设备地址和网络")}`
                  : ""}
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              className={row.state === "on" ? btnCls : ghostBtnCls}
              onClick={async () => {
                setBusy(true);
                const { data, error } = await api.smartSwitch(row.id, row.state !== "on");
                setBusy(false);
                if (!error && data?.ok) void reload();
                else {
                  setNotice(errText(data, error));
                  void reload();
                }
              }}
            >
              {row.state === "on" ? "关闭" : "打开"}
            </button>
          </div>
          {isAdmin && editing?.id === row.id && (
            <div className="space-y-2 border-t border-m3-outline-variant/40 pt-2">
              <input
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder="设备名"
                className={inputCls}
              />
              <input
                value={editing.onUrl}
                onChange={(e) => setEditing({ ...editing, onUrl: e.target.value })}
                placeholder="打开地址（留空改为演示）"
                className={inputCls}
              />
              <input
                value={editing.offUrl}
                onChange={(e) => setEditing({ ...editing, offUrl: e.target.value })}
                placeholder="关闭地址（留空改为演示）"
                className={inputCls}
              />
              <div className="flex items-center gap-2 text-sm text-m3-on-surface-variant">
                <span>请求方式：</span>
                {(["GET", "POST"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setEditing({ ...editing, method: m })}
                    className={`rounded-full px-3 py-1 text-xs ${
                      editing.method === m
                        ? "bg-m3-secondary-container font-semibold text-m3-on-primary-container"
                        : "border border-m3-outline text-m3-on-surface-variant"
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || !editing.name.trim()}
                  className={btnCls}
                  onClick={async () => {
                    setBusy(true);
                    const { data, error } = await api.smartUpdateDevice(row.id, {
                      name: editing.name.trim(),
                      on_url: editing.onUrl.trim(),
                      off_url: editing.offUrl.trim(),
                      method: editing.method,
                    });
                    setBusy(false);
                    if (!error && data?.ok) {
                      setEditing(null);
                      setNotice("已保存设备设置");
                      void reload();
                    } else setNotice(errText(data, error));
                  }}
                >
                  保存
                </button>
                <button type="button" className={ghostBtnCls} onClick={() => setEditing(null)}>
                  取消
                </button>
              </div>
            </div>
          )}
          {isAdmin && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={ghostBtnCls}
                onClick={() =>
                  setEditing({
                    id: row.id,
                    name: row.name,
                    onUrl: row.on_url ?? "",
                    offUrl: row.off_url ?? "",
                    method: row.method === "POST" ? "POST" : "GET",
                  })
                }
              >
                编辑
              </button>
              {confirmDeleteId === row.id ? (
                <>
                  <button
                    type="button"
                    className={dangerBtnCls}
                    onClick={async () => {
                      const { data, error } = await api.smartDeleteDevice(row.id);
                      setConfirmDeleteId(null);
                      if (!error && data?.ok) {
                        setNotice("已删除设备");
                        void reload();
                      } else setNotice(errText(data, error));
                    }}
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    className={ghostBtnCls}
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={() => setConfirmDeleteId(row.id)}
                >
                  删除设备
                </button>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function Downloads() {
  const api = fromPrefs();
  const [downloads, setDownloads] = useState<DownloadRow[]>([]);
  const [downloadsLoaded, setDownloadsLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const { data, error } = await api.downloads();
    setDownloadsLoaded(true);
    if (!error && data?.ok && data.downloads) setDownloads(data.downloads);
    else setNotice(errText(data, error));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const hasActive = downloads.some((d) => d.status === "downloading");
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => void reload(), 3000);
    return () => clearInterval(timer);
  }, [hasActive, reload]);

  return (
    <div className="space-y-3">
      <div className={cardCls}>
        <p className="font-semibold text-m3-on-surface">新建下载</p>
        <p className="text-sm text-m3-on-surface-variant">
          把链接粘贴进来，小主机在后台下载，不占手机流量。只支持 http/https 直链。
        </p>
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="下载链接"
          className={inputCls}
        />
        <button
          type="button"
          disabled={busy || !url.trim()}
          className={btnCls}
          onClick={async () => {
            if (!isHttpUrl(url)) {
              setNotice("请输入以 http:// 或 https:// 开头的直链");
              return;
            }
            setBusy(true);
            const { data, error } = await api.downloadCreate(url);
            setBusy(false);
            if (!error && data?.ok) {
              setUrl("");
              setNotice("已开始下载");
              void reload();
            } else setNotice(errText(data, error));
          }}
        >
          开始下载
        </button>
      </div>
      {notice && <p className="text-sm text-m3-on-surface-variant">{notice}</p>}
      {downloadsLoaded && downloads.length === 0 && (
        <p className="text-sm text-m3-on-surface-variant">暂无下载任务，把直链粘贴到上面就能开始。</p>
      )}
      {!downloadsLoaded && !notice && (
        <p className="text-sm text-m3-on-surface-variant">正在拉取下载任务…</p>
      )}
      {downloads.map((row) => (
        <div key={row.id} className={cardCls}>
          <p className="font-semibold text-m3-on-surface">{row.name}</p>
          <p className="text-sm text-m3-on-surface-variant">
            {row.status === "downloading"
              ? row.total
                ? `下载中 ${formatSize(row.received)} / ${formatSize(row.total)}（${Math.floor((row.received * 100) / row.total)}%）`
                : `下载中 ${formatSize(row.received)}`
              : row.status === "done"
                ? `已完成 ${formatSize(row.received)}`
                : row.status === "cancelled"
                  ? "已取消"
                  : `失败：${chineseBackendText(row.error, "请检查链接是否有效后重试")}`}
          </p>
          <div className="flex flex-wrap gap-2">
            {row.status === "downloading" && (
              <button
                type="button"
                className={ghostBtnCls}
                onClick={async () => {
                  const { data, error } = await api.downloadCancel(row.id);
                  if (!error && data?.ok) void reload();
                  else setNotice(errText(data, error));
                }}
              >
                取消
              </button>
            )}
            {row.status === "done" && (
              <button
                type="button"
                className={ghostBtnCls}
                onClick={async () => {
                  const { data, error } = await api.downloadTicket(row.id);
                  const ticket = data?.ticket;
                  if (error || !data?.ok || !ticket) {
                    setNotice(errText(data, error));
                    return;
                  }
                  triggerTicketDownload(
                    api.ticketUrl(`/api/downloads/${row.id}/file`, ticket),
                    row.name,
                  );
                }}
              >
                保存到本机
              </button>
            )}
            {confirmDeleteId === row.id ? (
              <>
                <button
                  type="button"
                  className={dangerBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.downloadDelete(row.id);
                    setConfirmDeleteId(null);
                    if (!error && data?.ok) void reload();
                    else setNotice(errText(data, error));
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={() => setConfirmDeleteId(null)}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className={ghostBtnCls}
                onClick={() => setConfirmDeleteId(row.id)}
              >
                删除
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
