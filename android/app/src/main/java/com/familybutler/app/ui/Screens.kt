package com.familybutler.app.ui

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.familybutler.app.net.ButlerApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class OpenChatTarget(
    val key: String,
    val name: String,
    val peerDeviceId: Long?,
    val peerReadUpTo: Long? = null
)

/** 界面统一错误文案：后端 code/传输异常都映射中文，不裸显英文 */
private fun apiErrorText(json: JSONObject?, err: String?, fallback: String): String =
    ButlerApi.errorMessage(json, err, fallback)

@Composable
private fun InfoCard(
    title: String,
    body: String,
    action: String? = null,
    onAction: () -> Unit = {}
) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp)) {
            Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(6.dp))
            Text(body)
            if (action != null) {
                Spacer(Modifier.height(12.dp))
                Button(onClick = onAction) { Text(action) }
            }
        }
    }
}

/**
 * 微信式输入栏：文字 / 按住说话（真录音，16kHz WAV）/ 选图（聊天页）。
 * onSendVoice 收到 WAV 字节与时长秒数，处理完回调 done(ok)。
 * voiceMaxSeconds：管家语音识别上限 20 秒，聊天语音 60 秒，到时自动停并发送。
 */
@Composable
fun WeChatInputBar(
    onSendText: (String, (Boolean) -> Unit) -> Unit,
    onSendVoice: (ByteArray, Int, (Boolean) -> Unit) -> Unit,
    placeholder: String = "发送消息",
    modifier: Modifier = Modifier,
    voiceMaxSeconds: Int = 60,
    onVoiceNotice: (String) -> Unit = {},
    onPickImage: (() -> Unit)? = null
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // 默认停在文字输入模式，方便老人/家人直接输入
    var voiceMode by remember { mutableStateOf(false) }
    var text by remember { mutableStateOf("") }
    var recording by remember { mutableStateOf(false) }
    var recordSeconds by remember { mutableStateOf(0) }
    var sending by remember { mutableStateOf(false) }
    val recorder = remember(voiceMaxSeconds) { WavRecorder(voiceMaxSeconds) }
    var timerJob by remember { mutableStateOf<Job?>(null) }
    // 本次按压是否已处理（自动停发送后，松手不要再发一次）
    var pressHandled by remember { mutableStateOf(false) }

    DisposableEffect(Unit) {
        onDispose {
            timerJob?.cancel()
            recorder.cancel()
        }
    }

    val micPermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (!granted) {
            onVoiceNotice("没有录音权限，发不了语音。请在手机系统设置里允许本应用使用麦克风，再按住说话")
        } else {
            onVoiceNotice("录音权限已允许，再按住说话")
        }
    }

    fun finishRecording(send: Boolean) {
        if (pressHandled) return
        pressHandled = true
        timerJob?.cancel()
        timerJob = null
        recording = false
        if (!send) {
            recorder.cancel()
            return
        }
        // stop() 要等录音线程收尾，放后台线程避免卡界面
        sending = true
        Thread {
            val result = recorder.stop()
            Handler(Looper.getMainLooper()).post {
                if (result == null) {
                    sending = false
                    onVoiceNotice("录音太短了，按住多说一会儿再松开")
                } else {
                    onSendVoice(result.wavBytes, result.durationSec) { ok ->
                        sending = false
                        if (!ok) { /* 失败提示由调用方 notice 给出 */ }
                    }
                }
            }
        }.start()
    }

    Surface(modifier.fillMaxWidth(), tonalElevation = 2.dp) {
        Row(
            Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = { voiceMode = !voiceMode }) {
                Icon(
                    if (voiceMode) Icons.Filled.Keyboard else Icons.Filled.Mic,
                    contentDescription = if (voiceMode) "切换到文本输入" else "切换到语音输入"
                )
            }
            if (voiceMode) {
                Box(
                    Modifier
                        .weight(1f)
                        .height(48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(
                            if (recording) MaterialTheme.colorScheme.primaryContainer
                            else MaterialTheme.colorScheme.surfaceVariant
                        )
                        .pointerInput(sending) {
                            if (sending) return@pointerInput
                            detectTapGestures(
                                onPress = {
                                    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                                        != PackageManager.PERMISSION_GRANTED
                                    ) {
                                        micPermission.launch(Manifest.permission.RECORD_AUDIO)
                                        return@detectTapGestures
                                    }
                                    pressHandled = false
                                    if (!recorder.start()) {
                                        onVoiceNotice("录音启动失败，麦克风可能被其他应用占用")
                                        return@detectTapGestures
                                    }
                                    recording = true
                                    recordSeconds = 0
                                    timerJob = scope.launch {
                                        val startedAt = System.currentTimeMillis()
                                        while (true) {
                                            delay(250)
                                            val elapsed =
                                                ((System.currentTimeMillis() - startedAt) / 1000).toInt()
                                            recordSeconds = elapsed
                                            if (elapsed >= voiceMaxSeconds) {
                                                onVoiceNotice("已录满 $voiceMaxSeconds 秒，自动发送")
                                                finishRecording(send = true)
                                                break
                                            }
                                        }
                                    }
                                    val released = tryAwaitRelease()
                                    // 正常松开才发送；手势被取消（滑走/来电）则丢弃
                                    finishRecording(send = released)
                                }
                            )
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        when {
                            sending -> "发送中…"
                            recording -> "松开 发送（已录 ${recordSeconds} 秒）"
                            else -> "按住 说话"
                        },
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            } else {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    modifier = Modifier.weight(1f),
                    placeholder = { Text(placeholder) },
                    singleLine = true
                )
                Button(
                    enabled = !sending && text.isNotBlank(),
                    onClick = {
                        val trimmed = text.trim()
                        if (trimmed.isNotEmpty()) {
                            sending = true
                            onSendText(trimmed) { ok ->
                                sending = false
                                if (ok) text = ""
                            }
                        }
                    },
                    modifier = Modifier.padding(start = 8.dp)
                ) { Text(if (sending) "发送中" else "发送") }
            }
            if (onPickImage != null) {
                IconButton(onClick = onPickImage, enabled = !sending) {
                    Icon(Icons.Filled.Image, contentDescription = "发送图片")
                }
            }
        }
    }
}

private data class ConversationRow(
    val key: String,
    val peerDeviceId: Long?,
    val name: String,
    val lastId: Long,
    val lastMessage: String,
    val lastTime: String,
    // 后端未读数（旧后端没有此字段时为 null，回退本地已读判断）
    val unreadCount: Int? = null,
    val peerReadUpTo: Long? = null
)

private fun chatTime(createdAt: String): String =
    if (createdAt.length >= 16) createdAt.substring(11, 16) else ""

private data class ChatMsg(
    val id: Long,
    val deviceId: Long,
    val sender: String,
    val text: String,
    val createdAt: String,
    val kind: String = "text", // text / image / voice / call
    val fileId: Long? = null,
    val fileName: String = "",
    val durationSec: Int = 0
)

private fun parseChatMsg(json: JSONObject): ChatMsg = ChatMsg(
    id = json.optLong("id"),
    deviceId = json.optLong("device_id"),
    sender = json.optString("sender"),
    text = if (json.isNull("text")) "" else json.optString("text"),
    createdAt = json.optString("created_at"),
    kind = json.optString("kind", "text").ifBlank { "text" },
    fileId = if (json.isNull("file_id")) null
        else json.optLong("file_id").takeIf { it > 0L },
    fileName = if (json.isNull("file_name")) "" else json.optString("file_name"),
    durationSec = json.optInt("duration_sec", 0)
)

@Composable
fun ChatScreen(
    modifier: Modifier = Modifier,
    bindingVersion: Int = 0,
    initialTarget: OpenChatTarget? = null,
    onClearInitialTarget: () -> Unit = {},
    onStartOutgoingCall: (peerDeviceId: Long, peerName: String, media: String) -> Unit = { _, _, _ -> }
) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember(bindingVersion) {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    var query by remember { mutableStateOf("") }
    var openTarget by remember { mutableStateOf<OpenChatTarget?>(initialTarget) }
    var conversations by remember { mutableStateOf<List<ConversationRow>>(emptyList()) }
    var listNotice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(initialTarget) {
        if (initialTarget != null) {
            openTarget = initialTarget
            onClearInitialTarget()
        }
    }

    val opened = openTarget
    if (opened != null) {
        if (api.isBound) {
            LiveConversationScreen(
                target = opened,
                api = api,
                myDeviceId = prefs.getLong("device_id", 0L),
                myName = prefs.getString("user", "") ?: "",
                onBack = { openTarget = null },
                onStartOutgoingCall = onStartOutgoingCall,
                modifier = modifier
            )
        } else {
            DemoConversationScreen(
                name = opened.name,
                banner = if (opened.name == "家庭群")
                    "演示数据：还没绑定小主机。去「设置」绑定后，这里就是真群聊。"
                else
                    "演示会话：绑定小主机后即可与家人私聊。",
                onBack = { openTarget = null },
                modifier = modifier
            )
        }
        return
    }

    LaunchedEffect(bindingVersion) {
        if (!api.isBound) return@LaunchedEffect
        while (true) {
            api.conversations { json, err ->
                main.post {
                    val arr = json?.optJSONArray("conversations")
                    when {
                        err == null && json?.optBoolean("ok") == true && arr != null -> {
                            conversations = (0 until arr.length()).map { i ->
                                val o = arr.getJSONObject(i)
                                val lastMsg = if (o.isNull("last_message")) "" else o.optString("last_message")
                                ConversationRow(
                                    key = o.optString("key"),
                                    peerDeviceId = if (o.isNull("peer_device_id")) null else o.optLong("peer_device_id"),
                                    name = o.optString("name"),
                                    lastId = o.optLong("last_id"),
                                    lastMessage = lastMsg.ifBlank {
                                        when (o.optString("last_kind")) {
                                            "image" -> "[图片]"
                                            "voice" -> "[语音]"
                                            "call" -> "[通话]"
                                            else -> lastMsg
                                        }
                                    },
                                    lastTime = if (o.isNull("last_time")) "" else o.optString("last_time"),
                                    unreadCount = if (o.has("unread_count") && !o.isNull("unread_count"))
                                        o.optInt("unread_count") else null,
                                    peerReadUpTo = if (o.has("peer_read_up_to") && !o.isNull("peer_read_up_to"))
                                        o.optLong("peer_read_up_to") else null
                                )
                            }
                            listNotice = null
                        }
                        err == null && json?.optString("error") == "unauthorized" ->
                            listNotice = "登录已失效，请去「设置」重新绑定小主机"
                        else ->
                            listNotice = "小主机连不上，点开重试"
                    }
                }
            }
            delay(5000)
        }
    }

    val demoRows = listOf(
        ConversationRow("group", null, "家庭群", 2, "演示 · 妈妈：周末回家吃饭", "2027-01-01T17:02:00"),
        ConversationRow("dm:demo1", -1, "妈妈", 1, "演示 · 记得带伞", "2027-01-01T16:40:00"),
        ConversationRow("dm:demo2", -2, "爸爸", 0, "演示 · 好的", "")
    )
    val source = if (api.isBound) conversations else demoRows
    val shown = source.filter {
        query.isBlank() || it.name.contains(query) || it.lastMessage.contains(query)
    }

    Column(modifier.fillMaxSize()) {
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            placeholder = { Text("搜索会话或消息") },
            singleLine = true
        )
        if (!api.isBound) {
            Text(
                "还没绑定小主机，下面是演示数据。去「设置」绑定后，群聊与私聊都是真实的。",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
            )
        }
        listNotice?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
            )
        }
        if (shown.isEmpty()) {
            Text(
                if (api.isBound && conversations.isEmpty()) "正在拉取会话…" else "没有找到会话",
                modifier = Modifier.padding(16.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        LazyColumn(Modifier.fillMaxSize()) {
            items(shown, key = { it.key }) { conv ->
                val readId = prefs.getLong("read_${conv.key}", 0L)
                val unread = api.isBound &&
                    (conv.unreadCount?.let { it > 0 } ?: (conv.lastId > readId))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable {
                            openTarget = OpenChatTarget(
                                conv.key, conv.name, conv.peerDeviceId, conv.peerReadUpTo
                            )
                        }
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box {
                        Box(
                            Modifier
                                .size(50.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(MaterialTheme.colorScheme.primaryContainer),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(conv.name.take(1), fontSize = 21.sp, fontWeight = FontWeight.Bold)
                        }
                        if (unread) {
                            val count = conv.unreadCount
                            if (count != null && count > 0) {
                                Box(
                                    Modifier
                                        .align(Alignment.TopEnd)
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(MaterialTheme.colorScheme.error)
                                        .padding(horizontal = 5.dp, vertical = 1.dp),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Text(
                                        if (count > 99) "99+" else count.toString(),
                                        fontSize = 11.sp,
                                        color = Color.White,
                                        fontWeight = FontWeight.Bold
                                    )
                                }
                            } else {
                                Box(
                                    Modifier
                                        .size(12.dp)
                                        .align(Alignment.TopEnd)
                                        .clip(CircleShape)
                                        .background(MaterialTheme.colorScheme.error)
                                )
                            }
                        }
                    }
                    Column(
                        Modifier
                            .weight(1f)
                            .padding(start = 12.dp)
                    ) {
                        Text(conv.name, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.height(2.dp))
                        Text(
                            conv.lastMessage,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1
                        )
                    }
                    Text(
                        chatTime(conv.lastTime),
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                HorizontalDivider(Modifier.padding(start = 78.dp))
            }
        }
    }
}

@Composable
private fun ConversationHeader(
    name: String,
    onBack: () -> Unit,
    onVoiceCall: (() -> Unit)? = null,
    onVideoCall: (() -> Unit)? = null
) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        IconButton(onClick = onBack) {
            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
        }
        Text(
            name,
            fontSize = 18.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f)
        )
        // 语音/视频通话入口（只有私聊传，群聊和演示会话不传）
        if (onVoiceCall != null) {
            IconButton(onClick = onVoiceCall) {
                Icon(Icons.Filled.Call, contentDescription = "语音通话")
            }
        }
        if (onVideoCall != null) {
            IconButton(onClick = onVideoCall) {
                Icon(Icons.Filled.Videocam, contentDescription = "视频通话")
            }
        }
    }
    HorizontalDivider()
}

