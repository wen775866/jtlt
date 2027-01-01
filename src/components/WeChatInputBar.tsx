import { useState } from "react";
import { Keyboard, Mic } from "lucide-react";

interface WeChatInputBarProps {
  onSendText: (text: string) => void;
  onSendVoice: () => void;
}

export function WeChatInputBar({ onSendText, onSendVoice }: WeChatInputBarProps) {
  const [voiceMode, setVoiceMode] = useState(true);
  const [text, setText] = useState("");
  const [recording, setRecording] = useState(false);

  const handleSend = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    onSendText(trimmed);
    setText("");
  };

  return (
    <div className="w-full bg-m3-surface-container border-t border-m3-outline-variant/40 px-2 py-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setVoiceMode((v) => !v)}
          aria-label={voiceMode ? "切换到文本输入" : "切换到语音输入"}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-m3-on-surface hover:bg-m3-surface-variant transition-colors"
        >
          {voiceMode ? <Keyboard className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
        </button>

        {voiceMode ? (
          <>
            <button
              type="button"
              onPointerDown={() => setRecording(true)}
              onPointerUp={() => {
                if (recording) {
                  setRecording(false);
                  onSendVoice();
                }
              }}
              onPointerLeave={() => setRecording(false)}
              onPointerCancel={() => setRecording(false)}
              className={`h-12 flex-1 select-none rounded-lg text-[17px] font-semibold transition-colors ${
                recording
                  ? "bg-m3-primary-container text-m3-on-primary-container"
                  : "bg-m3-surface-variant text-m3-on-surface"
              }`}
            >
              {recording ? "松开 发送" : "按住 说话"}
            </button>
            <button
              type="button"
              aria-label="更多"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[22px] text-m3-primary hover:bg-m3-surface-variant"
            >
              ＋
            </button>
          </>
        ) : (
          <>
            <input
              type="text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder="发送消息"
              className="h-11 flex-1 rounded-md border border-m3-outline bg-transparent px-3 text-[15px] text-m3-on-surface placeholder:text-m3-on-surface-variant focus:border-m3-primary focus:outline-none"
            />
            <button
              type="button"
              onClick={handleSend}
              className="h-10 shrink-0 rounded-full bg-m3-primary px-5 text-sm font-medium text-m3-on-primary hover:opacity-90 transition-opacity"
            >
              发送
            </button>
          </>
        )}
      </div>
    </div>
  );
}
