"""语音转文字接口预留：sherpa-onnx + paraformer-zh-small int8。

模型路径用环境变量 ASR_MODEL_DIR 配置（目录内含 model.int8.onnx 与 tokens.txt）。
无模型/无库时返回明确错误，不假装成功。实测：模型79MB，峰值内存173MB，
2线程RTF 0.06-0.09，提醒句8/8全对（合成语音，真人需确认卡兜底）。
"""
import os

MODEL_DIR = os.environ.get("ASR_MODEL_DIR", "")
_cached_model_dir = None
_cached_recognizer = None


def _get_recognizer(model_dir, model, tokens):
    global _cached_model_dir, _cached_recognizer
    import sherpa_onnx
    if _cached_recognizer is None or _cached_model_dir != model_dir:
        _cached_recognizer = sherpa_onnx.OfflineRecognizer.from_paraformer(
            paraformer=model, tokens=tokens, num_threads=2)
        _cached_model_dir = model_dir
    return _cached_recognizer


def transcribe(audio_path):
    if not MODEL_DIR or not os.path.isdir(MODEL_DIR):
        return {"ok": False, "error": "model_not_configured",
                "message": "未配置语音模型：请设置 ASR_MODEL_DIR 指向 paraformer-zh-small int8 模型目录"}
    model = os.path.join(MODEL_DIR, "model.int8.onnx")
    tokens = os.path.join(MODEL_DIR, "tokens.txt")
    if not (os.path.isfile(model) and os.path.isfile(tokens)):
        return {"ok": False, "error": "model_files_missing",
                "message": "模型目录缺少 model.int8.onnx 或 tokens.txt"}
    if not os.path.isfile(audio_path):
        return {"ok": False, "error": "audio_not_found", "message": "音频文件不存在"}
    try:
        recognizer = _get_recognizer(MODEL_DIR, model, tokens)
    except ImportError:
        return {"ok": False, "error": "sherpa_onnx_not_installed",
                "message": "未安装 sherpa-onnx：pip install sherpa-onnx"}
    import struct, wave
    try:
        with wave.open(audio_path) as wf:
            if wf.getnchannels() != 1 or wf.getsampwidth() != 2:
                return {"ok": False, "error": "unsupported_audio_format",
                        "message": "仅支持单声道 16-bit PCM WAV 音频"}
            frames = wf.readframes(wf.getnframes())
            rate = wf.getframerate()
    except (wave.Error, EOFError):
        return {"ok": False, "error": "unsupported_audio_format",
                "message": "无法解析 WAV 音频文件"}
    sample_count = len(frames) // 2
    samples = [s / 32768.0 for s in struct.unpack(f"<{sample_count}h", frames[:sample_count * 2])]
    stream = recognizer.create_stream()
    stream.accept_waveform(rate, samples)
    recognizer.decode_stream(stream)
    return {"ok": True, "text": stream.result.text}
