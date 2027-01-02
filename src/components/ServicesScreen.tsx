import { useCallback, useEffect, useRef, useState } from "react";
import {
  fromPrefs,
  loadPrefs,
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
  if (data?.message) return data.message;
  if (data?.error === "service_disabled") return "这个服务未启用，请管理员在设置里勾选";
  if (data?.error === "unauthorized") return "登录已失效，请去设置重新绑定";
  if (error === "not_bound") return "还没绑定小主机，去设置绑定";
  return error ? `连接失败：${error}` : "操作失败";
}

const cardCls = "rounded-2xl bg-m3-surface-container p-4 space-y-2";
const btnCls =
  "rounded-full bg-m3-primary px-4 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50";
const ghostBtnCls =
  "rounded-full border border-m3-outline px-3 py-1 text-sm text-m3-primary disabled:opacity-50";
const inputCls =
  "w-full rounded-xl border border-m3-outline bg-m3-surface px-3 py-2 text-m3-on-surface";

export function ServicesScreen({ bindingVersion = 0 }: { bindingVersion?: number }) {
  const api = fromPrefs();
  const isAdmin = loadPrefs().role === "admin";
  const [section, setSection] = useState<string>("files");
  const [enabled, setEnabled] = useState<Set<string> | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!api.isBound) {
      setNotice("还没绑定小主机，去「设置」绑定后这里就是家里的 NAS。");
      return;
    }
    let active = true;
    api.enabledServices().then(({ data, error }) => {
      if (!active) return;
      if (!error && data?.ok && data.enabled) setEnabled(new Set(data.enabled));
      else setNotice(errText(data, error));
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
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    const { data, error } = await api.nasList(category);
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

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview.url);
    };
  }, [preview]);

  const accept = category === "album" ? "image/*" : category === "media" ? "video/*" : undefined;
  const uploadLabel =
    category === "album" ? "上传照片" : category === "media" ? "上传视频" : "上传文件";

  async function onPick(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setNotice("上传中…");
    const { data, error } = await api.nasUpload(category, file);
    setBusy(false);
    if (!error && data?.ok) {
      setNotice("上传成功");
      void reload();
    } else {
      setNotice(errText(data, error));
    }
  }

  async function openFile(row: NasFileRow) {
    setBusy(true);
    const { url, error } = await api.nasBlobUrl(`/api/${category}/${row.id}/download`);
    setBusy(false);
    if (!url) {
      setNotice(`打开失败：${error ?? ""}`);
      return;
    }
    if (category === "files") {
      const a = document.createElement("a");
      a.href = url;
      a.download = row.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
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
        onChange={(e) => void onPick(e.target.files?.[0])}
      />
      <button type="button" disabled={busy} className={`${btnCls} w-full`}
        onClick={() => fileInput.current?.click()}>
        {busy ? "处理中…" : uploadLabel}
      </button>
      {notice && <p className="text-sm text-m3-on-surface-variant">{notice}</p>}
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
          <div className="flex gap-2">
            <button type="button" disabled={busy} className={ghostBtnCls}
              onClick={() => void openFile(row)}>
              {category === "album" ? "查看" : category === "media" ? "播放" : "下载"}
            </button>
            <button
              type="button"
              disabled={busy}
              className={ghostBtnCls}
              onClick={async () => {
                const { data, error } = await api.nasDelete(category, row.id);
                if (!error && data?.ok) {
                  setNotice("已删除");
                  void reload();
                } else setNotice(errText(data, error));
              }}
            >
              删除
            </button>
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
  const [viewing, setViewing] = useState<VaultEntryFull | null>(null);

  const loadEntries = useCallback(
    async (sess: string) => {
      const { data, error } = await api.vaultEntries(sess);
      if (!error && data?.ok && data.entries) setEntries(data.entries);
      else if (data?.error === "vault_locked") {
        setSession("");
        setNotice("保险箱已锁定，请重新输入主密码");
      } else setNotice(errText(data, error));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    api.vaultStatus("").then(({ data, error }) => {
      if (!error && data?.ok) setInitialized(Boolean(data.initialized));
      else setNotice(errText(data, error));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
          <div className="flex gap-2">
            <button
              type="button"
              className={btnCls}
              onClick={() =>
                setForm({ title: "", username: "", password: "", url: "", note: "" })
              }
            >
              新增条目
            </button>
            <button
              type="button"
              className={ghostBtnCls}
              onClick={async () => {
                await api.vaultLock(session);
                setSession("");
                setEntries([]);
                setNotice("已锁定");
              }}
            >
              锁定
            </button>
          </div>
          {form && (
            <div className={cardCls}>
              <p className="font-semibold text-m3-on-surface">
                {form.id ? "编辑条目" : "新增条目"}
              </p>
              {(
                [
                  ["title", "名称（如 路由器后台）"],
                  ["username", "账号"],
                  ["password", "密码"],
                  ["url", "网址（可选）"],
                  ["note", "备注（可选）"],
                ] as Array<[keyof VaultEntryFull, string]>
              ).map(([key, label]) => (
                <input
                  key={key}
                  value={String(form[key] ?? "")}
                  placeholder={label}
                  onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                  className={inputCls}
                />
              ))}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || !form.title.trim()}
                  className={btnCls}
                  onClick={async () => {
                    setBusy(true);
                    const { data, error } = await api.vaultSaveEntry(
                      session, form.id ?? null, form,
                    );
                    setBusy(false);
                    if (!error && data?.ok) {
                      setForm(null);
                      setNotice("已保存");
                      void loadEntries(session);
                    } else setNotice(errText(data, error));
                  }}
                >
                  保存
                </button>
                <button type="button" className={ghostBtnCls} onClick={() => setForm(null)}>
                  取消
                </button>
              </div>
            </div>
          )}
          {viewing && (
            <div className={cardCls}>
              <p className="font-semibold text-m3-on-surface">{viewing.title}</p>
              <p className="text-sm">账号：{viewing.username}</p>
              <p className="text-sm">密码：{viewing.password}</p>
              {viewing.url && <p className="text-sm">网址：{viewing.url}</p>}
              {viewing.note && <p className="text-sm">备注：{viewing.note}</p>}
              <button type="button" className={ghostBtnCls} onClick={() => setViewing(null)}>
                关闭
              </button>
            </div>
          )}
          {entries.map((row) => (
            <div key={row.id} className={cardCls}>
              <p className="font-semibold text-m3-on-surface">{row.title}</p>
              {row.username && (
                <p className="text-sm text-m3-on-surface-variant">{row.username}</p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.vaultEntry(session, row.id);
                    if (!error && data?.ok && data.entry) setViewing(data.entry);
                    else setNotice(errText(data, error));
                  }}
                >
                  查看密码
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.vaultEntry(session, row.id);
                    if (!error && data?.ok && data.entry) setForm(data.entry);
                    else setNotice(errText(data, error));
                  }}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className={ghostBtnCls}
                  onClick={async () => {
                    const { data, error } = await api.vaultDeleteEntry(session, row.id);
                    if (!error && data?.ok) {
                      setNotice("已删除");
                      void loadEntries(session);
                    } else setNotice(errText(data, error));
                  }}
                >
                  删除
                </button>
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
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [onUrl, setOnUrl] = useState("");
  const [offUrl, setOffUrl] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const { data, error } = await api.smartDevices();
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
          <input value={name} onChange={(e) => setName(e.target.value)}
            placeholder="设备名（如 客厅灯）" className={inputCls} />
          <input value={onUrl} onChange={(e) => setOnUrl(e.target.value)}
            placeholder="打开地址（可选）http://192.168.1.x/on" className={inputCls} />
          <input value={offUrl} onChange={(e) => setOffUrl(e.target.value)}
            placeholder="关闭地址（可选）" className={inputCls} />
          <button
            type="button"
            disabled={busy || !name.trim()}
            className={btnCls}
            onClick={async () => {
              setBusy(true);
              const { data, error } = await api.smartAddDevice(name.trim(), onUrl, offUrl);
              setBusy(false);
              if (!error && data?.ok) {
                setName(""); setOnUrl(""); setOffUrl("");
                setNotice("已添加");
                void reload();
              } else setNotice(errText(data, error));
            }}
          >
            添加
          </button>
        </div>
      )}
      {devices.map((row) => (
        <div key={row.id} className={`${cardCls} flex items-center justify-between`}>
          <div>
            <p className="font-semibold text-m3-on-surface">{row.name}</p>
            <p className="text-[13px] text-m3-on-surface-variant">
              {row.kind === "http" ? "局域网设备" : "演示设备"} ·{" "}
              {row.state === "on" ? "已打开" : row.state === "off" ? "已关闭" : "状态未知"}
              {row.last_error ? ` · ${row.last_error}` : ""}
            </p>
            {isAdmin && (
              <button
                type="button"
                className="text-sm text-m3-primary"
                onClick={async () => {
                  const { data, error } = await api.smartDeleteDevice(row.id);
                  if (!error && data?.ok) void reload();
                  else setNotice(errText(data, error));
                }}
              >
                删除设备
              </button>
            )}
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
      ))}
    </div>
  );
}

function Downloads() {
  const api = fromPrefs();
  const [downloads, setDownloads] = useState<DownloadRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const { data, error } = await api.downloads();
    if (!error && data?.ok && data.downloads) setDownloads(data.downloads);
    else setNotice(errText(data, error));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), 3000);
    return () => clearInterval(timer);
  }, [reload]);

  return (
    <div className="space-y-3">
      <div className={cardCls}>
        <p className="font-semibold text-m3-on-surface">新建下载</p>
        <p className="text-sm text-m3-on-surface-variant">
          把链接粘贴进来，小主机在后台下载，不占手机流量。只支持 http/https 直链。
        </p>
        <input value={url} onChange={(e) => setUrl(e.target.value)}
          placeholder="下载链接" className={inputCls} />
        <button
          type="button"
          disabled={busy || !url.trim()}
          className={btnCls}
          onClick={async () => {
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
                  : `失败${row.error ? `：${row.error}` : ""}`}
          </p>
          <div className="flex gap-2">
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
                  const { url: blobUrl, error } = await api.nasBlobUrl(
                    `/api/downloads/${row.id}/file`,
                  );
                  if (!blobUrl) {
                    setNotice(`保存失败：${error ?? ""}`);
                    return;
                  }
                  const a = document.createElement("a");
                  a.href = blobUrl;
                  a.download = row.name;
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  URL.revokeObjectURL(blobUrl);
                }}
              >
                保存到本机
              </button>
            )}
            <button
              type="button"
              className={ghostBtnCls}
              onClick={async () => {
                const { data, error } = await api.downloadDelete(row.id);
                if (!error && data?.ok) void reload();
                else setNotice(errText(data, error));
              }}
            >
              删除
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