/** 选图文件信息：显示名/大小/MIME（拿不到大小返回 -1，上传时流式再卡 10MB） */
private fun queryUriInfo(context: Context, uri: Uri): Triple<String, Long, String> {
    var name = ""
    var size = -1L
    try {
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (nameIdx >= 0) name = cursor.getString(nameIdx) ?: ""
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
            }
        }
    } catch (_: Exception) {
        // 拿不到就用默认名，后端会清洗
    }
    val mime = try {
        context.contentResolver.getType(uri) ?: "image/jpeg"
    } catch (_: Exception) {
        "image/jpeg"
    }
    if (name.isBlank()) {
        val ext = when (mime) {
            "image/png" -> "png"
            "image/gif" -> "gif"
            "image/webp" -> "webp"
            else -> "jpg"
        }
        name = "photo-${System.currentTimeMillis()}.$ext"
    }
    return Triple(name, size, mime)
}

/** 大图采样解码：最长边压到约 1024px，防 OOM */
private fun decodeSampledBitmap(bytes: ByteArray): Bitmap? {
    return try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        var sample = 1
        var w = bounds.outWidth
        var h = bounds.outHeight
        while (w / 2 >= 1024 || h / 2 >= 1024) {
            w /= 2; h /= 2; sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    } catch (_: Exception) {
        null
    }
}

