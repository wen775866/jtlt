import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { chatTime, fromPrefs, loadPrefs } from "../api/butlerApi";
import { InfoCard } from "./InfoCard";
import { WeChatInputBar } from "./WeChatInputBar";

interface Conversation {
  name: string;
  lastMessage: string;
  time: string;
  unread: number;
}

interface ChatMsg {
  id: number;
  deviceId: number;
  sender: string;
  text: string;
  createdAt: string;
}

export function ChatScreen() {
  const prefs = loadPrefs();
  const api = fromPrefs(prefs);
  const [query, setQuery] = useState("");
  const [openName, setOpenName] = useState<string | null>(null);
  const [familyPreview, setFamilyPreview] = useState("正在拉取…");
  const [familyTime, setFamilyTime] = useState("");

  useEffect(() => {
    if (openName !== null || !api.isBound) return;
    let active = true;
    api.chatMessages(null, 1).then(({ data, error }) => {
      if (!active) return;
      const arr = data?.messages;
      if (!error && data?.error === "unauthorized") {
        setFamilyPreview("登录已失效，请去「设置」重新绑定");
        setFamilyTime("");
      } else if (error || !arr) {
        setFamilyPreview("小主机连不上，点开重试");
      } else if (arr.length === 0) {
        setFamilyPreview("暂无消息，点开聊聊");
        setFamilyTime("");
      } else {
        const m = arr[arr.length - 1];
        setFamilyPreview(`${m.sender}：${m.text}`);
        setFamilyTime(chatTime(m.created_at));
      }
    });
    return () => {
      active = false;
    };
  }, [openName, api.isBound, api.baseUrl]);

  if (openName !== null) {
    if (openName === "家庭群" && api.isBound) {
      return (
        <FamilyGroupScreen
          myDeviceId={prefs.device_id}
          myName={prefs.user}
          onBack={() => setOpenName(null)}
        />
      );
    }
    return (
      <DemoConversationScreen
        name={openName}
        banner={
          openName === "家庭群"
            ? "演示数据：还没绑定小主机。去「设置」绑定后，这里就是真群聊，消息只存在你家小主机上。"
            : "演示会话：单聊后端还没接通，下面的消息是演示，不会真的发出去。"
        }
        onBack={() => setOpenName(null)}
      />
    );
  }

  const conversations: Conversation[] = [
    api.isBound
      ? { name: "家庭群", lastMessage: familyPreview, time: familyTime, unread: 0 }
      : { name: "家庭群", lastMessage: "演示 · 妈妈：周末回家吃饭", time: "17:02", unread: 2 },
    { name: "妈妈", lastMessage: "演示 · 记得带伞", time: "16:40", unread: 1 },
    { name: "爸爸", lastMessage: "演示 · 好的", time: "昨天", unread: 0 },
  ];

  const shown = conversations.filter(
    (c) => !query.trim() || c.name.includes(query) || c.lastMessage.includes(query),
  );

  return (
    <div className="flex h-full flex-col">
      <div className="px-3 py-2">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索"
          className="h-12 w-full rounded-md border border-m3-outline bg-transparent px-3.5 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
        />
      </div>

      {!api.isBound && (
        <p className="px-4 py-1 text-[14px] text-m3-on-surface-variant">
          还没绑定小主机，下面是演示数据。去「设置」绑定后，家庭群就是真聊天。
        </p>
      )}

      {shown.length === 0 && (
        <p className="p-4 text-[14px] text-m3-on-surface-variant">没有找到会话</p>
      )}

      <div className="flex-1 overflow-y-auto">
        {shown.map((conv) => (
          <div key={conv.name}>
            <button
              type="button"
              onClick={() => setOpenName(conv.name)}
              className="flex w-full items-center px-4 py-3 text-left hover:bg-m3-surface-container transition-colors"
            >
              <div className="relative shrink-0">
                <div className="flex h-[52px] w-[52px] items-center justify-center rounded-lg bg-m3-primary-container text-[22px] font-bold text-m3-on-primary-container">
                  {conv.name.slice(0, 1)}
                </div>
                {conv.unread > 0 && (
                  <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-m3-error px-1 text-[11px] font-semibold text-white">
                    {conv.unread}
                  </span>
                )}
              </div>
              <div className="ml-3 min-w-0 flex-1">
                <div className="text-[17px] font-semibold text-m3-on-surface">{conv.name}</div>
                <div className="mt-0.5 truncate text-[14px] text-m3-on-surface-variant">
                  {conv.lastMessage}
                </div>
              </div>
              <div className="ml-2 shrink-0 text-[12px] text-m3-on-surface-variant">
                {conv.time}
              </div>
            </button>
            <div className="ml-20 h-px bg-m3-outline-variant/60" />
          </div>
        ))}
      </div>
    </div>
  );
}

