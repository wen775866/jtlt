package com.familybutler.app.ui

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.ceil

/**
 * 按住说话录音：16kHz 单声道 PCM16（与后端 ASR 契约一致），
 * 松开后拼 WAV 头得到完整 WAV 字节，可直接上传附件或 base64 送识别。
 * 调用方须先拿到 RECORD_AUDIO 运行时权限。
 */
class WavRecorder(private val maxSeconds: Int) {

    data class Result(val wavBytes: ByteArray, val durationSec: Int)

    @Volatile
    private var recording = false
    private var thread: Thread? = null
    private val pcmLock = Any()
    private var pcm = ByteArrayOutputStream()

    val isRecording: Boolean get() = recording

    /** 开始录音；设备不支持/被占用时返回 false */
    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        if (recording) return true
        // 等上一轮录音线程完全 release AudioRecord，避免快速连按或刚切场景时自己占用自己
        val prev = thread
        if (prev != null) {
            try { prev.join(1000) } catch (_: Exception) { }
            thread = null
        }
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        )
        if (minBuf <= 0) return false
        val bufSize = maxOf(minBuf, SAMPLE_RATE) // 至少 0.5 秒缓冲

        fun createInitialized(): AudioRecord? {
            var r: AudioRecord? = null
            return try {
                r = AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
                )
                if (r.state == AudioRecord.STATE_INITIALIZED) r
                else {
                    r.release()
                    null
                }
            } catch (_: Exception) {
                try { r?.release() } catch (_: Exception) { }
                null
            }
        }

        val record = createInitialized() ?: run {
            // AudioFlinger 刚释放时偶发短暂未就绪，稍等重试一次
            try { Thread.sleep(200) } catch (_: Exception) { }
            createInitialized()
        } ?: return false

        try {
            record.startRecording()
            if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                try { record.stop() } catch (_: Exception) { }
                record.release()
                return false
            }
        } catch (_: Exception) {
            try { record.stop() } catch (_: Exception) { }
            record.release()
            return false
        }

        synchronized(pcmLock) { pcm = ByteArrayOutputStream() }
        recording = true
        thread = Thread {
            val maxBytes = maxSeconds * SAMPLE_RATE * 2 // PCM16 单声道每秒 2*采样率字节
            val buf = ByteArray(4096)
            try {
                while (recording) {
                    val n = record.read(buf, 0, buf.size)
                    if (n > 0) {
                        val full = synchronized(pcmLock) {
                            val remain = maxBytes - pcm.size()
                            if (remain <= 0) true
                            else {
                                pcm.write(buf, 0, minOf(n, remain))
                                pcm.size() >= maxBytes
                            }
                        }
                        if (full) break
                    } else if (n < 0) {
                        break
                    }
                }
            } catch (_: Exception) {
                // 录音中断就用已录到的部分
            } finally {
                try { record.stop() } catch (_: Exception) { }
                try { record.release() } catch (_: Exception) { }
                recording = false
            }
        }.apply { start() }
        return true
    }

    /**
     * 停止并返回 WAV；太短（不足约 0.4 秒，多半是误触）返回 null。
     * 须在主线程外或可接受短暂等待处调用（等录音线程收尾，最多约 1 秒）。
     */
    fun stop(): Result? {
        recording = false
        try { thread?.join(1000) } catch (_: Exception) { }
        thread = null
        val data = synchronized(pcmLock) {
            val bytes = pcm.toByteArray()
            pcm = ByteArrayOutputStream()
            bytes
        }
        val seconds = data.size / 2.0 / SAMPLE_RATE
        if (seconds < 0.4) return null
        return Result(wavBytes(data), ceil(seconds).toInt().coerceAtLeast(1))
    }

    fun cancel() {
        recording = false
        try { thread?.join(1000) } catch (_: Exception) { }
        thread = null
        synchronized(pcmLock) { pcm = ByteArrayOutputStream() }
    }

    private fun wavBytes(pcmData: ByteArray): ByteArray {
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray(Charsets.US_ASCII))
            putInt(36 + pcmData.size)
            put("WAVE".toByteArray(Charsets.US_ASCII))
            put("fmt ".toByteArray(Charsets.US_ASCII))
            putInt(16) // fmt 块大小
            putShort(1) // PCM
            putShort(1) // 单声道
            putInt(SAMPLE_RATE)
            putInt(SAMPLE_RATE * 2) // byteRate
            putShort(2) // blockAlign
            putShort(16) // bitsPerSample
            put("data".toByteArray(Charsets.US_ASCII))
            putInt(pcmData.size)
        }.array()
        return header + pcmData
    }

    companion object {
        const val SAMPLE_RATE = 16000
    }
}
