import { useEffect, useState } from "react";
import { fromPrefs } from "../api/butlerApi";
import { InfoCard } from "./InfoCard";
import { WeChatInputBar } from "./WeChatInputBar";

interface Reminder {
  title: string;
  detail: string;
  id: number | null;
  status: string;
}

const DEMO_REMINDERS: Reminder[] = [
  { title: "提醒妈妈吃药", detail: "今晚 20:00", id: null, status: "confirmed" },
  { title: "交电费", detail: "明天", id: null, status: "confirmed" },
  { title: "妈妈生日", detail: "下周六", id: null, status: "confirmed" },
  { title: "学校家长会", detail: "周五 15:00", id: null, status: "confirmed" },
  {
    title: "系统提醒",
    detail: "相册备份昨晚失败，管理员可在设置里处理",
    id: null,
    status: "confirmed",
  },
];

function parseReminderRow(r: {
  id: number;
  target: string;
  matter: string;
  trigger_at: string;
  repeat?: string | null;
  status?: string;
}): Reminder {
  const status = r.status ?? "confirmed";
  const tags: string[] = [];
  if (r.repeat) tags.push("重复");
  if (status === "triggered") tags.push("已到时");
  if (status === "pending") tags.push("待确认");
  const timeText = r.trigger_at.replace("T", " ").slice(0, 16);
  return {
    title: `提醒${r.target}${r.matter}`,
    detail: tags.length === 0 ? timeText : `${timeText} · ${tags.join(" · ")}`,
    id: r.id,
    status,
  };
}

