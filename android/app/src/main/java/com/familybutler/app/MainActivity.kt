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
import com.familybutler.app.ui.ChatScreen
import com.familybutler.app.ui.FamilyScreen
import com.familybutler.app.ui.OpenChatTarget
import com.familybutler.app.ui.ServicesScreen
import com.familybutler.app.ui.SettingsScreen
import kotlinx.coroutines.delay
import org.json.JSONObject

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
    LaunchedEffect(Unit) {
        val window = (view.context as? android.app.Activity)?.window
        if (window != null) {
            window.statusBarColor = Color(0xFFF3EDF7).toArgb()
            window.navigationBarColor = Color(0xFFFFFBFE).toArgb()
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility =
                android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                    android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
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
                    onClearInitialTarget = { pendingChatTarget = null }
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
    }
}