@Composable
private fun ChatImageContent(
    api: ButlerApi,
    fileId: Long,
    fileName: String,
    imageCache: MutableMap<Long, Bitmap>,
    onPreview: (Bitmap) -> Unit
) {
    val main = remember { Handler(Looper.getMainLooper()) }
    var failed by remember(fileId) { mutableStateOf(false) }
    val bitmap = imageCache[fileId]
    LaunchedEffect(fileId) {
        if (imageCache.containsKey(fileId)) return@LaunchedEffect
        api.chatDownloadAttachment(fileId) { bytes, err ->
            if (err != null || bytes == null) {
                main.post { failed = true }
            } else {
                Thread {
                    val decoded = decodeSampledBitmap(bytes)
                    main.post {
                        if (decoded != null) {
                            if (imageCache.size > 40) imageCache.clear()
                            imageCache[fileId] = decoded
                        } else {
                            failed = true
                        }
                    }
                }.start()
            }
        }
    }
    when {
        bitmap != null -> {
            val aspect = bitmap.width.toFloat() / bitmap.height.coerceAtLeast(1)
            val widthDp = minOf(220f, 300f * aspect).coerceAtLeast(80f)
            Image(
                bitmap = bitmap.asImageBitmap(),
                contentDescription = fileName.ifBlank { "图片" },
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .width(widthDp.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable { onPreview(bitmap) }
            )
        }
        failed -> Text(
            "[图片加载失败，点开会话重试]",
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
        )
        else -> Text(
            "图片加载中…",
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
        )
    }
}

@Composable
private fun LiveConversationScreen(
    target: OpenChatTarget,
    api: ButlerApi,
    myDeviceId: Long,
    myName: String,
    onBack: () -> Unit,
    onStartOutgoingCall: (peerDeviceId: Long, peerName: String, media: String) -> Unit = { _, _, _ -> },
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val messages = remember(target.key) { mutableStateListOf<ChatMsg>() }
    var hasMore by remember(target.key) { mutableStateOf(false) }
    var loadingOlder by remember(target.key) { mutableStateOf(false) }
    var notice by remember(target.key) { mutableStateOf<String?>(null) }
    var loaded by remember(target.key) { mutableStateOf(false) }
    var lastId by remember(target.key) { mutableStateOf(0L) }
    var pendingDelete by remember(target.key) { mutableStateOf<ChatMsg?>(null) }
    // 已读回执：device_id -> last_read_id；私聊先用会话列表带过来的 peer_read_up_to 垫底
    var readReceipts by remember(target.key) {
        mutableStateOf<Map<Long, Long>>(
            if (target.peerDeviceId != null && target.peerReadUpTo != null)
                mapOf(target.peerDeviceId to target.peerReadUpTo)
            else emptyMap()
        )
    }
    var lastMarkedRead by remember(target.key) { mutableStateOf(0L) }
    var playingVoiceId by remember(target.key) { mutableStateOf<Long?>(null) }
    var loadingVoiceId by remember(target.key) { mutableStateOf<Long?>(null) }
    var previewBitmap by remember(target.key) { mutableStateOf<Bitmap?>(null) }
    val imageCache = remember(target.key) { mutableStateMapOf<Long, Bitmap>() }
    val main = remember { Handler(Looper.getMainLooper()) }
    val listState = rememberLazyListState()
    var mediaPlayer by remember(target.key) { mutableStateOf<MediaPlayer?>(null) }

    DisposableEffect(target.key) {
        onDispose {
            try { mediaPlayer?.release() } catch (_: Exception) { }
            mediaPlayer = null
        }
    }

    fun markRead(upTo: Long) {
        if (upTo <= lastMarkedRead) return
        lastMarkedRead = upTo
        api.markChatRead(target.peerDeviceId, upTo) { json, err ->
            if (err != null || json?.optBoolean("ok") != true) {
                // 失败就回退，下轮轮询再报一次
                main.post { if (lastMarkedRead == upTo) lastMarkedRead = upTo - 1 }
            }
        }
    }

    fun applyUpdate(incoming: List<ChatMsg>, deletedArr: org.json.JSONArray?) {
        if (deletedArr != null && deletedArr.length() > 0) {
            val delSet = (0 until deletedArr.length()).map { deletedArr.optLong(it) }.toHashSet()
            messages.removeAll { it.id in delSet }
        }
        val known = messages.map { it.id }.toHashSet()
        val fresh = incoming.filter { it.id > 0 && it.id !in known }
        if (fresh.isNotEmpty()) {
            messages.addAll(fresh)
            messages.sortBy { it.id }
        }
        incoming.maxOfOrNull { it.id }?.let { maxId ->
            if (maxId > lastId) {
                lastId = maxId
                val curRead = prefs.getLong("read_${target.key}", 0L)
                if (maxId > curRead) {
                    prefs.edit().putLong("read_${target.key}", maxId).apply()
                }
                // 打开着会话看到新消息即标记已读（本地 + 后端）
                markRead(maxId)
            }
        }
    }

    fun applyReceipts(json: JSONObject?) {
        val arr = json?.optJSONArray("read_receipts") ?: return
        val map = mutableMapOf<Long, Long>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val deviceId = o.optLong("device_id")
            if (deviceId > 0L) map[deviceId] = o.optLong("last_read_id")
        }
        if (map.isNotEmpty()) readReceipts = map
    }

    fun stopVoice() {
        try { mediaPlayer?.stop() } catch (_: Exception) { }
        try { mediaPlayer?.reset() } catch (_: Exception) { }
        playingVoiceId = null
    }

    fun playVoiceFile(msg: ChatMsg, file: File) {
        val player = mediaPlayer ?: MediaPlayer().also { mediaPlayer = it }
        try {
            player.reset()
            player.setDataSource(file.absolutePath)
            player.setOnPreparedListener {
                loadingVoiceId = null
                playingVoiceId = msg.id
                it.start()
            }
            player.setOnCompletionListener {
                playingVoiceId = null
            }
            player.setOnErrorListener { _, _, _ ->
                loadingVoiceId = null
                playingVoiceId = null
                notice = "这条语音播放失败"
                true
            }
            player.prepareAsync()
        } catch (_: Exception) {
            loadingVoiceId = null
            playingVoiceId = null
            notice = "这条语音播放失败"
        }
    }

    fun toggleVoice(msg: ChatMsg) {
        val fileId = msg.fileId ?: run {
            notice = "这条语音文件不存在了"
            return
        }
        if (playingVoiceId == msg.id) {
            stopVoice()
            return
        }
        stopVoice()
        val cacheFile = File(context.cacheDir, "chat-voice-$fileId.wav")
        if (cacheFile.exists() && cacheFile.length() > 0L) {
            loadingVoiceId = msg.id
            playVoiceFile(msg, cacheFile)
            return
        }
        loadingVoiceId = msg.id
        api.chatDownloadAttachmentToFile(fileId, cacheFile) { ok, err ->
            main.post {
                if (ok) {
                    playVoiceFile(msg, cacheFile)
                } else {
                    loadingVoiceId = null
                    notice = "语音下载失败：${apiErrorText(null, err, "小主机连不上")}"
                }
            }
        }
    }

    fun sendAttachmentMessage(
        kind: String,
        fileId: Long,
        durationSec: Int?,
        done: (Boolean) -> Unit
    ) {
        api.sendChatMessage(
            text = null,
            toDeviceId = target.peerDeviceId,
            kind = kind,
            fileId = fileId,
            durationSec = durationSec
        ) { json, err ->
            main.post {
                val msg = json?.optJSONObject("message")
                when {
                    err == null && json?.optBoolean("ok") == true && msg != null -> {
                        applyUpdate(listOf(parseChatMsg(msg)), null)
                        notice = null
                        done(true)
                    }
                    else -> {
                        notice = "发送失败：${apiErrorText(json, err, "小主机连不上")}"
                        done(false)
                    }
                }
            }
        }
    }

    val imagePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val (name, size, mime) = queryUriInfo(context, uri)
        if (!mime.startsWith("image/")) {
            notice = "只能发送图片文件"
            return@rememberLauncherForActivityResult
        }
        if (size > ButlerApi.CHAT_ATTACHMENT_MAX_BYTES) {
            notice = "图片太大了（上限 10MB），换一张小一点的"
            return@rememberLauncherForActivityResult
        }
        notice = "图片发送中…"
        api.chatUploadAttachment(context, uri, name, mime) { json, err ->
            main.post {
                val fileId = json?.optJSONObject("file")?.optLong("id") ?: 0L
                if (err == null && json?.optBoolean("ok") == true && fileId > 0L) {
                    sendAttachmentMessage("image", fileId, null) { }
                } else {
                    notice = "图片发送失败：${apiErrorText(json, err, "小主机连不上")}"
                }
            }
        }
    }

    LaunchedEffect(target.key) {
        val scope = this
        var inFlight = false
        while (true) {
            if (!inFlight) {
                inFlight = true
                val first = !loaded
                api.chatMessages(
                    sinceId = if (first) null else lastId,
                    limit = 50,
                    peerId = target.peerDeviceId
                ) { json, err ->
                    main.post {
                        inFlight = false
                        if (!scope.isActive) return@post
                        val arr = json?.optJSONArray("messages")
                        if (err == null && arr != null && json.optBoolean("ok")) {
                            if (first) hasMore = json.optBoolean("has_more", false)
                            applyReceipts(json)
                            applyUpdate(
                                (0 until arr.length()).map { parseChatMsg(arr.getJSONObject(it)) },
                                json.optJSONArray("deleted_ids")
                            )
                            // 上次标记已读失败时这里补报
                            if (lastId > lastMarkedRead) markRead(lastId)
                            loaded = true
                            if (notice == "小主机连不上，新消息暂时拉不到") notice = null
                        } else if (err == null && json?.optString("error") == "unauthorized") {
                            notice = "登录已失效，请去「设置」重新绑定小主机"
                        } else if (first) {
                            notice = "小主机连不上，消息拉不到，检查局域网或远程连接"
                        } else {
                            notice = "小主机连不上，新消息暂时拉不到"
                        }
                    }
                }
            }
            delay(4000)
        }
    }

    LaunchedEffect(messages.size) {
        if (messages.isNotEmpty() && !loadingOlder) {
            listState.animateScrollToItem(messages.size - 1)
        }
    }

    previewBitmap?.let { bitmap ->
        AlertDialog(
            onDismissRequest = { previewBitmap = null },
            text = {
                Image(
                    bitmap = bitmap.asImageBitmap(),
                    contentDescription = "图片预览",
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxWidth()
                )
            },
            confirmButton = {
                TextButton(onClick = { previewBitmap = null }) { Text("关闭") }
            }
        )
    }

    val peerDeviceId = target.peerDeviceId

    Column(modifier.fillMaxSize()) {
        ConversationHeader(
            target.name,
            onBack,
            // 只有私聊（有对方设备 id）才给通话入口，家庭群没有；交由 MainActivity 全屏渲染，盖住底部导航
            onVoiceCall = if (peerDeviceId != null && peerDeviceId > 0L) {
                { stopVoice(); onStartOutgoingCall(peerDeviceId, target.name, "audio") }
            } else null,
            onVideoCall = if (peerDeviceId != null && peerDeviceId > 0L) {
                { stopVoice(); onStartOutgoingCall(peerDeviceId, target.name, "video") }
            } else null
        )
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            if (hasMore && messages.isNotEmpty()) {
                item {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        OutlinedButton(
                            enabled = !loadingOlder,
                            onClick = {
                                loadingOlder = true
                                val oldest = messages.first().id
                                api.chatMessages(
                                    sinceId = null,
                                    limit = 50,
                                    peerId = target.peerDeviceId,
                                    beforeId = oldest
                                ) { json, err ->
                                    main.post {
                                        loadingOlder = false
                                        val arr = json?.optJSONArray("messages")
                                        if (err == null && arr != null && json.optBoolean("ok")) {
                                            hasMore = json.optBoolean("has_more", false)
                                            applyReceipts(json)
                                            applyUpdate(
                                                (0 until arr.length()).map { parseChatMsg(arr.getJSONObject(it)) },
                                                json.optJSONArray("deleted_ids")
                                            )
                                        } else {
                                            notice = "加载历史消息失败"
                                        }
                                    }
                                }
                            }
                        ) { Text(if (loadingOlder) "正在加载…" else "加载更早消息") }
                    }
                }
            }
            if (!loaded && messages.isEmpty()) {
                item { Text("正在拉取消息…", color = MaterialTheme.colorScheme.onSurfaceVariant) }
            } else if (messages.isEmpty()) {
                item {
                    Text(
                        "还没有消息，发第一条吧。长按消息可以删除。",
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
            items(messages, key = { it.id }) { msg ->
                val mine = if (myDeviceId != 0L) msg.deviceId == myDeviceId
                else myName.isNotBlank() && msg.sender == myName
                val readLabel: String? = if (!mine) null else {
                    val peer = target.peerDeviceId
                    if (peer != null) {
                        readReceipts[peer]?.let { if (it >= msg.id) "已读" else "未读" }
                    } else if (readReceipts.isNotEmpty()) {
                        val count = readReceipts.count { (deviceId, upTo) ->
                            deviceId != myDeviceId && upTo >= msg.id
                        }
                        "${count}人已读"
                    } else null
                }
                Column(
                    Modifier.fillMaxWidth(),
                    horizontalAlignment = if (mine) Alignment.End else Alignment.Start
                ) {
                    Text(
                        "${msg.sender} ${chatTime(msg.createdAt)}".trim(),
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(Modifier.height(2.dp))
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (mine) MaterialTheme.colorScheme.primaryContainer
                        else MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.pointerInput(msg.id) {
                            detectTapGestures(
                                onTap = {
                                    if (msg.kind == "voice") toggleVoice(msg)
                                },
                                onLongPress = { pendingDelete = msg }
                            )
                        }
                    ) {
                        Column {
                            when {
                                msg.kind == "image" && msg.fileId != null -> ChatImageContent(
                                    api = api,
                                    fileId = msg.fileId,
                                    fileName = msg.fileName,
                                    imageCache = imageCache,
                                    onPreview = { previewBitmap = it }
                                )
                                msg.kind == "voice" -> Row(
                                    Modifier
                                        .widthIn(min = 110.dp, max = 240.dp)
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        when {
                                            loadingVoiceId == msg.id -> Icons.Filled.Mic
                                            playingVoiceId == msg.id -> Icons.Filled.Pause
                                            else -> Icons.Filled.PlayArrow
                                        },
                                        contentDescription = if (playingVoiceId == msg.id) "暂停语音" else "播放语音"
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text(
                                        when {
                                            loadingVoiceId == msg.id -> "加载中…"
                                            playingVoiceId == msg.id -> "播放中 ${msg.durationSec}″"
                                            else -> "语音 ${msg.durationSec}″"
                                        },
                                        fontSize = 16.sp
                                    )
                                }
                                msg.kind == "call" -> Row(
                                    Modifier
                                        .widthIn(min = 110.dp, max = 260.dp)
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        Icons.Filled.Call,
                                        contentDescription = "通话记录"
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text(
                                        // 后端 text 一般已写好结果（如「语音通话 01:23」
                                        // 「未接来电」），有就原样显示；
                                        // 没有才用时长拼一句
                                        msg.text.ifBlank {
                                            if (msg.durationSec > 0) {
                                                val m = msg.durationSec / 60
                                                val s = msg.durationSec % 60
                                                "通话时长 %d:%02d".format(m, s)
                                            } else "通话记录"
                                        },
                                        fontSize = 16.sp
                                    )
                                }
                                else -> Text(
                                    msg.text.ifBlank {
                                        when (msg.kind) {
                                            "image" -> "[图片]"
                                            "voice" -> "[语音]"
                                            else -> ""
                                        }
                                    },
                                    fontSize = 16.sp,
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
                                )
                            }
                            // call 的 text 已在上面的通话记录行里显示，不再重复一遍
                            if (msg.kind != "text" && msg.kind != "call" && msg.text.isNotBlank()) {
                                Text(
                                    msg.text,
                                    fontSize = 15.sp,
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                                )
                            }
                        }
                    }
                    if (readLabel != null) {
                        Text(
                            readLabel,
                            fontSize = 11.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(top = 2.dp)
                        )
                    }
                }
            }
        }
        pendingDelete?.let { msg ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("删除这条消息？", Modifier.weight(1f))
                Button(onClick = {
                    pendingDelete = null
                    api.deleteChatMessage(msg.id) { json, err ->
                        main.post {
                            when {
                                err == null && json?.optBoolean("ok") == true -> {
                                    messages.removeAll { it.id == msg.id }
                                    notice = "已删除"
                                }
                                err == null && json?.optString("error") == "unauthorized" ->
                                    notice = "登录已失效，请去「设置」重新绑定小主机"
                                err == null && json?.optString("error") == "forbidden" ->
                                    notice = "删不了别人的消息（管理员可以删任何人的）"
                                err == null && json?.optString("error") == "not_found" -> {
                                    messages.removeAll { it.id == msg.id }
                                    notice = "这条消息已经不存在了"
                                }
                                else -> notice = "删除失败，小主机连不上"
                            }
                        }
                    }
                }) { Text("删除") }
                TextButton(onClick = { pendingDelete = null }) { Text("取消") }
            }
        }
        notice?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
            )
        }
        WeChatInputBar(
            onSendText = { text, done ->
                if (text.length > 2000) {
                    notice = "消息太长了（最多 2000 字）"
                    done(false)
                } else {
                    api.sendChatMessage(text, target.peerDeviceId) { json, err ->
                        main.post {
                            val msg = json?.optJSONObject("message")
                            when {
                                err == null && json?.optBoolean("ok") == true && msg != null -> {
                                    applyUpdate(listOf(parseChatMsg(msg)), null)
                                    notice = null
                                    done(true)
                                }
                                err == null && json?.optString("error") == "unauthorized" -> {
                                    notice = "登录已失效，请去「设置」重新绑定小主机"
                                    done(false)
                                }
                                else -> {
                                    notice = "发送失败，消息已保留在输入框"
                                    done(false)
                                }
                            }
                        }
                    }
                }
            },
            onSendVoice = { wav, durationSec, done ->
                notice = "语音发送中…"
                val name = "voice-${System.currentTimeMillis()}.wav"
                api.chatUploadAttachment(name, wav, "audio/wav") { json, err ->
                    main.post {
                        val fileId = json?.optJSONObject("file")?.optLong("id") ?: 0L
                        if (err == null && json?.optBoolean("ok") == true && fileId > 0L) {
                            sendAttachmentMessage("voice", fileId, durationSec, done)
                        } else {
                            notice = "语音发送失败：${apiErrorText(json, err, "小主机连不上")}"
                            done(false)
                        }
                    }
                }
            },
            voiceMaxSeconds = 60,
            onVoiceNotice = { notice = it },
            onPickImage = { imagePicker.launch("image/*") }
        )
    }
}

@Composable
private fun DemoConversationScreen(
    name: String,
    banner: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier
) {
    val messages = remember { mutableStateListOf("妈妈：周末回家吃饭", "爸爸：我买菜") }
    var notice by remember { mutableStateOf<String?>(null) }
    Column(modifier.fillMaxSize()) {
        ConversationHeader(name, onBack)
        LazyColumn(
            Modifier
                .weight(1f)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item { Text(banner, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            item { InfoCard("AI 提醒", "明天交电费，已提醒爸爸。", "知道了") }
            items(messages) { msg -> Text(msg, fontSize = 16.sp) }
        }
        notice?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
            )
        }
        WeChatInputBar(
            onSendText = { text, done ->
                messages.add("我（演示）：$text")
                notice = "演示模式，消息没有真的发出去"
                done(true)
            },
            onSendVoice = { _, _, done ->
                notice = "演示模式：绑定小主机后就能发语音了"
                done(false)
            },
            onVoiceNotice = { notice = it }
        )
    }
}

private data class FamilyMember(val id: Long, val name: String, val role: String)

