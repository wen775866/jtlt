package com.familybutler.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SmartToy
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.isSpecified
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.familybutler.app.net.ButlerApi
import java.util.concurrent.TimeUnit
import com.familybutler.app.ui.ButlerScreen
import com.familybutler.app.ui.CallUiState
import com.familybutler.app.ui.CallWebViewScreen
import com.familybutler.app.ui.ChatScreen
import com.familybutler.app.ui.FamilyScreen
import com.familybutler.app.ui.IncomingCallOverlay
import com.familybutler.app.ui.OpenChatTarget
import com.familybutler.app.ui.ServicesScreen
import com.familybutler.app.ui.SettingsScreen
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import kotlin.coroutines.resume

class MainActivity : ComponentActivity() {
    private val requestNotificationPerm = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* 用户选择结果不阻塞主界面 */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ensureNotificationChannel(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestNotificationPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        enqueueReminderWorker(this)
        setContent { FamilyButlerApp() }
    }
}

private const val REMINDER_CHANNEL_ID = "family_butler_reminders"

private fun ensureNotificationChannel(context: Context) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val channel = NotificationChannel(
            REMINDER_CHANNEL_ID,
            "家庭管家提醒",
            NotificationManager.IMPORTANCE_HIGH
        ).apply { description = "家庭提醒到时通知" }
        mgr.createNotificationChannel(channel)
    }
}

/**
 * 真后台提醒：WorkManager 周期任务（系统最小间隔 15 分钟，非精确闹钟，
 * 无需精确闹钟权限；开机后由 WorkManager 内置机制自动恢复）。
 * 前台打开时仍保留 25 秒轮询弹窗，后台/关掉界面时靠此任务发系统通知。
 * 注意：国产 ROM 省电策略可能延迟甚至杀掉周期任务，需用户在系统设置里
 * 允许本应用通知、并加入省电白名单/允许后台运行（设置页有文案引导）。
 */
private fun enqueueReminderWorker(context: Context) {
    val request = PeriodicWorkRequestBuilder<ReminderWorker>(15, TimeUnit.MINUTES)
        .setConstraints(
            Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
        )
        .build()
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        ReminderWorker.UNIQUE_WORK_NAME,
        ExistingPeriodicWorkPolicy.KEEP,
        request
    )
}

private fun postReminderNotification(context: Context, id: Int, title: String, body: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) return
    val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, REMINDER_CHANNEL_ID)
    } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
    }
    val note = builder
        .setSmallIcon(R.drawable.ic_stat_reminder)
        .setContentTitle(title)
        .setContentText(body)
        .setAutoCancel(true)
        .build()
    mgr.notify(id, note)
}

/** 一通正在响铃的来电（全局弹窗/接听覆盖层用） */
private data class IncomingCall(
    val id: String,
    val callerDeviceId: Long,
    val callerName: String,
    val media: String // audio / video
)

private data class OutgoingCall(
    val peerDeviceId: Long,
    val peerName: String,
    val media: String // audio / video
)

// 通话事件 type/state 的兼容匹配：后端契约只给了字段没枚举取值，
// 这里把常见命名都认下，type 和 state 任一命中即算。
private val CALL_TERMINAL_WORDS = setOf(
    "ended", "call_ended", "cancelled", "canceled", "call_cancelled",
    "call_canceled", "rejected", "call_rejected", "timeout", "timed_out",
    "missed", "call_missed", "hangup", "hung_up", "finished", "completed",
    "declined", "busy"
)
private val CALL_INCOMING_TYPES = setOf(
    "incoming", "call_incoming", "incoming_call", "ringing", "created",
    "call_created", "invite", "invited", "ring"
)
private val CALL_RINGING_STATES = setOf(
    "ringing", "incoming", "calling", "pending", "waiting", "invited"
)
private val CALL_ACTIVE_STATES = setOf(
    "active", "connected", "in_call", "ongoing", "accepted", "answered"
)

private fun isTerminalCall(type: String, state: String): Boolean =
    type in CALL_TERMINAL_WORDS || state in CALL_TERMINAL_WORDS

private fun isIncomingCallEvent(type: String, state: String): Boolean =
    type in CALL_INCOMING_TYPES || state in CALL_RINGING_STATES

private fun callNotificationId(callId: String): Int =
    900_000 + (callId.hashCode() and 0xFFFF)

