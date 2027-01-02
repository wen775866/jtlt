/**
 * 可选离线语音转文字（ASR）：sherpa-onnx + paraformer-zh-small int8。
 *
 * 设计取舍（低配小主机 / Termux 优先）：
 * - 引擎 sherpa-onnx-node 是原生包，不进默认依赖：没装引擎或没配模型时
 *   接口明确返回 503「待接通」，绝不假装识别成功，默认部署保持纯 JS。
 * - 管理员想启用时手动两步：① 在代码目录 `npm install sherpa-onnx-node`
 *   ② 下载模型包 sherpa-onnx-paraformer-zh-small-2024-03-09（model.int8.onnx
 *   约 79MB + tokens.txt），把 ASR_MODEL_DIR 指向模型目录后重启后端。
 * - 内存账：2 线程峰值约 173MB（2026-12-17 本机实测，合成语音样本），
 *   2GB 机器可用；识别串行排队，避免多路并发把小主机内存打爆。
 * - 只接受 16kHz 单声道/双声道 PCM16 WAV（base64），最长 20 秒，
 *   提醒一句话足够；采样率不对明确报错，不静默乱识别。
 */
import fs from "node:fs";
import path from "node:path";

export const ASR_MAX_SECONDS = 20;
export const ASR_SAMPLE_RATE = 16000;

export interface AsrStatus {
  /** 引擎包与模型都就绪、可以识别 */
  ready: boolean;
  engine_installed: boolean;
  model_configured: boolean;
  model_files_ok: boolean;
  /** 未就绪时给管理员看的原因；就绪时为空字符串 */
  reason: string;
}

export class AsrError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function modelFiles(modelDir: string): { model: string; tokens: string } {
  return {
    model: path.join(modelDir, "model.int8.onnx"),
    tokens: path.join(modelDir, "tokens.txt"),
  };
}

let enginePromise: Promise<any | null> | null = null;

/** 动态加载可选引擎；没装返回 null，不抛错、不影响后端启动。 */
function loadEngine(): Promise<any | null> {
  if (!enginePromise) {
    const specifier = "sherpa-onnx-node";
    enginePromise = import(specifier)
      .then((mod) => mod?.default ?? mod)
      .catch(() => null);
  }
  return enginePromise;
}

export async function asrStatus(modelDir: string): Promise<AsrStatus> {
  const engine = await loadEngine();
  const engineInstalled = Boolean(engine?.OfflineRecognizer);
  const modelConfigured = Boolean(modelDir);
  let modelFilesOk = false;
  if (modelConfigured) {
    const { model, tokens } = modelFiles(modelDir);
    modelFilesOk = fs.existsSync(model) && fs.existsSync(tokens);
  }
  let reason = "";
  if (!engineInstalled) {
    reason =
      "未安装离线语音引擎：在代码目录执行 npm install sherpa-onnx-node 后重启后端";
  } else if (!modelConfigured) {
    reason =
      "未配置语音模型：设置 ASR_MODEL_DIR 指向 paraformer-zh-small int8 模型目录后重启后端";
  } else if (!modelFilesOk) {
    reason =
      "ASR_MODEL_DIR 里缺少 model.int8.onnx 或 tokens.txt，请检查模型目录";
  }
  return {
    ready: engineInstalled && modelFilesOk,
    engine_installed: engineInstalled,
    model_configured: modelConfigured,
    model_files_ok: modelFilesOk,
    reason,
  };
}

/** 解析 PCM16 WAV，返回单声道 Float32 采样；格式不对抛 AsrError(400)。 */
export function parseWavPcm16(buf: Buffer): {
  samples: Float32Array;
  sampleRate: number;
} {
  const bad = (msg: string) => new AsrError(400, "invalid_audio", msg);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw bad("不是有效的 WAV 音频");
  }
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLength = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (chunkId === "fmt ") {
      if (chunkSize < 16 || chunkStart + 16 > buf.length) throw bad("WAV fmt 块损坏");
      audioFormat = buf.readUInt16LE(chunkStart);
      channels = buf.readUInt16LE(chunkStart + 2);
      sampleRate = buf.readUInt32LE(chunkStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (chunkId === "data") {
      dataStart = chunkStart;
      dataLength = Math.min(chunkSize, buf.length - chunkStart);
      break;
    }
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }
  if (dataStart < 0) throw bad("WAV 里没有音频数据");
  if (audioFormat !== 1 || bitsPerSample !== 16) {
    throw bad("只支持 PCM16 WAV，请录制时选 16 位 PCM");
  }
  if (channels !== 1 && channels !== 2) throw bad("只支持单声道或双声道 WAV");
  if (sampleRate !== ASR_SAMPLE_RATE) {
    throw new AsrError(
      400,
      "unsupported_sample_rate",
      `只支持 ${ASR_SAMPLE_RATE}Hz 采样率，收到 ${sampleRate}Hz`,
    );
  }
  const frameCount = Math.floor(dataLength / (2 * channels));
  if (frameCount === 0) throw bad("音频为空");
  if (frameCount > ASR_SAMPLE_RATE * ASR_MAX_SECONDS) {
    throw new AsrError(
      400,
      "audio_too_long",
      `语音最长 ${ASR_MAX_SECONDS} 秒，请分段说`,
    );
  }
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      sum += buf.readInt16LE(dataStart + (i * channels + ch) * 2);
    }
    samples[i] = sum / channels / 32768;
  }
  return { samples, sampleRate };
}

let recognizer: any = null;
let queue: Promise<unknown> = Promise.resolve();

/**
 * 转写一段 WAV。未就绪抛 503（带原因），音频格式问题抛 400。
 * 串行排队：低配机器一次只识别一路。
 */
export async function transcribeWav(
  modelDir: string,
  wav: Buffer,
): Promise<{ text: string }> {
  const status = await asrStatus(modelDir);
  if (!status.ready) {
    throw new AsrError(503, "asr_not_ready", status.reason || "语音识别待接通，先用文字输入");
  }
  const { samples, sampleRate } = parseWavPcm16(wav);
  const run = async () => {
    const engine = await loadEngine();
    if (!recognizer) {
      const { model, tokens } = modelFiles(modelDir);
      recognizer = new engine.OfflineRecognizer({
        featConfig: { sampleRate: ASR_SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          paraformer: { model },
          tokens,
          numThreads: 2,
          provider: "cpu",
          debug: false,
        },
      });
    }
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate });
    recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    return { text: String(result?.text ?? "").trim() };
  };
  const task = queue.then(run, run);
  queue = task.catch(() => undefined);
  return task;
}