@Composable
fun FamilyScreen(
    modifier: Modifier = Modifier,
    bindingVersion: Int = 0,
    onOpenChat: (OpenChatTarget) -> Unit = {}
) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember(bindingVersion) {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    var members by remember { mutableStateOf<List<FamilyMember>?>(null) }
    var myId by remember { mutableStateOf(0L) }
    var notice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(bindingVersion) {
        if (!api.isBound) {
            members = null
            notice = null
            return@LaunchedEffect
        }
        api.family { json, err ->
            main.post {
                val arr = json?.optJSONArray("family")
                if (err == null && json?.optBoolean("ok") == true && arr != null) {
                    members = (0 until arr.length()).map {
                        val m = arr.getJSONObject(it)
                        FamilyMember(m.optLong("id"), m.optString("user"), m.optString("role"))
                    }
                    myId = json.optLong("me")
                    notice = null
                } else if (err == null && json?.optString("error") == "unauthorized") {
                    notice = "登录已失效，请去「设置」重新绑定小主机"
                } else {
                    notice = "小主机连不上，家人名单拉不到。"
                }
            }
        }
    }

    val shown = if (!api.isBound) listOf(
        FamilyMember(0, "妈妈（演示）", "admin"),
        FamilyMember(0, "爸爸（演示）", "member"),
        FamilyMember(0, "孩子（演示）", "member")
    ) else members ?: emptyList()

    LazyColumn(
        modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("家人", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(4.dp))
            Text(
                if (api.isBound) "点家人可发起私聊。不要邀请陌生人加入家庭网络。"
                else "还没绑定小主机，下面是演示数据。去「设置」绑定后显示真名单。",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(8.dp))
        }
        if (api.isBound && members == null && notice == null) {
            item { Text("正在拉取家人名单…") }
        }
        notice?.let { item { Text(it, color = MaterialTheme.colorScheme.error) } }
        items(shown) { member ->
            val isMe = member.id == myId && myId != 0L
            Card(Modifier.fillMaxWidth()) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        Modifier
                            .size(48.dp)
                            .clip(CircleShape)
                            .background(MaterialTheme.colorScheme.primaryContainer),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(member.name.take(1), fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    }
                    Column(
                        Modifier
                            .weight(1f)
                            .padding(start = 12.dp)
                    ) {
                        Text(
                            member.name + if (isMe) "（我）" else "",
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            if (member.role == "admin") "管理员" else if (member.role == "guest") "访客（只读）" else "成员",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    if (!isMe && member.id > 0L) {
                        OutlinedButton(onClick = {
                            onOpenChat(OpenChatTarget("dm:${member.id}", member.name, member.id))
                        }) { Text("私聊") }
                    }
                }
            }
        }
    }
}

private data class ReminderRow(
    val id: Long,
    val creator: String,
    val creatorDeviceId: Long,
    val target: String,
    val hasTargetDeviceId: Boolean,
    val targetDeviceId: Long?,
    val matter: String,
    val triggerAt: String,
    val repeat: String,
    val status: String,
    val advanceMinutes: Int = 0,
    val repeatUntil: String = ""
)

private fun parseReminderRow(r: JSONObject): ReminderRow {
    val hasTargetId = r.has("target_device_id")
    val targetId = if (hasTargetId && !r.isNull("target_device_id")) r.optLong("target_device_id") else null
    return ReminderRow(
        id = r.optLong("id"),
        creator = r.optString("creator"),
        creatorDeviceId = r.optLong("creator_device_id", 0L),
        target = r.optString("target"),
        hasTargetDeviceId = hasTargetId,
        targetDeviceId = targetId,
        matter = r.optString("matter"),
        triggerAt = r.optString("trigger_at"),
        repeat = if (r.isNull("repeat")) "" else r.optString("repeat"),
        status = r.optString("status", "confirmed"),
        advanceMinutes = r.optInt("advance_minutes", 0),
        repeatUntil = if (r.isNull("repeat_until")) "" else r.optString("repeat_until")
    )
}

/** 重复规则中文说明：daily/weekly/monthly:N/yearly:MM-DD/lunar:MM-DD */
private fun repeatLabel(repeat: String): String = when {
    repeat == "daily" -> "每天"
    repeat == "weekly" -> "每周"
    repeat == "monthly" -> "每月"
    repeat.startsWith("monthly:") ->
        "每月${repeat.removePrefix("monthly:").toIntOrNull() ?: ""}号"
    repeat.startsWith("yearly:") -> {
        val parts = repeat.removePrefix("yearly:").split("-")
        val m = parts.getOrNull(0)?.toIntOrNull()
        val d = parts.getOrNull(1)?.toIntOrNull()
        if (m != null && d != null) "每年${m}月${d}日" else "每年"
    }
    repeat.startsWith("lunar:") -> {
        val parts = repeat.removePrefix("lunar:").split("-")
        val m = parts.getOrNull(0)?.toIntOrNull()
        val d = parts.getOrNull(1)?.toIntOrNull()
        if (m != null && d != null) "每年农历${m}月${d}日" else "每年农历"
    }
    repeat.isNotBlank() -> "重复"
    else -> ""
}

/** 提前量中文说明：提前30分钟 / 提前1小时 / 提前1天 */
private fun advanceLabel(minutes: Int): String = when {
    minutes <= 0 -> ""
    minutes % (24 * 60) == 0 -> "提前${minutes / (24 * 60)}天"
    minutes % 60 == 0 -> "提前${minutes / 60}小时"
    else -> "提前${minutes}分钟"
}

private fun defaultTriggerIso(): String {
    val cal = Date(System.currentTimeMillis() + 3600_000L)
    return SimpleDateFormat("yyyy-MM-dd'T'HH:mm", Locale.US).format(cal)
}