private fun cancelCallNotification(context: Context, callId: String) {
    val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    mgr?.cancel(callNotificationId(callId))
}

private fun scaleTypography(base: Typography, factor: Float): Typography {
    fun TextUnit.s(): TextUnit = if (isSpecified) this * factor else this
    return base.copy(
        displayLarge = base.displayLarge.copy(fontSize = base.displayLarge.fontSize.s()),
        headlineLarge = base.headlineLarge.copy(fontSize = base.headlineLarge.fontSize.s()),
        titleLarge = base.titleLarge.copy(fontSize = base.titleLarge.fontSize.s()),
        titleMedium = base.titleMedium.copy(fontSize = base.titleMedium.fontSize.s()),
        bodyLarge = base.bodyLarge.copy(fontSize = base.bodyLarge.fontSize.s()),
        bodyMedium = base.bodyMedium.copy(fontSize = base.bodyMedium.fontSize.s()),
        labelLarge = base.labelLarge.copy(fontSize = base.labelLarge.fontSize.s()),
        labelMedium = base.labelMedium.copy(fontSize = base.labelMedium.fontSize.s())
    )
}

private data class Tab(val label: String, val icon: ImageVector)

@Composable
fun FamilyButlerApp() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val main = remember { Handler(Looper.getMainLooper()) }
    val tabs = listOf(
        Tab("聊天", Icons.Filled.Chat),
        Tab("家人", Icons.Filled.People),
        Tab("AI管家", Icons.Filled.SmartToy),
        Tab("服务", Icons.Filled.Folder),
        Tab("设置", Icons.Filled.Settings)
    )
    var selected by remember { mutableIntStateOf(0) }
    var largeText by remember { mutableStateOf(prefs.getBoolean("large_text", false)) }
    var bindingVersion by remember { mutableIntStateOf(0) }
    var pendingChatTarget by remember { mutableStateOf<OpenChatTarget?>(null) }
    var dueQueue by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    val notifiedKeys = remember { mutableSetOf<String>() }
    // 正在响铃的来电、已接听的来电与正在拨出的通话（均在 MainActivity 全屏层渲染，盖住底部导航）
    var incomingCall by remember { mutableStateOf<IncomingCall?>(null) }
    var activeIncomingCall by remember { mutableStateOf<IncomingCall?>(null) }
    var activeOutgoingCall by remember { mutableStateOf<OutgoingCall?>(null) }

    // 到时提醒轮询 + 系统通知 + 应用内弹窗
    LaunchedEffect(bindingVersion) {
        while (true) {
            val api = ButlerApi(
                prefs.getString("base_url", "") ?: "",
                prefs.getString("token", "") ?: ""
            )
            if (api.isBound) {
                api.dueReminders { json, err ->
                    main.post {
                        if (err == null && json?.optBoolean("ok") == true) {
                            val arr = json.optJSONArray("due") ?: return@post
                            val items = (0 until arr.length()).map { arr.getJSONObject(it) }
                            dueQueue = items
                            items.forEach { r ->
                                val id = r.optLong("id")
                                val trigger = r.optString("trigger_at")
                                val key = "$id:$trigger"
                                if (notifiedKeys.add(key)) {
                                    postReminderNotification(
                                        context,
                                        if (id.toInt() != 0) id.toInt() else 1,
                                        "提醒${r.optString("target")}${r.optString("matter")}",
                                        "时间：${trigger.replace("T", " ").take(16)}"
                                    )
                                }
                            }
                        }
                    }
                }
            } else {
                dueQueue = emptyList()
            }
            delay(25_000)
        }
    }

    // 全局来电长轮询：已绑定就一直挂着（wait 20 秒），失败退避重试。
    // 原生与通话页（WebView）是双消费者：各自维护 since_seq 游标，
    // 服务端按游标回放、互不消费，所以这里推进 seq 不会吞掉通话页的事件，
    // 通话页推进也不会让原生漏掉来电。通话中本轮询继续跑，
    // 新来电靠 CallUiState 判断忙线自动拒接。
    LaunchedEffect(bindingVersion) {
        var sinceSeq = 0L
        var failureStreak = 0
        val seenCallIds = mutableSetOf<String>()
        // active_call 曾经确认过这通响铃来电的 id；之后 active_call 变 null
        // 才据此自动关弹窗（若后端 active_call 只表示已接通的通话，
        // 它永远不会等于响铃 id，关弹窗就只靠终局事件，不会误关）
        var confirmedRingingId: String? = null

        fun offerIncoming(api: ButlerApi, incoming: IncomingCall) {
            if (CallUiState.isOpen || activeIncomingCall != null || activeOutgoingCall != null || incomingCall != null) {
                // 正在通话（或已有来电在响）：自动拒接，不弹窗打断
                api.rejectCall(incoming.id) { _, _ -> }
            } else {
                incomingCall = incoming
                val label = if (incoming.media == "video") "视频通话" else "语音通话"
                postReminderNotification(
                    context,
                    callNotificationId(incoming.id),
                    if (incoming.media == "video") "视频来电" else "语音来电",
                    "${incoming.callerName} 邀请你$label"
                )
            }
        }

        while (true) {
            val api = ButlerApi(
                prefs.getString("base_url", "") ?: "",
                prefs.getString("token", "") ?: ""
            )
            if (!api.isBound) {
                incomingCall = null
                delay(5_000)
                continue
            }
            val myDeviceId = prefs.getLong("device_id", 0L)
            val (json, err) = suspendCancellableCoroutine<Pair<JSONObject?, String?>> { cont ->
                api.callEvents(sinceSeq, 20_000) { j, e ->
                    if (cont.isActive) cont.resume(j to e)
                }
            }
            if (err != null || json == null || json.optBoolean("ok") != true) {
                failureStreak++
                delay(minOf(15_000L, 3_000L * failureStreak))
                continue
            }
            failureStreak = 0
            // 以服务端 next_seq 为准：后端重启后 seq 归零，游标要跟着回退，
            // 否则 since_seq 永远大于现有最大 seq、每轮都回放全部旧事件
            if (json.has("next_seq")) {
                sinceSeq = json.optLong("next_seq", sinceSeq).coerceAtLeast(0L)
            }

            val events = json.optJSONArray("events")
            val batch = mutableListOf<Pair<String, JSONObject>>()
            if (events != null) {
                for (i in 0 until events.length()) {
                    val event = events.optJSONObject(i) ?: continue
                    val call = event.optJSONObject("call") ?: continue
                    val seq = event.optLong("seq")
                    if (seq > sinceSeq) sinceSeq = seq
                    batch.add(event.optString("type").lowercase() to call)
                }
            }
            // 同一批里已经结束的通话（旧事件回放）不要先弹窗再关
            val terminalIds = batch
                .filter { (type, call) ->
                    isTerminalCall(type, call.optString("state").lowercase())
                }
                .map { it.second.optString("id") }
                .toSet()

            for ((type, call) in batch) {
                val id = call.optString("id")
                if (id.isBlank() || id == "null") continue
                val state = call.optString("state").lowercase()
                if (isTerminalCall(type, state)) {
                    // 对方取消/超时/挂断：自动关掉响铃弹窗
                    seenCallIds.add(id)
                    if (incomingCall?.id == id) {
                        incomingCall = null
                        cancelCallNotification(context, id)
                    }
                    if (confirmedRingingId == id) confirmedRingingId = null
                    continue
                }
                if (state in CALL_ACTIVE_STATES) {
                    // 已接通（多半是本机通话页在处理）：不弹窗，
                    // 若还挂着它的响铃弹窗说明已在别处接听，关掉
                    seenCallIds.add(id)
                    if (incomingCall?.id == id) {
                        incomingCall = null
                        cancelCallNotification(context, id)
                    }
                    continue
                }
                if (!isIncomingCallEvent(type, state)) continue
                val callerId = if (call.isNull("caller_device_id")) 0L
                    else call.optLong("caller_device_id")
                if (myDeviceId != 0L && callerId == myDeviceId) continue // 我拨出的
                if (id in terminalIds) {
                    seenCallIds.add(id)
                    continue
                }
                if (!seenCallIds.add(id)) continue // 同一通来电只弹窗一次
                offerIncoming(
                    api,
                    IncomingCall(
                        id = id,
                        callerDeviceId = callerId,
                        callerName = call.optString("caller_name").ifBlank { "家人" },
                        media = if (call.optString("media") == "video") "video" else "audio"
                    )
                )
            }

            // active_call 对账：补漏响铃来电 + 确认后消失自动关弹窗
            if (json.has("active_call")) {
                val active = json.optJSONObject("active_call")
                if (active == null) {
                    val ringing = incomingCall
                    if (ringing != null && confirmedRingingId == ringing.id) {
                        incomingCall = null
                        confirmedRingingId = null
                        cancelCallNotification(context, ringing.id)
                    }
                } else {
                    val activeId = active.optString("id")
                    val activeState = active.optString("state").lowercase()
                    if (activeId.isNotBlank() && incomingCall?.id == activeId) {
                        confirmedRingingId = activeId
                    } else if (activeId.isNotBlank() && activeId !in seenCallIds &&
                        activeId !in terminalIds &&
                        activeState in CALL_RINGING_STATES &&
                        !isTerminalCall("", activeState)
                    ) {
                        val callerId = if (active.isNull("caller_device_id")) 0L
                            else active.optLong("caller_device_id")
                        if (myDeviceId == 0L || callerId != myDeviceId) {
                            seenCallIds.add(activeId)
                            confirmedRingingId = activeId
                            offerIncoming(
                                api,
                                IncomingCall(
                                    id = activeId,
                                    callerDeviceId = callerId,
                                    callerName = active.optString("caller_name")
                                        .ifBlank { "家人" },
                                    media = if (active.optString("media") == "video")
                                        "video" else "audio"
                                )
                            )
                        }
                    }
                }
            }
            // 服务端若没真的长等，避免空转打满请求
            delay(300)
        }
    }

    val typography = if (largeText) scaleTypography(Typography(), 1.18f) else Typography()
    // 浅色 + 紫色主题，与顶部状态栏（浅紫 #F3EDF7）一致，不再纯黑
    val colorScheme = lightColorScheme(
        primary = Color(0xFF6750A4),
        onPrimary = Color.White,
        primaryContainer = Color(0xFFEADDFF),
        onPrimaryContainer = Color(0xFF21005D),
        secondary = Color(0xFF625B71),
        secondaryContainer = Color(0xFFE8DEF8),
        onSecondaryContainer = Color(0xFF1D192B),
        background = Color(0xFFFFFBFE),
        onBackground = Color(0xFF1C1B1F),
        surface = Color(0xFFFFFBFE),
        onSurface = Color(0xFF1C1B1F),
        surfaceVariant = Color(0xFFE7E0EC),
        onSurfaceVariant = Color(0xFF49454F)
    )
    val view = LocalView.current
    val isCallOverlayOpen = incomingCall != null || activeIncomingCall != null || activeOutgoingCall != null || CallUiState.isOpen
    LaunchedEffect(isCallOverlayOpen) {
        val window = (view.context as? android.app.Activity)?.window
        if (window != null) {
            if (isCallOverlayOpen) {
                window.statusBarColor = Color(0xFF2A2A2D).toArgb()
                window.navigationBarColor = Color(0xFF111113).toArgb()
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility = 0
            } else {
                window.statusBarColor = Color(0xFFF3EDF7).toArgb()
                window.navigationBarColor = Color(0xFFFFFBFE).toArgb()
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility =
                    android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                        android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            }
        }
    }
    MaterialTheme(colorScheme = colorScheme, typography = typography) {
        val activeDue = dueQueue.firstOrNull()
        if (activeDue != null) {
            val rid = activeDue.optLong("id")
            val triggerAt = activeDue.optString("trigger_at")
            fun handleDue(mode: String) {
                val api = ButlerApi(
                    prefs.getString("base_url", "") ?: "",
                    prefs.getString("token", "") ?: ""
                )
                // 推迟/完成失败时绝不 ack：ack 会让后端不再投递，提醒就被吞了。
                // 失败保留弹窗并提示，用户可重试或点「知道了」。
                val afterAck: (JSONObject?, String?) -> Unit = { json, err ->
                    if (err != null || json?.optBoolean("ok") != true) {
                        main.post {
                            Toast.makeText(context, "操作失败，提醒还在，请检查小主机连接后重试", Toast.LENGTH_LONG).show()
                        }
                    } else api.ackReminder(rid, triggerAt.ifBlank { null }) { _, _ ->
                        main.post {
                            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                            nm?.cancel(if (rid.toInt() != 0) rid.toInt() else 1)
                            dueQueue = dueQueue.filterNot {
                                it.optLong("id") == rid && it.optString("trigger_at") == triggerAt
                            }
                        }
                    }
                }
                when (mode) {
                    "postpone" -> api.postponeReminder(rid, 10, afterAck)
                    "complete" -> api.completeReminder(rid, afterAck)
                    else -> afterAck(JSONObject().put("ok", true), null)
                }
            }
            AlertDialog(
                onDismissRequest = { handleDue("ack") },
                title = { Text("提醒时间到") },
                text = {
                    Text(
                        "提醒${activeDue.optString("target")}${activeDue.optString("matter")}\n" +
                            triggerAt.replace("T", " ").take(16) +
                            " · 来自 ${activeDue.optString("creator")}"
                    )
                },
                confirmButton = {
                    TextButton(onClick = { handleDue("ack") }) { Text("知道了") }
                },
                dismissButton = {
                    androidx.compose.foundation.layout.Row {
                        TextButton(onClick = { handleDue("postpone") }) { Text("推迟10分") }
                        TextButton(onClick = { handleDue("complete") }) { Text("已完成") }
                    }
                }
            )
        }

        // 来电全屏覆盖层：盖住底部导航；点拒接或按返回调后端 reject，接听无缝进入通话页
        Box(Modifier.fillMaxSize()) {
            Scaffold(
                bottomBar = {
                    NavigationBar {
                        tabs.forEachIndexed { index, tab ->
                            NavigationBarItem(
                                selected = selected == index,
                                onClick = { selected = index },
                                icon = { Icon(tab.icon, contentDescription = tab.label) },
                                label = { Text(tab.label) }
                            )
                        }
                    }
                }
            ) { padding ->
                val modifier = Modifier.padding(padding)
                when (selected) {
                    0 -> ChatScreen(
                        modifier = modifier,
                        bindingVersion = bindingVersion,
                        initialTarget = pendingChatTarget,
                        onClearInitialTarget = { pendingChatTarget = null },
                        onStartOutgoingCall = { peerId, peerName, media ->
                            if (activeIncomingCall == null && incomingCall == null && activeOutgoingCall == null) {
                                activeOutgoingCall = OutgoingCall(peerId, peerName, media)
                            }
                        }
                    )
                    1 -> FamilyScreen(
                        modifier = modifier,
                        bindingVersion = bindingVersion,
                        onOpenChat = { target ->
                            pendingChatTarget = target
                            selected = 0
                        }
                    )
                    2 -> ButlerScreen(modifier = modifier, bindingVersion = bindingVersion)
                    3 -> ServicesScreen(modifier = modifier, bindingVersion = bindingVersion)
                    else -> SettingsScreen(
                        modifier = modifier,
                        largeText = largeText,
                        onToggleLargeText = { next ->
                            largeText = next
                            prefs.edit().putBoolean("large_text", next).apply()
                        },
                        onBindingChanged = { bindingVersion++ }
                    )
                }
            }

            incomingCall?.let { call ->
                fun rejectIncoming() {
                    incomingCall = null
                    cancelCallNotification(context, call.id)
                    ButlerApi(
                        prefs.getString("base_url", "") ?: "",
                        prefs.getString("token", "") ?: ""
                    ).rejectCall(call.id) { _, _ -> }
                }
                IncomingCallOverlay(
                    callerName = call.callerName,
                    media = call.media,
                    onAccept = {
                        incomingCall = null
                        cancelCallNotification(context, call.id)
                        activeIncomingCall = call
                    },
                    onReject = { rejectIncoming() }
                )
            }

            // 已接听来电的通话覆盖层（盖住底部导航，关掉后回到原界面）
            activeIncomingCall?.let { call ->
                CallWebViewScreen(
                    api = ButlerApi(
                        prefs.getString("base_url", "") ?: "",
                        prefs.getString("token", "") ?: ""
                    ),
                    mode = "incoming",
                    peerId = call.callerDeviceId.takeIf { it > 0L },
                    peerName = call.callerName,
                    media = call.media,
                    callId = call.id,
                    onClose = { activeIncomingCall = null }
                )
            }

            // 主动拨出的通话覆盖层（同样全屏盖住底部导航，保证挂断按钮绝不被遮挡）
            activeOutgoingCall?.let { call ->
                CallWebViewScreen(
                    api = ButlerApi(
                        prefs.getString("base_url", "") ?: "",
                        prefs.getString("token", "") ?: ""
                    ),
                    mode = "outgoing",
                    peerId = call.peerDeviceId,
                    peerName = call.peerName,
                    media = call.media,
                    callId = null,
                    onClose = { activeOutgoingCall = null }
                )
            }
        }
    }
}
