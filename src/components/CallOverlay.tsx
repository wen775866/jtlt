import { useEffect, useRef, useState } from "react";
import { Mic, MicOff, Phone, PhoneOff, SwitchCamera, Video, VideoOff, Volume2, X } from "lucide-react";
import {
  chineseError,
  fromPrefs,
  loadPrefs,
  type CallEvent,
  type CallMedia,
  type CallRow,
} from "../api/butlerApi";

/**
 * 全局语音/视频通话浮层（App 挂载一份）。
 * - 已绑定时后台长轮询 /api/calls/events 收来电与信令；
 * - 私聊页通过 window CustomEvent "jtlt-start-call" 发起通话；
 * - WebRTC 媒体直连，offer/answer/ICE 经后端 signal 转发。
 */

const SECURE_CONTEXT_MSG =
  "浏览器限制：局域网 http 下不能用摄像头/麦克风，请用 APK 打开，或给后端配 https/localhost 访问";
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const GAIN_LEVELS = [1, 1.8, 2.6] as const;
const GAIN_STORAGE_KEY = "jtlt_call_gain_v1";

function loadInitialGain(): number {
  try {
    const saved = Number(localStorage.getItem(GAIN_STORAGE_KEY));
    if (saved === 1 || saved === 1.8 || saved === 2.6) return saved;
  } catch {
    // ignore
  }
  return 1.8;
}

type Phase = "idle" | "incoming" | "outgoing" | "connecting" | "active" | "ended";
type Direction = "in" | "out";

interface CallUi {
  phase: Phase;
  direction: Direction | null;
  peerName: string;
  media: CallMedia;
  status: string;
  elapsedSec: number;
  muted: boolean;
  cameraOff: boolean;
  facing: "user" | "environment";
  busy: boolean;
  playBlocked: boolean;
  hasRemoteVideo: boolean;
}

const INITIAL_UI: CallUi = {
  phase: "idle",
  direction: null,
  peerName: "",
  media: "audio",
  status: "",
  elapsedSec: 0,
  muted: false,
  cameraOff: false,
  facing: "user",
  busy: false,
  playBlocked: false,
  hasRemoteVideo: false,
};

interface StartCallDetail {
  peerDeviceId: number;
  peerName: string;
  media: CallMedia;
}

function mediaLabel(media: CallMedia): string {
  return media === "video" ? "视频通话" : "语音通话";
}

function formatElapsed(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 局域网 http（非 localhost）下浏览器不给 mediaDevices，必须明确提示而不是假装能打。 */
function mediaDevicesAvailable(): boolean {
  return Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia);
}

