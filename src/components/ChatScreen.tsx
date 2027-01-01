import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import {
  chatTime,
  fromPrefs,
  loadPrefs,
  setReadCursor,
  type ChatMessageRow,
  type ConversationRow,
} from "../api/butlerApi";
import { InfoCard } from "./InfoCard";
import { WeChatInputBar } from "./WeChatInputBar";

export interface OpenChatTarget {
  key: string;
  name: string;
  peerDeviceId: number | null;
}

export function ChatScreen({
  bindingVersion = 0,
  initialTarget = null,
  onClearInitialTarget,
}: {
  bindingVersion?: number;
  initialTarget?: OpenChatTarget | null;
  onClearInitialTarget?: () => void;
}) {
  const prefs = loadPrefs();
  const api = fromPrefs(prefs);
  const [query, setQuery] = useState("");
  const [openChat, setOpenChat] = useState<OpenChatTarget | null>(initialTarget);
  const [conversations, setConversations] = useState<ConversationRow[]>([]);
  const [listNotice, setListNotice] = useState<string | null>(null);

  useEffect(() => {
    if (initialTarget) {
      setOpenChat(initialTarget);
      onClearInitialTarget?.();
    }
  }, [initialTarget, onClearInitialTarget]);

  useEffect(() => {
    if (openChat !== null || !api.isBound) return;
    let active = true;
    const loadList = async () => {
      const { data, error } = await api.conversations();
      if (!active) return;
      if (!error && data?.ok && data.conversations) {
        setConversations(data.conversations);
        setListNotice(null);
      } else if (!error && data?.error === "unauthorized") {
        setListNotice("登录已失效，请去「设置」重新绑定小主机");
      } else {
        setListNotice("小主机连不上，点开重试");
      }
    };
    void loadList();
    const timer = setInterval(() => void loadList(), 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [openChat, api.isBound, api.baseUrl, bindingVersion]);

  if (openChat !== null) {
    if (api.isBound) {
      return (
        <LiveConversationScreen
          target={openChat}
          myDeviceId={prefs.device_id}
          myName={prefs.user}
          onBack={() => setOpenChat(null)}
        />
      );
    }
    return (
      <DemoConversationScreen
        name={openChat.name}
        banner={
          openChat.name === "家庭群"
            ? "演示数据：还没绑定小主机。去「设置」绑定后，这里就是真群聊，消息只存在你家小主机上。"
            : "演示会话：绑定小主机后即可与家人私聊。"
        }
        onBack={() => setOpenChat(null)}
      />
    );
  }

  const demoRows: ConversationRow[] = [
    { key: "group", peer_device_id: null, name: "家庭群", last_id: 2, last_message: "演示 · 妈妈：周末回家吃饭", last_time: "2027-01-01T17:02:00" },
    { key: "dm:demo1", peer_device_id: -1, name: "妈妈", last_id: 1, last_message: "演示 · 记得带伞", last_time: "2027-01-01T16:40:00" },
    { key: "dm:demo2", peer_device_id: -2, name: "爸爸", last_id: 0, last_message: "演示 · 好的", last_time: "" },
  ];

  const source = api.isBound ? conversations : demoRows;
  const shown = source.filter(
    (c) => !query.trim() || c.name.includes(query) || c.last_message.includes(query),
  );

  return (
    <div className="flex h-full flex-col">
      <div className="px-3 py-2">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索会话或消息"
          className="h-11 w-full rounded-md border border-m3-outline bg-transparent px-3.5 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
        />
      </div>

      {!api.isBound && (
        <p className="px-4 py-1 text-[13px] text-m3-on-surface-variant">
          还没绑定小主机，下面是演示数据。去「设置」绑定后，群聊与私聊都是真实的。
        </p>
      )}
      {listNotice && (
        <p className="px-4 py-1 text-[13px] text-m3-error">{listNotice}</p>
      )}

      {shown.length === 0 && (
        <p className="p-4 text-[14px] text-m3-on-surface-variant">
          {api.isBound && conversations.length === 0 ? "正在拉取会话…" : "没有找到会话"}
        </p>
      )}

      <div className="flex-1 overflow-y-auto">
        {shown.map((conv) => {
          const readId = prefs.read_cursors[conv.key] ?? 0;
          const unread = api.isBound && conv.last_id > readId;
          return (
            <div key={conv.key}>
              <button
                type="button"
                onClick={() =>
                  setOpenChat({
                    key: conv.key,
                    name: conv.name,
                    peerDeviceId: conv.peer_device_id,
                  })
                }
                className="flex w-full items-center px-4 py-3 text-left transition-colors hover:bg-m3-surface-container"
              >
                <div className="relative shrink-0">
                  <div className="flex h-[50px] w-[50px] items-center justify-center rounded-lg bg-m3-primary-container text-[21px] font-bold text-m3-on-primary-container">
                    {conv.name.slice(0, 1)}
                  </div>
                  {unread && (
                    <span
                      aria-label="有新消息"
                      className="absolute -right-1 -top-1 h-3.5 w-3.5 rounded-full border-2 border-m3-surface bg-m3-error"
                    />
                  )}
                </div>
                <div className="ml-3 min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[17px] font-semibold text-m3-on-surface">
                      {conv.name}
                    </span>
                    {conv.peer_device_id === null && (
                      <span className="text-[11px] text-m3-on-surface-variant">群聊</span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[14px] text-m3-on-surface-variant">
                    {conv.last_message}
                  </div>
                </div>
                <div className="ml-2 shrink-0 text-[12px] text-m3-on-surface-variant">
                  {chatTime(conv.last_time)}
                </div>
              </button>
              <div className="ml-20 h-px bg-m3-outline-variant/60" />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ConversationHeader({ name, onBack }: { name: string; onBack: () => void }) {
  return (
    <>
      <div className="flex shrink-0 items-center px-1 py-1">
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

function LiveConversationScreen({
  target,
  myDeviceId,
  myName,
  onBack,
}: {
  target: OpenChatTarget;
  myDeviceId: number;
  myName: string;
  onBack: () => void;
}) {
  const api = fromPrefs();
  const [messages, setMessages] = useState<ChatMessageRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatMessageRow | null>(null);
  const lastIdRef = useRef(0);
  const loadedRef = useRef(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const skipAutoScrollRef = useRef(false);

  const applyUpdate = (incoming: ChatMessageRow[], deletedIds?: number[], prepend = false) => {
    const delSet = deletedIds && deletedIds.length > 0 ? new Set(deletedIds) : null;
    setMessages((prev) => {
      const base = delSet ? prev.filter((m) => !delSet.has(m.id)) : prev;
      if (incoming.length === 0) return base;
      const known = new Set(base.map((m) => m.id));
      const fresh = incoming.filter((m) => m.id > 0 && !known.has(m.id));
      if (fresh.length === 0) return base;
      const merged = prepend ? [...fresh, ...base] : [...base, ...fresh];
      return merged.sort((a, b) => a.id - b.id);
    });
    let maxId = lastIdRef.current;
    for (const m of incoming) {
      if (m.id > maxId) maxId = m.id;
    }
    if (maxId > lastIdRef.current) {
      lastIdRef.current = maxId;
      setReadCursor(target.key, maxId);
    }
  };

  useEffect(() => {
    let active = true;
    let inFlight = false;
    lastIdRef.current = 0;
    loadedRef.current = false;

    const poll = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      const first = !loadedRef.current;
      const { data, error } = await api.chatMessages(
        first ? null : lastIdRef.current,
        50,
        target.peerDeviceId,
      );
      inFlight = false;
      if (!active) return;
      const arr = data?.messages;
      if (!error && arr && data?.ok) {
        if (first) setHasMore(Boolean(data.has_more));
        applyUpdate(arr, data.deleted_ids, false);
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

    void poll();
    const timer = setInterval(() => void poll(), 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [target.key, target.peerDeviceId]);

  useEffect(() => {
    if (skipAutoScrollRef.current) {
      skipAutoScrollRef.current = false;
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const loadOlder = async () => {
    if (loadingOlder || messages.length === 0) return;
    setLoadingOlder(true);
    const oldestId = messages[0].id;
    const { data, error } = await api.chatMessages(
      null,
      50,
      target.peerDeviceId,
      oldestId,
    );
    setLoadingOlder(false);
    if (!error && data?.ok && data.messages) {
      skipAutoScrollRef.current = true;
      setHasMore(Boolean(data.has_more));
      applyUpdate(data.messages, data.deleted_ids, true);
    } else {
      setNotice("加载历史消息失败");
    }
  };

  const sendText = async (text: string): Promise<boolean> => {
    if (text.length > 2000) {
      setNotice("消息太长了（最多 2000 字），没发出去");
      return false;
    }
    const { data, error } = await api.sendChatMessage(text, target.peerDeviceId);
    const msg = data?.message;
    if (!error && data?.ok && msg) {
      applyUpdate([msg]);
      setNotice(null);
      return true;
    }
    if (!error && data?.error === "unauthorized") {
      setNotice("登录已失效，请去「设置」重新绑定小主机");
    } else if (!error && data?.error === "invalid_text") {
      setNotice("消息内容为空或太长（最多 2000 字），没发出去");
    } else if (error) {
      setNotice("发送失败，小主机连不上，消息已保留在输入框");
    } else {
      setNotice("发送失败，请稍后重试，消息已保留在输入框");
    }
    return false;
  };

  const deleteMessage = async (msg: ChatMessageRow) => {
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
      <ConversationHeader name={target.name} onBack={onBack} />
      <div className="flex-1 space-y-3 overflow-y-auto p-4">
        {hasMore && (
          <div className="flex justify-center">
            <button
              type="button"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
              className="rounded-full border border-m3-outline-variant px-4 py-1 text-[12px] text-m3-primary disabled:opacity-50"
            >
              {loadingOlder ? "正在加载…" : "加载更早消息"}
            </button>
          </div>
        )}
        {!loaded && messages.length === 0 && (
          <p className="text-[14px] text-m3-on-surface-variant">正在拉取消息…</p>
        )}
        {loaded && messages.length === 0 && (
          <p className="text-[14px] text-m3-on-surface-variant">
            还没有消息，发第一条吧。点击气泡可以删除。
          </p>
        )}
        {messages.map((msg) => {
          const mine =
            myDeviceId !== 0 ? msg.device_id === myDeviceId : myName !== "" && msg.sender === myName;
          return (
            <div
              key={msg.id}
              className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
            >
              <span className="text-[12px] text-m3-on-surface-variant">
                {`${msg.sender} ${chatTime(msg.created_at)}`.trim()}
              </span>
              <button
                type="button"
                onClick={() => setPendingDelete(msg)}
                className={`mt-0.5 max-w-[82%] break-words rounded-[10px] px-3 py-2 text-left text-[16px] ${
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
            onClick={() => void deleteMessage(pendingDelete)}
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
        onSendVoice={(msg) => setNotice(msg ?? "语音功能待接通，先用文字")}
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
      <div className="flex-1 space-y-3 overflow-y-auto p-4">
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
          return true;
        }}
        onSendVoice={(msg) => setNotice(msg ?? "语音功能待接通，先用文字")}
      />
    </div>
  );
}