export function ButlerScreen() {
  const api = fromPrefs();
  const [reminders, setReminders] = useState<Reminder[]>(api.isBound ? [] : DEMO_REMINDERS);
  const [remindersLoaded, setRemindersLoaded] = useState(!api.isBound);
  const [statusText, setStatusText] = useState(
    api.isBound
      ? "正在检测小主机状态…"
      : "演示数据 · 未绑定小主机\n去「设置」绑定后显示真实状态与提醒",
  );
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadAll = () => {
    if (!api.isBound) return;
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
          `小主机在线 · 待触发提醒 ${pending} 条\n${cpuPart}${archPart} · 可用内存 ${memAvail}/${memTotal} · 磁盘剩余 ${diskFree}`,
        );
      } else if (!error && data?.error === "unauthorized") {
        setStatusText("登录已失效，请去「设置」重新绑定小主机");
      } else {
        setStatusText("小主机连不上，请检查局域网或远程连接");
      }
    });

    api.reminders(null).then(({ data, error }) => {
      const arr = data?.reminders;
      if (!error && data?.ok && arr) {
        setReminders(
          arr
            .filter((r) => ["pending", "confirmed", "triggered"].includes(r.status))
            .map(parseReminderRow),
        );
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
    loadAll();
  }, [api.isBound, api.baseUrl]);

  const sendText = async (text: string) => {
    if (!api.isBound) {
      setPendingConfirm(text);
      return;
    }
    const { data, error } = await api.createReminderByText(text);
    if (error) {
      setNotice("发送失败，小主机连不上");
    } else if (data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定小主机");
    } else if (data?.need === "ask_time") {
      setNotice(data.question || "什么时候提醒？");
    } else if (data?.ok) {
      const r = data.reminder;
      setPendingId(r?.id ?? null);
      setPendingConfirm(
        `提醒${r?.target ?? ""}${r?.matter ?? ""} · ${(r?.trigger_at ?? "")
          .replace("T", " ")
          .slice(0, 16)}`,
      );
      setNotice(null);
    } else if (data?.need === "postpone") {
      setNotice("这是推迟指令，请直接点下方对应提醒的「推迟」按钮");
    } else if (data?.need === "cancel") {
      setNotice("这是取消指令，请直接点下方对应提醒的「取消」按钮");
    } else {
      setNotice("这句我没听懂，换个说法试试，比如：明天早上提醒妈妈吃药");
    }
  };

  const runReminderAction = async (
    label: "confirm" | "postpone" | "complete" | "cancel",
    reminder: Reminder,
    index: number,
  ) => {
    const id = reminder.id;
    if (id === null) {
      setReminders((prev) => {
        const next = [...prev];
        if (label === "confirm") next[index] = { ...reminder, status: "confirmed" };
        else if (label === "postpone")
          next[index] = { ...reminder, detail: `${reminder.detail} · 已推迟10分钟` };
        else next.splice(index, 1);
        return next;
      });
      return;
    }
    setBusy(true);
    const res =
      label === "confirm"
        ? await api.confirmReminder(id)
        : label === "postpone"
          ? await api.postponeReminder(id, 10)
          : label === "complete"
            ? await api.completeReminder(id)
            : await api.cancelReminder(id);
    setBusy(false);
    if (!res.error && res.data?.ok) {
      const msgMap = {
        confirm: "已确认提醒",
        postpone: "已推迟 10 分钟",
        complete: "已完成",
        cancel: "已取消",
      };
      setNotice(msgMap[label]);
      loadAll();
    } else if (res.data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定");
    } else if (res.data?.error === "forbidden") {
      setNotice("只能操作自己创建或发给自己的提醒");
    } else {
      const errMap = {
        confirm: "确认失败，请检查小主机连接",
        postpone: "推迟失败，请检查小主机连接",
        complete: "操作失败，请检查小主机连接",
        cancel: "取消失败，请检查小主机连接",
      };
      setNotice(errMap[label]);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-1 flex-col overflow-hidden p-4">
        <InfoCard
          title="系统状态"
          body={statusText}
          action={api.isBound ? "刷新" : null}
          onAction={loadAll}
        />

        <h2 className="mt-4 mb-2 text-[20px] font-bold text-m3-on-surface">近期提醒</h2>

        <div className="flex-1 overflow-y-auto space-y-2.5 pr-0.5">
          {api.isBound && !remindersLoaded && (
            <p className="text-[14px] text-m3-on-surface-variant">正在拉取提醒…</p>
          )}
          {api.isBound && remindersLoaded && reminders.length === 0 && (
            <p className="text-[14px] text-m3-on-surface-variant">
              暂无待处理的提醒，发句话就能添加。
            </p>
          )}

          {reminders.map((reminder, index) => (
            <div
              key={`${reminder.id ?? "demo"}-${index}`}
              className="rounded-xl border border-m3-outline-variant/40 bg-m3-surface-container-low p-3.5 shadow-sm"
            >
              <div className="font-semibold text-m3-on-surface">{reminder.title}</div>
              <div className="mt-0.5 text-[14px] text-m3-on-surface-variant">
                {reminder.detail}
              </div>
              <div className="mt-1 flex items-center gap-1">
                {reminder.status === "pending" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => runReminderAction("confirm", reminder, index)}
                    className="rounded-full px-3 py-1.5 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                  >
                    确认
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runReminderAction("postpone", reminder, index)}
                      className="rounded-full px-3 py-1.5 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                    >
                      推迟
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runReminderAction("complete", reminder, index)}
                      className="rounded-full px-3 py-1.5 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                    >
                      完成
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => runReminderAction("cancel", reminder, index)}
                  className="rounded-full px-3 py-1.5 text-sm font-medium text-m3-primary hover:bg-m3-primary-container/50 disabled:opacity-50"
                >
                  取消
                </button>
              </div>
            </div>
          ))}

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
                      setReminders((prev) => [
                        { title: pendingConfirm, detail: "已确认（演示）", id: null, status: "confirmed" },
                        ...prev,
                      ]);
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
                      loadAll();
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
                      loadAll();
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

          <p className="pt-1 text-[14px] text-m3-on-surface-variant">
            {notice ?? "有什么需要提醒的，请发送语音或文本"}
          </p>
        </div>
      </div>

      <WeChatInputBar
        onSendText={sendText}
        onSendVoice={() => setNotice("语音功能待接通，先用文字")}
      />
    </div>
  );
}
