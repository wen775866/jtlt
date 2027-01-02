import { useEffect, useRef, useState } from "react";
import { ImagePlus, Keyboard, Mic, Plus, X } from "lucide-react";
import {
  MAX_VOICE_SECONDS,
  MIN_VOICE_SECONDS,
  RecorderError,
  WavRecorder,
  type VoiceRecording,
} from "../api/wavRecorder";

interface QuickAction {
  label: string;
  onClick: () => void;
}

interface WeChatInputBarProps {
  onSendText: (text: string) => boolean | void | Promise<boolean | void>;
  /** 松开后回调录好的 WAV（16kHz 单声道 PCM16）。 */
  onSendVoice?: (recording: VoiceRecording) => void | Promise<void>;
  /** 录音失败/不可用时的中文提示；不传则在输入栏上方显示。 */
  onVoiceError?: (message: string) => void;
  /** false = 不录音，按下直接提示（如演示模式未绑定）。 */
  voiceEnabled?: boolean;
  voiceDisabledHint?: string;
  /** 发送图片入口（聊天页传，管家页不传）。 */
  onPickImage?: () => void;
  /** 外部填入文字（如语音识别结果），nonce 变化时生效并切回文字模式。 */
  prefill?: { text: string; nonce: number } | null;
  quickActions?: QuickAction[];
  placeholder?: string;
}

export function WeChatInputBar({
  onSendText,
  onSendVoice,
  onVoiceError,
  voiceEnabled = true,
  voiceDisabledHint = "语音暂不可用，先用文字输入",
  onPickImage,
  prefill = null,
  quickActions = [],
  placeholder = "发送消息",
}: WeChatInputBarProps) {
  const [voiceMode, setVoiceMode] = useState(false);
  const [text, setText] = useState("");
  const [recording, setRecording] = useState(false);
  const [recordSecs, setRecordSecs] = useState(0);
  const [sending, setSending] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  const recorderRef = useRef<WavRecorder | null>(null);
  const pressingRef = useRef(false);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const prefillNonceRef = useRef(0);

  const reportVoiceError = (message: string) => {
    if (onVoiceError) onVoiceError(message);
    else setLocalNotice(message);
  };

  useEffect(() => {
    if (prefill && prefill.nonce !== prefillNonceRef.current) {
      prefillNonceRef.current = prefill.nonce;
      setText(prefill.text);
      setVoiceMode(false);
    }
  }, [prefill]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pressingRef.current = false;
      if (timerRef.current) clearInterval(timerRef.current);
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      const ok = await onSendText(trimmed);
      if (ok !== false) setText("");
    } finally {
      setSending(false);
    }
  };

  const stopTimer = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const finishRecording = async (deliver: boolean) => {
    stopTimer();
    setRecording(false);
    setRecordSecs(0);
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (!recorder) return;
    if (!deliver) {
      recorder.cancel();
      return;
    }
    const result = await recorder.stop();
    if (!result || result.durationSec < MIN_VOICE_SECONDS) {
      reportVoiceError("说话时间太短，请按住多说一会儿再松开");
      return;
    }
    await onSendVoice?.(result);
  };

  const startVoice = async () => {
    if (recording || startingRef.current) return;
    if (!voiceEnabled || !onSendVoice) {
      reportVoiceError(voiceDisabledHint);
      return;
    }
    setLocalNotice(null);
    pressingRef.current = true;
    startingRef.current = true;
    const recorder = new WavRecorder();
    recorderRef.current = recorder;
    try {
      await recorder.start();
    } catch (e) {
      startingRef.current = false;
      recorderRef.current = null;
      pressingRef.current = false;
      reportVoiceError(
        e instanceof RecorderError ? e.message : "录音启动失败，请检查麦克风后重试",
      );
      return;
    }
    startingRef.current = false;
    if (!mountedRef.current || !pressingRef.current) {
      // 还在等麦克风权限时已经松手或离开页面：立即释放，不提示误报
      recorderRef.current = null;
      recorder.cancel();
      if (mountedRef.current) reportVoiceError("说话时间太短，请按住多说一会儿再松开");
      return;
    }
    setRecording(true);
    setRecordSecs(0);
    stopTimer();
    timerRef.current = setInterval(() => {
      const secs = recorder.elapsedSec;
      setRecordSecs(Math.min(MAX_VOICE_SECONDS, Math.ceil(secs)));
      if (secs >= MAX_VOICE_SECONDS) {
        pressingRef.current = false;
        void finishRecording(true);
      }
    }, 100);
  };

  const stopVoice = () => {
    if (!pressingRef.current && !recording) return;
    pressingRef.current = false;
    if (recording) void finishRecording(true);
    // 还在启动中（等权限）时只清 pressingRef，startVoice 里会丢弃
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

      {localNotice && (
        <p className="mb-1.5 px-1 text-[13px] text-m3-error">{localNotice}</p>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            if (recording) void finishRecording(false);
            pressingRef.current = false;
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
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.setPointerCapture?.(e.pointerId);
              void startVoice();
            }}
            onPointerUp={stopVoice}
            onPointerCancel={() => {
              pressingRef.current = false;
              if (recording) void finishRecording(false);
            }}
            onLostPointerCapture={() => {
              if (pressingRef.current || recording) stopVoice();
            }}
            onContextMenu={(e) => e.preventDefault()}
            className={`h-11 flex-1 touch-none select-none rounded-lg text-[16px] font-semibold transition-colors ${
              recording
                ? "bg-m3-primary text-m3-on-primary"
                : "bg-m3-surface-variant text-m3-on-surface"
            }`}
          >
            {recording
              ? `正在录音 ${recordSecs} 秒 · 松开结束（最长 ${MAX_VOICE_SECONDS} 秒）`
              : "按住 说话"}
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

        {onPickImage && (
          <button
            type="button"
            onClick={onPickImage}
            aria-label="发送图片"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-m3-primary hover:bg-m3-surface-variant"
          >
            <ImagePlus className="h-5 w-5" />
          </button>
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
