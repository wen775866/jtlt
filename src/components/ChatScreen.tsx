import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Pause, Phone, Play, Video } from "lucide-react";
import {
  chatTime,
  chineseError,
  fromPrefs,
  loadPrefs,
  setReadCursor,
  type ChatMessageRow,
  type ConversationRow,
  type ReadReceipt,
} from "../api/butlerApi";
import type { VoiceRecording } from "../api/wavRecorder";
import { InfoCard } from "./InfoCard";
import { WeChatInputBar } from "./WeChatInputBar";

export interface OpenChatTarget {
  key: string;
  name: string;
  peerDeviceId: number | null;
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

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
  const [listLoaded, setListLoaded] = useState(false);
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
        setListLoaded(true);
        setListNotice(null);
      } else if (!error && data?.error === "unauthorized") {
        setListLoaded(true);
        setListNotice("登录已失效，请去「设置」重新绑定小主机");
      } else {
        setListLoaded(true);
        setListNotice("小主机连不上，会话列表拉不到，检查连接后重试");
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
          {api.isBound && !listLoaded
            ? "正在拉取会话…"
            : query.trim()
              ? "没有找到会话，换个关键词试试"
              : "暂无会话，去「家人」页点家人就能开始私聊"}
        </p>
      )}

      <div className="flex-1 overflow-y-auto">
        {shown.map((conv) => {
          // 后端给了 unread_count 就以它为准；旧后端缺失时回退本地已读游标
          const backendUnread =
            typeof conv.unread_count === "number" ? conv.unread_count : null;
          const readId = prefs.read_cursors[conv.key] ?? 0;
          const unreadCount =
            backendUnread ?? (api.isBound && conv.last_id > readId ? -1 : 0);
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
                  {unreadCount > 0 ? (
                    <span
                      aria-label={`${unreadCount} 条未读消息`}
                      className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-m3-surface bg-m3-error px-1 text-[11px] font-semibold text-m3-on-primary"
                    >
                      {unreadCount > 99 ? "99+" : unreadCount}
                    </span>
                  ) : unreadCount === -1 ? (
                    <span
                      aria-label="有新消息"
                      className="absolute -right-1 -top-1 h-3.5 w-3.5 rounded-full border-2 border-m3-surface bg-m3-error"
                    />
                  ) : null}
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
                    {conv.last_message || "暂无消息"}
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

function ConversationHeader({
  name,
  onBack,
  peerDeviceId = null,
}: {
  name: string;
  onBack: () => void;
  /** 私聊对方设备 ID；非空（且已绑定，Live 会话才传）时显示语音/视频通话按钮。 */
  peerDeviceId?: number | null;
}) {
  const startCall = (media: "audio" | "video") => {
    if (peerDeviceId === null || peerDeviceId <= 0) return;
    window.dispatchEvent(
      new CustomEvent("jtlt-start-call", {
        detail: { peerDeviceId, peerName: name, media },
      }),
    );
  };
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
        <span className="ml-1 min-w-0 flex-1 truncate text-[18px] font-semibold text-m3-on-surface">
          {name}
        </span>
        {peerDeviceId !== null && peerDeviceId > 0 && (
          <>
            <button
              type="button"
              onClick={() => startCall("audio")}
              aria-label="语音通话"
              className="flex h-10 w-10 items-center justify-center rounded-full text-m3-primary hover:bg-m3-surface-variant"
            >
              <Phone className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => startCall("video")}
              aria-label="视频通话"
              className="flex h-10 w-10 items-center justify-center rounded-full text-m3-primary hover:bg-m3-surface-variant"
            >
              <Video className="h-6 w-6" />
            </button>
          </>
        )}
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
  const [readReceipts, setReadReceipts] = useState<ReadReceipt[] | null>(null);
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [loadingVoiceId, setLoadingVoiceId] = useState<number | null>(null);
  const [sendingMedia, setSendingMedia] = useState(false);
  const lastIdRef = useRef(0);
  const loadedRef = useRef(false);
  const markedReadRef = useRef(0);
  const bottomRef = useRef<HTMLDivElement>(null);
  const skipAutoScrollRef = useRef(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const voiceUrlCacheRef = useRef(new Map<number, string>());

  useEffect(
    () => () => {
      audioRef.current?.pause();
      for (const url of voiceUrlCacheRef.current.values()) URL.revokeObjectURL(url);
      voiceUrlCacheRef.current.clear();
    },
    [],
  );

  const markReadUpTo = (lastReadId: number) => {
    if (lastReadId <= 0 || lastReadId <= markedReadRef.current) return;
    markedReadRef.current = lastReadId;
    void api.markChatRead(target.peerDeviceId, lastReadId);
  };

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
    // 打开会话看到的最新消息即视为已读，同步给后端（对方才能看到"已读"）
    if (!prepend) markReadUpTo(lastIdRef.current);
  };

  useEffect(() => {
    let active = true;
    let inFlight = false;
    lastIdRef.current = 0;
    loadedRef.current = false;
    markedReadRef.current = 0;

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
        if (Array.isArray(data.read_receipts)) setReadReceipts(data.read_receipts);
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
    const { data, error } = await api.chatMessages(null, 50, target.peerDeviceId, oldestId);
    setLoadingOlder(false);
    if (!error && data?.ok && data.messages) {
      skipAutoScrollRef.current = true;
      setHasMore(Boolean(data.has_more));
      if (Array.isArray(data.read_receipts)) setReadReceipts(data.read_receipts);
      applyUpdate(data.messages, data.deleted_ids, true);
    } else {
      setNotice(chineseError(data, error, "加载历史消息失败"));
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
    setNotice(
      `${chineseError(data, error, "发送失败，请稍后重试")}，消息已保留在输入框`,
    );
    return false;
  };

  const sendAttachment = async (
    blob: Blob,
    name: string,
    kind: "image" | "voice",
    durationSec?: number,
  ) => {
    if (blob.size > MAX_ATTACHMENT_BYTES) {
      setNotice("文件太大了（最大 10MB），没发出去");
      return;
    }
    setSendingMedia(true);
    setNotice(kind === "image" ? "图片发送中…" : "语音发送中…");
    try {
      const up = await api.uploadChatAttachment(blob, name);
      const fileId = up.data?.file?.id;
      if (up.error || !up.data?.ok || !fileId) {
        setNotice(
          `${kind === "image" ? "图片" : "语音"}发送失败：${chineseError(up.data, up.error, "上传失败，请重试")}`,
        );
        return;
      }
      const sent = await api.sendChatAttachmentMessage({
        kind,
        fileId,
        durationSec: durationSec ?? null,
        toDeviceId: target.peerDeviceId,
      });
      if (!sent.error && sent.data?.ok && sent.data.message) {
        applyUpdate([sent.data.message]);
        setNotice(null);
      } else {
        setNotice(
          `${kind === "image" ? "图片" : "语音"}发送失败：${chineseError(sent.data, sent.error, "请稍后重试")}`,
        );
      }
    } finally {
      setSendingMedia(false);
    }
  };

  const sendVoice = async (recording: VoiceRecording) => {
    await sendAttachment(
      recording.blob,
      `voice-${Date.now()}.wav`,
      "voice",
      Math.max(1, Math.round(recording.durationSec)),
    );
  };

  const pickImage = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setNotice("只能发送图片文件");
      return;
    }
    void sendAttachment(file, file.name || `image-${Date.now()}`, "image");
  };

  const toggleVoice = async (msg: ChatMessageRow) => {
    if (playingId === msg.id) {
      audioRef.current?.pause();
      setPlayingId(null);
      return;
    }
    if (!msg.file_id) {
      setNotice("这条语音没有附件，可能已被删除");
      return;
    }
    audioRef.current?.pause();
    setPlayingId(null);
    let url = voiceUrlCacheRef.current.get(msg.id);
    if (!url) {
      setLoadingVoiceId(msg.id);
      const { blob, error } = await api.downloadChatAttachment(msg.file_id);
      setLoadingVoiceId(null);
      if (!blob) {
        setNotice(`语音加载失败：${chineseError(null, error, "请检查小主机连接")}`);
        return;
      }
      url = URL.createObjectURL(blob);
      voiceUrlCacheRef.current.set(msg.id, url);
    }
    const audio = new Audio(url);
    audioRef.current = audio;
    audio.onended = () => setPlayingId((cur) => (cur === msg.id ? null : cur));
    audio.onerror = () => {
      setPlayingId((cur) => (cur === msg.id ? null : cur));
      setNotice("语音播放失败，这条语音可能已损坏");
    };
    try {
      await audio.play();
      setPlayingId(msg.id);
    } catch {
      setNotice("语音播放失败，请再点一次");
    }
  };

  const deleteMessage = async (msg: ChatMessageRow) => {
    setPendingDelete(null);
    const { data, error } = await api.deleteChatMessage(msg.id);
    if (!error && data?.ok) {
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
      setNotice("已删除");
    } else if (!error && data?.error === "not_found") {
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
      setNotice("这条消息已经不存在了");
    } else if (!error && data?.error === "forbidden") {
      setNotice("删不了别人的消息（管理员可以删任何人的）");
    } else {
      setNotice(chineseError(data, error, "删除失败，小主机连不上"));
    }
  };

  const readStatusText = (msg: ChatMessageRow): string | null => {
    if (!readReceipts) return null; // 旧后端没回执时不瞎标未读
    if (target.peerDeviceId !== null) {
      const peer = readReceipts.find((r) => r.device_id === target.peerDeviceId);
      return peer && peer.last_read_id >= msg.id ? "已读" : "未读";
    }
    const count = readReceipts.filter(
      (r) => r.device_id !== myDeviceId && r.last_read_id >= msg.id,
    ).length;
    return count > 0 ? `${count}人已读` : "未读";
  };

  return (
    <div className="flex h-full flex-col">
      <ConversationHeader name={target.name} onBack={onBack} peerDeviceId={target.peerDeviceId} />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          pickImage(picked);
        }}
      />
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
            还没有消息，发第一条吧。可以发文字、图片（点输入框旁的图片按钮）和语音（切到语音按住说话）。
          </p>
        )}
        {messages.map((msg) => {
          const mine =
            myDeviceId !== 0 ? msg.device_id === myDeviceId : myName !== "" && msg.sender === myName;
          const kind = msg.kind ?? "text";
          const readText = mine && kind !== "call" ? readStatusText(msg) : null;
          return (
            <div
              key={msg.id}
              className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
            >
              {kind !== "call" && (
                <span className="text-[12px] text-m3-on-surface-variant">
                  {`${msg.sender} ${chatTime(msg.created_at)}`.trim()}
                </span>
              )}
              {kind === "call" ? (
                <div className="flex w-full flex-col items-center">
                  <span className="flex items-center gap-1.5 rounded-full bg-m3-surface-variant px-3 py-1.5 text-[13px] text-m3-on-surface-variant">
                    <Phone className="h-3.5 w-3.5 shrink-0" />
                    {msg.text || "通话记录"}
                  </span>
                  <span className="mt-0.5 text-[11px] text-m3-on-surface-variant">
                    {chatTime(msg.created_at)}
                  </span>
                </div>
              ) : kind === "image" && msg.file_id ? (
                <ChatImageBubble
                  fileId={msg.file_id}
                  fileName={msg.file_name ?? "图片"}
                  onPreview={(url) =>
                    setPreviewImage({ url, name: msg.file_name ?? "图片" })
                  }
                />
              ) : kind === "voice" ? (
                <button
                  type="button"
                  onClick={() => void toggleVoice(msg)}
                  aria-label={playingId === msg.id ? "暂停语音" : "播放语音"}
                  className={`mt-0.5 flex min-w-28 items-center gap-2 rounded-[10px] px-3 py-2 text-left text-[15px] ${
                    mine
                      ? "bg-m3-primary-container text-m3-on-primary-container"
                      : "bg-m3-surface-variant text-m3-on-surface"
                  }`}
                >
                  {playingId === msg.id ? (
                    <Pause className="h-4 w-4 shrink-0" />
                  ) : (
                    <Play className="h-4 w-4 shrink-0" />
                  )}
                  <span>
                    {loadingVoiceId === msg.id
                      ? "语音加载中…"
                      : playingId === msg.id
                        ? "正在播放…"
                        : `语音 ${msg.duration_sec ?? ""}${msg.duration_sec ? "″" : ""}`}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setPendingDelete(msg)}
                  className={`mt-0.5 max-w-[82%] break-words rounded-[10px] px-3 py-2 text-left text-[16px] ${
                    mine
                      ? "bg-m3-primary-container text-m3-on-primary-container"
                      : "bg-m3-surface-variant text-m3-on-surface"
                  }`}
                >
                  {msg.text || "[消息]"}
                </button>
              )}
              <span className="mt-0.5 flex items-center gap-2 text-[11px] text-m3-on-surface-variant">
                {readText && <span>{readText}</span>}
                {kind !== "text" && kind !== "call" && (
                  <button
                    type="button"
                    onClick={() => setPendingDelete(msg)}
                    className="text-m3-on-surface-variant underline-offset-2 hover:underline"
                  >
                    删除
                  </button>
                )}
              </span>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {previewImage && (
        <div
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-m3-on-surface/80 p-4"
          onClick={() => setPreviewImage(null)}
        >
          <img
            src={previewImage.url}
            alt={previewImage.name}
            className="max-h-[85%] max-w-full rounded-xl object-contain"
          />
          <p className="mt-3 text-[13px] text-m3-surface">点任意处关闭</p>
        </div>
      )}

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
        onSendVoice={sendVoice}
        onVoiceError={(msg) => setNotice(msg)}
        onPickImage={() => {
          if (sendingMedia) {
            setNotice("上一条还在发送中，请稍等");
            return;
          }
          imageInputRef.current?.click();
        }}
      />
    </div>
  );
}

function ChatImageBubble({
  fileId,
  fileName,
  onPreview,
}: {
  fileId: number;
  fileName: string;
  onPreview: (url: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setFailed(false);
    fromPrefs()
      .downloadChatAttachment(fileId)
      .then(({ blob }) => {
        if (!active) return;
        if (!blob) {
          setFailed(true);
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fileId, retryNonce]);

  if (failed) {
    return (
      <button
        type="button"
        onClick={() => setRetryNonce((n) => n + 1)}
        className="mt-0.5 rounded-[10px] bg-m3-surface-variant px-3 py-2 text-[14px] text-m3-on-surface-variant"
      >
        图片加载失败，点这里重试
      </button>
    );
  }
  if (!url) {
    return (
      <div className="mt-0.5 rounded-[10px] bg-m3-surface-variant px-3 py-6 text-[14px] text-m3-on-surface-variant">
        图片加载中…
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onPreview(url)}
      aria-label="放大查看图片"
      className="mt-0.5 block max-w-[70%] overflow-hidden rounded-[10px]"
    >
      <img src={url} alt={fileName} className="max-h-64 w-full object-cover" />
    </button>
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
        voiceEnabled={false}
        voiceDisabledHint="演示模式不能发语音，绑定小主机后就能按住说话发语音"
        onVoiceError={(msg) => setNotice(msg)}
        onPickImage={() => setNotice("演示模式不能发图片，绑定小主机后就能发送")}
      />
    </div>
  );
}
