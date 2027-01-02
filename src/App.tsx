import { useCallback, useEffect, useState } from "react";
import { Bell, Bot, FolderOpen, MessageSquare, Settings, Users } from "lucide-react";
import { fromPrefs, loadPrefs, savePrefs, type ReminderItem } from "./api/butlerApi";
import { ChatScreen, type OpenChatTarget } from "./components/ChatScreen";
import { FamilyScreen } from "./components/FamilyScreen";
import { ButlerScreen } from "./components/ButlerScreen";
import { SettingsScreen } from "./components/SettingsScreen";
import { ServicesScreen } from "./components/ServicesScreen";
import { CallOverlay } from "./components/CallOverlay";

const TABS = [
  { id: 0, label: "聊天", icon: MessageSquare },
  { id: 1, label: "家人", icon: Users },
  { id: 2, label: "AI管家", icon: Bot },
  { id: 3, label: "服务", icon: FolderOpen },
  { id: 4, label: "设置", icon: Settings },
] as const;

export function App() {
  const initialPrefs = loadPrefs();
  const [selected, setSelected] = useState<number>(0);
  const [largeText, setLargeText] = useState<boolean>(initialPrefs.large_text);
  const [notifyEnabled, setNotifyEnabled] = useState<boolean>(initialPrefs.notify_enabled);
  const [bindingVersion, setBindingVersion] = useState<number>(0);
  const [pendingChatTarget, setPendingChatTarget] = useState<OpenChatTarget | null>(null);
  const [dueQueue, setDueQueue] = useState<ReminderItem[]>([]);
  const [dueBusy, setDueBusy] = useState(false);
  const [dueError, setDueError] = useState<string | null>(null);

  const handleToggleLargeText = (next: boolean) => {
    setLargeText(next);
    savePrefs({ large_text: next });
  };

  const handleToggleNotify = (next: boolean) => {
    setNotifyEnabled(next);
    savePrefs({ notify_enabled: next });
  };

  const bumpBinding = useCallback(() => {
    setBindingVersion((v) => v + 1);
  }, []);

  // 到时提醒轮询（应用内弹窗 + 可选浏览器通知）
  useEffect(() => {
    const api = fromPrefs();
    if (!api.isBound) {
      setDueQueue([]);
      return;
    }
    let active = true;
    const notifiedIds = new Set<string>();

    const pollDue = async () => {
      const { data, error } = await api.dueReminders();
      if (!active || error || !data?.ok || !data.due) return;
      setDueQueue(data.due);
      if (
        notifyEnabled &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        for (const r of data.due) {
          const key = `${r.id}:${r.trigger_at}`;
          if (!notifiedIds.has(key)) {
            notifiedIds.add(key);
            try {
              new Notification(`提醒${r.target}${r.matter}`, {
                body: `时间：${r.trigger_at.replace("T", " ").slice(0, 16)}`,
              });
            } catch {
              // ignore notification errors on restricted browsers
            }
          }
        }
      }
    };

    void pollDue();
    const timer = setInterval(() => void pollDue(), 20_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [bindingVersion, notifyEnabled]);

  const activeDue = dueQueue[0] ?? null;
  const activeDueKey = activeDue ? `${activeDue.id}:${activeDue.trigger_at}` : "";

  useEffect(() => {
    setDueError(null);
  }, [activeDueKey]);

  const handleDueAction = async (mode: "ack" | "postpone" | "complete") => {
    if (!activeDue || dueBusy) return;
    const api = fromPrefs();
    setDueBusy(true);
    setDueError(null);
    try {
      // 推迟/完成失败时绝不 ack：ack 会让后端不再投递，提醒就被吞了
      if (mode !== "ack") {
        const r = mode === "postpone"
          ? await api.postponeReminder(activeDue.id, 10)
          : await api.completeReminder(activeDue.id);
        if (r.error || r.data?.ok !== true) {
          setDueError("操作失败，提醒还在，请检查小主机连接后重试");
          return;
        }
      }
      await api.ackReminder(activeDue.id, activeDue.trigger_at);
      setDueQueue((prev) => prev.filter((r) => !(r.id === activeDue.id && r.trigger_at === activeDue.trigger_at)));
    } finally {
      setDueBusy(false);
    }
  };

  return (
    <div
      className={`flex h-screen w-full justify-center bg-m3-surface-container-high ${
        largeText ? "app-large-text" : ""
      }`}
    >
      <div className="relative flex h-full w-full max-w-md flex-col bg-m3-surface shadow-sm">
        {activeDue && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-m3-on-surface/40 p-4">
            <div className="w-full max-w-sm space-y-3 rounded-2xl bg-m3-surface p-5 shadow-xl">
              <div className="flex items-center gap-2 text-m3-primary">
                <Bell className="h-5 w-5" />
                <span className="text-[16px] font-semibold">提醒时间到</span>
              </div>
              <div className="text-[20px] font-bold text-m3-on-surface">
                提醒{activeDue.target}{activeDue.matter}
              </div>
              <div className="text-[13px] text-m3-on-surface-variant">
                {activeDue.trigger_at.replace("T", " ").slice(0, 16)} · 来自 {activeDue.creator}
                {dueQueue.length > 1 ? `（还有 ${dueQueue.length - 1} 条）` : ""}
              </div>
              {dueError && (
                <p className="rounded-xl bg-m3-error-container/60 px-3 py-2 text-[13px] text-m3-error">
                  {dueError}
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={dueBusy}
                  onClick={() => void handleDueAction("postpone")}
                  className="rounded-full border border-m3-outline px-4 py-2 text-sm font-medium text-m3-primary disabled:opacity-50"
                >
                  推迟10分
                </button>
                <button
                  type="button"
                  disabled={dueBusy}
                  onClick={() => void handleDueAction("complete")}
                  className="rounded-full border border-m3-outline px-4 py-2 text-sm font-medium text-m3-primary disabled:opacity-50"
                >
                  已完成
                </button>
                <button
                  type="button"
                  disabled={dueBusy}
                  onClick={() => void handleDueAction("ack")}
                  className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary disabled:opacity-50"
                >
                  知道了
                </button>
              </div>
            </div>
          </div>
        )}

        <main className="min-h-0 flex-1 overflow-hidden">
          {selected === 0 && (
            <ChatScreen
              bindingVersion={bindingVersion}
              initialTarget={pendingChatTarget}
              onClearInitialTarget={() => setPendingChatTarget(null)}
            />
          )}
          {selected === 1 && (
            <FamilyScreen
              bindingVersion={bindingVersion}
              onOpenChat={(target) => {
                setPendingChatTarget(target);
                setSelected(0);
              }}
            />
          )}
          {selected === 2 && <ButlerScreen bindingVersion={bindingVersion} />}
          {selected === 3 && <ServicesScreen bindingVersion={bindingVersion} />}
          {selected === 4 && (
            <SettingsScreen
              largeText={largeText}
              onToggleLargeText={handleToggleLargeText}
              notifyEnabled={notifyEnabled}
              onToggleNotify={handleToggleNotify}
              onBindingChanged={bumpBinding}
            />
          )}
        </main>

        <nav
          aria-label="底部导航"
          className="flex h-20 shrink-0 items-center justify-around border-t border-m3-outline-variant/40 bg-m3-surface-container px-2"
        >
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const active = selected === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSelected(tab.id)}
                className="flex flex-1 flex-col items-center justify-center gap-1 py-1"
              >
                <span
                  className={`flex h-8 w-16 items-center justify-center rounded-full transition-colors ${
                    active ? "bg-m3-secondary-container text-m3-on-primary-container" : "text-m3-on-surface-variant"
                  }`}
                >
                  <Icon className="h-5 w-5" />
                </span>
                <span
                  className={`text-[12px] ${
                    active ? "font-semibold text-m3-on-surface" : "font-medium text-m3-on-surface-variant"
                  }`}
                >
                  {tab.label}
                </span>
              </button>
            );
          })}
        </nav>

        <CallOverlay bindingVersion={bindingVersion} />
      </div>
    </div>
  );
}

export default App;
