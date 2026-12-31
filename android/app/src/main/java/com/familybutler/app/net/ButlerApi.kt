package com.familybutler.app.net

import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

/**
 * 家庭小主机后端 API 客户端（零第三方依赖，HttpURLConnection + org.json）。
 *
 * 绑定流程：设置页填小主机地址 + 配对码 -> [pair] 换设备令牌，
 * 地址与令牌存 SharedPreferences("butler") 的 base_url / token。
 * 之后所有请求带 Authorization: Bearer <令牌>，角色（管理员/成员）
 * 由后端按令牌决定，客户端不再自报身份。
 * 未绑定时 baseUrl/token 为空，界面保持演示数据，不发请求。
 *
 * 连接顺序由上层决定并传入 baseUrl：
 *   1. 局域网直连  http://192.168.x.x:8765
 *   2. Tailscale   http://100.x.x.x:8765
 *   3. Cloudflare Tunnel  https://xxx（正式版走 Access）
 *
 * 所有回调都在子线程触发，调用方需切回主线程更新 UI。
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

    /**
     * 一句话建提醒。返回三种情况：
     *  - ok=true, need_confirm=true  -> 弹确认卡，用户确认后调 confirmReminder
     *  - ok=false, need="ask_time"   -> 时间没说清，question 里是反问话术，不要瞎猜
     *  - ok=false, need=其它          -> 推迟/取消等意图，交给对应动作
     */
    fun createReminderByText(text: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders", JSONObject().put("text", text), onResult)

    fun confirmReminder(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/confirm", JSONObject(), onResult)

    /** 完成：重复提醒后端会自动排下一次 */
    fun completeReminder(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/complete", JSONObject(), onResult)

    /** 推迟 N 分钟。后端 delay 是 timedelta 参数对象，如 {"minutes":10}，不是字符串。 */
    fun postponeReminder(id: Long, delayMinutes: Int, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/postpone",
            JSONObject().put("delay", JSONObject().put("minutes", delayMinutes)), onResult)

    fun cancelReminder(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/reminders/$id/cancel", JSONObject(), onResult)

    /** 配置检测推荐：memGb 不传则后端用本机检测；selected 传则校验组合是否超预算 */
    fun recommendServices(memGb: Double?, selected: List<String>?,
                          onResult: (JSONObject?, String?) -> Unit) {
        val body = JSONObject()
        memGb?.let { body.put("mem_gb", it) }
        selected?.let { body.put("selected", org.json.JSONArray(it)) }
        request("POST", "/api/services/recommend", body, onResult)
    }

    /**
     * 管理员动作。后端分级：成员全拒(403 admin_only)；管理员危险动作先回
     * need="confirm"，界面弹确认后再带 confirmed=true 重发；
     * delete_all_files 等动作永拒(403 forbidden)，AI 和管理员都不能经此执行。
     */
    fun adminAction(action: String, confirmed: Boolean,
                    onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/admin/action",
            JSONObject().put("action", action).put("confirmed", confirmed), onResult)

    /**
     * 家庭群聊拉消息。sinceId=null 首次打开取最近 limit 条；
     * sinceId 给了只拉其后新消息（轮询增量）。返回 ok=true、
     * messages=[{id,device_id,sender,text,created_at}]，按时间正序。
     * limit 后端限 1..200。
     */
    fun chatMessages(sinceId: Long?, limit: Int = 50,
                     onResult: (JSONObject?, String?) -> Unit) {
        val query = StringBuilder("?limit=").append(limit.coerceIn(1, 200))
        if (sinceId != null) query.append("&since_id=").append(sinceId)
        request("GET", "/api/chat/messages$query", null, onResult)
    }

    /**
     * 发群聊消息（纯文本，最长 2000 字）。发送人只认设备令牌，
     * 客户端不自报名字。成功回 ok=true、message={id,device_id,sender,text,created_at}；
     * 空白/超长回 ok=false,error=invalid_text。
     */
    fun sendChatMessage(text: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/chat/messages", JSONObject().put("text", text), onResult)

    /**
     * 删群聊消息。本人删自己的、管理员可删任何人的，由后端判定：
     * 删别人的回 ok=false,error=forbidden(403)，不存在回 not_found(404)。
     */
    fun deleteChatMessage(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("DELETE", "/api/chat/messages/$id", null, onResult)

    /** 管理员生成家人配对码（10 分钟有效、一次有效）；成员调用回 403。 */
    fun createPairingCode(onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/pairing-code", JSONObject(), onResult)

    /**
     * 家人列表：任何已绑定成员可看，只回昵称/角色和自己的 id，
     * 不回设备名。family=[{id,user,role}]，me=本设备 id。
     */
    fun family(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/family", null, onResult)

    /**
     * 本机身份：只回自己的 id/昵称/角色。设置页打开时用它刷新本地角色，
     * 管理员升/降角色后界面不用重新绑定；未绑定/令牌失效回 401。
     */
    fun me(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/me", null, onResult)

    /** 设备明细（管理员专属）：含设备名、绑定时间、是否已吊销。成员回 403。 */
    fun devices(onResult: (JSONObject?, String?) -> Unit) =
        request("GET", "/api/devices", null, onResult)

    /** 改角色（管理员专属）；降级最后一个管理员回 ok=false,error=last_admin。 */
    fun setDeviceRole(id: Long, role: String, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/devices/$id/role", JSONObject().put("role", role), onResult)

    /** 吊销设备令牌（管理员专属，踢人）；吊销最后一个管理员回 last_admin。 */
    fun revokeDevice(id: Long, onResult: (JSONObject?, String?) -> Unit) =
        request("POST", "/api/devices/$id/revoke", JSONObject(), onResult)

    companion object {
        /** 用户只填 192.168.1.10:8765 也能用，自动补 http://；去掉尾部斜杠。 */
        fun normalizeBaseUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isBlank()) return ""
            val lower = trimmed.lowercase()
            return if (lower.startsWith("http://") || lower.startsWith("https://"))
                trimmed else "http://$trimmed"
        }

        /**
         * 明文 http 只允许走家里/组网内部：局域网私有段、回环、链路本地、
         * Tailscale 的 100.64/10 与 *.ts.net、mDNS 的 *.local 和单标签内网名。
         * 公网地址必须 https，否则配对码和设备令牌会明文出门，直接拒绝。
         * （Android 的 networkSecurityConfig 不能通配私有网段，所以在应用层拦。）
         */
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

        /**
         * 用配对码绑定小主机。成功返回 ok=true、token、role(admin/member)、user；
         * 配对码错/过期回 ok=false,error=invalid_code；连错锁定回 pairing_locked。
         * 第一个绑定的设备是管理员，之后绑定的家人是成员。
         */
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
            // 已保存的旧地址也复查：公网 http 不发请求，令牌不外泄。
            if (!isAllowedBaseUrl(baseUrl)) {
                onResult(null, "insecure_public_http"); return
            }
            Thread {
                var conn: HttpURLConnection? = null
                try {
                    conn = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
                        requestMethod = method
                        // 不跟随跳转，防止被重定向到公网 http 带走令牌。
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
                    // 业务失败（如 need=ask_time / invalid_code / 403）也走 onResult，
                    // 由界面决定怎么提示；只有网络层或非 JSON 错误才给 error。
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
