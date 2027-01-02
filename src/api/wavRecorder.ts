/**
 * 浏览器录音 → 16kHz 单声道 PCM16 WAV。
 * 后端 ASR 只收 WAV，所以不用 MediaRecorder（多为 webm/opus），
 * 改用 Web Audio 采集原始采样、重采样后自己编码 WAV。
 */

export const MAX_VOICE_SECONDS = 20;
export const MIN_VOICE_SECONDS = 0.5;
const TARGET_SAMPLE_RATE = 16000;

export interface VoiceRecording {
  blob: Blob;
  durationSec: number;
}

/** 录音失败时抛出的错误，message 已是可直接展示的中文。 */
export class RecorderError extends Error {}

function friendlyMicError(e: unknown): RecorderError {
  const name = e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new RecorderError("麦克风权限被拒绝，请在浏览器设置里允许本站使用麦克风后再试");
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new RecorderError("没找到可用的麦克风，请检查设备后重试");
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return new RecorderError(
      "麦克风打不开，可能被其他应用/标签页占用、被系统禁用或蓝牙耳机异常，请检查后重试",
    );
  }
  return new RecorderError("录音启动失败，请检查麦克风后重试");
}

function isRetryableMicError(e: unknown): boolean {
  const name = e instanceof Error ? e.name : "";
  return (
    name === "NotReadableError" ||
    name === "AbortError" ||
    name === "OverconstrainedError"
  );
}

function stopMediaStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => {
    try {
      t.stop();
    } catch {
      // ignore
    }
  });
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openMicWithFallback(preferred: MediaTrackConstraints): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: preferred });
  } catch (e) {
    if (!isRetryableMicError(e)) throw e;
  }
  await waitMs(200);
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e2) {
    if (!isRetryableMicError(e2) || !navigator.mediaDevices.enumerateDevices) throw e2;
    let lastErr: unknown = e2;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const d of devices) {
        if (d.kind !== "audioinput" || !d.deviceId || d.deviceId === "default") continue;
        try {
          return await navigator.mediaDevices.getUserMedia({
            audio: { deviceId: { exact: d.deviceId } },
          });
        } catch (de) {
          lastErr = de;
        }
      }
    } catch {
      // enumerateDevices 失败时抛出原始错误
    }
    throw lastErr;
  }
}

export function recorderSupportError(): string | null {
  if (typeof window === "undefined") return "当前环境不支持录音";
  if (!window.isSecureContext) {
    return "当前页面不是安全连接，浏览器不让用麦克风。请用 https 或 localhost 打开本页后再录音，先用文字输入";
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return "当前浏览器不支持录音，请换个浏览器或先用文字输入";
  }
  const AC =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return "当前浏览器不支持录音，请换个浏览器或先用文字输入";
  return null;
}

export class WavRecorder {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];
  private inputSampleRate = TARGET_SAMPLE_RATE;
  private startedAt = 0;
  private cancelled = false;

  get recording(): boolean {
    return this.ctx !== null;
  }

  get elapsedSec(): number {
    return this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0;
  }

  async start(): Promise<void> {
    const unsupported = recorderSupportError();
    if (unsupported) throw new RecorderError(unsupported);
    if (this.recording) return;
    this.cancelled = false;

    let stream: MediaStream;
    try {
      stream = await openMicWithFallback({
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
      });
    } catch (e) {
      if (this.cancelled) return;
      throw friendlyMicError(e);
    }

    // 等待权限/打开设备期间已被取消或卸载：立即释放麦克风，绝不泄漏占用
    if (this.cancelled) {
      stopMediaStream(stream);
      return;
    }

    let ctx: AudioContext | null = null;
    try {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AC();
      if (ctx.state === "suspended") await ctx.resume();
      if (this.cancelled) {
        stopMediaStream(stream);
        void ctx.close().catch(() => undefined);
        return;
      }
      const source = ctx.createMediaStreamSource(stream);
      // ScriptProcessor 兼容性最好；4096 帧一包，20 秒上限下开销可忽略
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this.chunks = [];
      processor.onaudioprocess = (ev) => {
        const data = ev.inputBuffer.getChannelData(0);
        this.chunks.push(new Float32Array(data));
      };
      source.connect(processor);
      processor.connect(mute);
      mute.connect(ctx.destination);
      this.stream = stream;
      this.ctx = ctx;
      this.source = source;
      this.processor = processor;
      this.inputSampleRate = ctx.sampleRate || TARGET_SAMPLE_RATE;
      this.startedAt = Date.now();
    } catch (e) {
      stopMediaStream(stream);
      if (ctx) void ctx.close().catch(() => undefined);
      throw e instanceof RecorderError ? e : new RecorderError("录音启动失败，请检查麦克风后重试");
    }
  }

  /** 结束录音并返回 WAV；没在录时返回 null。 */
  async stop(): Promise<VoiceRecording | null> {
    this.cancelled = true;
    if (!this.ctx) return null;
    const chunks = this.chunks;
    const inputRate = this.inputSampleRate;
    this.teardown();
    const merged = mergeChunks(chunks);
    const durationSec = merged.length / inputRate;
    const pcm = resampleLinear(merged, inputRate, TARGET_SAMPLE_RATE);
    return { blob: encodeWavPcm16(pcm, TARGET_SAMPLE_RATE), durationSec };
  }

  cancel(): void {
    this.cancelled = true;
    this.chunks = [];
    this.teardown();
  }

  private teardown(): void {
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // ignore
      }
      this.processor = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // ignore
      }
      this.source = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
    this.startedAt = 0;
  }
}

function mergeChunks(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

function encodeWavPcm16(samples: Float32Array, sampleRate: number): Blob {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt 块大小
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 位深
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** Blob → base64（不带 data: 前缀），ASR 接口用。 */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new RecorderError("录音读取失败，请重新录一遍"));
    reader.readAsDataURL(blob);
  });
}
