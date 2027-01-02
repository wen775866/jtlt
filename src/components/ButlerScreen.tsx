import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { chineseError, fromPrefs, loadPrefs, type ReminderItem } from "../api/butlerApi";
import { blobToBase64, type VoiceRecording } from "../api/wavRecorder";
import { InfoCard } from "./InfoCard";
import { WeChatInputBar } from "./WeChatInputBar";

type FilterTab = "active" | "mine" | "family" | "history";

const DEMO_REMINDERS: ReminderItem[] = [
  { id: -1, creator: "妈妈", target: "妈妈", matter: "吃药", trigger_at: "2027-01-01T20:00:00", status: "confirmed" },
  { id: -2, creator: "爸爸", target: "全家", matter: "交电费", trigger_at: "2027-01-02T09:00:00", status: "confirmed" },
  { id: -3, creator: "爸爸", target: "孩子", matter: "家长会", trigger_at: "2027-01-03T15:00:00", status: "confirmed" },
];

const REPEAT_OPTIONS = [
  { value: "", label: "不重复" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月（按提醒日期）" },
  { value: "yearly", label: "每年（按提醒月日，如生日）" },
  { value: "lunar", label: "每年农历（月日按下面所选日期填写）" },
];

const ADVANCE_OPTIONS = [
  { value: 0, label: "不提前提醒" },
  { value: 5, label: "提前 5 分钟" },
  { value: 10, label: "提前 10 分钟" },
  { value: 15, label: "提前 15 分钟" },
  { value: 30, label: "提前 30 分钟" },
  { value: 60, label: "提前 60 分钟" },
];

const LUNAR_MONTHS = ["正月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "冬月", "腊月"];
const LUNAR_DAY_ONES = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

function lunarDayLabel(day: number): string {
  if (day >= 1 && day <= 10) return day === 10 ? "初十" : `初${LUNAR_DAY_ONES[day]}`;
  if (day > 10 && day < 20) return `十${LUNAR_DAY_ONES[day - 10]}`;
  if (day === 20) return "二十";
  if (day > 20 && day < 30) return `廿${LUNAR_DAY_ONES[day - 20]}`;
  if (day === 30) return "三十";
  return `${day}日`;
}

function repeatLabel(rep?: string | null): string | null {
  if (!rep) return null;
  if (rep === "daily") return "每天";
  if (rep === "weekly") return "每周";
  const monthly = /^monthly:(\d{1,2})$/.exec(rep);
  if (monthly) return `每月${Number(monthly[1])}日`;
  if (rep.startsWith("monthly")) return "每月";
  const yearly = /^yearly:(\d{2})-(\d{2})$/.exec(rep);
  if (yearly) return `每年${Number(yearly[1])}月${Number(yearly[2])}日`;
  const lunar = /^lunar:(\d{2})-(\d{2})$/.exec(rep);
  if (lunar) {
    const month = LUNAR_MONTHS[Number(lunar[1]) - 1];
    if (month) return `每年农历${month}${lunarDayLabel(Number(lunar[2]))}`;
    return `每年农历 ${lunar[1]}-${lunar[2]}`;
  }
  return "重复";
}

/** repeat 字段的种类部分（monthly:15 → monthly），表单下拉用。 */
function repeatKind(rep?: string | null): string {
  if (!rep) return "";
  return rep.split(":")[0];
}

function toLocalDatetimeInput(iso?: string | null): string {
  if (iso && iso.length >= 16) return iso.slice(0, 16);
  const d = new Date(Date.now() + 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ButlerScreen({ bindingVersion = 0 }: { bindingVersion?: number }) {
  const prefs = loadPrefs();
  const api = fromPrefs(prefs);
  const [filter, setFilter] = useState<FilterTab>("active");
  const [reminders, setReminders] = useState<ReminderItem[]>(api.isBound ? [] : DEMO_REMINDERS);
  const [remindersLoaded, setRemindersLoaded] = useState(!api.isBound);
  const [familyTargets, setFamilyTargets] = useState<
    Array<{ key: string; label: string; target: string; targetDeviceId?: number | null }>
  >([
    { key: "self", label: "我", target: "我" },
    { key: "family", label: "全家", target: "全家", targetDeviceId: null },
  ]);
  const [statusText, setStatusText] = useState(
    api.isBound
      ? "正在检测小主机状态…"
      : "演示数据 · 未绑定小主机\n去「设置」绑定后显示真实状态与提醒",
  );
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [matchedAction, setMatchedAction] = useState<{
    action: "postpone" | "cancel";
    reminder: ReminderItem;
    delayMinutes?: number;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 新建/编辑提醒弹窗表单
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ReminderItem | null>(null);
  const [formTargetKey, setFormTargetKey] = useState("self");
  const [formMatter, setFormMatter] = useState("");
  const [formTime, setFormTime] = useState(toLocalDatetimeInput());
  const [formRepeat, setFormRepeat] = useState("");
  const [formAdvance, setFormAdvance] = useState(0);
  const [formRepeatUntil, setFormRepeatUntil] = useState("");
  const [asrBusy, setAsrBusy] = useState(false);
  const [voicePrefill, setVoicePrefill] = useState<{ text: string; nonce: number } | null>(null);

  const loadAll = (tab: FilterTab = filter) => {
    if (!api.isBound) {
      setReminders(tab === "history" ? [] : DEMO_REMINDERS);
      setRemindersLoaded(true);
      return;
    }
    api.status().then(({ data, error }) => {
      if (!error && data?.ok) {
        const sys = data.system;
        const pending = data.reminders_pending ?? 0;
        const cpu = sys?.cpu_cores ?? 0;
        const memAvail =
          sys?.mem_available_gb != null ? `${sys.mem_available_gb.toFixed(1)}GB` : "未知";
        const memTotal =
          sys?.mem_total_gb != null ? `${sys.mem_total_gb.toFixed(1)}GB` : "未知";
        const diskFree =
          sys?.disk_free_gb != null ? `${sys.disk_free_gb.toFixed(1)}GB` : "未知";
        const arch = sys?.arch ?? "";
        const cpuPart = cpu > 0 ? `CPU ${cpu}核` : "CPU 未知";
        const archPart = arch ? `(${arch})` : "";
        setStatusText(
          sys
            ? `小主机在线 · 待触发提醒 ${pending} 条\n${cpuPart}${archPart} · 可用内存 ${memAvail}/${memTotal} · 磁盘剩余 ${diskFree}`
            : `小主机在线 · 待触发提醒 ${pending} 条`,
        );
      } else if (!error && data?.error === "unauthorized") {
        setStatusText("登录已失效，请去「设置」重新绑定小主机");
      } else {
        setStatusText("小主机连不上，请检查局域网或远程连接");
      }
    });

    api.family().then(({ data, error }) => {
      if (!error && data?.ok && data.family) {
        const myId = data.me ?? prefs.device_id;
        const nameCounts = new Map<string, number>();
        for (const m of data.family) {
          nameCounts.set(m.user, (nameCounts.get(m.user) ?? 0) + 1);
        }
        const options: Array<{
          key: string;
          label: string;
          target: string;
          targetDeviceId?: number | null;
        }> = [
          {
            key: "self",
            label: "我",
            target: "我",
            targetDeviceId: myId > 0 ? myId : undefined,
          },
          { key: "family", label: "全家", target: "全家", targetDeviceId: null },
        ];
        for (const m of data.family) {
          if (m.id === myId) continue;
          const dup = (nameCounts.get(m.user) ?? 0) > 1;
          options.push({
            key: `dev:${m.id}`,
            label: dup ? `${m.user} #${m.id}` : m.user,
            target: m.user,
            targetDeviceId: m.id,
          });
        }
        setFamilyTargets(options);
      }
    });

    const queryStatus = tab === "history" ? "history" : null;
    api.reminders(queryStatus).then(({ data, error }) => {
      const arr = data?.reminders;
      if (!error && data?.ok && arr) {
        if (tab === "history") {
          setReminders(arr);
        } else {
          setReminders(
            arr.filter((r) => ["pending", "confirmed", "triggered"].includes(r.status)),
          );
        }
        setRemindersLoaded(true);
        setNotice((cur) =>
          cur === "小主机连不上，请检查局域网或远程连接" ? null : cur,
        );
      } else if (!error && data?.error === "unauthorized") {
        setRemindersLoaded(true);
        setNotice("登录已失效，请去「设置」重新绑定小主机");
      } else {
        setRemindersLoaded(true);
        setNotice("小主机连不上，请检查局域网或远程连接");
      }
    });
  };

  useEffect(() => {
    loadAll(filter);
  }, [api.isBound, api.baseUrl, filter, bindingVersion]);

  const openCreateForm = () => {
    setEditing(null);
    setFormTargetKey("self");
    setFormMatter("");
    setFormTime(toLocalDatetimeInput());
    setFormRepeat("");
    setFormAdvance(0);
    setFormRepeatUntil("");
    setFormOpen(true);
  };

  const openEditForm = (r: ReminderItem) => {
    setEditing(r);
    if (r.target_device_id === null || (r.target_device_id === undefined && r.target === "全家")) {
      setFormTargetKey("family");
    } else if (r.target_device_id !== undefined && r.target_device_id === prefs.device_id) {
      setFormTargetKey("self");
    } else if (r.target_device_id !== undefined) {
      setFormTargetKey(`dev:${r.target_device_id}`);
    } else {
      const hit = familyTargets.find((o) => o.target === r.target);
      setFormTargetKey(hit?.key ?? "self");
    }
    setFormMatter(r.matter);
    setFormTime(toLocalDatetimeInput(r.trigger_at));
    setFormRepeat(repeatKind(r.repeat));
    setFormAdvance(r.advance_minutes ?? 0);
    setFormRepeatUntil(r.repeat_until ? r.repeat_until.slice(0, 10) : "");
    setFormOpen(true);
  };

  const submitForm = async () => {
    const matter = formMatter.trim();
    if (!matter || !formTime) {
      setNotice("请填写提醒内容和时间");
      return;
    }
    const triggerAt = formTime.length === 16 ? `${formTime}:00` : formTime;
    // 编辑且重复种类没变时保留原后缀（农历的月日和公历触发日期对不上，不能按触发日期重算）
    const originalRepeat = editing?.repeat || null;
    let repeat: string | null = null;
    if (formRepeat) {
      if (originalRepeat && repeatKind(originalRepeat) === formRepeat && originalRepeat.includes(":")) {
        repeat = originalRepeat;
      } else if (formRepeat === "monthly") {
        repeat = `monthly:${new Date(triggerAt).getDate() || 1}`;
      } else if (formRepeat === "yearly" || formRepeat === "lunar") {
        repeat = `${formRepeat}:${triggerAt.slice(5, 10)}`;
      } else {
        repeat = formRepeat;
      }
    }
    const advanceMinutes = formAdvance > 0 ? formAdvance : 0;
    const repeatUntil = repeat && formRepeatUntil ? formRepeatUntil : null;
    const chosen =
      familyTargets.find((o) => o.key === formTargetKey) ?? {
        key: "self",
        label: "我",
        target: "我",
      };

    if (!api.isBound) {
      if (editing) {
        setReminders((prev) =>
          prev.map((r) =>
            r.id === editing.id
              ? {
                  ...r,
                  target: chosen.target,
                  matter,
                  trigger_at: triggerAt,
                  repeat,
                  advance_minutes: advanceMinutes,
                  repeat_until: repeatUntil,
                }
              : r,
          ),
        );
      } else {
        setReminders((prev) => [
          {
            id: -Date.now(),
            creator: "我",
            target: chosen.target,
            matter,
            trigger_at: triggerAt,
            repeat,
            advance_minutes: advanceMinutes,
            repeat_until: repeatUntil,
            status: "confirmed",
          },
          ...prev,
        ]);
      }
      setFormOpen(false);
      setNotice(editing ? "已更新（演示）" : "已添加（演示）");
      return;
    }

    const targetPayload =
      chosen.targetDeviceId !== undefined
        ? { target_device_id: chosen.targetDeviceId }
        : { target: chosen.target };

    setBusy(true);
    const res = editing
      ? await api.updateReminder(editing.id, {
          ...targetPayload,
          matter,
          trigger_at: triggerAt,
          repeat,
          advance_minutes: advanceMinutes,
          repeat_until: repeatUntil,
        })
      : await api.createReminder({
          ...targetPayload,
          matter,
          trigger_at: triggerAt,
          repeat,
          advance_minutes: advanceMinutes,
          repeat_until: repeatUntil,
          confirmed: true,
        });
    setBusy(false);

    if (!res.error && res.data?.ok) {
      setFormOpen(false);
      setNotice(editing ? "提醒已更新" : "提醒已添加并生效");
      loadAll(filter);
    } else if (res.data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定");
    } else if (res.data?.error === "forbidden") {
      setNotice("只能操作自己创建或发给自己的提醒");
    } else if (res.data?.error === "target_not_found") {
      setNotice("提醒对象还没绑定设备，请先让家人绑定后再选");
    } else if (res.data?.error === "ambiguous_target") {
      setNotice("有同名家人，分不清提醒谁，请先改成不同昵称");
    } else if (res.data?.error === "rate_limited") {
      setNotice("操作太频繁，请稍后再试");
    } else {
      setNotice(chineseError(res.data, res.error, "保存失败，请检查时间和网络"));
    }
  };

  // 语音 → 后端离线 ASR 转文字 → 填回输入框，用户确认后再走文字提醒流程
  const sendVoice = async (recording: VoiceRecording) => {
    if (!api.isBound) {
      setNotice("演示模式不能用语音，绑定小主机后就能按住说话设提醒");
      return;
    }
    if (asrBusy) return;
    setAsrBusy(true);
    setNotice("正在识别语音…");
    try {
      const audioBase64 = await blobToBase64(recording.blob);
      const { data, error, status } = await api.asrTranscribe(audioBase64);
      if (!error && data?.ok && typeof data.text === "string") {
        const text = data.text.trim();
        if (!text) {
          setNotice("没听清，请靠近一点再说一遍，或用文字输入");
          return;
        }
        setVoicePrefill({ text, nonce: Date.now() });
        setNotice(`已识别：「${text}」，确认没错就点发送`);
        return;
      }
      // 503 = 后端还没装离线识别模型等未就绪情况，把后端说明原样告诉用户
      if (status === 503 || data?.error === "asr_not_ready") {
        setNotice(
          data?.message ||
            "语音识别还没准备好：小主机上还没安装离线识别模型，请管理员安装后再试，先用文字输入",
        );
        return;
      }
      setNotice(`语音识别失败：${chineseError(data, error, "请再说一遍或用文字输入")}`);
    } catch {
      setNotice("语音识别失败，请再说一遍或用文字输入");
    } finally {
      setAsrBusy(false);
    }
  };

  const sendText = async (text: string): Promise<boolean> => {
    setMatchedAction(null);
    if (!api.isBound) {
      setPendingConfirm(text);
      return true;
    }
    const { data, error } = await api.createReminderByText(text);
    if (error) {
      setNotice("发送失败，小主机连不上");
      return false;
    }
    if (data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定小主机");
      return false;
    }
    if (data?.error === "target_not_found") {
      setNotice("提醒对象还没绑定设备，请先让家人绑定，或点右上角「新建」选择");
      return false;
    }
    if (data?.error === "ambiguous_target") {
      setNotice("有同名家人，分不清提醒谁，请点右上角「新建」直接选具体设备");
      return false;
    }
    if (data?.error === "rate_limited") {
      setNotice("操作太频繁，请稍后再试");
      return false;
    }
    if (data?.need === "ask_time") {
      setNotice(data.question || "什么时候提醒？也可以点右上角「新建」直接选时间");
      return true;
    }
    if (data?.ok) {
      const r = data.reminder;
      setPendingId(r?.id ?? null);
      setPendingConfirm(
        `提醒${r?.target ?? ""}${r?.matter ?? ""} · ${(r?.trigger_at ?? "")
          .replace("T", " ")
          .slice(0, 16)}`,
      );
      setNotice(null);
      return true;
    }
    if (data?.need === "postpone" || data?.need === "cancel") {
      const kw = (data.result?.keyword ?? "").trim();
      const hit = reminders.find(
        (r) =>
          ["pending", "confirmed", "triggered"].includes(r.status) &&
          (kw ? `${r.target}${r.matter}`.includes(kw) : text.includes(r.matter)),
      );
      if (hit) {
        const d = data.result?.delay;
        const mins = d
          ? (d.minutes ?? 0) + (d.hours ?? 0) * 60 + (d.days ?? 0) * 1440
          : 10;
        setMatchedAction({
          action: data.need,
          reminder: hit,
          delayMinutes: mins > 0 ? mins : 10,
        });
        setNotice(null);
      } else {
        setNotice(
          data.need === "postpone"
            ? "这是推迟指令，请直接点下方对应提醒的「推迟」按钮"
            : "这是取消指令，请直接点下方对应提醒的「取消」按钮",
        );
      }
      return true;
    }
    // 不是提醒：配了 Worker AI 就当聊天助手回答，没配/失败再提示没听懂
    const ai = await api.aiChat(text);
    if (!ai.error && ai.data?.ok && ai.data.answer) {
      setNotice(ai.data.answer);
      return true;
    }
    setNotice("这句我没听懂，换个说法（如：明天早上提醒妈妈吃药），或点右上角「新建」");
    return true;
  };

  const runReminderAction = async (
    label: "confirm" | "postpone" | "complete" | "cancel",
    reminder: ReminderItem,
    delayMinutes = 10,
  ) => {
    if (reminder.id < 0) {
      setReminders((prev) =>
        prev
          .map((r) => {
            if (r.id !== reminder.id) return r;
            if (label === "confirm") return { ...r, status: "confirmed" };
            if (label === "postpone") return { ...r, trigger_at: r.trigger_at };
            return null;
          })
          .filter((x): x is ReminderItem => x !== null),
      );
      return;
    }
    setBusy(true);
    const res =
      label === "confirm"
        ? await api.confirmReminder(reminder.id)
        : label === "postpone"
          ? await api.postponeReminder(reminder.id, delayMinutes)
          : label === "complete"
            ? await api.completeReminder(reminder.id)
            : await api.cancelReminder(reminder.id);
    setBusy(false);
    if (!res.error && res.data?.ok) {
      const msgMap = {
        confirm: "已确认提醒",
        postpone: `已推迟 ${delayMinutes} 分钟`,
        complete: "已完成",
        cancel: "已取消",
      };
      setMatchedAction(null);
      setNotice(msgMap[label]);
      loadAll(filter);
    } else if (res.data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定");
    } else if (res.data?.error === "forbidden") {
      setNotice("只能操作自己创建或发给自己的提醒");
    } else if (res.data?.error === "reminder_closed") {
      setNotice("这条提醒已完成或已取消，不能推迟");
    } else {
      setNotice("操作失败，请检查小主机连接");
    }
  };

  const shownReminders = reminders.filter((r) => {
    if (filter === "history" || filter === "active") return true;
    if (filter === "family") {
      return r.target_device_id === null || (r.target_device_id === undefined && r.target === "全家");
    }
    // "mine": 发给我（按设备 ID，旧数据回退昵称）、我创建的
    const isCreator =
      prefs.device_id !== 0
        ? r.creator_device_id === prefs.device_id
        : Boolean(prefs.user && r.creator === prefs.user);
    const isTarget =
      r.target_device_id !== undefined
        ? r.target_device_id === prefs.device_id
        : r.target === prefs.user || (r.target === "我" && isCreator);
    return isTarget || isCreator;
  });

  const tabs: Array<{ key: FilterTab; label: string }> = [
    { key: "active", label: "待处理" },
    { key: "mine", label: "我的" },
    { key: "family", label: "全家" },
    { key: "history", label: "历史" },
  ];

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-1 flex-col overflow-hidden p-4">
        <InfoCard
          title="系统状态"
          body={statusText}
          action={api.isBound ? "刷新" : null}
          onAction={() => loadAll(filter)}
        />

        <div className="mt-4 mb-2 flex items-center justify-between">
          <h2 className="text-[20px] font-bold text-m3-on-surface">提醒</h2>
          <button
            type="button"
            onClick={openCreateForm}
            className="flex items-center gap-1 rounded-full bg-m3-primary px-3.5 py-1.5 text-sm font-medium text-m3-on-primary"
          >
            <Plus className="h-4 w-4" />
            新建
          </button>
        </div>

        <div className="mb-2.5 flex gap-1.5">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setFilter(t.key)}
              className={`rounded-full px-3.5 py-1 text-[13px] font-medium transition-colors ${
                filter === t.key
                  ? "bg-m3-secondary-container text-m3-on-primary-container"
                  : "bg-m3-surface-container text-m3-on-surface-variant"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 space-y-2.5 overflow-y-auto pr-0.5">
          {formOpen && (
            <div className="space-y-2.5 rounded-xl border border-m3-primary/40 bg-m3-surface-container p-4 shadow-sm">
              <div className="text-[16px] font-semibold text-m3-on-surface">
                {editing ? "编辑提醒" : "新建提醒"}
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-m3-on-surface-variant">
                  提醒谁
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {familyTargets.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setFormTargetKey(opt.key)}
                      className={`rounded-full px-3 py-1 text-[13px] ${
                        formTargetKey === opt.key
                          ? "bg-m3-primary text-m3-on-primary"
                          : "border border-m3-outline-variant bg-m3-surface text-m3-on-surface"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <input
                type="text"
                value={formMatter}
                onChange={(e) => setFormMatter(e.target.value)}
                placeholder="提醒内容，如：吃降压药"
                className="h-10 w-full rounded-md border border-m3-outline bg-m3-surface px-3 text-[15px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
              />
              <input
                type="datetime-local"
                value={formTime}
                onChange={(e) => setFormTime(e.target.value)}
                className="h-10 w-full rounded-md border border-m3-outline bg-m3-surface px-3 text-[15px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
              />
              <select
                value={formRepeat}
                onChange={(e) => setFormRepeat(e.target.value)}
                className="h-10 w-full rounded-md border border-m3-outline bg-m3-surface px-3 text-[15px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
              >
                {REPEAT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              {formRepeat === "lunar" && (
                <p className="text-[12px] text-m3-on-surface-variant">
                  {editing && repeatKind(editing.repeat) === "lunar"
                    ? `农历月日保持已保存的（${repeatLabel(editing.repeat) ?? "每年农历"}），上面的日期是下一次提醒时间`
                    : "新建时按上面所选日期的月日作为农历月日（如选 8 月 15 日 = 每年农历八月十五）"}
                </p>
              )}
              <select
                value={formAdvance}
                onChange={(e) => setFormAdvance(Number(e.target.value))}
                aria-label="提前提醒"
                className="h-10 w-full rounded-md border border-m3-outline bg-m3-surface px-3 text-[15px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
              >
                {ADVANCE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
                {formAdvance > 0 && !ADVANCE_OPTIONS.some((o) => o.value === formAdvance) && (
                  <option value={formAdvance}>提前 {formAdvance} 分钟</option>
                )}
              </select>
              {formRepeat && (
                <label className="block text-[12px] text-m3-on-surface-variant">
                  重复到哪天为止（不填 = 一直重复）
                  <input
                    type="date"
                    value={formRepeatUntil}
                    onChange={(e) => setFormRepeatUntil(e.target.value)}
                    className="mt-1 h-10 w-full rounded-md border border-m3-outline bg-m3-surface px-3 text-[15px] text-m3-on-surface focus:border-m3-primary focus:outline-none"
                  />
                </label>
              )}
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void submitForm()}
                  className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                >
                  {editing ? "保存修改" : "确认添加"}
                </button>
                <button
                  type="button"
                  onClick={() => setFormOpen(false)}
                  className="rounded-full border border-m3-outline px-5 py-2 text-sm font-medium text-m3-primary"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {api.isBound && !remindersLoaded && (
            <p className="text-[14px] text-m3-on-surface-variant">正在拉取提醒…</p>
          )}
          {remindersLoaded && shownReminders.length === 0 && (
            <p className="text-[14px] text-m3-on-surface-variant">
              {filter === "history"
                ? "暂无已完成或已取消的提醒记录。"
                : "暂无待处理的提醒，发句话或点「新建」就能添加。"}
            </p>
          )}

          {shownReminders.map((reminder) => {
            const tags: string[] = [];
            const rep = repeatLabel(reminder.repeat);
            if (rep) tags.push(rep);
            if (reminder.advance_minutes && reminder.advance_minutes > 0) {
              tags.push(`提前${reminder.advance_minutes}分钟`);
            }
            if (reminder.repeat_until) {
              tags.push(`到${reminder.repeat_until.slice(0, 10)}为止`);
            }
            if (reminder.status === "triggered") tags.push("已到时");
            if (reminder.status === "pending") tags.push("待确认");
            if (reminder.status === "done") tags.push("已完成");
            if (reminder.status === "cancelled") tags.push("已取消");
            const timeText = reminder.trigger_at.replace("T", " ").slice(0, 16);
            const isActive = ["pending", "confirmed", "triggered"].includes(reminder.status);

            return (
              <div
                key={reminder.id}
                className="rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-3.5 shadow-sm"
              >
                <div className="font-semibold text-m3-on-surface">
                  提醒{reminder.target}{reminder.matter}
                </div>
                <div className="mt-0.5 text-[13px] text-m3-on-surface-variant">
                  {tags.length === 0 ? timeText : `${timeText} · ${tags.join(" · ")}`}
                </div>
                <div className="mt-0.5 text-[12px] text-m3-on-surface-variant/80">
                  {reminder.creator} → {reminder.target}
                </div>
                {isActive && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    {reminder.status === "pending" ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runReminderAction("confirm", reminder)}
                        className="rounded-full px-3 py-1 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                      >
                        确认
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runReminderAction("postpone", reminder)}
                          className="rounded-full px-3 py-1 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                        >
                          推迟10分
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runReminderAction("complete", reminder)}
                          className="rounded-full px-3 py-1 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                        >
                          完成
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => openEditForm(reminder)}
                      className="rounded-full px-3 py-1 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runReminderAction("cancel", reminder)}
                      className="rounded-full px-3 py-1 text-sm font-medium text-m3-error hover:bg-m3-error/10 disabled:opacity-50"
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {matchedAction && (
            <div className="rounded-xl border border-m3-primary/40 bg-m3-surface-container p-4 shadow-sm">
              <div className="text-[16px] font-semibold text-m3-on-surface">
                {matchedAction.action === "postpone" ? "确认推迟提醒" : "确认取消提醒"}
              </div>
              <p className="mt-1 text-[14px] text-m3-on-surface">
                {`提醒${matchedAction.reminder.target}${matchedAction.reminder.matter}`}
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runReminderAction(
                      matchedAction.action,
                      matchedAction.reminder,
                      matchedAction.delayMinutes ?? 10,
                    )
                  }
                  className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                >
                  {matchedAction.action === "postpone"
                    ? `推迟 ${matchedAction.delayMinutes ?? 10} 分钟`
                    : "确认取消"}
                </button>
                <button
                  type="button"
                  onClick={() => setMatchedAction(null)}
                  className="rounded-full border border-m3-outline px-5 py-2 text-sm font-medium text-m3-primary"
                >
                  算了
                </button>
              </div>
            </div>
          )}

          {pendingConfirm && (
            <div className="rounded-xl border border-m3-primary/30 bg-m3-surface-container p-4 shadow-sm">
              <div className="text-[18px] font-semibold text-m3-on-surface">确认提醒</div>
              <p className="mt-1.5 text-[14px] text-m3-on-surface">{pendingConfirm}</p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (pendingId === null) {
                      setPendingConfirm(null);
                      return;
                    }
                    setBusy(true);
                    const { data, error } = await api.confirmReminder(pendingId);
                    setBusy(false);
                    if (!error && data?.ok) {
                      setPendingConfirm(null);
                      setPendingId(null);
                      setNotice("提醒已确认生效");
                      loadAll(filter);
                    } else if (data?.error === "unauthorized") {
                      setNotice("登录已失效，请去「设置」重新绑定");
                    } else {
                      setNotice("确认失败，请检查小主机连接");
                    }
                  }}
                  className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                >
                  确认添加
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (pendingId === null) {
                      setPendingConfirm(null);
                      return;
                    }
                    setBusy(true);
                    const { data, error } = await api.cancelReminder(pendingId);
                    setBusy(false);
                    if (!error && data?.ok) {
                      setPendingConfirm(null);
                      setPendingId(null);
                      setNotice("已放弃这条提醒");
                      loadAll(filter);
                    } else if (data?.error === "unauthorized") {
                      setNotice("登录已失效，请去「设置」重新绑定");
                    } else {
                      setNotice("取消草稿失败，请检查小主机连接");
                    }
                  }}
                  className="rounded-full border border-m3-outline px-5 py-2 text-sm font-medium text-m3-primary disabled:opacity-50"
                >
                  放弃
                </button>
              </div>
            </div>
          )}

          <p className="pt-1 text-[13px] text-m3-on-surface-variant">
            {notice ?? "例：明天早上提醒妈妈吃药 / 每天晚上九点提醒全家锁门"}
          </p>
        </div>
      </div>

      <WeChatInputBar
        placeholder={asrBusy ? "正在识别语音…" : "说一句话设提醒，如：半小时后提醒我关火"}
        onSendText={sendText}
        onSendVoice={sendVoice}
        onVoiceError={(msg) => setNotice(msg)}
        voiceEnabled={api.isBound && !asrBusy}
        voiceDisabledHint={
          asrBusy
            ? "上一句还在识别中，请稍等"
            : "演示模式不能用语音，绑定小主机后就能按住说话设提醒"
        }
        prefill={voicePrefill}
        quickActions={[
          { label: "手动新建提醒", onClick: openCreateForm },
          { label: "查看历史记录", onClick: () => setFilter("history") },
        ]}
      />
    </div>
  );
}