function parsePayloadObject(payload: unknown): Record<string, unknown> | null {
  if (typeof payload === "string") {
    try {
      const parsed: unknown = JSON.parse(payload);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
}

function normalizeIceServers(raw: unknown): RTCIceServer[] {
  if (!Array.isArray(raw)) return [];
  const out: RTCIceServer[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item) {
      out.push({ urls: item });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const urls = obj.urls ?? obj.url;
      if (typeof urls === "string" || Array.isArray(urls)) {
        const server: RTCIceServer = { urls: urls as string | string[] };
        if (typeof obj.username === "string") server.username = obj.username;
        if (typeof obj.credential === "string") server.credential = obj.credential;
        out.push(server);
      }
    }
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function CallOverlay({ bindingVersion = 0 }: { bindingVersion?: number }) {
  const [ui, setUiState] = useState<CallUi>(INITIAL_UI);
  const [toast, setToast] = useState<string | null>(null);
  const [audioFallback, setAudioFallback] = useState<{
    peerDeviceId: number;
    peerName: string;
    message: string;
  } | null>(null);
  const [localVersion, setLocalVersion] = useState(0);
  const [remoteVersion, setRemoteVersion] = useState(0);
  const [gainLevel, setGainLevel] = useState<number>(loadInitialGain);
  const gainLevelRef = useRef<number>(gainLevel);

  const uiRef = useRef<CallUi>(INITIAL_UI);
  const callRef = useRef<CallRow | null>(null);
  const directionRef = useRef<Direction | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const pendingOfferRef = useRef<unknown>(null);
  /** 信令先于来电事件到达时按通话 id 暂存，成为当前通话后回放。 */
  const stashedSignalsRef = useRef(new Map<string, CallEvent[]>());
  const remoteDescSetRef = useRef(false);
  const iceServersRef = useRef<RTCIceServer[] | null>(null);
  const seqRef = useRef(0);
  const answeredAtRef = useRef<number | null>(null);
  const facingRef = useRef<"user" | "environment">("user");

  const startingRef = useRef(false);
  const acceptingRef = useRef(false);
  const hangingRef = useRef(false);
  const answeringRef = useRef(false);
  const switchingCameraRef = useRef(false);
  const mediaGenRef = useRef(0);

  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const ringTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const endedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const notificationRef = useRef<Notification | null>(null);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const boostRef = useRef<{
    ctx: AudioContext;
    source: MediaStreamAudioSourceNode;
    comp: DynamicsCompressorNode;
    gain: GainNode;
    trackIds: string;
  } | null>(null);

  const patchUi = (patch: Partial<CallUi>) => {
    uiRef.current = { ...uiRef.current, ...patch };
    setUiState(uiRef.current);
  };

  const showToast = (text: string, ms = 4500) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(text);
    toastTimerRef.current = setTimeout(() => setToast(null), ms);
  };

  // ---------- 铃声 / 通知 ----------

  const stopRingtone = () => {
    if (ringTimerRef.current) {
      clearInterval(ringTimerRef.current);
      ringTimerRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    try {
      navigator.vibrate?.(0);
    } catch {
      // ignore
    }
    if (notificationRef.current) {
      try {
        notificationRef.current.close();
      } catch {
        // ignore
      }
      notificationRef.current = null;
    }
  };

  const startRingtone = (call: CallRow) => {
    stopRingtone();
    const beep = () => {
      try {
        if (!audioCtxRef.current) {
          const Ctor =
            window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext;
          if (!Ctor) return;
          audioCtxRef.current = new Ctor();
        }
        const ctx = audioCtxRef.current;
        void ctx.resume().catch(() => undefined);
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = 880;
        const now = ctx.currentTime;
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.18, now + 0.03);
        gain.gain.setValueAtTime(0.18, now + 0.35);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.5);
      } catch {
        // 无手势时 AudioContext 可能被浏览器挂起，靠通知/震动兜底
      }
      try {
        navigator.vibrate?.([250, 120, 250]);
      } catch {
        // ignore
      }
    };
    beep();
    ringTimerRef.current = setInterval(beep, 1800);

    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        const n = new Notification(`${call.caller_name} 邀请你${mediaLabel(call.media)}`, {
          body: "点开页面接听",
          tag: `jtlt-call-${call.id}`,
        });
        n.onclick = () => {
          window.focus();
          n.close();
        };
        notificationRef.current = n;
      } catch {
        // ignore notification errors on restricted browsers
      }
    }
  };

  // ---------- 计时 / 心跳 ----------

  const stopCallTimers = () => {
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
    if (elapsedTimerRef.current) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
  };

  const startElapsed = (answeredAt?: string | null) => {
    if (elapsedTimerRef.current) return;
    const parsed = answeredAt ? Date.parse(answeredAt) : NaN;
    answeredAtRef.current = Number.isFinite(parsed) ? parsed : Date.now();
    const tick = () => {
      if (answeredAtRef.current !== null) {
        patchUi({ elapsedSec: Math.floor((Date.now() - answeredAtRef.current) / 1000) });
      }
    };
    tick();
    elapsedTimerRef.current = setInterval(tick, 1000);
  };

  const startHeartbeat = (callId: string) => {
    if (heartbeatTimerRef.current) return;
    heartbeatTimerRef.current = setInterval(() => {
      if (callRef.current?.id !== callId) return;
      void fromPrefs()
        .callAction(callId, "heartbeat")
        .then(({ data }) => {
          if (callRef.current?.id !== callId) return;
          if (data?.call?.state === "ended") {
            finishCall(statusFromEnded(data.call));
          }
        })
        .catch(() => undefined);
    }, 10_000);
  };

  // ---------- 资源清理 / 状态收尾 ----------

  const teardownBoost = () => {
    const b = boostRef.current;
    boostRef.current = null;
    if (b) {
      try {
        b.source.disconnect();
        b.comp.disconnect();
        b.gain.disconnect();
        void b.ctx.close().catch(() => undefined);
      } catch {
        // ignore
      }
    }
    for (const el of [remoteVideoRef.current, remoteAudioRef.current]) {
      if (el) {
        el.muted = false;
        el.volume = 1;
      }
    }
  };

  const applyBoost = (stream: MediaStream | null, targetEl: HTMLMediaElement | null) => {
    if (!stream || !targetEl) return;
    targetEl.volume = 1;
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      targetEl.muted = false;
      return;
    }
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) {
      targetEl.muted = false;
      return;
    }
    const trackIds = audioTracks.map((t) => t.id).join(",");
    const current = boostRef.current;
    if (current && current.trackIds === trackIds) {
      try {
        current.gain.gain.value = gainLevelRef.current;
        if (current.ctx.state === "suspended") {
          void current.ctx.resume().catch(() => undefined);
        }
        targetEl.muted = current.ctx.state === "running";
      } catch {
        targetEl.muted = false;
      }
      return;
    }
    teardownBoost();
    try {
      const ctx = new Ctor();
      const source = ctx.createMediaStreamSource(new MediaStream(audioTracks));
      // 软限幅压缩：抬高轻声同时防止大声破音
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 18;
      comp.ratio.value = 8;
      comp.attack.value = 0.003;
      comp.release.value = 0.15;
      const gain = ctx.createGain();
      gain.gain.value = gainLevelRef.current;
      source.connect(comp).connect(gain).connect(ctx.destination);
      const syncMuted = () => {
        const elNow =
          uiRef.current.media === "video" ? remoteVideoRef.current : remoteAudioRef.current;
        if (elNow && boostRef.current?.ctx === ctx) {
          elNow.muted = ctx.state === "running";
        }
      };
      ctx.onstatechange = syncMuted;
      boostRef.current = { ctx, source, comp, gain, trackIds };
      if (ctx.state === "suspended") {
        void ctx
          .resume()
          .then(syncMuted)
          .catch(() => {
            targetEl.muted = false;
          });
      }
      syncMuted();
    } catch {
      teardownBoost();
    }
  };

  const teardownMedia = () => {
    mediaGenRef.current += 1;
    stopRingtone();
    stopCallTimers();
    teardownBoost();
    if (pcRef.current) {
      pcRef.current.ontrack = null;
      pcRef.current.onicecandidate = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.oniceconnectionstatechange = null;
      try {
        pcRef.current.close();
      } catch {
        // ignore
      }
      pcRef.current = null;
    }
    for (const stream of [localStreamRef.current, remoteStreamRef.current]) {
      stopStream(stream);
    }
    for (const el of [localVideoRef.current, remoteVideoRef.current, remoteAudioRef.current]) {
      if (el) {
        try {
          el.pause();
        } catch {
          // ignore
        }
        el.srcObject = null;
      }
    }
    localStreamRef.current = null;
    remoteStreamRef.current = null;
    pendingIceRef.current = [];
    pendingOfferRef.current = null;
    remoteDescSetRef.current = false;
    answeredAtRef.current = null;
  };

  const resetIdle = () => {
    if (endedTimerRef.current) {
      clearTimeout(endedTimerRef.current);
      endedTimerRef.current = null;
    }
    callRef.current = null;
    directionRef.current = null;
    uiRef.current = INITIAL_UI;
    setUiState(INITIAL_UI);
  };

  /** 结束当前通话：停媒体/关 pc，浮层短暂显示结束原因后自动收起。 */
  const finishCall = (statusText: string) => {
    if (!callRef.current && uiRef.current.phase === "idle") return;
    if (uiRef.current.phase === "ended") return;
    teardownMedia();
    callRef.current = null;
    directionRef.current = null;
    patchUi({ phase: "ended", status: statusText, busy: false, playBlocked: false });
    if (endedTimerRef.current) clearTimeout(endedTimerRef.current);
    endedTimerRef.current = setTimeout(resetIdle, 2600);
  };

  const statusFromEnded = (call: CallRow): string => {
    const reason = (call.end_reason ?? "").toLowerCase();
    if (reason.includes("reject") || reason.includes("busy")) {
      return directionRef.current === "out" ? "对方已拒绝" : "已拒绝";
    }
    if (reason.includes("cancel")) {
      return directionRef.current === "in" ? "对方已取消" : "已取消";
    }
    if (reason.includes("timeout") || reason.includes("no_answer")) return "未接听超时";
    if (call.answered_at || (call.duration_sec ?? 0) > 0) return "对方已挂断";
    return "通话已结束";
  };

  // ---------- 媒体与 PeerConnection ----------

  const mediaErrorText = (
    device: "mic" | "cam" | "both",
    err: unknown,
  ): string => {
    const name = err instanceof DOMException ? err.name : "";
    const isBusy = name === "NotReadableError" || name === "AbortError";
    const isDenied = name === "NotAllowedError" || name === "SecurityError";
    const isMissing = name === "NotFoundError" || name === "OverconstrainedError";

    if (device === "cam") {
      if (isDenied) {
        return "麦克风正常，但摄像头权限被拒绝，请在浏览器地址栏允许摄像头后重试，或改打语音通话";
      }
      if (isMissing) {
        return "麦克风正常，但没找到可用的摄像头，请检查设备或改打语音通话";
      }
      if (isBusy) {
        return "麦克风正常，但摄像头打不开（可能正被其他应用/网页占用，或摄像头开关被关闭），请关掉占用它的应用后重试，或改打语音通话";
      }
      return "麦克风正常，但打不开摄像头，请检查设备后重试，或改打语音通话";
    }
    if (device === "mic") {
      if (isDenied) return "麦克风权限被拒绝，请在浏览器地址栏允许权限后重试";
      if (isMissing) return "没找到可用的麦克风";
      if (isBusy) return "麦克风打不开，可能被其他应用/标签页占用、被系统禁用或蓝牙耳机异常，请检查后重试";
      return "打不开麦克风，请检查浏览器权限后重试";
    }
    if (isDenied) return "摄像头/麦克风权限被拒绝，请在浏览器地址栏允许权限后重试";
    if (isMissing) return "没找到可用的摄像头或麦克风";
    if (isBusy) return "摄像头/麦克风打不开，可能正被其他应用/标签页占用或被系统禁用，请检查后重试";
    return "打不开摄像头/麦克风，请检查浏览器权限后重试";
  };

  const stopStream = (stream: MediaStream | null) => {
    stream?.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  };

  const acquireMedia = async (media: CallMedia): Promise<MediaStream> => {
    if (!mediaDevicesAvailable()) throw new Error(SECURE_CONTEXT_MSG);
    const gen = ++mediaGenRef.current;
    const isStale = () => gen !== mediaGenRef.current;
    const audioPref: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    const isRetryable = (e: unknown) => {
      const name = e instanceof DOMException ? e.name : "";
      return (
        name === "NotReadableError" ||
        name === "AbortError" ||
        name === "OverconstrainedError"
      );
    };
    const openAudioStream = async (): Promise<MediaStream> => {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: audioPref, video: false });
      } catch (e) {
        if (!isRetryable(e)) throw e;
      }
      await sleep(200);
      if (isStale()) throw new DOMException("Aborted", "AbortError");
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch (e2) {
        if (!isRetryable(e2) || !navigator.mediaDevices.enumerateDevices) throw e2;
        let lastErr: unknown = e2;
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          for (const d of devices) {
            if (isStale()) throw new DOMException("Aborted", "AbortError");
            if (d.kind !== "audioinput" || !d.deviceId || d.deviceId === "default") continue;
            try {
              return await navigator.mediaDevices.getUserMedia({
                audio: { deviceId: { exact: d.deviceId } },
                video: false,
              });
            } catch (de) {
              lastErr = de;
            }
          }
        } catch (enumErr) {
          if (enumErr instanceof DOMException && enumErr.name === "AbortError" && isStale()) {
            throw enumErr;
          }
        }
        throw lastErr;
      }
    };
    const finishStream = (stream: MediaStream): MediaStream => {
      if (isStale()) {
        stopStream(stream);
        throw new Error("通话已取消");
      }
      localStreamRef.current = stream;
      facingRef.current = "user";
      patchUi({ muted: false, cameraOff: false, facing: "user" });
      setLocalVersion((v) => v + 1);
      return stream;
    };

    if (media === "audio") {
      try {
        return finishStream(await openAudioStream());
      } catch (e) {
        if (isStale()) throw new Error("通话已取消");
        throw new Error(mediaErrorText("mic", e));
      }
    }

    // 1) 首选带清晰度与前置约束的音视频同时采集
    try {
      return finishStream(
        await navigator.mediaDevices.getUserMedia({
          audio: audioPref,
          video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
        }),
      );
    } catch (e) {
      if (isStale()) throw new Error("通话已取消");
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw new Error(mediaErrorText("both", e));
      }
    }

    // 2) 放宽视频约束后短延迟重试（兼容刚释放硬件或不支持 720p/facingMode 的驱动）
    await sleep(250);
    if (isStale()) throw new Error("通话已取消");
    try {
      return finishStream(
        await navigator.mediaDevices.getUserMedia({ audio: audioPref, video: true }),
      );
    } catch (e) {
      if (isStale()) throw new Error("通话已取消");
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw new Error(mediaErrorText("both", e));
      }
    }

    // 3) 分步采集：稍等让上一步彻底释放后，先开麦克风（含备用设备回退）再开摄像头
    await sleep(200);
    if (isStale()) throw new Error("通话已取消");
    let audioStream: MediaStream;
    try {
      audioStream = await openAudioStream();
    } catch (micErr) {
      if (isStale()) throw new Error("通话已取消");
      throw new Error(mediaErrorText("mic", micErr));
    }
    if (isStale()) {
      stopStream(audioStream);
      throw new Error("通话已取消");
    }

    try {
      const videoStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      if (isStale()) {
        stopStream(audioStream);
        stopStream(videoStream);
        throw new Error("通话已取消");
      }
      const combined = new MediaStream([
        ...audioStream.getTracks(),
        ...videoStream.getTracks(),
      ]);
      return finishStream(combined);
    } catch (camErr) {
      stopStream(audioStream);
      if (isStale()) throw new Error("通话已取消");
      const err = new Error(mediaErrorText("cam", camErr)) as Error & { cameraOnly?: boolean };
      err.cameraOnly = true;
      throw err;
    }
  };

  const getIceServers = async (): Promise<RTCIceServer[]> => {
    if (iceServersRef.current) return iceServersRef.current;
    try {
      const { data, error } = await fromPrefs().callConfig();
      const servers = !error && data?.ok ? normalizeIceServers(data.ice_servers) : [];
      if (servers.length > 0) {
        iceServersRef.current = servers;
        return servers;
      }
    } catch {
      // 拿不到配置就用默认 STUN，不缓存，下次通话再试
    }
    return DEFAULT_ICE_SERVERS;
  };

  const sendSignal = async (
    callId: string,
    kind: "offer" | "answer" | "ice",
    payload: unknown,
  ): Promise<boolean> => {
    const api = fromPrefs();
    let result = await api.callSignal(callId, kind, payload);
    if ((result.error || result.data?.ok !== true) && kind === "ice") {
      await sleep(800);
      result = await api.callSignal(callId, kind, payload);
    }
    return !result.error && result.data?.ok === true;
  };

  const flushPendingIce = async () => {
    const pc = pcRef.current;
    if (!pc || !remoteDescSetRef.current) return;
    const queued = pendingIceRef.current;
    pendingIceRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // 单个候选失败不影响其余候选
      }
    }
  };

  const setupPeerConnection = async (callId: string): Promise<RTCPeerConnection> => {
    const iceServers = await getIceServers();
    const pc = new RTCPeerConnection({ iceServers });
    pcRef.current = pc;
    remoteStreamRef.current = new MediaStream();
    remoteDescSetRef.current = false;

    pc.ontrack = (event) => {
      if (callRef.current?.id !== callId) return;
      const remote = remoteStreamRef.current ?? new MediaStream();
      remoteStreamRef.current = remote;
      for (const track of event.streams[0]?.getTracks() ?? [event.track]) {
        if (!remote.getTracks().some((t) => t.id === track.id)) remote.addTrack(track);
        if (track.kind === "video") {
          const sync = () => {
            if (callRef.current?.id === callId) {
              patchUi({ hasRemoteVideo: !track.muted && track.readyState === "live" });
            }
          };
          track.onunmute = sync;
          track.onmute = sync;
          track.onended = sync;
          sync();
        }
      }
      setRemoteVersion((v) => v + 1);
    };
    pc.onicecandidate = (event) => {
      if (!event.candidate || callRef.current?.id !== callId) return;
      void sendSignal(callId, "ice", event.candidate.toJSON());
    };
    const onState = () => {
      if (callRef.current?.id !== callId) return;
      const phase = uiRef.current.phase;
      if (phase !== "connecting" && phase !== "active" && phase !== "outgoing") return;
      if (pc.connectionState === "connected" || pc.iceConnectionState === "connected") {
        patchUi({ phase: "active", status: "已接通" });
      } else if (
        pc.connectionState === "disconnected" ||
        pc.iceConnectionState === "disconnected"
      ) {
        if (phase === "active") patchUi({ status: "连接中断，正在恢复…" });
      } else if (pc.connectionState === "failed" || pc.iceConnectionState === "failed") {
        patchUi({ status: "连接失败，请挂断后重试" });
        showToast("网络连接失败（ICE 不通），请挂断后重试", 6000);
      }
    };
    pc.onconnectionstatechange = onState;
    pc.oniceconnectionstatechange = onState;

    const local = localStreamRef.current;
    if (local) {
      for (const track of local.getTracks()) pc.addTrack(track, local);
    }
    return pc;
  };

  const handleOffer = async (callId: string, payload: unknown) => {
    const pc = pcRef.current;
    if (!pc || answeringRef.current) {
      pendingOfferRef.current = payload;
      return;
    }
    const obj = parsePayloadObject(payload);
    if (!obj || typeof obj.sdp !== "string") return;
    answeringRef.current = true;
    try {
      await pc.setRemoteDescription({ type: "offer", sdp: obj.sdp });
      remoteDescSetRef.current = true;
      await flushPendingIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const ok = await sendSignal(callId, "answer", pc.localDescription?.toJSON());
      if (!ok && callRef.current?.id === callId) {
        showToast("接听信令发送失败，请挂断后让对方重打", 6000);
      }
    } catch {
      if (callRef.current?.id === callId) showToast("处理对方的连接请求失败，请挂断重试", 6000);
    } finally {
      answeringRef.current = false;
    }
  };

  const handleSignal = async (event: CallEvent) => {
    const signal = event.signal;
    if (!signal) return;
    const callId = event.call.id;
    if (callRef.current?.id !== callId) {
      // 还没成为当前通话（或已结束）：未结束的先暂存，回放时再处理
      if (event.call.state !== "ended") {
        const map = stashedSignalsRef.current;
        if (!map.has(callId) && map.size >= 32) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
        const list = map.get(callId) ?? [];
        if (list.length < 64) list.push(event);
        map.set(callId, list);
      }
      return;
    }
    if (signal.kind === "ice") {
      const obj = parsePayloadObject(signal.payload);
      if (!obj || typeof obj.candidate !== "string") return;
      const candidate: RTCIceCandidateInit = {
        candidate: obj.candidate,
        sdpMid: typeof obj.sdpMid === "string" ? obj.sdpMid : null,
        sdpMLineIndex: typeof obj.sdpMLineIndex === "number" ? obj.sdpMLineIndex : null,
        usernameFragment:
          typeof obj.usernameFragment === "string" ? obj.usernameFragment : null,
      };
      const pc = pcRef.current;
      if (pc && remoteDescSetRef.current) {
        try {
          await pc.addIceCandidate(candidate);
        } catch {
          // ignore stale candidates
        }
      } else {
        pendingIceRef.current.push(candidate);
      }
    } else if (signal.kind === "offer") {
      if (directionRef.current !== "in") return;
      if (pcRef.current && uiRef.current.phase !== "incoming") {
        await handleOffer(callId, signal.payload);
      } else {
        // 还在响铃：先缓存，接听取到媒体后再回 answer
        pendingOfferRef.current = signal.payload;
      }
    } else if (signal.kind === "answer") {
      const pc = pcRef.current;
      const obj = parsePayloadObject(signal.payload);
      if (!pc || !obj || typeof obj.sdp !== "string" || remoteDescSetRef.current) return;
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: obj.sdp });
        remoteDescSetRef.current = true;
        await flushPendingIce();
      } catch {
        showToast("处理对方的接听信令失败，请挂断重试", 6000);
      }
    }
  };

  const replayStashedSignals = async (callId: string) => {
    const list = stashedSignalsRef.current.get(callId);
    if (!list || list.length === 0) return;
    stashedSignalsRef.current.delete(callId);
    for (const event of list) await handleSignal(event);
  };

  const setCurrentCall = (call: CallRow, direction: Direction, phase: Phase, status: string) => {
    if (endedTimerRef.current) {
      clearTimeout(endedTimerRef.current);
      endedTimerRef.current = null;
    }
    callRef.current = call;
    directionRef.current = direction;
    patchUi({
      phase,
      direction,
      peerName: direction === "in" ? call.caller_name : call.callee_name,
      media: call.media,
      status,
      elapsedSec: 0,
      busy: false,
      playBlocked: false,
      hasRemoteVideo: false,
    });
  };

  // ---------- 发起 / 接听 / 挂断 ----------

  const startCall = async (detail: StartCallDetail) => {
    if (!detail || typeof detail.peerDeviceId !== "number" || detail.peerDeviceId <= 0) return;
    const media: CallMedia = detail.media === "video" ? "video" : "audio";
    if (callRef.current || startingRef.current || acceptingRef.current) {
      showToast("正在通话中，不能同时打另一通");
      return;
    }
    if (!fromPrefs().isBound) {
      showToast("还没绑定小主机，去「设置」绑定后再打");
      return;
    }
    if (!mediaDevicesAvailable()) {
      showToast(SECURE_CONTEXT_MSG, 7000);
      return;
    }
    if (uiRef.current.phase === "ended") resetIdle();
    setAudioFallback(null);
    startingRef.current = true;
    let createdCallId: string | null = null;
    try {
      await acquireMedia(media);
      if (callRef.current) {
        // 取媒体期间有来电进来：让来电优先
        teardownMedia();
        showToast("有来电进来，这通先不打了");
        return;
      }
      const { data, error } = await fromPrefs().createCall(detail.peerDeviceId, media);
      const call = data?.call;
      if (error || data?.ok !== true || !call) {
        teardownMedia();
        showToast(
          data?.error === "call_busy"
            ? "对方正在通话中（忙线），稍后再打"
            : chineseError(data, error, "发起通话失败，请稍后重试"),
          6000,
        );
        return;
      }
      createdCallId = call.id;
      // 后端 callee_name 为准，缺失时用聊天页传来的名字兜底
      setCurrentCall(
        { ...call, callee_name: call.callee_name || detail.peerName },
        "out",
        "outgoing",
        "正在呼叫…",
      );
      await replayStashedSignals(call.id);
      const pc = await setupPeerConnection(call.id);
      if ((callRef.current as CallRow | null)?.id !== call.id) return; // 已被对方拒接/取消
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if ((callRef.current as CallRow | null)?.id !== call.id) return;
      const ok = await sendSignal(call.id, "offer", pc.localDescription?.toJSON());
      if (!ok && (callRef.current as CallRow | null)?.id === call.id) {
        showToast("呼叫信令发送失败，已取消这通电话", 6000);
        void fromPrefs().callAction(call.id, "cancel");
        finishCall("呼叫失败");
      }
    } catch (e) {
      teardownMedia();
      if (createdCallId !== null && (callRef.current as CallRow | null)?.id === createdCallId) {
        void fromPrefs().callAction(createdCallId, "cancel");
        finishCall("呼叫失败");
      }
      const msg = e instanceof Error ? e.message : "发起通话失败，请稍后重试";
      if (
        media === "video" &&
        createdCallId === null &&
        e instanceof Error &&
        (e as Error & { cameraOnly?: boolean }).cameraOnly
      ) {
        setAudioFallback({
          peerDeviceId: detail.peerDeviceId,
          peerName: detail.peerName,
          message: msg,
        });
      } else {
        showToast(msg, 7500);
      }
    } finally {
      startingRef.current = false;
    }
  };

  const handleIncoming = async (call: CallRow) => {
    if (call.state !== "ringing") return;
    if (callRef.current?.id === call.id) {
      callRef.current = call;
      return;
    }
    if (callRef.current || startingRef.current || acceptingRef.current) {
      void fromPrefs().callAction(call.id, "reject");
      showToast(`正在通话中，已自动拒接 ${call.caller_name} 的来电（忙线）`, 6000);
      return;
    }
    if (!mediaDevicesAvailable()) {
      void fromPrefs().callAction(call.id, "reject");
      showToast(SECURE_CONTEXT_MSG, 7000);
      return;
    }
    setCurrentCall(call, "in", "incoming", `邀请你${mediaLabel(call.media)}`);
    startRingtone(call);
    await replayStashedSignals(call.id);
  };

  const acceptCall = async () => {
    const call = callRef.current;
    if (!call || uiRef.current.phase !== "incoming" || acceptingRef.current) return;
    if (!mediaDevicesAvailable()) {
      void fromPrefs().callAction(call.id, "reject");
      finishCall("已自动拒接");
      showToast(SECURE_CONTEXT_MSG, 7000);
      return;
    }
    acceptingRef.current = true;
    patchUi({ busy: true, status: "正在接听…" });
    stopRingtone();
    try {
      // 先取媒体、建 pc，再 accept，最后用缓存的 offer 回 answer
      await acquireMedia(call.media);
      if (callRef.current?.id !== call.id) {
        teardownMedia();
        return;
      }
      await setupPeerConnection(call.id);
      const { data, error } = await fromPrefs().callAction(call.id, "accept");
      if (error || data?.ok !== true) {
        const gone =
          data?.error === "call_not_found" || data?.error === "invalid_call_state";
        finishCall(gone ? "对方已取消" : "接听失败");
        showToast(chineseError(data, error, "接听失败，请让对方重打"), 6000);
        return;
      }
      if (callRef.current?.id !== call.id) return;
      callRef.current = data.call ?? { ...call, state: "active" };
      patchUi({ phase: "connecting", status: "连接中…", busy: false });
      startHeartbeat(call.id);
      startElapsed(data.call?.answered_at);
      if (pendingOfferRef.current) {
        const offer = pendingOfferRef.current;
        pendingOfferRef.current = null;
        await handleOffer(call.id, offer);
      }
      await flushPendingIce();
    } catch (e) {
      // 权限被拒等：自动拒接，别让对方一直响铃
      void fromPrefs().callAction(call.id, "reject");
      finishCall("已拒绝");
      showToast(e instanceof Error ? e.message : "接听失败，请重试", 7000);
    } finally {
      acceptingRef.current = false;
      if (callRef.current?.id === call.id) patchUi({ busy: false });
    }
  };

  const rejectOrHangup = async () => {
    const call = callRef.current;
    if (!call) {
      resetIdle();
      return;
    }
    if (hangingRef.current) return;
    hangingRef.current = true;
    const phase = uiRef.current.phase;
    const action =
      call.state === "active" || phase === "connecting" || phase === "active"
        ? "hangup"
        : directionRef.current === "in"
          ? "reject"
          : "cancel";
    const statusText =
      action === "reject" ? "已拒绝" : action === "cancel" ? "已取消" : "已挂断";
    finishCall(statusText);
    try {
      const { error } = await fromPrefs().callAction(call.id, action);
      if (error) showToast("挂断通知没发出去，对方可能稍后才收到", 6000);
    } finally {
      hangingRef.current = false;
    }
  };

  // ---------- 事件处理 ----------

  const handleCallEvent = async (event: CallEvent) => {
    const call = event.call;
    if (!call || typeof call.id !== "string" || !call.id) return;
    switch (event.type) {
      case "incoming":
        await handleIncoming(call);
        return;
      case "signal":
        await handleSignal(event);
        return;
      case "accepted": {
        if (callRef.current?.id !== call.id) return;
        callRef.current = call;
        stopRingtone();
        const connected =
          pcRef.current?.connectionState === "connected" ||
          pcRef.current?.iceConnectionState === "connected";
        patchUi({
          phase: connected ? "active" : "connecting",
          status: connected ? "已接通" : "连接中…",
        });
        startHeartbeat(call.id);
        startElapsed(call.answered_at);
        return;
      }
      case "rejected":
        stashedSignalsRef.current.delete(call.id);
        if (callRef.current?.id === call.id) {
          finishCall(directionRef.current === "out" ? "对方已拒绝" : "已拒绝");
        }
        return;
      case "cancelled":
        stashedSignalsRef.current.delete(call.id);
        if (callRef.current?.id === call.id) {
          finishCall(directionRef.current === "in" ? "对方已取消" : "已取消");
        }
        return;
      case "timeout":
        stashedSignalsRef.current.delete(call.id);
        if (callRef.current?.id === call.id) finishCall("未接听超时");
        return;
      case "ended":
        stashedSignalsRef.current.delete(call.id);
        if (callRef.current?.id === call.id) finishCall(statusFromEnded(call));
        return;
      default:
        return;
    }
  };

  // ---------- 长轮询（绑定变化重置；未绑定不轮询） ----------

  const prevBindingRef = useRef(bindingVersion);
  useEffect(() => {
    const api = fromPrefs();
    if (prevBindingRef.current !== bindingVersion) {
      prevBindingRef.current = bindingVersion;
      teardownMedia();
      resetIdle();
      seqRef.current = 0;
      iceServersRef.current = null;
      stashedSignalsRef.current.clear();
    }
    if (!api.isBound) return;
    let cancelled = false;
    const loop = async () => {
      while (!cancelled) {
        try {
          const { data, error } = await fromPrefs().callEvents(seqRef.current, 20_000);
          if (cancelled) return;
          if (error || data?.ok !== true) {
            await sleep(3000);
            continue;
          }
          const events = Array.isArray(data.events) ? data.events : [];
          for (const event of events) {
            if (cancelled) return;
            if (typeof event.seq === "number" && event.seq > seqRef.current) {
              seqRef.current = event.seq;
            }
            try {
              await handleCallEvent(event);
            } catch {
              // 单个事件处理失败不拖垮长轮询
            }
          }
          if (typeof data.next_seq === "number") {
            if (data.next_seq > seqRef.current) {
              seqRef.current = data.next_seq;
            } else if (data.next_seq < seqRef.current && events.length === 0) {
              // 后端重启后 seq 回退：跟随后端，避免永远收不到新事件
              seqRef.current = data.next_seq;
            }
          }
          // 事件漏掉时用 active_call 兜底恢复响铃来电（同 id 已在处理则跳过）
          const active = data.active_call;
          if (
            active &&
            active.state === "ringing" &&
            active.callee_device_id === loadPrefs().device_id &&
            callRef.current?.id !== active.id
          ) {
            await handleIncoming(active);
          }
        } catch {
          if (!cancelled) await sleep(3000);
        }
      }
    };
    void loop();
    return () => {
      cancelled = true;
    };
    // handleCallEvent/handleIncoming 只读 refs，闭包首帧版本即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingVersion]);

  // ---------- 发起入口（聊天页按钮）与卸载清理 ----------

  const startCallRef = useRef(startCall);
  useEffect(() => {
    startCallRef.current = startCall;
  });

  useEffect(() => {
    const onStart = (e: Event) => {
      const detail = (e as CustomEvent<StartCallDetail>).detail;
      void startCallRef.current(detail);
    };
    window.addEventListener("jtlt-start-call", onStart);
    return () => window.removeEventListener("jtlt-start-call", onStart);
  }, []);

  useEffect(
    () => () => {
      teardownMedia();
      if (endedTimerRef.current) clearTimeout(endedTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    },
    // teardownMedia 只读 refs，卸载时执行一次即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // ---------- 音视频元素绑定 ----------

  useEffect(() => {
    const el = localVideoRef.current;
    const stream = localStreamRef.current;
    if (el && stream && el.srcObject !== stream) {
      el.srcObject = stream;
      void el.play().catch(() => undefined);
    }
  }, [ui.phase, ui.media, localVersion]);

  useEffect(() => {
    const stream = remoteStreamRef.current;
    if (!stream) return;
    const el = ui.media === "video" ? remoteVideoRef.current : remoteAudioRef.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    el.volume = 1;
    el
      .play()
      .then(() => {
        if (uiRef.current.playBlocked) patchUi({ playBlocked: false });
      })
      .catch(() => patchUi({ playBlocked: true }));
    applyBoost(stream, el);
    // patchUi 只读 refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.phase, ui.media, remoteVersion]);

  // ---------- 通话中控制 ----------

  const toggleMute = () => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    patchUi({ muted: !track.enabled });
  };

  const toggleCamera = () => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    patchUi({ cameraOff: !track.enabled });
  };

  const cycleGain = () => {
    const idx = GAIN_LEVELS.indexOf(gainLevelRef.current as (typeof GAIN_LEVELS)[number]);
    const next = GAIN_LEVELS[(idx + 1) % GAIN_LEVELS.length];
    gainLevelRef.current = next;
    setGainLevel(next);
    try {
      localStorage.setItem(GAIN_STORAGE_KEY, String(next));
    } catch {
      // ignore
    }
    const el = uiRef.current.media === "video" ? remoteVideoRef.current : remoteAudioRef.current;
    applyBoost(remoteStreamRef.current, el);
  };

  const switchCamera = async () => {
    const stream = localStreamRef.current;
    const oldTrack = stream?.getVideoTracks()[0];
    if (!stream || !oldTrack || switchingCameraRef.current) return;
    if (!mediaDevicesAvailable()) {
      showToast(SECURE_CONTEXT_MSG, 7000);
      return;
    }
    switchingCameraRef.current = true;
    const prevFacing = facingRef.current;
    const nextFacing = prevFacing === "user" ? "environment" : "user";
    const openFacing = async (facing: "user" | "environment"): Promise<MediaStream> => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { exact: facing } },
        });
      } catch (err) {
        const name = err instanceof DOMException ? err.name : "";
        if (name === "OverconstrainedError") {
          return navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: facing },
          });
        }
        throw err;
      }
    };
    const applyTrack = async (newTrack: MediaStreamTrack, nextF: "user" | "environment") => {
      newTrack.enabled = !uiRef.current.cameraOff;
      const sender = pcRef.current
        ?.getSenders()
        .find((s) => s.track?.kind === "video");
      if (sender) await sender.replaceTrack(newTrack);
      for (const t of stream.getVideoTracks()) {
        if (t !== newTrack) {
          stream.removeTrack(t);
          t.stop();
        }
      }
      stream.addTrack(newTrack);
      facingRef.current = nextF;
      patchUi({ facing: nextF });
      setLocalVersion((v) => v + 1);
    };
    try {
      let next: MediaStream;
      try {
        next = await openFacing(nextFacing);
      } catch (err) {
        const name = err instanceof DOMException ? err.name : "";
        if (name !== "NotReadableError" && name !== "AbortError") throw err;
        // 部分手机前后摄不能同时开启：先释放旧摄像头再短延迟重开
        oldTrack.stop();
        stream.removeTrack(oldTrack);
        await sleep(200);
        try {
          next = await openFacing(nextFacing);
        } catch (err2) {
          // 切换失败尝试恢复原摄像头，尽量不中断视频
          try {
            const restored = await openFacing(prevFacing);
            const rt = restored.getVideoTracks()[0];
            if (rt) await applyTrack(rt, prevFacing);
          } catch {
            // ignore restore failure
          }
          throw err2;
        }
      }
      const newTrack = next.getVideoTracks()[0];
      if (!newTrack) {
        stopStream(next);
        throw new Error("no_track");
      }
      await applyTrack(newTrack, nextFacing);
    } catch {
      showToast(
        nextFacing === "environment"
          ? "切换到后置摄像头失败，这台设备可能没有后置摄像头"
          : "切换到前置摄像头失败，请重试",
        6000,
      );
    } finally {
      switchingCameraRef.current = false;
    }
  };

  const tryPlayRemote = () => {
    const el = ui.media === "video" ? remoteVideoRef.current : remoteAudioRef.current;
    void el
      ?.play()
      .then(() => patchUi({ playBlocked: false }))
      .catch(() => undefined);
    applyBoost(remoteStreamRef.current, el);
  };

  // ---------- 渲染 ----------

  if (ui.phase === "idle" && !toast && !audioFallback) return null;

  const inCall = ui.phase === "outgoing" || ui.phase === "connecting" || ui.phase === "active";
  const showElapsed =
    ui.phase === "connecting" || ui.phase === "active" || (ui.phase === "ended" && ui.elapsedSec > 0);

  return (
    <>
      {audioFallback && (
        <div className="fixed inset-x-0 top-4 z-[75] flex justify-center px-4">
          <div className="flex w-full max-w-md flex-col gap-3 rounded-2xl bg-m3-on-surface p-4 text-m3-surface shadow-2xl">
            <p className="text-[14px] leading-relaxed">{audioFallback.message}</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAudioFallback(null)}
                className="rounded-full bg-white/15 px-4 py-1.5 text-[13px] font-medium text-white"
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = audioFallback;
                  setAudioFallback(null);
                  void startCall({
                    peerDeviceId: target.peerDeviceId,
                    peerName: target.peerName,
                    media: "audio",
                  });
                }}
                className="rounded-full bg-green-600 px-4 py-1.5 text-[13px] font-medium text-white"
              >
                改打语音通话
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="pointer-events-none fixed inset-x-0 top-4 z-[70] flex justify-center px-4">
          <p className="max-w-md rounded-2xl bg-m3-on-surface px-4 py-2.5 text-center text-[14px] leading-snug text-m3-surface shadow-xl">
            {toast}
          </p>
        </div>
      )}

      {ui.phase !== "idle" && (
        <div className="fixed inset-0 z-[60] flex justify-center bg-[#0e0a14]">
          <div className="relative flex h-full w-full max-w-md flex-col overflow-hidden bg-[linear-gradient(180deg,#281d3a_0%,#17121f_52%,#0e0a14_100%)] text-white">
            {ui.media === "video" && inCall && (
              <video
                ref={remoteVideoRef}
                autoPlay
                playsInline
                className="absolute inset-0 h-full w-full object-cover"
              />
            )}
            {ui.media === "audio" && inCall && (
              <audio ref={remoteAudioRef} autoPlay className="hidden" />
            )}
            {ui.media === "video" && inCall && (
              <video
                ref={localVideoRef}
                autoPlay
                playsInline
                muted
                className={`absolute right-4 top-4 z-10 aspect-[3/4] w-24 rounded-xl border border-white/40 object-cover shadow-lg ${
                  ui.facing === "user" ? "-scale-x-100" : ""
                } ${ui.cameraOff ? "hidden" : ""}`}
              />
            )}

            {ui.phase === "incoming" && (
              <div className="relative z-10 pt-10 text-center text-[15px] font-medium text-white/70">
                {ui.media === "video" ? "视频来电" : "语音来电"}
              </div>
            )}

            <div className="relative z-10 flex flex-1 flex-col items-center justify-center px-6 text-center">
              {!(ui.media === "video" && ui.phase === "active" && ui.hasRemoteVideo) && (
                <>
                  <div className="relative flex h-44 w-44 items-center justify-center">
                    {ui.phase === "incoming" && (
                      <>
                        <span
                          aria-hidden="true"
                          className="absolute h-28 w-28 rounded-full border-2 border-violet-300/45 motion-safe:animate-ping [animation-duration:2.2s]"
                        />
                        <span
                          aria-hidden="true"
                          className="absolute h-36 w-36 rounded-full border border-violet-300/20"
                        />
                      </>
                    )}
                    <div className="relative flex h-28 w-28 items-center justify-center rounded-full border-2 border-white/20 bg-[linear-gradient(135deg,#7c5cbf,#5b4396)] text-[44px] font-semibold text-white shadow-xl">
                      {ui.peerName.slice(0, 1) || "?"}
                    </div>
                  </div>
                  <div className="mt-4 max-w-full truncate text-[30px] font-semibold tracking-tight">
                    {ui.peerName}
                  </div>
                </>
              )}
              {ui.phase === "incoming" ? (
                <div className="mt-2 text-[16px] text-white/72">
                  {ui.status || `邀请你${mediaLabel(ui.media)}`}
                </div>
              ) : (
                <div className="mt-2 rounded-full bg-black/35 px-3 py-1 text-[14px] text-white/90 tabular-nums">
                  {mediaLabel(ui.media)} · {ui.status}
                  {showElapsed ? ` · ${formatElapsed(ui.elapsedSec)}` : ""}
                </div>
              )}
              {ui.playBlocked && inCall && (
                <button
                  type="button"
                  onClick={tryPlayRemote}
                  className="mt-4 rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary"
                >
                  点这里开启声音
                </button>
              )}
            </div>

            <div
              className={`relative z-10 flex items-end pb-14 pt-4 ${
                ui.phase === "incoming"
                  ? "w-full justify-evenly px-6"
                  : "justify-center gap-3 px-4 sm:gap-5 sm:px-6"
              }`}
            >
              {ui.phase === "incoming" ? (
                <>
                  <div className="flex flex-col items-center gap-3">
                    <button
                      type="button"
                      aria-label="拒接"
                      disabled={ui.busy}
                      onClick={() => void rejectOrHangup()}
                      className="flex h-[76px] w-[76px] items-center justify-center rounded-full bg-[#dc2626] text-white shadow-xl transition-transform active:scale-95 disabled:opacity-50"
                    >
                      <PhoneOff className="h-8 w-8" />
                    </button>
                    <span className="text-[15px] font-medium text-white/90">拒接</span>
                  </div>
                  <div className="flex flex-col items-center gap-3">
                    <button
                      type="button"
                      aria-label="接听"
                      disabled={ui.busy}
                      onClick={() => void acceptCall()}
                      className="flex h-[76px] w-[76px] items-center justify-center rounded-full bg-[#16a34a] text-white shadow-xl transition-transform active:scale-95 disabled:opacity-50"
                    >
                      {ui.media === "video" ? (
                        <Video className="h-8 w-8" />
                      ) : (
                        <Phone className="h-8 w-8" />
                      )}
                    </button>
                    <span className="text-[15px] font-medium text-white/90">接听</span>
                  </div>
                </>
              ) : ui.phase === "ended" ? (
                <button
                  type="button"
                  onClick={resetIdle}
                  className="flex items-center gap-2 rounded-full bg-white/15 px-6 py-3 text-sm font-medium text-white"
                >
                  <X className="h-4 w-4" />
                  关闭
                </button>
              ) : (
                <>
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={ui.muted ? "取消静音" : "静音"}
                      onClick={toggleMute}
                      className={`flex h-12 w-12 items-center justify-center rounded-full shadow-lg sm:h-14 sm:w-14 ${
                        ui.muted ? "bg-white text-[#17121f]" : "bg-white/15 text-white"
                      }`}
                    >
                      {ui.muted ? <MicOff className="h-5 w-5 sm:h-6 sm:w-6" /> : <Mic className="h-5 w-5 sm:h-6 sm:w-6" />}
                    </button>
                    <span className="text-[11px] text-white/80 sm:text-[12px]">
                      {ui.muted ? "已静音" : "静音"}
                    </span>
                  </div>
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      aria-label="切换音量放大"
                      onClick={cycleGain}
                      className={`flex h-12 w-12 items-center justify-center rounded-full shadow-lg sm:h-14 sm:w-14 ${
                        gainLevel > 1 ? "bg-white text-[#17121f]" : "bg-white/15 text-white"
                      }`}
                    >
                      <Volume2 className="h-5 w-5 sm:h-6 sm:w-6" />
                    </button>
                    <span className="text-[11px] text-white/80 sm:text-[12px]">
                      {gainLevel === 1 ? "音量100%" : `放大${Math.round(gainLevel * 100)}%`}
                    </span>
                  </div>
                  {ui.media === "video" && (
                    <>
                      <div className="flex flex-col items-center gap-1.5">
                        <button
                          type="button"
                          aria-label={ui.cameraOff ? "打开摄像头" : "关摄像头"}
                          onClick={toggleCamera}
                          className={`flex h-12 w-12 items-center justify-center rounded-full shadow-lg sm:h-14 sm:w-14 ${
                            ui.cameraOff ? "bg-white text-[#17121f]" : "bg-white/15 text-white"
                          }`}
                        >
                          {ui.cameraOff ? (
                            <VideoOff className="h-5 w-5 sm:h-6 sm:w-6" />
                          ) : (
                            <Video className="h-5 w-5 sm:h-6 sm:w-6" />
                          )}
                        </button>
                        <span className="text-[11px] text-white/80 sm:text-[12px]">
                          {ui.cameraOff ? "已关摄" : "关摄"}
                        </span>
                      </div>
                      <div className="flex flex-col items-center gap-1.5">
                        <button
                          type="button"
                          aria-label="切换前后摄像头"
                          onClick={() => void switchCamera()}
                          className="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white shadow-lg sm:h-14 sm:w-14"
                        >
                          <SwitchCamera className="h-5 w-5 sm:h-6 sm:w-6" />
                        </button>
                        <span className="text-[11px] text-white/80 sm:text-[12px]">切镜头</span>
                      </div>
                    </>
                  )}
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      aria-label="挂断"
                      onClick={() => void rejectOrHangup()}
                      className="flex h-14 w-14 items-center justify-center rounded-full bg-m3-error text-white shadow-lg sm:h-16 sm:w-16"
                    >
                      <PhoneOff className="h-6 w-6 sm:h-7 sm:w-7" />
                    </button>
                    <span className="text-[11px] text-white/80 sm:text-[12px]">挂断</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
