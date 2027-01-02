package com.familybutler.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.familybutler.app.net.ButlerApi
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

/**
 * 真后台提醒：应用不在前台（甚至被划掉）时，由 WorkManager 周期唤起，
 * 同步拉取后端到时提醒并发送系统通知。
 *
 * ButlerApi 是回调式（内部开线程），不适合 Worker 同步执行，
 * 因此这里用 HttpURLConnection 自行实现同步请求并解析 JSON，
 * 地址规范化与明文 HTTP 校验复用 ButlerApi 的 companion 方法，
 * 保证与前台一致的安全规则（公网明文 HTTP 一律拒绝）。
 *
 * 周期最小 15 分钟（WorkManager 限制），不是精确闹钟：
 * 提醒可能在到时后 15 分钟内才弹出；前台打开时仍有 25 秒轮询弹窗。
 * 国产 ROM 省电策略可能延迟/杀掉任务，需用户允许通知并加省电白名单。
 */
class ReminderWorker(
    context: Context,
    params: WorkerParameters
) : Worker(context, params) {

    override fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences("butler", Context.MODE_PRIVATE)
        val baseUrl = ButlerApi.normalizeBaseUrl(prefs.getString("base_url", "") ?: "")
        val token = prefs.getString("token", "") ?: ""
        // 未绑定：没有可拉取的后端，直接成功，避免无意义重试
        if (baseUrl.isBlank() || token.isBlank()) return Result.success()
        if (!ButlerApi.isAllowedBaseUrl(baseUrl)) return Result.success()

        val json = try {
            syncRequest(baseUrl, token, "GET", "/api/reminders/due", null)
        } catch (e: Exception) {
            // 网络不通（小主机离线/WiFi 切换等）：交给 WorkManager 退避重试
            return Result.retry()
        } ?: return Result.success() // 401/403 等业务错误：重试不会好，等重新绑定

        if (!json.optBoolean("ok")) {
            // 绑定失效等业务错误重试也不会好，等下个周期/用户重新绑定
            return Result.success()
        }
        val due = json.optJSONArray("due") ?: return Result.success()
        ensureChannel(applicationContext)
        for (i in 0 until due.length()) {
            val r = due.optJSONObject(i) ?: continue
            val id = r.optLong("id")
            val triggerAt = r.optString("trigger_at")
            val title = "提醒${r.optString("target")}${r.optString("matter")}"
            val body = "时间：${triggerAt.replace("T", " ").take(16)}" +
                r.optString("creator").takeIf { it.isNotBlank() }
                    ?.let { " · 来自 $it" }.orEmpty()
            if (postNotification(id, title, body)) {
                // 通知已发出才 ack 投递，避免下个周期/前台轮询重复提醒同一条。
                // 注意：ack 后前台弹窗不再出现，这条通知即为本次提醒的提示；
                // ack 失败不回滚通知，后端下次仍会返回，届时同 id 通知会被覆盖刷新。
                try {
                    val ackBody = JSONObject()
                    if (triggerAt.isNotBlank()) ackBody.put("trigger_at", triggerAt)
                    syncRequest(baseUrl, token, "POST", "/api/reminders/$id/ack", ackBody)
                } catch (_: Exception) {
                    // ack 失败忽略，见上
                }
            }
            // 无通知权限时不 ack：等用户打开应用时前台弹窗仍能看到
        }
        return Result.success()
    }

    private fun postNotification(id: Long, title: String, body: String): Boolean {
        val context = applicationContext
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return false
        val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE)
            as? NotificationManager ?: return false
        // 用户在系统设置里关了本应用通知/渠道时 notify() 会静默丢弃：
        // 此时返回 false 不 ack，等打开应用时前台弹窗还能看到，不静默丢失
        if (!mgr.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = mgr.getNotificationChannel(CHANNEL_ID)
            if (channel != null && channel.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(
            context,
            id.toInt(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }
        val note = builder
            .setSmallIcon(R.drawable.ic_stat_reminder)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        // 与前台轮询用同一通知 id（提醒 id），同一条提醒不会叠两条通知
        mgr.notify(if (id.toInt() != 0) id.toInt() else 1, note)
        return true
    }

    private fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE)
                as? NotificationManager ?: return
            // 与 MainActivity 复用同一渠道 family_butler_reminders
            val channel = NotificationChannel(
                CHANNEL_ID,
                "家庭管家提醒",
                NotificationManager.IMPORTANCE_HIGH
            ).apply { description = "家庭提醒到时通知" }
            mgr.createNotificationChannel(channel)
        }
    }

    /** 同步 HTTP 请求，返回解析后的 JSON；网络异常向上抛，非 2xx 返回 null。 */
    private fun syncRequest(
        baseUrl: String,
        token: String,
        method: String,
        path: String,
        body: JSONObject?
    ): JSONObject? {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                instanceFollowRedirects = false
                connectTimeout = 4000
                readTimeout = 8000
                setRequestProperty("Authorization", "Bearer $token")
                if (body != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    OutputStreamWriter(outputStream, "UTF-8").use { it.write(body.toString()) }
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (code !in 200..299) return null
            return if (text.isNotBlank()) JSONObject(text) else JSONObject()
        } finally {
            conn?.disconnect()
        }
    }

    companion object {
        const val UNIQUE_WORK_NAME = "family_butler_reminder_poll"
        private const val CHANNEL_ID = "family_butler_reminders"
    }
}