function ConversationHeader({ name, onBack }: { name: string; onBack: () => void }) {
  return (
    <>
      <div className="flex items-center px-1 py-1">
        <button
          type="button"
          onClick={onBack}
          aria-label="返回"
          className="flex h-10 w-10 items-center justify-center rounded-full text-m3-on-surface hover:bg-m3-surface-variant"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <span className="ml-1 text-[18px] font-semibold text-m3-on-surface">{name}</span>
      </div>
      <div className="h-px bg-m3-outline-variant/60" />
    </>
  );
}

function FamilyGroupScreen({
  myDeviceId,
  myName,
  onBack,
}: {
  myDeviceId: number;
  myName: string;
  onBack: () => void;
}) {
  const api = fromPrefs();
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatMsg | null>(null);
  const lastIdRef = useRef(0);
  const loadedRef = useRef(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const mergeMessages = (incoming: ChatMsg[]) => {
    setMessages((prev) => {
      const known = new Set(prev.map((m) => m.id));
      const fresh = incoming.filter((m) => m.id > 0 && !known.has(m.id));
      if (fresh.length === 0) return prev;
      return [...prev, ...fresh].sort((a, b) => a.id - b.id);
    });
    for (const m of incoming) {
      if (m.id > lastIdRef.current) lastIdRef.current = m.id;
    }
  };

  useEffect(() => {
    let active = true;
    let inFlight = false;

    const poll = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      const first = !loadedRef.current;
      const { data, error } = await api.chatMessages(first ? null : lastIdRef.current, 50);
      inFlight = false;
      if (!active) return;
      const arr = data?.messages;
      if (!error && arr && data?.ok) {
        mergeMessages(
          arr.map((m) => ({
            id: m.id,
            deviceId: m.device_id,
            sender: m.sender,
            text: m.text,
            createdAt: m.created_at,
          })),
        );
        loadedRef.current = true;
        setLoaded(true);
        setNotice((cur) => (cur === "小主机连不上，新消息暂时拉不到" ? null : cur));
      } else if (!error && data?.error === "unauthorized") {
        setNotice("登录已失效，请去「设置」重新绑定小主机");
      } else if (first) {
        setNotice("小主机连不上，消息拉不到，检查局域网或远程连接");
      } else {
        setNotice("小主机连不上，新消息暂时拉不到");
      }
    };

    poll();
    const timer = setInterval(poll, 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const sendText = async (text: string) => {
    if (text.length > 2000) {
      setNotice("消息太长了（最多 2000 字），没发出去");
      return;
    }
    const { data, error } = await api.sendChatMessage(text);
    const msg = data?.message;
    if (!error && data?.ok && msg) {
      mergeMessages([
        {
          id: msg.id,
          deviceId: msg.device_id,
          sender: msg.sender,
          text: msg.text,
          createdAt: msg.created_at,
        },
      ]);
      setNotice(null);
    } else if (!error && data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定小主机");
    } else if (!error && data?.error === "invalid_text") {
      setNotice("消息内容为空或太长（最多 2000 字），没发出去");
    } else if (error) {
      setNotice(`发送失败，小主机连不上。消息没发出去：「${text}」请重新输入发送`);
    } else {
      setNotice(`发送失败，请稍后重试：「${text}」`);
    }
  };

  const deleteMessage = async (msg: ChatMsg) => {
    setPendingDelete(null);
    const { data, error } = await api.deleteChatMessage(msg.id);
    if (!error && data?.ok) {
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
      setNotice("已删除");
    } else if (!error && data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定小主机");
    } else if (!error && data?.error === "forbidden") {
      setNotice("删不了别人的消息（管理员可以删任何人的）");
    } else if (!error && data?.error === "not_found") {
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
      setNotice("这条消息已经不存在了");
    } else {
      setNotice("删除失败，小主机连不上");
    }
  };

  return (
    <div className="flex h-full flex-col">
      <ConversationHeader name="家庭群" onBack={onBack} />
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {!loaded && messages.length === 0 && (
          <p className="text-[14px] text-m3-on-surface-variant">正在拉取消息…</p>
        )}
        {loaded && messages.length === 0 && (
          <p className="text-[14px] text-m3-on-surface-variant">
            还没有消息，发第一条吧。点击消息可以删除。
          </p>
        )}
        {messages.map((msg) => {
          const mine =
            myDeviceId !== 0 ? msg.deviceId === myDeviceId : myName !== "" && msg.sender === myName;
          return (
            <div
              key={msg.id}
              className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
            >
              <span className="text-[12px] text-m3-on-surface-variant">
                {`${msg.sender} ${chatTime(msg.createdAt)}`.trim()}
              </span>
              <button
                type="button"
                onClick={() => setPendingDelete(msg)}
                className={`mt-0.5 max-w-[82%] rounded-[10px] px-3 py-2 text-left text-[16px] ${
                  mine
                    ? "bg-m3-primary-container text-m3-on-primary-container"
                    : "bg-m3-surface-variant text-m3-on-surface"
                }`}
              >
                {msg.text}
              </button>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {pendingDelete && (
        <div className="flex items-center gap-2 border-t border-m3-outline-variant/40 bg-m3-surface-container-low px-4 py-2">
          <span className="flex-1 text-sm text-m3-on-surface">删除这条消息？</span>
          <button
            type="button"
            onClick={() => deleteMessage(pendingDelete)}
            className="rounded-full bg-m3-primary px-4 py-1.5 text-sm font-medium text-m3-on-primary"
          >
            删除
          </button>
          <button
            type="button"
            onClick={() => setPendingDelete(null)}
            className="rounded-full px-3 py-1.5 text-sm font-medium text-m3-primary"
          >
            取消
          </button>
        </div>
      )}

      {notice && (
        <p className="px-4 py-1 text-[13px] text-m3-on-surface-variant">{notice}</p>
      )}

      <WeChatInputBar
        onSendText={sendText}
        onSendVoice={() => setNotice("语音功能待接通，先用文字")}
      />
    </div>
  );
}

function DemoConversationScreen({
  name,
  banner,
  onBack,
}: {
  name: string;
  banner: string;
  onBack: () => void;
}) {
  const [messages, setMessages] = useState<string[]>([
    "妈妈：周末回家吃饭",
    "爸爸：我买菜",
  ]);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <div className="flex h-full flex-col">
      <ConversationHeader name={name} onBack={onBack} />
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        <p className="text-[14px] text-m3-on-surface-variant">{banner}</p>
        <InfoCard title="AI 提醒" body="明天交电费，已提醒爸爸。" action="知道了" />
        <InfoCard title="AI 任务 · 已完成" body="购物清单已整理：鸡蛋、牛奶、青菜。" />
        {messages.map((msg, i) => (
          <div key={i} className="text-[16px] text-m3-on-surface">
            {msg}
          </div>
        ))}
      </div>
      {notice && (
        <p className="px-4 py-1 text-[13px] text-m3-on-surface-variant">{notice}</p>
      )}
      <WeChatInputBar
        onSendText={(t) => {
          setMessages((prev) => [...prev, `我（演示）：${t}`]);
          setNotice("演示模式，消息没有真的发出去");
        }}
        onSendVoice={() => setNotice("语音功能待接通，先用文字")}
      />
    </div>
  );
}