@Composable
fun ButlerScreen(modifier: Modifier = Modifier, bindingVersion: Int = 0) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember(bindingVersion) {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val myName = prefs.getString("user", "") ?: ""
    val myId = prefs.getLong("device_id", 0L)
    val reminders = remember { mutableStateListOf<ReminderRow>() }
    var filter by remember { mutableStateOf("active") }
    var remindersLoaded by remember { mutableStateOf(!api.isBound) }
    var statusText by remember {
        mutableStateOf(
            if (api.isBound) "正在检测小主机状态…"
            else "演示数据 · 未绑定小主机\n去「设置」绑定后显示真实状态与提醒"
        )
    }
    var pendingConfirm by remember { mutableStateOf<String?>(null) }
    var pendingId by remember { mutableStateOf<Long?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    var showForm by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<ReminderRow?>(null) }
    var formTarget by remember { mutableStateOf("我") }
    var formMatter by remember { mutableStateOf("") }
    var formTime by remember { mutableStateOf(defaultTriggerIso()) }
    var formRepeat by remember { mutableStateOf("") }
    var formAdvance by remember { mutableStateOf("") }
    var formRepeatUntil by remember { mutableStateOf("") }
    val main = remember { Handler(Looper.getMainLooper()) }

    fun loadAll(tab: String = filter) {
        if (!api.isBound) {
            reminders.clear()
            if (tab != "history") {
                reminders.add(ReminderRow(-1, "妈妈", 0, "妈妈", false, null, "吃药", "2027-01-01T20:00:00", "", "confirmed"))
                reminders.add(ReminderRow(-2, "爸爸", 0, "全家", true, null, "交电费", "2027-01-02T09:00:00", "", "confirmed"))
            }
            remindersLoaded = true
            return
        }
        api.status { json, err ->
            main.post {
                when {
                    err == null && json?.optBoolean("ok") == true -> {
                        val sys = json.optJSONObject("system")
                        val pending = json.optInt("reminders_pending", 0)
                        statusText = if (sys == null) {
                            "小主机在线 · 待触发提醒 $pending 条"
                        } else {
                            val cpu = sys.optInt("cpu_cores", 0)
                            val memAvail = if (!sys.isNull("mem_available_gb"))
                                "${"%.1f".format(sys.optDouble("mem_available_gb"))}GB" else "未知"
                            val memTotal = if (!sys.isNull("mem_total_gb"))
                                "${"%.1f".format(sys.optDouble("mem_total_gb"))}GB" else "未知"
                            val diskFree = if (!sys.isNull("disk_free_gb"))
                                "${"%.1f".format(sys.optDouble("disk_free_gb"))}GB" else "未知"
                            "小主机在线 · 待触发提醒 $pending 条\nCPU ${cpu}核 · 内存 $memAvail/$memTotal · 磁盘 $diskFree"
                        }
                    }
                    err == null && json?.optString("error") == "unauthorized" ->
                        statusText = "登录已失效，请去「设置」重新绑定小主机"
                    else -> statusText = "小主机连不上，请检查局域网或远程连接"
                }
            }
        }
        api.reminders(if (tab == "history") "history" else null) { json, err ->
            main.post {
                remindersLoaded = true
                val arr = json?.optJSONArray("reminders")
                when {
                    err == null && json?.optBoolean("ok") == true && arr != null -> {
                        reminders.clear()
                        for (i in 0 until arr.length()) {
                            val r = parseReminderRow(arr.getJSONObject(i))
                            if (tab == "history" || r.status in listOf("pending", "confirmed", "triggered")) {
                                reminders.add(r)
                            }
                        }
                    }
                    err == null && json?.optString("error") == "unauthorized" ->
                        notice = "登录已失效，请去「设置」重新绑定小主机"
                    else -> notice = "小主机连不上，请检查局域网或远程连接"
                }
            }
        }
    }

    LaunchedEffect(bindingVersion, filter) { loadAll(filter) }

    val shown = reminders.filter { r ->
        when (filter) {
            "family" -> (r.hasTargetDeviceId && r.targetDeviceId == null) ||
                (!r.hasTargetDeviceId && r.target == "全家")
            "mine" -> {
                val isCreator = if (myId != 0L) r.creatorDeviceId == myId
                else myName.isNotBlank() && r.creator == myName
                val isTarget = if (r.hasTargetDeviceId) r.targetDeviceId == myId && myId != 0L
                else r.target == myName || (r.target == "我" && isCreator)
                isTarget || isCreator
            }
            else -> true
        }
    }

    if (showForm) {
        AlertDialog(
            onDismissRequest = { showForm = false },
            title = { Text(if (editing == null) "新建提醒" else "编辑提醒") },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    OutlinedTextField(
                        value = formTarget,
                        onValueChange = { formTarget = it },
                        label = { Text("提醒谁（我/全家/妈妈等）") },
                        singleLine = true
                    )
                    OutlinedTextField(
                        value = formMatter,
                        onValueChange = { formMatter = it },
                        label = { Text("提醒内容") },
                        singleLine = true
                    )
                    OutlinedTextField(
                        value = formTime,
                        onValueChange = { formTime = it },
                        label = { Text("时间（如 2027-01-02T09:00）") },
                        singleLine = true
                    )
                    if (formRepeat.startsWith("yearly:") || formRepeat.startsWith("lunar:")) {
                        Text(
                            "当前重复：${repeatLabel(formRepeat)}（不点上面选项保存则保持不变）",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("" to "单次", "daily" to "每天", "weekly" to "每周", "monthly" to "每月").forEach { (v, l) ->
                            FilterChip(
                                selected = formRepeat == v ||
                                    (v == "monthly" && formRepeat.startsWith("monthly:")),
                                onClick = { formRepeat = v },
                                label = { Text(l) }
                            )
                        }
                    }
                    OutlinedTextField(
                        value = formAdvance,
                        onValueChange = { formAdvance = it },
                        label = { Text("提前提醒分钟数（选填，0-10080）") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        singleLine = true
                    )
                    if (formRepeat.isNotBlank()) {
                        OutlinedTextField(
                            value = formRepeatUntil,
                            onValueChange = { formRepeatUntil = it },
                            label = { Text("重复截止日期（选填，如 2027-12-31）") },
                            singleLine = true
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !busy && formMatter.isNotBlank() && formTime.length >= 16,
                    onClick = {
                        val trigger = if (formTime.length == 16) "$formTime:00" else formTime
                        val rep = formRepeat.ifBlank { null }
                        val advText = formAdvance.trim()
                        val adv = if (advText.isEmpty()) 0 else advText.toIntOrNull()
                        if (adv == null || adv !in 0..10080) {
                            notice = "提前提醒分钟数请填 0 到 10080 的整数"
                            return@Button
                        }
                        val untilRaw = if (rep != null) formRepeatUntil.trim() else ""
                        if (untilRaw.isNotEmpty() &&
                            !Regex("^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2})?)?$").matches(untilRaw)
                        ) {
                            notice = "重复截止日期格式不对，请填如 2027-12-31"
                            return@Button
                        }
                        if (!api.isBound) {
                            showForm = false
                            notice = "演示模式：绑定后保存到小主机"
                            return@Button
                        }
                        busy = true
                        val ed = editing
                        val cb: (JSONObject?, String?) -> Unit = { json, err ->
                            main.post {
                                busy = false
                                if (err == null && json?.optBoolean("ok") == true) {
                                    showForm = false
                                    notice = if (ed == null) "提醒已添加" else "提醒已更新"
                                    loadAll(filter)
                                } else if (json?.optString("error") == "forbidden") {
                                    notice = "只能操作自己创建或发给自己的提醒"
                                } else if (json?.optString("error") == "target_not_found") {
                                    notice = "提醒对象还没绑定设备，请先让家人绑定后再选"
                                } else if (json?.optString("error") == "ambiguous_target") {
                                    notice = "有同名家人，分不清提醒谁，请先改成不同昵称"
                                } else if (json?.optString("error") == "rate_limited") {
                                    notice = "操作太频繁，请稍后再试"
                                } else if (json?.optString("error") == "invalid_advance_minutes") {
                                    notice = "提前提醒分钟数请填 0 到 10080 的整数"
                                } else if (json?.optString("error") == "invalid_repeat_until") {
                                    notice = "重复截止日期格式不对，请填如 2027-12-31"
                                } else {
                                    notice = "保存失败，请检查时间格式和网络"
                                }
                            }
                        }
                        if (ed == null) {
                            api.createReminder(
                                formTarget.trim().ifBlank { "我" },
                                formMatter.trim(),
                                trigger,
                                rep,
                                true,
                                adv.takeIf { it > 0 },
                                untilRaw.ifBlank { null },
                                cb
                            )
                        } else {
                            api.updateReminder(
                                ed.id,
                                formTarget.trim().ifBlank { "我" },
                                formMatter.trim(),
                                trigger,
                                rep,
                                adv,
                                untilRaw,
                                cb
                            )
                        }
                    }
                ) { Text("保存") }
            },
            dismissButton = {
                TextButton(onClick = { showForm = false }) { Text("取消") }
            }
        )
    }

    // 文字/语音识别结果共用：解析一句话建提醒，成功后弹确认卡
    fun createReminderFromText(text: String, done: (Boolean) -> Unit) {
        if (!api.isBound) { pendingConfirm = text; done(true); return }
        api.createReminderByText(text) { json, err ->
            main.post {
                when {
                    err != null -> { notice = "发送失败，小主机连不上"; done(false) }
                    json?.optString("error") == "unauthorized" -> { notice = "登录已失效，请重新绑定"; done(false) }
                    json?.optString("error") == "target_not_found" -> { notice = "提醒对象还没绑定设备"; done(false) }
                    json?.optString("error") == "ambiguous_target" -> { notice = "有同名家人，请先改成不同昵称"; done(false) }
                    json?.optString("error") == "rate_limited" -> { notice = "操作太频繁，请稍后再试"; done(false) }
                    json?.optString("need") == "ask_time" -> { notice = json.optString("question", "什么时候提醒？"); done(true) }
                    json?.optString("need") == "postpone" -> { notice = "这是推迟指令，请点下方提醒的「推迟」按钮"; done(true) }
                    json?.optString("need") == "cancel" -> { notice = "这是取消指令，请点下方提醒的「取消」按钮"; done(true) }
                    json?.optBoolean("ok") == true -> {
                        val r = json.optJSONObject("reminder")
                        pendingId = r?.optLong("id")
                        pendingConfirm = "提醒${r?.optString("target")}${r?.optString("matter")} · " +
                            r?.optString("trigger_at")?.replace("T", " ")?.take(16)
                        done(true)
                    }
                    else -> { notice = "没听懂这句，试试右上角「新建」"; done(true) }
                }
            }
        }
    }

    Column(modifier.fillMaxSize()) {
        Column(
            Modifier
                .weight(1f)
                .padding(16.dp)
        ) {
            InfoCard(
                "系统状态",
                statusText,
                action = if (api.isBound) "刷新" else null,
                onAction = { loadAll(filter) }
            )
            Spacer(Modifier.height(12.dp))
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text("提醒", fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Button(onClick = {
                    editing = null
                    formTarget = "我"
                    formMatter = ""
                    formTime = defaultTriggerIso()
                    formRepeat = ""
                    formAdvance = ""
                    formRepeatUntil = ""
                    showForm = true
                }) { Text("新建") }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf("active" to "待处理", "mine" to "我的", "family" to "全家", "history" to "历史").forEach { (k, l) ->
                    FilterChip(selected = filter == k, onClick = { filter = k }, label = { Text(l) })
                }
            }
            Spacer(Modifier.height(6.dp))
            LazyColumn(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (api.isBound && !remindersLoaded) {
                    item { Text("正在拉取提醒…", color = MaterialTheme.colorScheme.onSurfaceVariant) }
                } else if (shown.isEmpty()) {
                    item {
                        Text(
                            if (filter == "history") "暂无历史记录。" else "暂无待处理提醒，发句话或点「新建」。",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
                items(shown, key = { it.id }) { reminder ->
                    val tags = buildList {
                        if (reminder.repeat.isNotBlank()) add(repeatLabel(reminder.repeat))
                        if (reminder.advanceMinutes > 0) add(advanceLabel(reminder.advanceMinutes))
                        if (reminder.repeatUntil.isNotBlank()) {
                            add("重复至${reminder.repeatUntil.take(10)}")
                        }
                        if (reminder.status == "triggered") add("已到时")
                        if (reminder.status == "pending") add("待确认")
                        if (reminder.status == "done") add("已完成")
                        if (reminder.status == "cancelled") add("已取消")
                    }
                    val detail = reminder.triggerAt.replace("T", " ").take(16) +
                        if (tags.isEmpty()) "" else " · ${tags.joinToString(" · ")}"
                    val isActive = reminder.status in listOf("pending", "confirmed", "triggered")

                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp)) {
                            Text("提醒${reminder.target}${reminder.matter}", fontWeight = FontWeight.SemiBold)
                            Text(detail, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(
                                "${reminder.creator} → ${reminder.target}",
                                fontSize = 12.sp,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            if (isActive) {
                                Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                                    if (reminder.status == "pending") {
                                        TextButton(enabled = !busy, onClick = {
                                            busy = true
                                            api.confirmReminder(reminder.id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    notice = when {
                                                        err == null && json?.optBoolean("ok") == true -> { loadAll(filter); "已确认" }
                                                        json?.optString("error") == "unauthorized" -> "登录已失效，请重新绑定"
                                                        json?.optString("error") == "forbidden" -> "只能操作自己创建或发给自己的提醒"
                                                        else -> "确认失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }) { Text("确认") }
                                    } else {
                                        TextButton(enabled = !busy, onClick = {
                                            busy = true
                                            api.postponeReminder(reminder.id, 10) { json, err ->
                                                main.post {
                                                    busy = false
                                                    notice = when {
                                                        err == null && json?.optBoolean("ok") == true -> { loadAll(filter); "已推迟 10 分钟" }
                                                        json?.optString("error") == "unauthorized" -> "登录已失效，请重新绑定"
                                                        json?.optString("error") == "forbidden" -> "只能操作自己创建或发给自己的提醒"
                                                        json?.optString("error") == "reminder_closed" -> "这条提醒已完成或已取消，不能推迟"
                                                        else -> "推迟失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }) { Text("推迟") }
                                        TextButton(enabled = !busy, onClick = {
                                            busy = true
                                            api.completeReminder(reminder.id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    notice = when {
                                                        err == null && json?.optBoolean("ok") == true -> { loadAll(filter); "已完成" }
                                                        json?.optString("error") == "unauthorized" -> "登录已失效，请重新绑定"
                                                        json?.optString("error") == "forbidden" -> "只能操作自己创建或发给自己的提醒"
                                                        else -> "操作失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }) { Text("完成") }
                                    }
                                    TextButton(enabled = !busy, onClick = {
                                        editing = reminder
                                        formTarget = reminder.target
                                        formMatter = reminder.matter
                                        formTime = reminder.triggerAt.take(16)
                                        formRepeat = reminder.repeat
                                        formAdvance = if (reminder.advanceMinutes > 0) reminder.advanceMinutes.toString() else ""
                                        formRepeatUntil = reminder.repeatUntil.take(10)
                                        showForm = true
                                    }) { Text("编辑") }
                                    TextButton(enabled = !busy, onClick = {
                                        busy = true
                                        api.cancelReminder(reminder.id) { json, err ->
                                            main.post {
                                                busy = false
                                                notice = when {
                                                    err == null && json?.optBoolean("ok") == true -> { loadAll(filter); "已取消" }
                                                    json?.optString("error") == "unauthorized" -> "登录已失效，请重新绑定"
                                                    json?.optString("error") == "forbidden" -> "只能操作自己创建或发给自己的提醒"
                                                    else -> "取消失败，请检查小主机连接"
                                                }
                                            }
                                        }
                                    }) { Text("取消") }
                                }
                            }
                        }
                    }
                }
                pendingConfirm?.let { text ->
                    item {
                        Card(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(16.dp)) {
                                Text("确认提醒", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                                Spacer(Modifier.height(6.dp))
                                Text(text)
                                Spacer(Modifier.height(10.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(enabled = !busy, onClick = {
                                        val id = pendingId ?: run { pendingConfirm = null; return@Button }
                                        busy = true
                                        api.confirmReminder(id) { json, err ->
                                            main.post {
                                                busy = false
                                                if (err == null && json?.optBoolean("ok") == true) {
                                                    pendingConfirm = null; pendingId = null
                                                    notice = "提醒已确认生效"; loadAll(filter)
                                                } else notice = "确认失败"
                                            }
                                        }
                                    }) { Text("确认添加") }
                                    OutlinedButton(enabled = !busy, onClick = {
                                        val id = pendingId ?: run { pendingConfirm = null; return@OutlinedButton }
                                        busy = true
                                        api.cancelReminder(id) { _, _ ->
                                            main.post {
                                                busy = false; pendingConfirm = null; pendingId = null
                                                notice = "已放弃"; loadAll(filter)
                                            }
                                        }
                                    }) { Text("放弃") }
                                }
                            }
                        }
                    }
                }
                item {
                    Text(
                        notice ?: "例：明天早上提醒妈妈吃药",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 4.dp)
                    )
                }
            }
        }
        WeChatInputBar(
            placeholder = "说一句话设提醒",
            onSendText = { text, done -> createReminderFromText(text, done) },
            onSendVoice = { wav, _, done ->
                if (!api.isBound) {
                    notice = "演示模式：绑定小主机后才能用语音设提醒"
                    done(false)
                } else {
                    notice = "正在识别语音…"
                    // 先问识别服务就绪没有，没就绪直接把后端原因告诉用户
                    api.asrStatus { statusJson, statusErr ->
                        main.post {
                            val notReady = statusErr == null &&
                                statusJson?.optBoolean("ok") == true &&
                                statusJson.has("ready") && !statusJson.optBoolean("ready")
                            if (notReady) {
                                val reason = statusJson?.optString("reason")?.ifBlank { null }
                                    ?: statusJson?.optString("message")?.ifBlank { null }
                                notice = reason
                                    ?: "语音识别还没准备好（小主机需先装好识别模型），先用文字输入"
                                done(false)
                            } else {
                                val base64 = Base64.encodeToString(wav, Base64.NO_WRAP)
                                api.asrTranscribe(base64) { json, err ->
                                    main.post {
                                        val heard = json?.optString("text")?.trim().orEmpty()
                                        when {
                                            err == null && json?.optBoolean("ok") == true &&
                                                heard.isNotBlank() -> {
                                                notice = "听到：「$heard」"
                                                createReminderFromText(heard, done)
                                            }
                                            err == null && json?.optBoolean("ok") == true -> {
                                                notice = "没听清，再按住说一次"
                                                done(false)
                                            }
                                            else -> {
                                                // 503 未就绪时后端 message 会被优先展示
                                                notice = apiErrorText(
                                                    json, err,
                                                    "语音识别失败，先用文字输入"
                                                )
                                                done(false)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            voiceMaxSeconds = 20,
            onVoiceNotice = { notice = it }
        )
    }
}

private data class ServiceOption(
    val key: String,
    val name: String,
    val desc: String,
    val memoryGb: Double,
    val recommended: Boolean,
    val implemented: Boolean
)

@Composable
fun SettingsScreen(
    modifier: Modifier = Modifier,
    largeText: Boolean = false,
    onToggleLargeText: (Boolean) -> Unit = {},
    onBindingChanged: () -> Unit = {}
) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    var bound by remember {
        mutableStateOf(
            !(prefs.getString("base_url", "") ?: "").isBlank() &&
                !(prefs.getString("token", "") ?: "").isBlank()
        )
    }
    var demoAdmin by remember { mutableStateOf(false) }
    var boundRole by remember { mutableStateOf(prefs.getString("role", "") ?: "") }
    // 本次进入设置页是否已向后端核实角色：没核实前不按缓存角色显示管理员区，
    // 避免已被降级/移除的设备还看到管理员配置
    var roleVerified by remember { mutableStateOf(false) }
    var authNotice by remember { mutableStateOf<String?>(null) }
    val isAdmin = if (bound) roleVerified && boundRole == "admin" else demoAdmin
    var adminUnlocked by remember { mutableStateOf(false) }
    val main = remember { Handler(Looper.getMainLooper()) }

    LaunchedEffect(bound) {
        roleVerified = false
        if (bound) ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        ).me { json, err ->
            main.post {
                val me = json?.optJSONObject("me")
                val role = me?.optString("role") ?: ""
                when {
                    err == null && json?.optBoolean("ok") == true &&
                        (role == "admin" || role == "member" || role == "guest") -> {
                        val edit = prefs.edit()
                            .putString("role", role)
                            .putString("user", me?.optString("user") ?: "")
                        val myId = me?.optLong("id") ?: 0L
                        if (myId > 0L) edit.putLong("device_id", myId)
                        edit.apply()
                        boundRole = role
                        roleVerified = true
                        if (role != "admin") adminUnlocked = false
                        authNotice = null
                    }
                    err == null && json?.optString("error") == "unauthorized" -> {
                        boundRole = ""
                        roleVerified = true
                        adminUnlocked = false
                        prefs.edit().remove("role").apply()
                        authNotice = "本机绑定已失效（可能已被管理员移除），请先解除绑定再重新绑定"
                    }
                    else ->
                        authNotice = "没能确认你的角色（小主机连不上），管理员区先隐藏；连上后重新进入设置页"
                }
            }
        } else {
            authNotice = null
        }
    }

    LazyColumn(
        modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("设置", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(4.dp))
        }
        authNotice?.let { item { Text(it, color = MaterialTheme.colorScheme.error) } }
        item {
            PersonalSettingsCard(
                bound = bound,
                largeText = largeText,
                onToggleLargeText = onToggleLargeText,
                onRenamed = onBindingChanged
            )
        }
        item {
            BindingCard(onBindingChanged = { isNowBound, role ->
                bound = isNowBound
                boundRole = role
                if (!isNowBound) {
                    adminUnlocked = false
                    authNotice = null
                }
                onBindingChanged()
            })
        }
        item { ReliabilityCard() }
        item {
            InfoCard(
                "后台提醒说明",
                "应用关掉后，提醒靠系统后台任务约每 15 分钟检查一次再发通知，" +
                    "不是到秒准时；打开应用时则会及时弹窗。" +
                    "请在手机系统设置里允许本应用发送通知，并把本应用加入省电白名单/" +
                    "允许后台运行（不同品牌叫法不同），否则提醒可能被系统延迟或拦截。"
            )
        }
        if (!bound) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("演示视角：管理员（未绑定）", Modifier.weight(1f))
                    Checkbox(checked = demoAdmin, onCheckedChange = { demoAdmin = it })
                }
            }
        }
        if (isAdmin) {
            if (!adminUnlocked) {
                item {
                    InfoCard(
                        "管理员配置",
                        "服务方案、成员权限、备份恢复、审计日志只在这里，避免家人误操作。",
                        action = "进入管理员配置",
                        onAction = { adminUnlocked = true }
                    )
                }
            } else {
                item { LicenseCard() }
                item { WorkerAiCard() }
                item { ServiceConfigCard() }
                item { MemberManageCard() }
                item { BackupCard(onRestored = onBindingChanged) }
                item { AuditLogCard() }
                item { NetworkInfoCard() }
            }
        }
    }
}


@Composable
private fun ReliabilityCard() {
    val context = LocalContext.current
    var tick by remember { mutableStateOf(0) }
    val notifOk = remember(tick) {
        if (Build.VERSION.SDK_INT >= 33)
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        else true
    }
    val exactOk = remember(tick) {
        val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        if (Build.VERSION.SDK_INT >= 31) alarmMgr.canScheduleExactAlarms() else true
    }
    val batteryOk = remember(tick) {
        val powerMgr = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        powerMgr.isIgnoringBatteryOptimizations(context.packageName)
    }
    val fullOk = remember(tick) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 34) nm.canUseFullScreenIntent() else true
    }
    @Composable
    fun Row2(label: String, ok: Boolean, action: () -> Unit) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(label + if (ok) "：已开启" else "：未开启", Modifier.weight(1f))
            if (!ok) OutlinedButton(onClick = { action(); tick++ }) { Text("去开启") }
        }
    }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("后台提醒与来电可靠性", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text("四项都开启，提醒和来电最不容易被系统拦截。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row2("通知权限", notifOk) {
                try {
                    context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
                } catch (_: Exception) { }
            }
            Row2("精确闹钟", exactOk) {
                if (Build.VERSION.SDK_INT >= 31) try {
                    context.startActivity(
                        Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + context.packageName)))
                } catch (_: Exception) { }
            }
            Row2("电池白名单", batteryOk) {
                try {
                    context.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:" + context.packageName)))
                } catch (_: Exception) {
                    try {
                        context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    } catch (_: Exception) { }
                }
            }
            Row2("来电全屏弹窗", fullOk) {
                if (Build.VERSION.SDK_INT >= 34) try {
                    context.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                        Uri.parse("package:" + context.packageName)))
                } catch (_: Exception) { }
            }
            OutlinedButton(onClick = { tick++ }) { Text("刷新状态") }
        }
    }
}

@Composable
private fun LicenseCard() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember { ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "") }
    val main = remember { Handler(Looper.getMainLooper()) }
    var lic by remember { mutableStateOf<JSONObject?>(null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var code by remember { mutableStateOf("") }
    var notice by remember { mutableStateOf<String?>(null) }
    var confirmDeactivate by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    fun reload() {
        if (!api.isBound) return
        loadError = null
        api.licenseStatus { json, err -> main.post {
            val l = json?.optJSONObject("license")
            if (err == null && json?.optBoolean("ok") == true && l != null) {
                lic = l
            } else {
                loadError = apiErrorText(json, err, "授权状态拉取失败，请检查小主机连接")
            }
        } }
    }
    LaunchedEffect(Unit) { reload() }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("软件授权", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                if (api.isBound) {
                    TextButton(enabled = !busy, onClick = { reload() }) { Text("刷新") }
                }
            }
            val l = lic
            val activated = l?.optBoolean("activated") == true
            val limitReached = activated && l != null &&
                !l.isNull("max_devices") && l.optInt("device_count") >= l.optInt("max_devices")
            Text(when {
                !api.isBound -> "绑定小主机后可查看授权状态。"
                l == null -> loadError ?: "正在拉取授权状态…"
                !l.optBoolean("enabled") -> "本机未启用授权校验，无需激活。"
                activated -> "已激活：" + l.optString("licensee") + " · " + l.optString("plan") +
                    " · 设备 " + l.optInt("device_count") + "/" + l.optInt("max_devices") +
                    (if (l.isNull("expires_at")) " · 永久" else " · 到期 " + l.optString("expires_at").take(10)) +
                    (if (l.optBoolean("expired")) "（已过期）" else "") +
                    (if (limitReached) "（已达设备上限）" else "")
                else -> "尚未激活" +
                    (if (l.optBoolean("required")) "，激活前不能新增家人设备" else "") +
                    "。把卖方给的授权码粘贴到下面激活（离线校验，不联网）。"
            }, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (api.isBound && activated) {
                if (confirmDeactivate) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(enabled = !busy, onClick = {
                            busy = true
                            api.deactivateLicense { json, err -> main.post {
                                busy = false
                                confirmDeactivate = false
                                if (err == null && json?.optBoolean("ok") == true) {
                                    notice = "已停用本机授权"
                                    reload()
                                } else {
                                    notice = apiErrorText(json, err, "停用授权失败，请重试")
                                }
                            } }
                        }) { Text("确认停用") }
                        OutlinedButton(onClick = { confirmDeactivate = false }) { Text("取消") }
                    }
                } else {
                    OutlinedButton(enabled = !busy, onClick = { confirmDeactivate = true }) { Text("停用授权") }
                }
            }
            if (api.isBound && l?.optBoolean("enabled") == true) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it },
                        modifier = Modifier.weight(1f),
                        placeholder = { Text(if (activated) "粘贴新授权码更换/续期" else "粘贴授权码") },
                        singleLine = true
                    )
                    Button(enabled = !busy && code.isNotBlank(), onClick = {
                        busy = true
                        api.activateLicense(code.trim()) { json, err -> main.post {
                            busy = false
                            if (err == null && json?.optBoolean("ok") == true) {
                                notice = "授权激活成功"
                                code = ""
                                confirmDeactivate = false
                                reload()
                            } else {
                                notice = apiErrorText(json, err, "授权码无效，请核对后重试")
                            }
                        } }
                    }) { Text("激活") }
                }
            }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun PersonalSettingsCard(
    bound: Boolean,
    largeText: Boolean,
    onToggleLargeText: (Boolean) -> Unit,
    onRenamed: () -> Unit
) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val main = remember { Handler(Looper.getMainLooper()) }
    var nickname by remember(bound) { mutableStateOf(prefs.getString("user", "") ?: "") }
    var notice by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("个人设置", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("大字模式（方便长辈阅读）", Modifier.weight(1f))
                Switch(checked = largeText, onCheckedChange = onToggleLargeText)
            }
            if (bound) {
                val myId = prefs.getLong("device_id", 0L)
                if (myId > 0L) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = nickname,
                            onValueChange = { nickname = it },
                            modifier = Modifier.weight(1f),
                            placeholder = { Text("修改我的昵称") },
                            singleLine = true
                        )
                        OutlinedButton(
                            enabled = !busy && nickname.isNotBlank(),
                            onClick = {
                                busy = true
                                ButlerApi(
                                    prefs.getString("base_url", "") ?: "",
                                    prefs.getString("token", "") ?: ""
                                ).renameDevice(myId, nickname.trim()) { json, err ->
                                    main.post {
                                        busy = false
                                        if (err == null && json?.optBoolean("ok") == true) {
                                            val updated = json.optJSONObject("device")?.optString("user") ?: nickname.trim()
                                            prefs.edit().putString("user", updated).apply()
                                            notice = "昵称已改为「$updated」"
                                            onRenamed()
                                        } else if (json?.optString("error") == "nickname_taken") {
                                            notice = json.optString("message").ifBlank { "昵称已被占用或为保留词，请换一个" }
                                        } else if (json?.optString("error") == "unauthorized") {
                                            notice = "登录已失效，请重新绑定设备"
                                        } else notice = json?.optString("message")?.ifBlank { null } ?: "修改失败"
                                    }
                                }
                            }
                        ) { Text("改名") }
                    }
                }
            }
            Text(
                "家庭 AI 管家 v0.7.0 · 数据保存在家里设备上。",
                fontSize = 12.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun MemberManageCard() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember {
        ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "")
    }
    val myId = remember { prefs.getLong("device_id", 0L) }
    val main = remember { Handler(Looper.getMainLooper()) }
    var devices by remember { mutableStateOf<List<JSONObject>?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var confirmRevokeId by remember { mutableStateOf(0L) }
    var busy by remember { mutableStateOf(false) }

    fun reload() {
        if (!api.isBound) return
        api.devices { json, err ->
            main.post {
                val arr = json?.optJSONArray("devices")
                if (err == null && json?.optBoolean("ok") == true && arr != null) {
                    devices = (0 until arr.length()).map { arr.getJSONObject(it) }
                } else notice = "设备列表拉取失败"
            }
        }
    }
    LaunchedEffect(Unit) { reload() }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("成员与权限", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            if (!api.isBound) {
                Text("绑定小主机后可管理家人设备。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else if (devices == null) {
                Text(notice ?: "正在拉取设备列表…")
            } else {
                devices!!.forEach { dev ->
                    val id = dev.optLong("id")
                    val revoked = !dev.isNull("revoked_at") && dev.optString("revoked_at").isNotBlank()
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            dev.optString("user") + (if (id == myId) "（本机）" else "") +
                                " · " + (if (dev.optString("role") == "admin") "管理员" else if (dev.optString("role") == "guest") "访客（只读）" else "成员") +
                                (if (revoked) " · 已移除" else ""),
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            "${dev.optString("device_name")} · 绑定于 ${dev.optString("created_at").take(10)}",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        if (!revoked && id != myId) {
                            val role = dev.optString("role")
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedButton(enabled = !busy, onClick = {
                                        busy = true
                                        val target = if (role == "admin") "member" else "admin"
                                        api.setDeviceRole(id, target) { json, err ->
                                            main.post {
                                                busy = false
                                                notice = if (err == null && json?.optBoolean("ok") == true) "已改角色"
                                                else if (json?.optString("error") == "last_admin") "最后一个管理员不能降级"
                                                else apiErrorText(json, err, "改角色失败")
                                                reload()
                                            }
                                        }
                                    }) { Text(if (role == "admin") "降为成员" else "升为管理员") }
                                    OutlinedButton(enabled = !busy, onClick = {
                                        busy = true
                                        val target = if (role == "guest") "member" else "guest"
                                        api.setDeviceRole(id, target) { json, err ->
                                            main.post {
                                                busy = false
                                                notice = if (err == null && json?.optBoolean("ok") == true) {
                                                    if (target == "guest") "已设为访客（只读）" else "已恢复为成员"
                                                } else apiErrorText(json, err, "改角色失败")
                                                reload()
                                            }
                                        }
                                    }) { Text(if (role == "guest") "恢复成员" else "设为访客") }
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (confirmRevokeId == id) {
                                        Button(enabled = !busy, onClick = {
                                            busy = true
                                            api.revokeDevice(id) { json, err ->
                                                main.post {
                                                    busy = false; confirmRevokeId = 0L
                                                    notice = if (err == null && json?.optBoolean("ok") == true) "已移除"
                                                    else apiErrorText(json, err, "移除失败")
                                                    reload()
                                                }
                                            }
                                        }) { Text("确认移除") }
                                        OutlinedButton(onClick = { confirmRevokeId = 0L }) { Text("取消") }
                                    } else {
                                        OutlinedButton(enabled = !busy, onClick = { confirmRevokeId = id }) { Text("移除") }
                                    }
                                }
                            }
                        }
                    }
                    HorizontalDivider()
                }
                OutlinedButton(onClick = { reload() }, modifier = Modifier.fillMaxWidth()) { Text("刷新列表") }
            }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun WorkerAiCard() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val main = remember { Handler(Looper.getMainLooper()) }
    val boundBase = prefs.getString("base_url", "") ?: ""
    val boundToken = prefs.getString("token", "") ?: ""
    var enabled by remember { mutableStateOf(false) }
    var accountId by remember { mutableStateOf("") }
    var apiToken by remember { mutableStateOf("") }
    var model by remember { mutableStateOf("@cf/meta/llama-3.1-8b-instruct") }
    var hasToken by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        if (boundBase.isBlank() || boundToken.isBlank()) return@LaunchedEffect
        ButlerApi(boundBase, boundToken).workerAiStatus { json, err ->
            main.post {
                val w = json?.optJSONObject("worker_ai")
                if (err == null && w != null) {
                    enabled = w.optBoolean("enabled")
                    accountId = w.optString("account_id")
                    model = w.optString("model").ifBlank { "@cf/meta/llama-3.1-8b-instruct" }
                    hasToken = w.optBoolean("has_token")
                }
            }
        }
    }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Worker AI（可选）", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text(
                "用你自己的 Cloudflare Workers AI 增强提醒理解和聊天助手。" +
                    "令牌只存在小主机本地，请建最小权限令牌（只给 Workers AI）。" +
                    "不填也能用，提醒走规则引擎。",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("启用 Worker AI", Modifier.weight(1f))
                Switch(checked = enabled, onCheckedChange = { enabled = it })
            }
            OutlinedTextField(
                value = accountId, onValueChange = { accountId = it },
                label = { Text("Cloudflare Account ID") },
                singleLine = true, modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = apiToken, onValueChange = { apiToken = it },
                label = { Text(if (hasToken) "API Token（已保存，留空不改）" else "API Token") },
                singleLine = true, modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = model, onValueChange = { model = it },
                label = { Text("模型名") },
                singleLine = true, modifier = Modifier.fillMaxWidth()
            )
            Button(
                enabled = !busy && boundBase.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    busy = true
                    ButlerApi(boundBase, boundToken).saveWorkerAi(
                        enabled, accountId.trim(), apiToken.trim(), model.trim()
                    ) { json, err ->
                        main.post {
                            busy = false
                            if (err == null && json?.optBoolean("ok") == true) {
                                if (apiToken.isNotBlank()) hasToken = true
                                apiToken = ""
                                val ready = json.optJSONObject("worker_ai")
                                    ?.optBoolean("ready") == true
                                notice = if (ready) "已保存，Worker AI 已启用"
                                else "已保存（未启用或还没填全）"
                            } else {
                                notice = "保存失败：" +
                                    apiErrorText(json, err, "小主机连不上")
                            }
                        }
                    }
                }
            ) { Text("保存 Worker AI 配置") }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun BindingCard(onBindingChanged: (Boolean, String) -> Unit = { _, _ -> }) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val main = remember { Handler(Looper.getMainLooper()) }
    var boundBase by remember { mutableStateOf(prefs.getString("base_url", "") ?: "") }
    var boundToken by remember { mutableStateOf(prefs.getString("token", "") ?: "") }
    var boundUser by remember { mutableStateOf(prefs.getString("user", "") ?: "") }
    var boundRole by remember { mutableStateOf(prefs.getString("role", "") ?: "") }
    var address by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var nickname by remember { mutableStateOf("") }
    var notice by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var familyCode by remember { mutableStateOf<String?>(null) }
    var confirmRotate by remember { mutableStateOf(false) }
    var updateText by remember { mutableStateOf<String?>(null) }
    val isBound = boundBase.isNotBlank() && boundToken.isNotBlank()

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("绑定小主机", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            if (isBound) {
                Text("已绑定：$boundBase\n$boundUser · ${if (boundRole == "admin") "管理员" else "成员"}")
                if (boundRole == "admin") {
                    Button(
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            busy = true
                            ButlerApi(boundBase, boundToken).createPairingCode { json, err ->
                                main.post {
                                    busy = false
                                    familyCode = if (err == null && json?.optBoolean("ok") == true)
                                        json.optString("code") else null
                                    notice = if (familyCode != null) "10 分钟内有效，一次有效（最多同时保留 5 个）"
                                    else "生成配对码失败"
                                }
                            }
                        }
                    ) { Text("生成家人配对码") }
                    familyCode?.let { Text(it, fontSize = 32.sp, fontWeight = FontWeight.Bold) }
                    OutlinedButton(
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            busy = true
                            updateText = "正在检查更新…"
                            ButlerApi(boundBase, boundToken).updateCheck { json, err ->
                                main.post {
                                    busy = false
                                    updateText = if (err == null && json?.optBoolean("ok") == true) {
                                        val current = json.optString("current_version")
                                        val latest = json.optString("latest_version")
                                        val message = json.optString("message")
                                        when {
                                            message.isNotBlank() -> message
                                            json.optBoolean("update_available") ->
                                                "有新版本：当前 $current，最新 $latest，请更新小主机后端"
                                            latest.isNotBlank() ->
                                                "已是最新版本（当前 $current）"
                                            else -> "已是最新版本"
                                        }
                                    } else {
                                        "检查更新失败：${apiErrorText(json, err, "小主机连不上")}"
                                    }
                                }
                            }
                        }
                    ) { Text("检查更新") }
                    updateText?.let {
                        Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                if (confirmRotate) {
                    Text(
                        "刷新后旧令牌立即失效，本机自动换用新令牌。确定刷新？",
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            enabled = !busy,
                            onClick = {
                                busy = true
                                ButlerApi(boundBase, boundToken).rotateToken { json, err ->
                                    main.post {
                                        busy = false
                                        confirmRotate = false
                                        val newToken = json?.optString("token").orEmpty()
                                        if (err == null && json?.optBoolean("ok") == true &&
                                            newToken.isNotBlank()
                                        ) {
                                            prefs.edit().putString("token", newToken).apply()
                                            boundToken = newToken
                                            notice = "令牌已刷新，旧令牌已失效"
                                            onBindingChanged(true, boundRole)
                                        } else {
                                            notice = "刷新令牌失败，本机仍用旧令牌：" +
                                                apiErrorText(json, err, "小主机连不上")
                                        }
                                    }
                                }
                            }
                        ) { Text("确认刷新") }
                        OutlinedButton(onClick = { confirmRotate = false }) { Text("取消") }
                    }
                } else {
                    OutlinedButton(
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { confirmRotate = true }
                    ) { Text("刷新令牌") }
                }
                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        val lt = prefs.getBoolean("large_text", false)
                        prefs.edit().clear().putBoolean("large_text", lt).apply()
                        boundBase = ""; boundToken = ""; boundUser = ""; boundRole = ""
                        familyCode = null; confirmRotate = false; updateText = null
                        onBindingChanged(false, "")
                        notice = "已解除绑定"
                    }
                ) { Text("解除绑定") }
            } else {
                Text(
                    "地址填小主机的局域网 IP 和端口，如 192.168.1.10:3000。",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                OutlinedTextField(
                    value = address,
                    onValueChange = { address = it },
                    modifier = Modifier.fillMaxWidth(),
                    placeholder = { Text("小主机地址，如 192.168.1.10:3000") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri)
                )
                OutlinedTextField(
                    value = code,
                    onValueChange = { code = it.filter { c -> c.isDigit() }.take(6) },
                    modifier = Modifier.fillMaxWidth(),
                    placeholder = { Text("6 位配对码") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number)
                )
                OutlinedTextField(
                    value = nickname,
                    onValueChange = { nickname = it },
                    modifier = Modifier.fillMaxWidth(),
                    placeholder = { Text("你的昵称，如：妈妈") },
                    singleLine = true
                )
                Button(
                    enabled = !busy && address.isNotBlank() && code.length == 6 && nickname.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        busy = true; notice = null
                        val deviceName = android.os.Build.MODEL ?: "手机"
                        ButlerApi.pair(address, code, deviceName, nickname) { json, err ->
                            main.post {
                                busy = false
                                when {
                                    err == "insecure_public_http" -> notice = "公网地址必须用 https"
                                    err != null -> notice = "连不上小主机，检查地址和 Wi-Fi"
                                    json?.optBoolean("ok") == true -> {
                                        val base = ButlerApi.normalizeBaseUrl(address)
                                        val token = json.optString("token")
                                        val user = json.optString("user", nickname)
                                        val role = json.optString("role", "member")
                                        prefs.edit()
                                            .putString("base_url", base)
                                            .putString("token", token)
                                            .putString("user", user)
                                            .putString("role", role)
                                            .putLong("device_id", json.optJSONObject("device")?.optLong("id") ?: 0L)
                                            .apply()
                                        boundBase = base; boundToken = token; boundUser = user; boundRole = role
                                        code = ""
                                        onBindingChanged(true, role)
                                        notice = "绑定成功，你是${if (role == "admin") "管理员" else if (role == "guest") "访客（只读）" else "成员"}"
                                    }
                                    json?.optString("error") == "pairing_locked" -> notice = "输错太多次，5 分钟后再试"
                                    json?.optString("error") == "nickname_taken" ->
                                        notice = json.optString("message").ifBlank { "昵称已被占用或为保留词，请换一个" }
                                    else -> notice = apiErrorText(json, err, "配对码不对或已过期")
                                }
                            }
                        }
                    }
                ) { Text(if (busy) "绑定中…" else "绑定") }
            }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun ServiceConfigCard() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember {
        ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "")
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    val defaultOptions = remember {
        listOf(
            ServiceOption("ai_reminder", "家庭AI管家（提醒）", "规则引擎提醒（语音识别客户端已接通，需小主机装好识别模型）", 0.35, true, true),
            ServiceOption("chat", "家庭聊天", "文字/图片/语音，记录保存在小主机", 0.30, true, true),
            ServiceOption("files", "文件共享", "说明书、通知、家庭资料", 0.15, true, true),
            ServiceOption("password", "密码保险箱", "家庭账号统一管理", 0.05, true, true),
            ServiceOption("album", "家庭相册", "手机照片备份", 0.20, true, true),
            ServiceOption("media", "影视库", "本地影视直播放", 0.20, true, true),
            ServiceOption("smarthome", "智能家居", "本地设备联动", 0.10, true, true),
            ServiceOption("download", "下载机（可选）", "后台下载到小主机", 0.15, true, true)
        )
    }
    var options by remember { mutableStateOf(defaultOptions) }
    val checkedKeys = remember { mutableStateListOf("ai_reminder", "chat", "files", "password", "album", "media", "smarthome", "download") }
    var totalMemory by remember { mutableStateOf(8.0) }
    var tierName by remember { mutableStateOf("均衡档（演示）") }
    var notice by remember { mutableStateOf<String?>(null) }
    var pendingInstallConfirm by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }

    fun detect() {
        pendingInstallConfirm = false
        if (!api.isBound) return
        busy = true
        api.recommendServices(null, null) { json, err ->
            main.post {
                busy = false
                if (err == null && json?.optBoolean("ok") == true) {
                    val mem = json.optDouble("mem_total_gb", totalMemory)
                    if (mem > 0.0) totalMemory = mem
                    tierName = json.optString("tier_name", "已检测")
                    val recArr = json.optJSONArray("recommended")
                    val recSet = buildSet {
                        if (recArr != null) {
                            for (i in 0 until recArr.length()) add(recArr.optString(i))
                        }
                    }
                    val fallbackImpl = setOf("ai_reminder", "chat")
                    val catalog = json.optJSONObject("catalog")
                    val activeImpl = if (catalog != null && catalog.length() > 0) {
                        val mapped = mutableListOf<ServiceOption>()
                        val keys = catalog.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            val obj = catalog.optJSONObject(k) ?: continue
                            val impl = if (obj.has("implemented")) obj.optBoolean("implemented") else k in fallbackImpl
                            mapped.add(
                                ServiceOption(
                                    key = k,
                                    name = obj.optString("name", k),
                                    desc = obj.optString("note", "可选家庭服务"),
                                    memoryGb = obj.optDouble("mem_gb", 0.0),
                                    recommended = k in recSet,
                                    implemented = impl
                                )
                            )
                        }
                        options = mapped
                        mapped.filter { it.implemented }.map { it.key }.toSet()
                    } else fallbackImpl
                    val savedArr = json.optJSONArray("saved_selected")
                    val useArr = if (savedArr != null && savedArr.length() > 0) savedArr else recArr
                    if (useArr != null && useArr.length() > 0) {
                        checkedKeys.clear()
                        for (i in 0 until useArr.length()) {
                            val k = useArr.optString(i)
                            if (k in activeImpl) checkedKeys.add(k)
                        }
                    }
                    notice = json.optString("advice")
                        .replace("组合在安全预算内，可以安装", "组合在安全预算内")
                        .ifBlank { null }
                } else if (json?.optString("error") == "unauthorized") {
                    notice = "登录已失效，请重新绑定"
                } else notice = "检测失败"
            }
        }
    }
    LaunchedEffect(Unit) { detect() }

    val reserved = totalMemory * 0.20
    val usable = totalMemory - reserved
    val used = options.filter { it.implemented && it.key in checkedKeys }.sumOf { it.memoryGb }
    val ratio = ((used + reserved) / totalMemory).toFloat().coerceIn(0f, 1f)
    val overLimit = used > usable

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("服务与配置检测", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text("已检测：${"%.1f".format(totalMemory)}GB 内存 · $tierName", color = MaterialTheme.colorScheme.onSurfaceVariant)
            LinearProgressIndicator(progress = { ratio }, modifier = Modifier.fillMaxWidth())
            Text(
                if (overLimit) "超出安全预算（可用 ${"%.1f".format(usable)}GB）"
                else "预计占用 ${"%.2f".format(used)}GB / 可用 ${"%.1f".format(usable)}GB"
            )
            options.forEach { option ->
                val implemented = option.implemented
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(
                        checked = implemented && option.key in checkedKeys,
                        enabled = implemented,
                        onCheckedChange = { want ->
                            if (want && option.key !in checkedKeys) checkedKeys.add(option.key)
                            if (!want) checkedKeys.remove(option.key)
                            pendingInstallConfirm = false
                        }
                    )
                    Column(Modifier.weight(1f)) {
                        Text(
                            if (implemented) option.name else "${option.name}（规划中）",
                            fontWeight = FontWeight.SemiBold,
                            color = if (implemented) MaterialTheme.colorScheme.onSurface
                            else MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Text(
                            if (implemented) "${option.desc} · ${option.memoryGb}GB"
                            else "${option.desc} · 规划中，尚未实现，暂时不能启用",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
            }
            if (pendingInstallConfirm) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(enabled = !busy, onClick = {
                        busy = true
                        val selected = options.filter { it.implemented && it.key in checkedKeys }.map { it.key }
                        api.adminAction("install_service", true, selected) { json, err ->
                            main.post {
                                busy = false; pendingInstallConfirm = false
                                notice = when {
                                    err == null && json?.optBoolean("ok") == true ->
                                        "已保存服务方案，未勾选的服务已停用"
                                    json?.optString("error") == "service_not_implemented" ->
                                        "所选服务包含规划中项目，暂未实现"
                                    json?.optString("error") == "over_budget" ->
                                        "所选服务超出安全内存预算"
                                    json?.optString("error") == "unauthorized" ->
                                        "登录已失效，请重新绑定"
                                    json?.optString("error") == "admin_only" ->
                                        "只有管理员能保存服务配置"
                                    else -> "保存失败"
                                }
                            }
                        }
                    }) { Text("确认保存") }
                    OutlinedButton(onClick = { pendingInstallConfirm = false }) { Text("取消") }
                }
            } else {
                Button(
                    enabled = !overLimit && !busy && checkedKeys.isNotEmpty(),
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        if (!api.isBound) { notice = "请先绑定小主机"; return@Button }
                        busy = true
                        val selected = options.filter { it.implemented && it.key in checkedKeys }.map { it.key }
                        api.adminAction("install_service", false, selected) { json, err ->
                            main.post {
                                busy = false
                                notice = when {
                                    err == null && json?.optString("need") == "confirm" -> {
                                        pendingInstallConfirm = true
                                        json.optString("message", "确认保存？")
                                    }
                                    json?.optString("error") == "service_not_implemented" ->
                                        "所选服务包含规划中项目，暂未实现"
                                    json?.optString("error") == "over_budget" ->
                                        "所选服务超出安全内存预算"
                                    json?.optString("error") == "unauthorized" ->
                                        "登录已失效，请重新绑定"
                                    json?.optString("error") == "admin_only" ->
                                        "只有管理员能保存服务配置"
                                    else -> "请求失败"
                                }
                            }
                        }
                    }
                ) { Text(if (overLimit) "资源不足" else "保存所选服务方案") }
            }
            OutlinedButton(onClick = { detect() }, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                Text(if (busy) "检测中…" else "重新检测配置")
            }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun BackupCard(onRestored: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember {
        ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "")
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    var backups by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var confirmRestore by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    fun reload() {
        if (!api.isBound) return
        api.listBackups { json, err ->
            main.post {
                val arr = json?.optJSONArray("backups")
                if (err == null && json?.optBoolean("ok") == true && arr != null) {
                    backups = (0 until arr.length()).map { arr.getJSONObject(it) }
                } else notice = "拉取备份列表失败"
            }
        }
    }
    LaunchedEffect(Unit) { reload() }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("备份与恢复", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text("备份保存在小主机 backups/ 目录，恢复前自动留一份当前快照。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (api.isBound) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(enabled = !busy, onClick = {
                        busy = true
                        api.createBackup { json, err ->
                            main.post {
                                busy = false
                                notice = if (err == null && json?.optBoolean("ok") == true) { reload(); "备份成功" }
                                else "备份失败"
                            }
                        }
                    }) { Text("立即备份") }
                    OutlinedButton(onClick = { reload() }) { Text("刷新") }
                }
                backups.take(6).forEach { b ->
                    val name = b.optString("name")
                    val kb = "%.1f".format(b.optLong("size_bytes") / 1024.0)
                    Column {
                        Text("$name (${kb}KB)", fontWeight = FontWeight.Medium)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (confirmRestore == name) {
                                Button(enabled = !busy, onClick = {
                                    busy = true
                                    api.restoreBackup(name) { json, err ->
                                        main.post {
                                            busy = false; confirmRestore = null
                                            if (err == null && json?.optBoolean("ok") == true) {
                                                notice = "已恢复 $name"
                                                onRestored(); reload()
                                            } else if (json?.optString("error") == "invalid_backup_format") {
                                                notice = "备份文件损坏或格式不合法，已拒绝恢复，现有数据未受影响"
                                            } else notice = "恢复失败"
                                        }
                                    }
                                }) { Text("确认恢复") }
                                OutlinedButton(onClick = { confirmRestore = null }) { Text("取消") }
                            } else {
                                OutlinedButton(onClick = { confirmRestore = name }) { Text("恢复") }
                            }
                            OutlinedButton(enabled = !busy, onClick = {
                                busy = true
                                api.deleteBackup(name) { json, err ->
                                    main.post {
                                        busy = false
                                        if (err == null && json?.optBoolean("ok") == true) { notice = "已删除"; reload() }
                                        else notice = "删除失败"
                                    }
                                }
                            }) { Text("删除") }
                        }
                    }
                    HorizontalDivider()
                }
            }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun AuditLogCard() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember {
        ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "")
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    var entries by remember { mutableStateOf<List<JSONObject>>(emptyList()) }

    fun reload() {
        if (!api.isBound) return
        api.auditLogs { json, err ->
            main.post {
                val arr = json?.optJSONArray("entries")
                if (err == null && json?.optBoolean("ok") == true && arr != null) {
                    entries = (0 until arr.length()).map { arr.getJSONObject(it) }
                }
            }
        }
    }
    LaunchedEffect(Unit) { reload() }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("安全审计日志", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                if (api.isBound) TextButton(onClick = { reload() }) { Text("刷新") }
            }
            if (entries.isEmpty()) {
                Text("绑定后自动记录配对、改角色、踢人、改名、备份恢复等操作。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                entries.take(15).forEach { e ->
                    Text(e.optString("detail"), fontSize = 13.sp)
                    Text(
                        "${e.optString("actor_name")} · ${e.optString("created_at").replace("T", " ").take(16)}",
                        fontSize = 11.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    HorizontalDivider()
                }
            }
        }
    }
}

@Composable
private fun NetworkInfoCard() {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember {
        ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "")
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    var healthText by remember { mutableStateOf("尚未检测") }

    InfoCard(
        "连接与远程访问",
        "当前地址：${if (api.isBound) api.baseUrl else "未绑定"}\n健康状态：$healthText\n建议仅在局域网或 Tailscale 私网使用，不要暴露到公网。",
        action = if (api.isBound) "检测连通性" else null,
        onAction = {
            api.health { json, err ->
                main.post {
                    healthText = if (err == null && json?.optBoolean("ok") == true) {
                        val version = json.optString("version")
                        if (version.isNotBlank()) "正常在线（后端 v$version）" else "正常在线"
                    } else "连不上后端"
                }
            }
        }
    )
}
