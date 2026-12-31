package com.familybutler.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.familybutler.app.net.ButlerApi
import kotlinx.coroutines.isActive

// ---------------------------------------------------------------------------
// 通用组件
// ---------------------------------------------------------------------------

@Composable
private fun InfoCard(title: String, body: String, action: String? = null, onAction: () -> Unit = {}) {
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
 * 微信式整合输入栏：左侧语音/键盘切换，中间整条区域在
 * “按住说话”和文本输入框之间二选一，右侧发送（语音模式为加号占位）。
 * 聊天页与 AI 管家页共用。
 */
@Composable
fun WeChatInputBar(
    onSendText: (String) -> Unit,
    onSendVoice: () -> Unit,
    modifier: Modifier = Modifier
) {
    var voiceMode by remember { mutableStateOf(true) }
    var text by remember { mutableStateOf("") }
    var recording by remember { mutableStateOf(false) }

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
                        .pointerInput(Unit) {
                            detectTapGestures(
                                onPress = {
                                    recording = true
                                    tryAwaitRelease()
                                    recording = false
                                    onSendVoice()
                                }
                            )
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        if (recording) "松开 发送" else "按住 说话",
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
                TextButton(onClick = {}) { Text("＋", fontSize = 22.sp) }
            } else {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    modifier = Modifier.weight(1f),
                    placeholder = { Text("发送消息") },
                    singleLine = true
                )
                Button(
                    onClick = {
                        if (text.isNotBlank()) {
                            onSendText(text.trim())
                            text = ""
                        }
                    },
                    modifier = Modifier.padding(start = 8.dp)
                ) { Text("发送") }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 聊天页：微信式会话列表，顶部不显示“聊天”标题，AI 不常驻，
// 只以提醒卡 / 任务卡出现在会话里。
// ---------------------------------------------------------------------------

private data class Conversation(
    val name: String,
    val lastMessage: String,
    val time: String,
    val unread: Int
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(modifier: Modifier = Modifier) {
    val context = androidx.compose.ui.platform.LocalContext.current
    // 绑定信息与 AI 管家页同一套：SharedPreferences("butler") 的 base_url/token。
    // 已绑定时“家庭群”是真群聊（消息存客户自己的小主机）；
    // 未绑定保持演示数据并明确标注。妈妈/爸爸单聊后端未接通，始终演示。
    val prefs = remember {
        context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
    }
    val api = remember {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }
    var query by remember { mutableStateOf("") }
    var openName by remember { mutableStateOf<String?>(null) }
    // 已绑定时家庭群列表预览拉真实最近一条，不再显示写死的演示文案
    var familyPreview by remember { mutableStateOf("正在拉取…") }
    var familyTime by remember { mutableStateOf("") }

    val opened = openName
    if (opened != null) {
        ConversationScreen(
            name = opened,
            api = api,
            myDeviceId = prefs.getLong("device_id", 0L),
            myName = prefs.getString("user", "") ?: "",
            onBack = { openName = null },
            modifier = modifier
        )
        return
    }

    // 回到列表时重新拉一次家庭群预览（从会话返回也会触发）
    androidx.compose.runtime.LaunchedEffect(Unit) {
        if (api.isBound) api.chatMessages(null, 1) { json, err ->
            main.post {
                val arr = json?.optJSONArray("messages")
                when {
                    err == null && json?.optString("error") == "unauthorized" -> {
                        familyPreview = "登录已失效，请去「设置」重新绑定"
                        familyTime = ""
                    }
                    err != null || arr == null -> familyPreview = "小主机连不上，点开重试"
                    arr.length() == 0 -> { familyPreview = "暂无消息，点开聊聊"; familyTime = "" }
                    else -> {
                        val m = arr.getJSONObject(arr.length() - 1)
                        familyPreview = "${m.optString("sender")}：${m.optString("text")}"
                        familyTime = chatTime(m.optString("created_at"))
                    }
                }
            }
        }
    }

    val conversations = listOf(
        if (api.isBound)
            Conversation("家庭群", familyPreview, familyTime, 0)
        else
            Conversation("家庭群", "演示 · 妈妈：周末回家吃饭", "17:02", 2),
        Conversation("妈妈", "演示 · 记得带伞", "16:40", 1),
        Conversation("爸爸", "演示 · 好的", "昨天", 0)
    )

    Column(modifier.fillMaxSize()) {
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            placeholder = { Text("搜索") },
            singleLine = true
        )
        if (!api.isBound) {
            Text(
                "还没绑定小主机，下面是演示数据。去「设置」绑定后，家庭群就是真聊天。",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
            )
        }
        val shown = conversations.filter {
            query.isBlank() || it.name.contains(query) || it.lastMessage.contains(query)
        }
        if (shown.isEmpty()) {
            Text(
                "没有找到会话",
                modifier = Modifier.padding(16.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        LazyColumn(Modifier.fillMaxSize()) {
            items(shown) { conv ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable { openName = conv.name }
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    BadgedBox(
                        badge = {
                            if (conv.unread > 0) Badge { Text(conv.unread.toString()) }
                        }
                    ) {
                        Box(
                            Modifier
                                .size(52.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(MaterialTheme.colorScheme.primaryContainer),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(conv.name.take(1), fontSize = 22.sp, fontWeight = FontWeight.Bold)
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
                        conv.time,
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                HorizontalDivider(Modifier.padding(start = 80.dp))
            }
        }
    }
}

/** 后端 created_at 是 ISO 时间，如 2026-12-25T09:04:06，取 HH:mm 显示。 */
private fun chatTime(createdAt: String): String =
    if (createdAt.length >= 16) createdAt.substring(11, 16) else ""

private data class ChatMsg(
    val id: Long,
    val deviceId: Long,
    val sender: String,
    val text: String,
    val createdAt: String
)

private fun parseChatMsg(json: org.json.JSONObject): ChatMsg = ChatMsg(
    id = json.optLong("id"),
    deviceId = json.optLong("device_id"),
    sender = json.optString("sender"),
    text = json.optString("text"),
    createdAt = json.optString("created_at")
)

@Composable
private fun ConversationHeader(name: String, onBack: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        IconButton(onClick = onBack) {
            Icon(Icons.Filled.ArrowBack, contentDescription = "返回")
        }
        Text(name, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
    }
    HorizontalDivider()
}

@Composable
private fun ConversationScreen(
    name: String,
    api: ButlerApi,
    myDeviceId: Long,
    myName: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier
) {
    // 只有已绑定的家庭群是真聊天；未绑定、以及妈妈/爸爸单聊都是演示并标注
    if (name == "家庭群" && api.isBound) {
        FamilyGroupScreen(api, myDeviceId, myName, onBack, modifier)
    } else {
        DemoConversationScreen(
            name = name,
            banner = if (name == "家庭群")
                "演示数据：还没绑定小主机。去「设置」绑定后，这里就是真群聊，消息只存在你家小主机上。"
            else
                "演示会话：单聊后端还没接通，下面的消息是演示，不会真的发出去。",
            onBack = onBack,
            modifier = modifier
        )
    }
}

/**
 * 真家庭群聊：打开拉最近 50 条，停留期间每 4 秒用 since_id 增量拉新，
 * 离开页面 LaunchedEffect 取消、轮询即停。发送/删除都走后端，
 * 失败明确提示，绝不假装成功。长按消息可删除：本人删自己的、
 * 管理员删任何人的由后端判定，删不了会提示。
 */
@Composable
private fun FamilyGroupScreen(
    api: ButlerApi,
    myDeviceId: Long,
    myName: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier
) {
    val messages = remember { mutableStateListOf<ChatMsg>() }
    var notice by remember { mutableStateOf<String?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var lastId by remember { mutableStateOf(0L) }
    var pendingDelete by remember { mutableStateOf<ChatMsg?>(null) }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }
    val listState = androidx.compose.foundation.lazy.rememberLazyListState()

    fun merge(incoming: List<ChatMsg>) {
        val known = messages.map { it.id }.toHashSet()
        val fresh = incoming.filter { it.id > 0 && it.id !in known }
        if (fresh.isNotEmpty()) {
            messages.addAll(fresh)
            messages.sortBy { it.id }
        }
        incoming.maxOfOrNull { it.id }?.let { if (it > lastId) lastId = it }
    }

    // 首拉 + 轮询。inFlight 防慢请求叠加；离开页面协程取消，不再发请求。
    androidx.compose.runtime.LaunchedEffect(Unit) {
        val scope = this
        var inFlight = false
        while (true) {
            if (!inFlight) {
                inFlight = true
                val first = !loaded
                api.chatMessages(if (first) null else lastId, 50) { json, err ->
                    main.post {
                        inFlight = false
                        if (!scope.isActive) return@post
                        val arr = json?.optJSONArray("messages")
                        if (err == null && arr != null && json.optBoolean("ok")) {
                            merge((0 until arr.length()).map {
                                parseChatMsg(arr.getJSONObject(it))
                            })
                            loaded = true
                            if (notice == "小主机连不上，新消息暂时拉不到") notice = null
                        } else if (first) {
                            notice = "小主机连不上，消息拉不到，检查局域网或远程连接"
                        } else {
                            notice = "小主机连不上，新消息暂时拉不到"
                        }
                    }
                }
            }
            kotlinx.coroutines.delay(4000)
        }
    }

    // 新消息进来滚到底部
    androidx.compose.runtime.LaunchedEffect(messages.size) {
        if (messages.isNotEmpty()) listState.animateScrollToItem(messages.size - 1)
    }

    fun sendText(text: String) {
        if (text.length > 2000) {
            notice = "消息太长了（最多 2000 字），没发出去"
            return
        }
        api.sendChatMessage(text) { json, err ->
            main.post {
                val msg = json?.optJSONObject("message")
                when {
                    err == null && json?.optBoolean("ok") == true && msg != null -> {
                        merge(listOf(parseChatMsg(msg)))
                        notice = null
                    }
                    err == null && json?.optString("error") == "unauthorized" ->
                        notice = "登录已失效，请去「设置」重新绑定小主机"
                    err == null && json?.optString("error") == "invalid_text" ->
                        notice = "消息内容为空或太长（最多 2000 字），没发出去"
                    err != null ->
                        notice = "发送失败，小主机连不上。消息没发出去：「$text」请重新输入发送"
                    else ->
                        notice = "发送失败，请稍后重试：「$text」"
                }
            }
        }
    }

    fun deleteMessage(msg: ChatMsg) {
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
    }

    Column(modifier.fillMaxSize()) {
        ConversationHeader("家庭群", onBack)
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            if (!loaded && messages.isEmpty()) {
                item {
                    Text(
                        "正在拉取消息…",
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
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
                            detectTapGestures(onLongPress = { pendingDelete = msg })
                        }
                    ) {
                        Text(
                            msg.text,
                            fontSize = 16.sp,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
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
                Button(onClick = { deleteMessage(msg) }) { Text("删除") }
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
            onSendText = { sendText(it) },
            // 语音真链路未接通：明确提示，不假装发送
            onSendVoice = { notice = "语音功能待接通，先用文字" }
        )
    }
}

/** 演示会话：未绑定的家庭群、妈妈/爸爸单聊。明确标注，发送只进本地演示列表。 */
@Composable
private fun DemoConversationScreen(
    name: String,
    banner: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier
) {
    val messages = remember {
        mutableStateListOf(
            "妈妈：周末回家吃饭",
            "爸爸：我买菜"
        )
    }
    var notice by remember { mutableStateOf<String?>(null) }
    Column(modifier.fillMaxSize()) {
        ConversationHeader(name, onBack)
        LazyColumn(
            Modifier
                .weight(1f)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item {
                Text(banner, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            // AI 只以提醒卡 / 任务卡出现，不常驻在聊天界面（演示卡）
            item { InfoCard("AI 提醒", "明天交电费，已提醒爸爸。", "知道了") }
            item { InfoCard("AI 任务 · 已完成", "购物清单已整理：鸡蛋、牛奶、青菜。") }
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
            onSendText = {
                messages.add("我（演示）：$it")
                notice = "演示模式，消息没有真的发出去"
            },
            // 语音真链路未接通：明确提示，不假装发送
            onSendVoice = { notice = "语音功能待接通，先用文字" }
        )
    }
}

// ---------------------------------------------------------------------------
// 家人页：日常只看成员；审批/邀请/权限在设置管理员区。
// 已绑定拉真名单（/api/family，只有昵称和角色）；未绑定演示并标注。
// 后端不追踪在线状态，这里不假装显示在线/离线。
// ---------------------------------------------------------------------------

private data class FamilyMember(val id: Long, val name: String, val role: String)

@Composable
fun FamilyScreen(modifier: Modifier = Modifier) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember {
        context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
    }
    val api = remember {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }
    var members by remember { mutableStateOf<List<FamilyMember>?>(null) }
    var myId by remember { mutableStateOf(0L) }
    var notice by remember { mutableStateOf<String?>(null) }

    androidx.compose.runtime.LaunchedEffect(Unit) {
        if (api.isBound) api.family { json, err ->
            main.post {
                val arr = json?.optJSONArray("family")
                if (err == null && json?.optBoolean("ok") == true && arr != null) {
                    members = (0 until arr.length()).map {
                        val m = arr.getJSONObject(it)
                        FamilyMember(m.optLong("id"), m.optString("user"), m.optString("role"))
                    }
                    myId = json.optLong("me")
                } else {
                    notice = "小主机连不上，家人名单拉不到。检查局域网或远程连接后重进本页。"
                }
            }
        }
    }

    val shown: List<FamilyMember> = when {
        !api.isBound -> listOf(
            FamilyMember(0, "妈妈（演示）", "admin"),
            FamilyMember(0, "爸爸（演示）", "member"),
            FamilyMember(0, "孩子（演示）", "member")
        )
        else -> members ?: emptyList()
    }

    LazyColumn(
        modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("家人", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(4.dp))
            Text(
                if (api.isBound) "已绑定小主机的家人。不要邀请陌生人加入家庭网络。"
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
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier
                        .size(48.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primaryContainer),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        member.name.take(1),
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
                Column(Modifier.padding(start = 12.dp)) {
                    Text(
                        member.name + if (member.id == myId && myId != 0L) "（我）" else "",
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        if (member.role == "admin") "管理员" else "成员",
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// AI 管家页：上方系统状态，中间近期提醒，底部微信式输入栏。
// AI 主要负责提醒，不展示各种 AI 功能。
// ---------------------------------------------------------------------------

/** id 为后端提醒 id；演示数据 id=null，操作只改本地。 */
private data class Reminder(
    val title: String,
    val detail: String,
    val id: Long? = null,
    val status: String = "confirmed"
)

private fun parseReminderRow(r: org.json.JSONObject): Reminder {
    val status = r.optString("status", "confirmed")
    val tags = buildList {
        if (r.optString("repeat").isNotBlank()) add("重复")
        if (status == "triggered") add("已到时")
        if (status == "pending") add("待确认")
    }
    val timeText = r.optString("trigger_at").replace("T", " ").take(16)
    val detail = if (tags.isEmpty()) timeText else "$timeText · ${tags.joinToString(" · ")}"
    return Reminder(
        title = "提醒${r.optString("target")}${r.optString("matter")}",
        detail = detail,
        id = r.optLong("id"),
        status = status
    )
}

@Composable
fun ButlerScreen(modifier: Modifier = Modifier) {
    val context = androidx.compose.ui.platform.LocalContext.current
    // 绑定信息在设置页写入 SharedPreferences("butler")：base_url + token；
    // 未绑定为空，界面用演示数据。角色由后端按令牌决定。
    val api = remember {
        val prefs = context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val reminders = remember {
        mutableStateListOf(
            Reminder("提醒妈妈吃药", "今晚 20:00"),
            Reminder("交电费", "明天"),
            Reminder("妈妈生日", "下周六"),
            Reminder("学校家长会", "周五 15:00"),
            Reminder("系统提醒", "相册备份昨晚失败，管理员可在设置里处理")
        )
    }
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
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }

    fun loadAll() {
        if (!api.isBound) return
        api.status { json, err ->
            main.post {
                when {
                    err == null && json?.optBoolean("ok") == true -> {
                        val sys = json.optJSONObject("system")
                        val pending = json.optInt("reminders_pending", 0)
                        val cpu = sys?.optInt("cpu_cores", 0) ?: 0
                        val memAvail = if (sys != null && !sys.isNull("mem_available_gb"))
                            "${"%.1f".format(sys.optDouble("mem_available_gb"))}GB" else "未知"
                        val memTotal = if (sys != null && !sys.isNull("mem_total_gb"))
                            "${"%.1f".format(sys.optDouble("mem_total_gb"))}GB" else "未知"
                        val diskFree = if (sys != null && !sys.isNull("disk_free_gb"))
                            "${"%.1f".format(sys.optDouble("disk_free_gb"))}GB" else "未知"
                        val arch = sys?.optString("arch").orEmpty()
                        val cpuPart = if (cpu > 0) "CPU ${cpu}核" else "CPU 未知"
                        val archPart = if (arch.isNotBlank()) "($arch)" else ""
                        statusText = "小主机在线 · 待触发提醒 $pending 条\n" +
                            "$cpuPart$archPart · 可用内存 $memAvail/$memTotal · 磁盘剩余 $diskFree"
                    }
                    err == null && json?.optString("error") == "unauthorized" ->
                        statusText = "登录已失效，请去「设置」重新绑定小主机"
                    else ->
                        statusText = "小主机连不上，请检查局域网或远程连接"
                }
            }
        }
        // 拉取全部未取消提醒，过滤出待确认/已确认/已到时，避免已到时提醒从列表消失
        api.reminders(null) { json, err ->
            main.post {
                val arr = json?.optJSONArray("reminders")
                when {
                    err == null && json?.optBoolean("ok") == true && arr != null -> {
                        reminders.clear()
                        for (i in 0 until arr.length()) {
                            val r = arr.getJSONObject(i)
                            val st = r.optString("status")
                            if (st == "pending" || st == "confirmed" || st == "triggered") {
                                reminders.add(parseReminderRow(r))
                            }
                        }
                        if (notice == "小主机连不上，先显示演示数据，检查局域网或远程连接") {
                            notice = null
                        }
                    }
                    err == null && json?.optString("error") == "unauthorized" ->
                        notice = "登录已失效，请去「设置」重新绑定小主机"
                    else ->
                        notice = "小主机连不上，先显示演示数据，检查局域网或远程连接"
                }
            }
        }
    }

    // 已绑定则拉真实状态与提醒；拉不到就保留演示并提示，不白屏。
    androidx.compose.runtime.LaunchedEffect(Unit) { loadAll() }

    fun sendText(text: String) {
        if (!api.isBound) { pendingConfirm = text; return }
        api.createReminderByText(text) { json, err ->
            main.post {
                when {
                    err != null -> notice = "发送失败，小主机连不上"
                    json?.optString("error") == "unauthorized" ->
                        notice = "登录已失效，请去「设置」重新绑定小主机"
                    json?.optString("need") == "ask_time" ->
                        notice = json.optString("question", "什么时候提醒？")
                    json?.optBoolean("ok") == true -> {
                        val r = json.optJSONObject("reminder")
                        pendingId = r?.optLong("id")
                        pendingConfirm = "提醒${r?.optString("target")}${r?.optString("matter")} · " +
                            r?.optString("trigger_at")?.replace("T", " ")?.take(16)
                        notice = null
                    }
                    json?.optString("need") == "postpone" ->
                        notice = "这是推迟指令，请直接点下方对应提醒的「推迟」按钮"
                    json?.optString("need") == "cancel" ->
                        notice = "这是取消指令，请直接点下方对应提醒的「取消」按钮"
                    else -> notice = "这句我没听懂，换个说法试试，比如：明天早上提醒妈妈吃药"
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
                onAction = { loadAll() }
            )
            Spacer(Modifier.height(16.dp))
            Text("近期提醒", fontSize = 20.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(8.dp))
            LazyColumn(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (api.isBound && reminders.isEmpty()) {
                    item {
                        Text(
                            "暂无待处理的提醒，发句话就能添加。",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
                itemsIndexed(reminders) { index, reminder ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp)) {
                            Text(reminder.title, fontWeight = FontWeight.SemiBold)
                            Text(
                                reminder.detail,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                if (reminder.status == "pending") {
                                    TextButton(
                                        enabled = !busy,
                                        onClick = {
                                            val id = reminder.id
                                            if (id == null) {
                                                reminders[index] = reminder.copy(status = "confirmed")
                                                return@TextButton
                                            }
                                            busy = true
                                            api.confirmReminder(id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    if (err == null && json?.optBoolean("ok") == true) {
                                                        notice = "已确认提醒"
                                                        loadAll()
                                                    } else if (json?.optString("error") == "unauthorized") {
                                                        notice = "登录已失效，请去「设置」重新绑定"
                                                    } else {
                                                        notice = "确认失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }
                                    ) { Text("确认") }
                                } else {
                                    TextButton(
                                        enabled = !busy,
                                        onClick = {
                                            val id = reminder.id
                                            if (id == null) {
                                                reminders[index] = reminder.copy(detail = reminder.detail + " · 已推迟10分钟")
                                                return@TextButton
                                            }
                                            busy = true
                                            api.postponeReminder(id, 10) { json, err ->
                                                main.post {
                                                    busy = false
                                                    if (err == null && json?.optBoolean("ok") == true) {
                                                        notice = "已推迟 10 分钟"
                                                        loadAll()
                                                    } else if (json?.optString("error") == "unauthorized") {
                                                        notice = "登录已失效，请去「设置」重新绑定"
                                                    } else {
                                                        notice = "推迟失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }
                                    ) { Text("推迟") }
                                    TextButton(
                                        enabled = !busy,
                                        onClick = {
                                            val id = reminder.id
                                            if (id == null) {
                                                reminders.removeAt(index)
                                                return@TextButton
                                            }
                                            busy = true
                                            api.completeReminder(id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    if (err == null && json?.optBoolean("ok") == true) {
                                                        notice = "已完成"
                                                        loadAll()
                                                    } else if (json?.optString("error") == "unauthorized") {
                                                        notice = "登录已失效，请去「设置」重新绑定"
                                                    } else {
                                                        notice = "操作失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }
                                    ) { Text("完成") }
                                }
                                TextButton(
                                    enabled = !busy,
                                    onClick = {
                                        val id = reminder.id
                                        if (id == null) {
                                            reminders.removeAt(index)
                                            return@TextButton
                                        }
                                        busy = true
                                        api.cancelReminder(id) { json, err ->
                                            main.post {
                                                busy = false
                                                if (err == null && json?.optBoolean("ok") == true) {
                                                    notice = "已取消"
                                                    loadAll()
                                                } else if (json?.optString("error") == "unauthorized") {
                                                    notice = "登录已失效，请去「设置」重新绑定"
                                                } else {
                                                    notice = "取消失败，请检查小主机连接"
                                                }
                                            }
                                        }
                                    }
                                ) { Text("取消") }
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
                                Spacer(Modifier.height(12.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        enabled = !busy,
                                        onClick = {
                                            val id = pendingId
                                            if (id == null) {
                                                reminders.add(0, Reminder(text, "已确认（演示）"))
                                                pendingConfirm = null
                                                return@Button
                                            }
                                            busy = true
                                            api.confirmReminder(id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    if (err == null && json?.optBoolean("ok") == true) {
                                                        pendingConfirm = null
                                                        pendingId = null
                                                        notice = "提醒已确认生效"
                                                        loadAll()
                                                    } else if (json?.optString("error") == "unauthorized") {
                                                        notice = "登录已失效，请去「设置」重新绑定"
                                                    } else {
                                                        notice = "确认失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }
                                    ) { Text("确认添加") }
                                    OutlinedButton(
                                        enabled = !busy,
                                        onClick = {
                                            val id = pendingId
                                            if (id == null) {
                                                pendingConfirm = null
                                                return@OutlinedButton
                                            }
                                            busy = true
                                            api.cancelReminder(id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    if (err == null && json?.optBoolean("ok") == true) {
                                                        pendingConfirm = null
                                                        pendingId = null
                                                        notice = "已放弃这条提醒"
                                                        loadAll()
                                                    } else {
                                                        notice = "取消草稿失败，请检查小主机连接"
                                                    }
                                                }
                                            }
                                        }
                                    ) { Text("放弃") }
                                }
                            }
                        }
                    }
                }
                item {
                    Text(
                        notice ?: "有什么需要提醒的，请发送语音或文本",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 4.dp)
                    )
                }
            }
        }
        WeChatInputBar(
            onSendText = { sendText(it) },
            // 语音真链路（录音->上传->小主机转写）未接通：明确提示，
            // 绝不假装发送写死的话，避免误建提醒
            onSendVoice = { notice = "语音功能待接通，先用文字" }
        )
    }
}

// ---------------------------------------------------------------------------
// 设置页：个人设置 + 管理员配置区。服务与配置只在这里；
// 是否管理员以后端角色为准（进设置页经 /api/me 刷新，后端还会再按令牌判定），
// 普通成员只看到个人设置。未绑定时保留演示视角并明确标注。
// ---------------------------------------------------------------------------

private data class ServiceOption(
    val key: String,
    val name: String,
    val desc: String,
    val memoryGb: Double,
    val recommended: Boolean
)

@Composable
fun SettingsScreen(modifier: Modifier = Modifier) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember {
        context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
    }
    var bound by remember {
        mutableStateOf(
            !(prefs.getString("base_url", "") ?: "").isBlank() &&
                !(prefs.getString("token", "") ?: "").isBlank()
        )
    }
    // 已绑定：角色只认后端给的，不给自己切；未绑定：演示视角，标注清楚
    var demoAdmin by remember { mutableStateOf(true) }
    // 本机角色先用绑定时存的，进设置页再向后端刷新：管理员升/降角色后
    // 不用重新绑定，管理员区自动显示/隐藏；令牌失效时明确提示。
    var boundRole by remember { mutableStateOf(prefs.getString("role", "") ?: "") }
    var authNotice by remember { mutableStateOf<String?>(null) }
    val isAdmin = if (bound) boundRole == "admin" else demoAdmin
    var adminUnlocked by remember { mutableStateOf(false) }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }

    androidx.compose.runtime.LaunchedEffect(bound) {
        if (bound) ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        ).me { json, err ->
            main.post {
                val me = json?.optJSONObject("me")
                val role = me?.optString("role") ?: ""
                when {
                    err == null && json?.optBoolean("ok") == true &&
                        (role == "admin" || role == "member") -> {
                        prefs.edit().putString("role", role).apply()
                        boundRole = role
                        authNotice = null
                    }
                    err == null && json?.optString("error") == "unauthorized" ->
                        authNotice = "本机绑定已失效（可能已被管理员移除），请先解除绑定再重新绑定"
                }
            }
        } else {
            authNotice = null
        }
    }

    LazyColumn(
        modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("设置", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(12.dp))
        }
        authNotice?.let {
            item {
                Text(it, color = MaterialTheme.colorScheme.error)
            }
        }
        item { InfoCard("个人设置", "大字模式、我的提醒、关于。") }
        // 绑定在个人设置区：绑定前还不知道是不是管理员，人人都要能绑
        item {
            BindingCard(onBindingChanged = { isNowBound, role ->
                bound = isNowBound
                boundRole = role
                if (!isNowBound) {
                    adminUnlocked = false
                    authNotice = null
                }
            })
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
                        "服务、远程访问、备份、安全等配置只在这里，避免家人乱点。",
                        action = "进入管理员配置",
                        onAction = { adminUnlocked = true }
                    )
                }
            } else {
                item { ServiceConfigCard() }
                item { MemberManageCard() }
                item { InfoCard("远程访问", "Tailscale 已连接；Cloudflare Tunnel 未配置。", "配置远程访问") }
                item { InfoCard("备份与恢复", "上次备份：今天 03:00，状态正常。", "立即备份") }
                item { InfoCard("安全设置", "管理员密码、生物识别、设备管理、审计日志。") }
                item { InfoCard("临时售后支持", "管理员生成一次性支持码，默认只读，自动过期。", "生成支持码") }
            }
        }
    }
}

/**
 * 成员与权限（管理员区）：拉真设备列表，可改角色、移除设备（吊销令牌）。
 * 邀请家人走绑定卡的配对码；这里只管已绑定的。未绑定时是演示说明。
 * 最后一个管理员后端不让降级/移除，界面把后端回的 last_admin 说清楚。
 */
@Composable
private fun MemberManageCard() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember {
        context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
    }
    val api = remember {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val myId = remember { prefs.getLong("device_id", 0L) }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }
    var devices by remember { mutableStateOf<List<org.json.JSONObject>?>(null) }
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
                } else if (json?.optString("error") == "unauthorized") {
                    notice = "登录已失效，请去上方解除绑定后重新绑定"
                } else if (json?.optString("error") == "admin_only") {
                    notice = "只有管理员能看设备列表"
                } else {
                    notice = "小主机连不上，设备列表拉不到"
                }
            }
        }
    }

    androidx.compose.runtime.LaunchedEffect(Unit) { reload() }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("成员与权限", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            if (!api.isBound) {
                Text(
                    "演示：绑定小主机后，这里显示已绑定的家人设备，" +
                        "管理员可改角色、移除设备；邀请家人用上面绑定卡生成的配对码。",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            } else if (devices == null) {
                Text(notice ?: "正在拉取设备列表…")
            } else {
                devices!!.forEach { dev ->
                    val id = dev.optLong("id")
                    val revoked = !dev.isNull("revoked_at") &&
                        dev.optString("revoked_at").isNotBlank()
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            dev.optString("user") +
                                (if (id == myId) "（本机）" else "") +
                                " · " + (if (dev.optString("role") == "admin") "管理员" else "成员") +
                                (if (revoked) " · 已移除" else ""),
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            dev.optString("device_name") + " · 绑定于 " +
                                dev.optString("created_at").take(10),
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        if (!revoked && id != myId) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(
                                    onClick = {
                                        busy = true
                                        val target =
                                            if (dev.optString("role") == "admin") "member" else "admin"
                                        api.setDeviceRole(id, target) { json, err ->
                                            main.post {
                                                busy = false
                                                notice = when {
                                                    err == null && json?.optBoolean("ok") == true ->
                                                        "已改角色"
                                                    json?.optString("error") == "unauthorized" ->
                                                        "登录已失效，请重新绑定"
                                                    json?.optString("error") == "last_admin" ->
                                                        "这是最后一个管理员，不能降级"
                                                    else -> "改角色失败，检查小主机连接"
                                                }
                                                reload()
                                            }
                                        }
                                    },
                                    enabled = !busy
                                ) {
                                    Text(
                                        if (dev.optString("role") == "admin") "降为成员"
                                        else "升为管理员"
                                    )
                                }
                                if (confirmRevokeId == id) {
                                    Button(
                                        onClick = {
                                            busy = true
                                            api.revokeDevice(id) { json, err ->
                                                main.post {
                                                    busy = false
                                                    confirmRevokeId = 0L
                                                    notice = when {
                                                        err == null &&
                                                            json?.optBoolean("ok") == true ->
                                                            "已移除，该设备令牌已失效"
                                                        json?.optString("error") == "unauthorized" ->
                                                            "登录已失效，请重新绑定"
                                                        json?.optString("error") == "last_admin" ->
                                                            "这是最后一个管理员，不能移除"
                                                        else -> "移除失败，检查小主机连接"
                                                    }
                                                    reload()
                                                }
                                            }
                                        },
                                        enabled = !busy
                                    ) { Text("确认移除") }
                                    OutlinedButton(onClick = { confirmRevokeId = 0L }) {
                                        Text("取消")
                                    }
                                } else {
                                    OutlinedButton(
                                        onClick = { confirmRevokeId = id },
                                        enabled = !busy
                                    ) { Text("移除设备") }
                                }
                            }
                        }
                    }
                    HorizontalDivider()
                }
                OutlinedButton(onClick = { reload() }, modifier = Modifier.fillMaxWidth()) {
                    Text("刷新列表")
                }
            }
            notice?.let {
                Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/**
 * 手动绑定小主机：填地址 + 6 位配对码 + 昵称，换设备令牌存本地。
 * 第一个绑定的是管理员；之后家人绑定用的配对码由管理员在此生成。
 * 扫码绑定后置，先保证手动流程走得通。
 */
@Composable
private fun BindingCard(onBindingChanged: (Boolean, String) -> Unit = { _, _ -> }) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember {
        context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
    }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }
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
    val isBound = boundBase.isNotBlank() && boundToken.isNotBlank()

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("绑定小主机", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            if (isBound) {
                Text(
                    "已绑定：$boundBase\n$boundUser · " +
                        (if (boundRole == "admin") "管理员" else "成员")
                )
                if (boundRole == "admin") {
                    Button(
                        onClick = {
                            busy = true
                            ButlerApi(boundBase, boundToken).createPairingCode { json, err ->
                                main.post {
                                    busy = false
                                    familyCode = if (err == null && json?.optBoolean("ok") == true)
                                        json.optString("code") else null
                                    notice = if (familyCode != null)
                                        "把配对码告诉家人，10 分钟内绑定，一次有效"
                                    else "生成配对码失败，检查小主机连接"
                                }
                            }
                        },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth()
                    ) { Text("生成家人配对码") }
                    familyCode?.let {
                        Text(it, fontSize = 32.sp, fontWeight = FontWeight.Bold)
                    }
                }
                OutlinedButton(
                    onClick = {
                        prefs.edit()
                            .remove("base_url").remove("token")
                            .remove("user").remove("role").remove("device_id")
                            .apply()
                        boundBase = ""; boundToken = ""; boundUser = ""; boundRole = ""
                        familyCode = null
                        onBindingChanged(false, "")
                        notice = "已解除绑定，本机令牌已清除"
                    },
                    modifier = Modifier.fillMaxWidth()
                ) { Text("解除绑定") }
            } else {
                Text(
                    "地址填小主机的局域网 IP 和端口，如 192.168.1.10:8765；" +
                        "配对码看小主机启动时屏幕/控制台打印的 6 位数字，" +
                        "或让管理员在他的设置里生成。",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                OutlinedTextField(
                    value = address,
                    onValueChange = { address = it },
                    modifier = Modifier.fillMaxWidth(),
                    placeholder = { Text("小主机地址，如 192.168.1.10:8765") },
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
                    onClick = {
                        busy = true
                        notice = null
                        val deviceName = android.os.Build.MODEL ?: "手机"
                        ButlerApi.pair(address, code, deviceName, nickname) { json, err ->
                            main.post {
                                busy = false
                                when {
                                    err == "insecure_public_http" ->
                                        notice = "公网地址必须用 https；局域网/Tailscale 地址可用 http"
                                    err != null ->
                                        notice = "连不上小主机，检查地址和 Wi-Fi 是否同一局域网"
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
                                            .putLong(
                                                "device_id",
                                                json.optJSONObject("device")?.optLong("id") ?: 0L
                                            )
                                            .apply()
                                        boundBase = base; boundToken = token
                                        boundUser = user; boundRole = role
                                        code = ""
                                        onBindingChanged(true, role)
                                        notice = "绑定成功，你是" +
                                            (if (role == "admin") "管理员" else "成员")
                                    }
                                    json?.optString("error") == "pairing_locked" ->
                                        notice = "配对码输错太多次，5 分钟后再试"
                                    else -> notice = "配对码不对或已过期，请核对后重试"
                                }
                            }
                        }
                    },
                    enabled = !busy && address.isNotBlank() &&
                        code.length == 6 && nickname.isNotBlank(),
                    modifier = Modifier.fillMaxWidth()
                ) { Text(if (busy) "绑定中…" else "绑定") }
            }
            notice?.let {
                Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/** 服务选择与资源预算：只在设置管理员区出现，已绑定时接入后端配置检测与确认接口。 */
@Composable
private fun ServiceConfigCard() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember {
        context.getSharedPreferences("butler", android.content.Context.MODE_PRIVATE)
    }
    val api = remember {
        ButlerApi(
            prefs.getString("base_url", "") ?: "",
            prefs.getString("token", "") ?: ""
        )
    }
    val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }
    val defaultOptions = remember {
        listOf(
            ServiceOption("ai_reminder", "家庭AI管家（提醒）", "语音转文字173MB+规则引擎", 0.35, true),
            ServiceOption("chat", "家庭聊天", "纯文本，记录不占手机空间", 0.30, true),
            ServiceOption("files", "文件共享", "说明书、通知、家庭资料", 0.30, true),
            ServiceOption("password", "密码保险箱", "家庭账号统一管理", 0.20, true),
            ServiceOption("album", "家庭相册", "手机照片自动备份", 1.20, true),
            ServiceOption("media", "影视库", "本地影视直播放", 1.00, false),
            ServiceOption("smarthome", "智能家居", "本地设备联动", 0.70, false),
            ServiceOption("download", "下载机（可选）", "追剧下载，可选服务", 0.60, false)
        )
    }
    var options by remember { mutableStateOf(defaultOptions) }
    val checkedKeys = remember {
        mutableStateListOf("ai_reminder", "chat", "files", "password", "album")
    }
    var totalMemory by remember { mutableStateOf(8.0) }
    var tierName by remember { mutableStateOf("均衡档（演示）") }
    var notice by remember { mutableStateOf<String?>(null) }
    var pendingInstallConfirm by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }

    fun detect() {
        if (!api.isBound) {
            notice = "演示视角：未绑定小主机，显示默认估算"
            return
        }
        busy = true
        api.recommendServices(null, null) { json, err ->
            main.post {
                busy = false
                if (err == null && json?.optBoolean("ok") == true) {
                    val mem = json.optDouble("mem_total_gb", totalMemory)
                    totalMemory = if (mem > 0.0) mem else totalMemory
                    tierName = json.optString("tier_name", "已检测")
                    val recSet = mutableSetOf<String>()
                    json.optJSONArray("recommended")?.let { arr ->
                        for (i in 0 until arr.length()) recSet.add(arr.optString(i))
                    }
                    val catalog = json.optJSONObject("catalog")
                    if (catalog != null && catalog.length() > 0) {
                        val loaded = mutableListOf<ServiceOption>()
                        val keys = catalog.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            val obj = catalog.optJSONObject(k) ?: continue
                            loaded.add(
                                ServiceOption(
                                    key = k,
                                    name = obj.optString("name", k),
                                    desc = obj.optString("note", "可选家庭服务"),
                                    memoryGb = obj.optDouble("mem_gb", 0.0),
                                    recommended = k in recSet
                                )
                            )
                        }
                        if (loaded.isNotEmpty()) options = loaded
                    }
                    if (recSet.isNotEmpty()) {
                        checkedKeys.clear()
                        checkedKeys.addAll(recSet)
                    }
                    notice = json.optString("advice").ifBlank { null }
                } else if (json?.optString("error") == "unauthorized") {
                    notice = "登录已失效，请去上方重新绑定"
                } else {
                    notice = "检测失败，小主机连不上，先显示默认估算"
                }
            }
        }
    }

    androidx.compose.runtime.LaunchedEffect(Unit) { detect() }

    val reserved = totalMemory * 0.20
    val usable = totalMemory - reserved
    val used = options.filter { it.key in checkedKeys }.sumOf { it.memoryGb }
    val ratio = ((used + reserved) / totalMemory).toFloat().coerceIn(0f, 1f)
    val overLimit = used > usable

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("服务与配置检测", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text(
                "已检测：${"%.1f".format(totalMemory)}GB 内存 · $tierName",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            LinearProgressIndicator(progress = { ratio }, modifier = Modifier.fillMaxWidth())
            Text(
                if (overLimit) "超出安全预算（可用 ${"%.1f".format(usable)}GB），请取消部分服务。"
                else "预计占用 ${"%.2f".format(used)}GB / 可用 ${"%.1f".format(usable)}GB（已预留 20%）。"
            )
            options.forEach { option ->
                val isChecked = option.key in checkedKeys
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(
                        checked = isChecked,
                        onCheckedChange = { want ->
                            if (want && option.key !in checkedKeys) checkedKeys.add(option.key)
                            if (!want) checkedKeys.remove(option.key)
                            pendingInstallConfirm = false
                        }
                    )
                    Column(Modifier.weight(1f)) {
                        Text(
                            option.name + if (option.recommended) " · 推荐" else "",
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            "${option.desc} · 预计内存 ${option.memoryGb}GB",
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
            }
            if (pendingInstallConfirm) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        enabled = !busy,
                        onClick = {
                            busy = true
                            api.adminAction("install_service", confirmed = true) { json, err ->
                                main.post {
                                    busy = false
                                    pendingInstallConfirm = false
                                    notice = when {
                                        err == null && json?.optBoolean("ok") == true ->
                                            "已提交安装请求（后端暂未接入自动 Docker 执行器）"
                                        json?.optString("error") == "unauthorized" ->
                                            "登录已失效，请重新绑定"
                                        json?.optString("error") == "admin_only" ->
                                            "只有管理员能执行安装操作"
                                        else -> "提交失败，请检查小主机连接"
                                    }
                                }
                            }
                        }
                    ) { Text("确认提交") }
                    OutlinedButton(onClick = { pendingInstallConfirm = false }) {
                        Text("取消")
                    }
                }
            } else {
                Button(
                    onClick = {
                        if (!api.isBound) {
                            notice = "演示视角：请先绑定小主机后再提交服务配置"
                            return@Button
                        }
                        busy = true
                        api.adminAction("install_service", confirmed = false) { json, err ->
                            main.post {
                                busy = false
                                when {
                                    err == null && json?.optString("need") == "confirm" -> {
                                        pendingInstallConfirm = true
                                        notice = json.optString("message", "确认要提交安装吗？")
                                    }
                                    json?.optString("error") == "unauthorized" ->
                                        notice = "登录已失效，请重新绑定"
                                    json?.optString("error") == "admin_only" ->
                                        notice = "只有管理员能执行安装操作"
                                    else -> notice = "请求失败，请检查小主机连接"
                                }
                            }
                        }
                    },
                    enabled = !overLimit && !busy && checkedKeys.isNotEmpty(),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(if (overLimit) "资源不足，不能安装" else "安装所选服务")
                }
            }
            OutlinedButton(
                onClick = { detect() },
                enabled = !busy,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(if (busy) "检测中…" else "重新检测配置")
            }
            notice?.let {
                Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}
