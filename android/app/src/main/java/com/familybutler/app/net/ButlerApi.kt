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
        onResult: (JSONObject?, String?) -> Unit
    ) {
        if (!isBound) { onResult(null, "not_bound"); return }
        rawRequest(baseUrl, token, method, path, body, onResult)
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
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("target", target)
            .put("matter", matter)
            .put("trigger_at", triggerAt)
            .put("confirmed", confirmed)
        if (!repeat.isNullOrBlank()) body.put("repeat", repeat)
        request("POST", "/api/reminders", body, onResult)
    }

    fun updateReminder(
        id: Long,
        target: String,
        matter: String,
        triggerAt: String,
        repeat: String? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject()
            .put("target", target)
            .put("matter", matter)
            .put("trigger_at", triggerAt)
            .put("repeat", repeat ?: JSONObject.NULL)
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
        text: String,
        toDeviceId: Long? = null,
        onResult: (JSONObject?, String?) -> Unit
    ) {
        val body = JSONObject().put("text", text)
        if (toDeviceId != null) body.put("to_device_id", toDeviceId)
        request("POST", "/api/chat/messages", body, onResult)
    }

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
            headers: Map<String, String> = emptyMap()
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
                        readTimeout = 8000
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
