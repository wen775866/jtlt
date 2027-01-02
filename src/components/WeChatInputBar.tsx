import { useState } from "react";
import { Keyboard, Mic, Plus, X } from "lucide-react";

interface QuickAction {
  label: string;
  onClick: () => void;
}

interface WeChatInputBarProps {
  onSendText: (text: string) => boolean | void | Promise<boolean | void>;
  onSendVoice?: (note?: string) => void;
  quickActions?: QuickAction[];
  placeholder?: string;
}

export function WeChatInputBar({
  onSendText,
  onSendVoice,
  quickActions = [],
  placeholder = "发送消息",
}: WeChatInputBarProps) {
  // 默认停在文字输入模式，避免在语音未完全离线接入前多点一次切换
  const [voiceMode, setVoiceMode] = useState(false);
  const [text, setText] = useState("");
  const [recording, setRecording] = useState(false);
  const [sending, setSending] = useState(false);
  const [showMore, setShowMore] = useState(false);

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      const ok = await onSendText(trimmed);
      // 发送明确返回 false 时保留输入框文字，方便重试
      if (ok !== false) {
        setText("");
      }
    } finally {
      setSending(false);
    }
  };

  // 不用浏览器 SpeechRecognition：Chrome 下音频会发到厂商云端转写，
  // 与「数据只存家里、不经第三方」的承诺矛盾。后端离线 ASR 接口已可选接通，
  // 客户端录音接好之前，语音按钮明确提示待接通，不假装录音。
  const startVoice = () => {
    onSendVoice?.("离线语音待接通（不用云端识别，保护隐私），先用文字输入");
    setVoiceMode(false);
  };

  const stopVoice = () => {
    setRecording(false);
  };

  return (
    <div className="w-full shrink-0 border-t border-m3-outline-variant/40 bg-m3-surface-container px-2 py-2">
      {showMore && quickActions.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2 px-1">
          {quickActions.map((act) => (
            <button
              key={act.label}
              type="button"
              onClick={() => {
                setShowMore(false);
                act.onClick();
              }}
              className="rounded-lg border border-m3-outline-variant bg-m3-surface-container-low px-3 py-2 text-[13px] font-medium text-m3-on-surface hover:bg-m3-primary-container/50"
            >
              {act.label}
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setVoiceMode((v) => !v);
            setShowMore(false);
          }}
          aria-label={voiceMode ? "切换到文本输入" : "切换到语音输入"}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-m3-on-surface transition-colors hover:bg-m3-surface-variant"
        >
          {voiceMode ? <Keyboard className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
        </button>

        {voiceMode ? (
          <button
            type="button"
            onPointerDown={startVoice}
            onPointerUp={stopVoice}
            onPointerCancel={stopVoice}
            className={`h-11 flex-1 select-none rounded-lg text-[16px] font-semibold transition-colors ${
              recording
                ? "bg-m3-primary-container text-m3-on-primary-container"
                : "bg-m3-surface-variant text-m3-on-surface"
            }`}
          >
            {recording ? "正在听… 松开结束" : "按住 说话"}
          </button>
        ) : (
          <>
            <input
              type="text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={placeholder}
              className="h-11 flex-1 rounded-md border border-m3-outline bg-transparent px-3 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
            />
            <button
              type="button"
              disabled={sending || !text.trim()}
              onClick={() => void handleSend()}
              className="h-10 shrink-0 rounded-full bg-m3-primary px-4 text-sm font-medium text-m3-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {sending ? "发送中" : "发送"}
            </button>
          </>
        )}

        {quickActions.length > 0 && (
          <button
            type="button"
            onClick={() => setShowMore((s) => !s)}
            aria-label={showMore ? "收起快捷操作" : "展开快捷操作"}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-m3-primary hover:bg-m3-surface-variant"
          >
            {showMore ? <X className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
          </button>
        )}
      </div>
    </div>
  );
}
