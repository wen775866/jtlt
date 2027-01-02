package com.familybutler.app.net

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URLEncoder
import java.net.URL

/**
 * 家庭小主机后端 API 客户端（零第三方依赖，HttpURLConnection + org.json）。
 */
class ButlerApi(
    baseUrl: String,
    private val token: String = ""
) {
    val baseUrl: String = normalizeBaseUrl(baseUrl)
    val isBound: Boolean get() = baseUrl.isNotBlank() && token.isNotBlank()

    private fun request(
        method: String,
        path: String,
        body: JSONObject?,
        onResult: (JSONObject?, String?) -> Unit,
        readTimeoutMs: Int = 8000
    ) {
        if (!isBound) { onResult(null, "not_bound"); return }
        rawRequest(baseUrl, token, method, path, body, onResult, readTimeoutMs = readTimeoutMs)
    }

    private fun requestH(
        method: String,
        path: String,
        body: JSONObject?,
        headers: Map<String, String>,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        if (!isBound) { onResult(null, "not_bound"); return }
        rawRequest(baseUrl, token, method, path, body, onResult, headers)
    }

    /** 健康检查（免令牌） */
    fun health(onResult: (JSONObject?, String?) -> Unit) =
        rawRequest(baseUrl, "", "GET", "/api/health", null, onResult)

    /** 系统状态：CPU/内存/磁盘 + 待触发提醒数 + 本设备身份 */
    fun status(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/status", null, onResult)

    /** 提醒列表，status 传 confirmed/pending/triggered/done/history，null 为全部未取消 */
    fun reminders(status: String?, onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/reminders" + (status?.let { "?status=$it" } ?: ""), null, onResult)

    /** 本设备到时未确认的提醒（按目标对象投递，支持离线补发） */
    fun dueReminders(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/reminders/due", null, onResult)

    /** 本设备确认已收到某次到时提醒 */
    fun ackReminder(id: Long, triggerAt: String? = null,
                    onResult: (JSONObject?, String?) -> Unit) {
        val body = JSONObject()
        triggerAt?.let { body.put("trigger_at", it) }
        request("POST", "/api/reminders/$id/ack", body, onResult)
    }

    fun createReminderByText(text: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders", JSONObject().put("text", text), onResult)

    fun createReminder(
        target: String,
        matter: String,
        triggerAt: String,
        repeat: String? = null,
        confirmed: Boolean = true,
        advanceMinutes: Int? = null,
        repeatUntil: String? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("target", target)
            .put("matter", matter)
            .put("trigger_at", triggerAt)
            .put("confirmed", confirmed)
        if (!repeat.isNullOrBlank()) body.put("repeat", repeat)
        if (advanceMinutes != null && advanceMinutes > 0) body.put("advance_minutes", advanceMinutes)
        if (!repeatUntil.isNullOrBlank()) body.put("repeat_until", repeatUntil)
        request("POST", "/api/reminders", body, onResult)
    }

    fun updateReminder(
        id: Long,
        target: String,
        matter: String,
        triggerAt: String,
        repeat: String? = null,
        advanceMinutes: Int? = null,
        repeatUntil: String? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("target", target)
            .put("matter", matter)
            .put("trigger_at", triggerAt)
            .put("repeat", repeat ?: JSONObject.NULL)
        if (advanceMinutes != null) body.put("advance_minutes", advanceMinutes)
        if (repeatUntil != null) body.put("repeat_until", repeatUntil.ifBlank { JSONObject.NULL })
        request("PATCH", "/api/reminders/$id", body, onResult)
    }

    fun confirmReminder(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/confirm", JSONObject(), onResult)

    fun completeReminder(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/complete", JSONObject(), onResult)

    fun postponeReminder(id: Long, delayMinutes: Int, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/postpone",
            JSONObject().put("delay", JSONObject().put("minutes", delayMinutes)), onResult)

    fun cancelReminder(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/cancel", JSONObject(), onResult)

    fun recommendServices(memGb: Double?, selected: List<String>?,
                          onResult: (JSONObject?, String?) -> Unit) {
        val body = JSONObject()
        memGb?.let { body.put("mem_gb", it) }
        selected?.let { body.put("selected", JSONArray(it)) }
        request("POST", "/api/services/recommend", body, onResult)
    }

    fun adminAction(
        action: String,
        confirmed: Boolean,
        selected: List<String>? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject().put("action", action).put("confirmed", confirmed)
        selected?.let { body.put("selected", JSONArray(it)) }
        request("POST", "/api/admin/action", body, onResult)
    }

    fun auditLogs(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/admin/audit", null, onResult)

    fun listBackups(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/admin/backups", null, onResult)

    fun createBackup(onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/admin/backups", JSONObject(), onResult)

    fun restoreBackup(name: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/admin/backups/${URLEncoder.encode(name, "UTF-8")}/restore", JSONObject(), onResult)

    fun deleteBackup(name: String, onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/admin/backups/${URLEncoder.encode(name, "UTF-8")}", null, onResult)

    fun conversations(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/chat/conversations", null, onResult)

    fun chatMessages(
        sinceId: Long?,
        limit: Int = 50,
        peerId: Long? = null,
        beforeId: Long? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val query = StringBuilder("?limit=").append(limit.coerceIn(1, 200))
        if (sinceId != null) query.append("&since_id=").append(sinceId)
        if (beforeId != null) query.append("&before_id=").append(beforeId)
        if (peerId != null) query.append("&peer_id=").append(peerId)
        request("GET", "/api/chat/messages$query", null, onResult)
    }

    fun sendChatMessage(
        text: String?,
        toDeviceId: Long? = null,
        kind: String = "text",
        fileId: Long? = null,
        durationSec: Int? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject().put("kind", kind)
        if (!text.isNullOrBlank()) body.put("text", text)
        if (fileId != null) body.put("file_id", fileId)
        if (durationSec != null) body.put("duration_sec", durationSec)
        if (toDeviceId != null) body.put("to_device_id", toDeviceId)
        request("POST", "/api/chat/messages", body, onResult)
    }

    /** 标记已读：peerId 为 null 表示家庭群 */
    fun markChatRead(peerId: Long?, lastReadId: Long,
                     onResult: (JSONObject?, String?) -> Unit) {
        val body = JSONObject()
            .put("peer_id", peerId ?: JSONObject.NULL)
            .put("last_read_id", lastReadId)
        request("POST", "/api/chat/read", body, onResult)
    }

    /** 聊天附件上限 10MB（与后端契约一致） */
    private fun uploadAttachmentRaw(
        name: String,
        contentType: String,
        contentLength: Long,
        writeBody: (java.io.OutputStream) -> Unit,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        if (!isBound) { onResult(null, "not_bound"); return }
        if (!isAllowedBaseUrl(baseUrl)) { onResult(null, "insecure_public_http"); return }
        if (contentLength > CHAT_ATTACHMENT_MAX_BYTES) { onResult(null, "too_large"); return }
        Thread {
            var conn: HttpURLConnection? = null
            try {
                val encoded = URLEncoder.encode(name, "UTF-8")
                conn = (URL("$baseUrl/api/chat/attachments?name=$encoded")
                    .openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    instanceFollowRedirects = false
                    connectTimeout = 8000
                    readTimeout = 60000
                    doOutput = true
                    if (contentLength >= 0) setFixedLengthStreamingMode(contentLength)
                    else setChunkedStreamingMode(64 * 1024)
                    setRequestProperty("Authorization", "Bearer $token")
                    setRequestProperty("Content-Type", contentType)
                }
                conn.outputStream.use { out -> writeBody(out) }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                val json = if (text.isNotBlank()) {
                    try { JSONObject(text) } catch (_: Exception) {
                        onResult(null, "http_${code}_invalid_json"); return@Thread
                    }
                } else JSONObject()
                onResult(json, null)
            } catch (e: Exception) {
                onResult(null, e.message ?: "network_error")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    /** 上传聊天附件（内存字节，语音 WAV 用）；返回 {ok,file:{id,name,size,mime}} */
    fun chatUploadAttachment(
        name: String,
        bytes: ByteArray,
        contentType: String,
        onResult: (JSONObject?, String?) -> Unit
    ) = uploadAttachmentRaw(name, contentType, bytes.size.toLong(),
        { out -> out.write(bytes) }, onResult)

    /** 上传聊天附件（相册图片流式上传，不整图读进内存；超 10MB 中止） */
    fun chatUploadAttachment(
        context: Context,
        uri: Uri,
        name: String,
        contentType: String,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        uploadAttachmentRaw(name, contentType, -1L, { out ->
            val input = context.contentResolver.openInputStream(uri)
                ?: throw IllegalStateException("无法打开所选图片")
            input.use { ins ->
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = ins.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > CHAT_ATTACHMENT_MAX_BYTES) {
                        throw IllegalStateException("too_large")
                    }
                    out.write(buf, 0, n)
                }
            }
        }, onResult)
    }

    /** 下载聊天附件字节（图片气泡用，带 Authorization；超限中止防 OOM） */
    fun chatDownloadAttachment(
        fileId: Long,
        onResult: (ByteArray?, String?) -> Unit
    ) {
        if (!isBound) { onResult(null, "not_bound"); return }
        if (!isAllowedBaseUrl(baseUrl)) { onResult(null, "insecure_public_http"); return }
        Thread {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL("$baseUrl/api/chat/attachments/$fileId/download")
                    .openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = 8000
                    readTimeout = 60000
                    setRequestProperty("Authorization", "Bearer $token")
                }
                val code = conn.responseCode
                if (code !in 200..299) {
                    onResult(null, "http_$code")
                    return@Thread
                }
                val out = java.io.ByteArrayOutputStream()
                conn.inputStream.use { ins ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = ins.read(buf)
                        if (n <= 0) break
                        if (out.size() + n > CHAT_ATTACHMENT_MAX_BYTES) {
                            onResult(null, "too_large")
                            return@Thread
                        }
                        out.write(buf, 0, n)
                    }
                }
                onResult(out.toByteArray(), null)
            } catch (e: Exception) {
                onResult(null, e.message ?: "network_error")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    /** 下载聊天附件到缓存文件（语音播放用 MediaPlayer 读本地文件最稳妥） */
    fun chatDownloadAttachmentToFile(
        fileId: Long,
        dest: File,
        onResult: (Boolean, String?) -> Unit
    ) = nasDownloadToFile("/api/chat/attachments/$fileId/download", dest, onResult)

    // ---------- 语音/视频通话 ----------

    /**
     * 通话事件长轮询：GET /api/calls/events?since_seq=&wait_ms=
     * 返回 {events:[{seq,type,call:{id,caller_device_id,caller_name,media,state}}],
     *       next_seq, active_call}。
     * 原生来电监听与通话页（WebView）各用自己的 since_seq 游标独立轮询，
     * 服务端按游标回放、互不消费，所以两边推进 seq 不会互相吞事件。
     * 读超时必须大于 wait_ms，否则长轮询还没返回就被本地掐断。
     */
    fun callEvents(sinceSeq: Long, waitMs: Int,
                   onResult: (JSONObject?, String?) -> Unit) {
        val wait = waitMs.coerceIn(0, 60_000)
        request(
            "GET", "/api/calls/events?since_seq=$sinceSeq&wait_ms=$wait", null,
            onResult, readTimeoutMs = wait + 15_000
        )
    }

    /** 拒接来电（忙线自动拒接也走这里） */
    fun rejectCall(callId: String, onResult: (JSONObject?, String?) -> Unit) =
        request(
            "POST",
            "/api/calls/${URLEncoder.encode(callId, "UTF-8")}/reject",
            JSONObject(), onResult
        )

    /**
     * 拉取独立通话页 HTML（GET /api/call.html，带令牌）。
     * 通话页不直接加载小主机地址：原生拿到 HTML 后以 http://localhost/
     * 为 base URL 注入 WebView（localhost 是安全上下文，getUserMedia 可用；
     * 局域网 http 地址不是安全上下文，浏览器会拒绝摄像头/麦克风）。
     * 页面里的 /api/calls* 相对请求由 proxyCallApiSync 代发并注入令牌。
     */
    fun fetchCallPage(onResult: (String?, String?) -> Unit) {
        if (!isBound) { onResult(null, "not_bound"); return }
        if (!isAllowedBaseUrl(baseUrl)) { onResult(null, "insecure_public_http"); return }
        Thread {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL("$baseUrl/api/call.html").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = 4000
                    readTimeout = 15000
                    setRequestProperty("Authorization", "Bearer $token")
                }
                val code = conn.responseCode
                if (code !in 200..299) {
                    onResult(null, "http_$code")
                    return@Thread
                }
                val out = java.io.ByteArrayOutputStream()
                conn.inputStream.use { ins ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = ins.read(buf)
                        if (n <= 0) break
                        if (out.size() + n > CALL_PAGE_MAX_BYTES) {
                            onResult(null, "too_large")
                            return@Thread
                        }
                        out.write(buf, 0, n)
                    }
                }
                onResult(out.toString(Charsets.UTF_8.name()), null)
            } catch (e: Exception) {
                onResult(null, e.message ?: "network_error")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    /**
     * 同步转发通话页的 /api/calls* 请求到小主机并注入 Authorization。
     * 只允许 /api/calls 开头的路径（通话页跑在 localhost 源下，
     * 不能借这个代理摸到后端其他接口，更不能把令牌带去外部地址）。
     * 在 WebView 拦截线程 / JS 桥后台线程同步调用，不要在主线程调用。
     * 返回 (HTTP 状态码, 响应体文本)；失败也回 JSON 形态的错误体，
     * 让页面 JS 能按 {ok:false,error:...} 统一处理。
     */
    fun proxyCallApiSync(pathWithQuery: String, method: String,
                         bodyJson: String?): Pair<Int, String> {
        fun fail(code: Int, error: String): Pair<Int, String> =
            code to JSONObject().put("ok", false).put("error", error).toString()
        val path = pathWithQuery.substringBefore('?')
        val isCallPath = path == "/api/calls" || path.startsWith("/api/calls/")
        if (!isCallPath || path.contains("..") || path.contains('\\') || path.contains('%') ||
            pathWithQuery.contains('#') || pathWithQuery.any { it.code < 0x20 }
        ) return fail(403, "forbidden")
        val verb = method.uppercase()
        if (verb !in setOf("GET", "POST", "PUT", "PATCH", "DELETE")) {
            return fail(405, "method_not_allowed")
        }
        if (!isBound) return fail(401, "unauthorized")
        if (!isAllowedBaseUrl(baseUrl)) return fail(403, "insecure_public_http")
        val targetUrl = try {
            val baseParsed = URL(baseUrl)
            val resolved = URL(baseUrl + pathWithQuery)
            val basePort = if (baseParsed.port != -1) baseParsed.port else baseParsed.defaultPort
            val resPort = if (resolved.port != -1) resolved.port else resolved.defaultPort
            if (resolved.protocol != baseParsed.protocol ||
                !resolved.host.equals(baseParsed.host, ignoreCase = true) ||
                resPort != basePort ||
                !(resolved.path == "/api/calls" || resolved.path.startsWith("/api/calls/"))
            ) return fail(403, "forbidden")
            resolved
        } catch (_: Exception) {
            return fail(403, "forbidden")
        }
        // 长轮询（events?wait_ms=）读超时要盖过等待时长，其余信令 15 秒足够
        val waitMs = Regex("[?&]wait_ms=(\\d+)").find(pathWithQuery)
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
        var conn: HttpURLConnection? = null
        return try {
            conn = (targetUrl.openConnection() as HttpURLConnection).apply {
                requestMethod = verb
                instanceFollowRedirects = false
                connectTimeout = 4000
                readTimeout = waitMs.coerceIn(0, 60_000) + 15_000
                setRequestProperty("Authorization", "Bearer $token")
                // 无 body 的 POST/PUT/PATCH（挂断、接听等）补 {}，
                // 后端 JSON 解析不至于因为空 body 报错
                val effectiveBody = bodyJson
                    ?: if (verb in setOf("POST", "PUT", "PATCH")) "{}" else null
                if (effectiveBody != null && verb != "GET") {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    OutputStreamWriter(outputStream, "UTF-8").use { it.write(effectiveBody) }
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            code to text.ifBlank {
                JSONObject().put("ok", code in 200..299).toString()
            }
        } catch (e: Exception) {
            fail(502, "network_error")
        } finally {
            conn?.disconnect()
        }
    }

    // ---------- 语音识别（ASR） ----------

    fun asrStatus(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/asr/status", null, onResult)

    /** audio_base64 为 16kHz 单声道 PCM16 WAV；未就绪后端回 503 + message */
    fun asrTranscribe(audioBase64: String, onResult: (JSONObject?, String?) -> Unit) =
        request(
            "POST", "/api/asr",
            JSONObject().put("audio_base64", audioBase64),
            onResult,
            readTimeoutMs = 60000
        )

    /** 刷新本机令牌：返回 {ok,token}，旧令牌随即失效 */
    fun rotateToken(onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/token/rotate", JSONObject(), onResult)

    /** Worker AI 配置状态（管理员，脱敏不含 token） */
    fun licenseStatus(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/license/status", null, onResult)
    fun activateLicense(code: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/license/activate", JSONObject().put("code", code), onResult)
    fun deactivateLicense(onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/license", null, onResult)

    fun workerAiStatus(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/admin/worker-ai", null, onResult)

    fun saveWorkerAi(
        enabled: Boolean, accountId: String, apiToken: String, model: String,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("enabled", enabled)
            .put("account_id", accountId)
            .put("model", model)
        if (apiToken.isNotBlank()) body.put("api_token", apiToken)
        request("POST", "/api/admin/worker-ai", body, onResult)
    }

    /** 管理员检查更新：{current_version,latest_version,update_available,message} */
    fun updateCheck(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/admin/update-check", null, onResult)

    fun deleteChatMessage(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/chat/messages/$id", null, onResult)

    fun createPairingCode(onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/pairing-code", JSONObject(), onResult)

    fun family(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/family", null, onResult)

    fun me(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/me", null, onResult)

    fun devices(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/devices", null, onResult)

    fun setDeviceRole(id: Long, role: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/devices/$id/role", JSONObject().put("role", role), onResult)

    fun renameDevice(id: Long, user: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/devices/$id/rename", JSONObject().put("user", user), onResult)

    fun revokeDevice(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/devices/$id/revoke", JSONObject(), onResult)


    // ---------- NAS 服务 ----------

    fun enabledServices(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/services", null, onResult)

    /** category: files / album / media */
    fun nasList(category: String, onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/$category", null, onResult)

    fun nasDelete(category: String, id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/$category/$id", null, onResult)

    /** 流式上传文件（分块发送，不把整个文件读进内存） */
    fun nasUpload(
        context: Context,
        category: String,
        uri: Uri,
        displayName: String,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        if (!isBound) { onResult(null, "not_bound"); return }
        if (!isAllowedBaseUrl(baseUrl)) { onResult(null, "insecure_public_http"); return }
        Thread {
            var conn: HttpURLConnection? = null
            try {
                val encoded = URLEncoder.encode(displayName, "UTF-8")
                conn = (URL("$baseUrl/api/$category/upload?name=$encoded")
                    .openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    instanceFollowRedirects = false
                    connectTimeout = 8000
                    readTimeout = 120000
                    doOutput = true
                    setChunkedStreamingMode(64 * 1024)
                    setRequestProperty("Authorization", "Bearer $token")
                    setRequestProperty("Content-Type", "application/octet-stream")
                }
                val input = context.contentResolver.openInputStream(uri)
                    ?: throw IllegalStateException("无法打开所选文件")
                input.use { ins ->
                    conn.outputStream.use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = ins.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                        }
                    }
                }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                val json = if (text.isNotBlank()) JSONObject(text) else JSONObject()
                onResult(json, null)
            } catch (e: Exception) {
                onResult(null, e.message ?: "network_error")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    /** 下载文件到本地文件（相册查看/影视播放/保存到手机共用） */
    fun nasDownloadToFile(
        path: String,
        dest: File,
        onResult: (Boolean, String?) -> Unit
    ) {
        if (!isBound) { onResult(false, "not_bound"); return }
        if (!isAllowedBaseUrl(baseUrl)) { onResult(false, "insecure_public_http"); return }
        Thread {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = 8000
                    readTimeout = 120000
                    setRequestProperty("Authorization", "Bearer $token")
                }
                val code = conn.responseCode
                if (code !in 200..299) {
                    onResult(false, "http_$code")
                    return@Thread
                }
                dest.parentFile?.mkdirs()
                conn.inputStream.use { ins ->
                    FileOutputStream(dest).use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = ins.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                        }
                    }
                }
                onResult(true, null)
            } catch (e: Exception) {
                onResult(false, e.message ?: "network_error")
            } finally {
                conn?.disconnect()
            }
        }.start()
    }

    fun nasTicket(category: String, id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/$category/$id/ticket", JSONObject(), onResult)

    fun downloadTicket(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/downloads/$id/ticket", JSONObject(), onResult)

    fun ticketUrl(path: String, ticket: String): String =
        "$baseUrl$path?ticket=${URLEncoder.encode(ticket, "UTF-8")}"

    // 密码保险箱（会话令牌走 X-Vault-Session 头）
    private fun vaultHeaders(session: String) =
        if (session.isBlank()) emptyMap() else mapOf("X-Vault-Session" to session)

    fun vaultStatus(session: String, onResult: (JSONObject?, String?) -> Unit) =
        requestH("GET", "/api/vault/status", null, vaultHeaders(session), onResult)

    fun vaultInit(master: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/vault/init", JSONObject().put("master_password", master), onResult)

    fun vaultUnlock(master: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/vault/unlock", JSONObject().put("master_password", master), onResult)

    fun vaultLock(session: String, onResult: (JSONObject?, String?) -> Unit) =
        requestH("POST", "/api/vault/lock", JSONObject(), vaultHeaders(session), onResult)

    fun vaultEntries(session: String, onResult: (JSONObject?, String?) -> Unit) =
        requestH("GET", "/api/vault/entries", null, vaultHeaders(session), onResult)

    fun vaultEntry(session: String, id: Long, onResult: (JSONObject?, String?) -> Unit) =
        requestH("GET", "/api/vault/entries/$id", null, vaultHeaders(session), onResult)

    fun vaultSaveEntry(
        session: String,
        id: Long?,
        title: String,
        username: String,
        password: String,
        url: String,
        note: String,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("title", title).put("username", username)
            .put("password", password).put("url", url).put("note", note)
        if (id == null) requestH("POST", "/api/vault/entries", body, vaultHeaders(session), onResult)
        else requestH("PUT", "/api/vault/entries/$id", body, vaultHeaders(session), onResult)
    }

    fun vaultDeleteEntry(session: String, id: Long, onResult: (JSONObject?, String?) -> Unit) =
        requestH("DELETE", "/api/vault/entries/$id", null, vaultHeaders(session), onResult)

    fun vaultChangeMaster(oldMaster: String, newMaster: String,
                          onResult: (JSONObject?, String?) -> Unit) =
        request(
            "POST", "/api/vault/change-master",
            JSONObject().put("old_master_password", oldMaster)
                .put("new_master_password", newMaster),
            onResult
        )

    // 智能家居
    fun smartDevices(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/smarthome/devices", null, onResult)

    fun smartAddDevice(
        name: String, onUrl: String, offUrl: String,
        method: String = "GET",
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject().put("name", name).put("method", method)
        if (onUrl.isNotBlank()) body.put("on_url", onUrl.trim())
        if (offUrl.isNotBlank()) body.put("off_url", offUrl.trim())
        request("POST", "/api/smarthome/devices", body, onResult)
    }

    fun smartUpdateDevice(
        id: Long, name: String, onUrl: String, offUrl: String,
        method: String = "GET",
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("name", name)
            .put("on_url", onUrl.trim())
            .put("off_url", offUrl.trim())
            .put("method", method)
        request("PATCH", "/api/smarthome/devices/$id", body, onResult)
    }

    fun smartDeleteDevice(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/smarthome/devices/$id", null, onResult)

    fun smartSwitch(id: Long, on: Boolean, onResult: (JSONObject?, String?) -> Unit) =
        request(
            "POST", "/api/smarthome/devices/$id/switch",
            JSONObject().put("state", if (on) "on" else "off"), onResult
        )

    // 下载机
    fun downloads(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/downloads", null, onResult)

    fun downloadCreate(url: String, name: String, onResult: (JSONObject?, String?) -> Unit) {
        val body = JSONObject().put("url", url.trim())
        if (name.isNotBlank()) body.put("name", name.trim())
        request("POST", "/api/downloads", body, onResult)
    }

    fun downloadCancel(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/downloads/$id/cancel", JSONObject(), onResult)

    fun downloadDelete(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/downloads/$id", null, onResult)

    companion object {
        const val CHAT_ATTACHMENT_MAX_BYTES = 10L * 1024 * 1024
        /** 通话页 HTML 上限（防异常响应把内存吃满） */
        const val CALL_PAGE_MAX_BYTES = 2L * 1024 * 1024

        /**
         * 把后端 error code / 传输层 err 映射成中文提示，界面不要裸显英文 code。
         * 后端 message 若已是中文说明则优先用它。
         */
        fun errorMessage(json: JSONObject?, err: String?, fallback: String = "操作失败"): String {
            val message = json?.optString("message")?.trim().orEmpty()
            if (message.isNotBlank() && message.any { it.code in 0x4E00..0x9FFF }) return message
            return when (val code = json?.optString("error")?.ifBlank { null } ?: err) {
                null, "" -> fallback
                "unauthorized" -> "登录已失效，请去「设置」重新绑定小主机"
                "forbidden" -> "没有权限做这个操作"
                "admin_only" -> "只有管理员能做这个操作"
                "not_found" -> "要找的内容不存在了"
                "too_large" -> "文件太大了（上限 10MB）"
                "rate_limited" -> "操作太频繁，请稍后再试"
                "service_disabled" -> "这个服务未启用，请管理员在设置里勾选"
                "service_not_implemented" -> "这个服务还在规划中，暂未实现"
                "over_budget" -> "所选服务超出安全内存预算"
                "target_not_found" -> "提醒对象还没绑定设备"
                "ambiguous_target" -> "有同名家人，请先改成不同昵称"
                "reminder_closed" -> "这条提醒已完成或已取消"
                "nickname_taken" -> "昵称已被占用或为保留词，请换一个"
                "pairing_locked" -> "输错太多次，5 分钟后再试"
                "last_admin" -> "最后一个管理员不能降级"
                "guest_readonly" -> "访客账号只能查看，不能修改"
                "invalid_license_code" -> "授权码无效，请核对后重试"
                "license_expired" -> "授权码已过期，请联系卖方续期"
                "license_device_limit" -> "已达到授权设备上限"
                "license_required" -> "软件尚未激活授权，请管理员先激活"
                "invalid_backup_format" -> "备份文件损坏或格式不合法"
                "vault_locked" -> "保险箱已锁定，请重新解锁"
                "too_many_downloads" -> "同时进行的下载已达上限，请等完成后再试"
                "not_bound" -> "还没绑定小主机，去「设置」绑定"
                "insecure_public_http" -> "公网地址必须用 https"
                "empty_address" -> "请先填写小主机地址"
                "network_error" -> "小主机连不上，请检查局域网或远程连接"
                "asr_not_ready", "asr_unavailable", "asr_disabled" ->
                    "语音识别还没准备好（小主机需先装好识别模型），先用文字输入"
                "asr_failed" -> "语音识别失败，再按住说一次"
                "call_busy", "callee_busy", "peer_busy", "already_in_call" ->
                    "对方正在通话中，稍后再打"
                "caller_busy" -> "你已经在通话中了"
                "call_not_found" -> "这通电话已经不存在了"
                "call_ended", "call_cancelled", "call_canceled" -> "通话已结束"
                "call_rejected" -> "对方拒接了"
                "call_timeout", "call_missed" -> "对方没接听"
                "peer_offline", "callee_offline" -> "对方不在线，打不通"
                "invalid_call_state" -> "通话状态已变化，请重新拨打"
                "not_in_call" -> "当前不在通话中"
                "method_not_allowed" -> "操作不被支持"
                else -> when {
                    code.startsWith("http_503") -> "小主机服务暂时不可用，请稍后再试"
                    code.startsWith("http_") -> "小主机返回异常，请稍后再试"
                    // 传输层异常 message 多为英文/地址串，不裸显给家人看
                    else -> "小主机连不上，请检查局域网或远程连接"
                }
            }
        }

        fun normalizeBaseUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isBlank()) return ""
            val lower = trimmed.lowercase()
            return if (lower.startsWith("http://") || lower.startsWith("https://"))
                trimmed else "http://$trimmed"
        }

        fun isAllowedBaseUrl(raw: String): Boolean {
            val url = try { URL(normalizeBaseUrl(raw)) } catch (e: Exception) { return false }
            if (url.userInfo != null) return false
            if (!url.path.isNullOrEmpty() && url.path != "/") return false
            if (url.query != null || url.ref != null) return false
            val host = url.host?.lowercase()?.trim('[', ']') ?: return false
            if (host.isBlank()) return false
            if (url.protocol == "https") return true
            if (url.protocol != "http") return false
            // 拒绝非规范数字 IP（134744072、0x08080808、010.0.0.1 等）：
            // 校验层与连接层解析不一致会被用来把令牌明文发到公网
            if (host.all { it.isDigit() } || host.startsWith("0x")) return false
            if (host == "localhost" || host.endsWith(".local") ||
                host.endsWith(".ts.net") ||
                (!host.contains('.') && !host.contains(':') &&
                    host.all { it.isLetter() || it == '-' })
            ) return true
            if (host == "::1" || host.startsWith("fe80:") ||
                host.startsWith("fc") && host.contains(':') ||
                host.startsWith("fd") && host.contains(':')
            ) return true
            val parts = host.split('.')
            if (parts.size != 4) return false
            if (parts.any { it.length > 1 && it.startsWith("0") }) return false
            val octets = parts.map { it.toIntOrNull() ?: return false }
            if (octets.any { it !in 0..255 }) return false
            val (a, b) = octets
            return a == 10 || a == 127 ||
                (a == 172 && b in 16..31) ||
                (a == 192 && b == 168) ||
                (a == 169 && b == 254) ||
                (a == 100 && b in 64..127)
        }

        fun pair(baseUrl: String, code: String, deviceName: String, user: String,
                 onResult: (JSONObject?, String?) -> Unit) {
            val base = normalizeBaseUrl(baseUrl)
            if (base.isBlank()) { onResult(null, "empty_address"); return }
            if (!isAllowedBaseUrl(base)) {
                onResult(null, "insecure_public_http"); return
            }
            val body = JSONObject()
                .put("code", code.trim())
                .put("device_name", deviceName)
                .put("user", user.trim())
            rawRequest(base, "", "POST", "/api/pair", body, onResult)
        }

        private fun rawRequest(
            baseUrl: String,
            token: String,
            method: String,
            path: String,
            body: JSONObject?,
            onResult: (JSONObject?, String?) -> Unit,
            headers: Map<String, String> = emptyMap(),
            readTimeoutMs: Int = 8000
        ) {
            if (!isAllowedBaseUrl(baseUrl)) {
                onResult(null, "insecure_public_http"); return
            }
            Thread {
                var conn: HttpURLConnection? = null
                try {
                    conn = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
                        requestMethod = method
                        instanceFollowRedirects = false
                        connectTimeout = 4000
                        readTimeout = readTimeoutMs
                        if (token.isNotBlank()) {
                            setRequestProperty("Authorization", "Bearer $token")
                        }
                        headers.forEach { (k, v) -> setRequestProperty(k, v) }
                        if (body != null) {
                            doOutput = true
                            setRequestProperty("Content-Type", "application/json; charset=utf-8")
                            OutputStreamWriter(outputStream, "UTF-8").use { it.write(body.toString()) }
                        }
                    }
                    val code = conn.responseCode
                    val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                    val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                    val json = if (text.isNotBlank()) {
                        try {
                            JSONObject(text)
                        } catch (_: Exception) {
                            onResult(null, "http_${code}_invalid_json")
                            return@Thread
                        }
                    } else {
                        JSONObject()
                    }
                    onResult(json, null)
                } catch (e: Exception) {
                    onResult(null, e.message ?: "network_error")
                } finally {
                    conn?.disconnect()
                }
            }.start()
        }
    }
}
