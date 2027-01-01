package com.familybutler.app.net

import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

/**
 * 家庭小主机后端 API 客户端（零第三方依赖，HttpURLConnection + org.json）。
 */
class ButlerApi(
    baseUrl: String,
    private val token: String = ""
) {
    private val baseUrl: String = normalizeBaseUrl(baseUrl)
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

    /** 系统状态：CPU/内存/磁盘 + 待触发提醒数 + 本设备身份 */
    fun status(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/status", null, onResult)

    /** 提醒列表，status 传 confirmed/pending/triggered/done，null 为全部未取消 */
    fun reminders(status: String?, onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/reminders" + (status?.let { "?status=$it" } ?: ""), null, onResult)

    /** 本设备到时未确认的提醒（按设备独立投递，支持离线补发） */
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
        selected?.let { body.put("selected", org.json.JSONArray(it)) }
        request("POST", "/api/services/recommend", body, onResult)
    }

    fun adminAction(action: String, confirmed: Boolean,
                    onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/admin/action",
            JSONObject().put("action", action).put("confirmed", confirmed), onResult)

    fun chatMessages(sinceId: Long?, limit: Int = 50,
                     onResult: (JSONObject?, String?) -> Unit) {
        val query = StringBuilder("?limit=").append(limit.coerceIn(1, 200))
        if (sinceId != null) query.append("&since_id=").append(sinceId)
        request("GET", "/api/chat/messages$query", null, onResult)
    }

    fun sendChatMessage(text: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/chat/messages", JSONObject().put("text", text), onResult)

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

    fun revokeDevice(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/devices/$id/revoke", JSONObject(), onResult)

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
            if (host == "localhost" || host.endsWith(".local") ||
                host.endsWith(".ts.net") || !host.contains('.') && !host.contains(':')
            ) return true
            if (host == "::1" || host.startsWith("fe80:") ||
                host.startsWith("fc") && host.contains(':') ||
                host.startsWith("fd") && host.contains(':')
            ) return true
            val parts = host.split('.')
            if (parts.size != 4) return false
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
            onResult: (JSONObject?, String?) -> Unit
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
