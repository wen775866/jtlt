package com.familybutler.app.ui

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.widget.MediaController
import android.widget.Toast
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.familybutler.app.net.ButlerApi
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.io.File

private data class NasFileRow(
    val id: Long,
    val name: String,
    val size: Long,
    val ownerName: String,
    val createdAt: String
)

private fun parseNasFile(o: JSONObject): NasFileRow = NasFileRow(
    id = o.optLong("id"),
    name = o.optString("name"),
    size = o.optLong("size"),
    ownerName = o.optString("owner_name"),
    createdAt = o.optString("created_at")
)

private fun formatSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "%.1f KB".format(bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> "%.1f MB".format(bytes / 1024.0 / 1024.0)
    else -> "%.2f GB".format(bytes / 1024.0 / 1024.0 / 1024.0)
}

private fun isHttpUrl(raw: String): Boolean {
    val s = raw.trim().lowercase()
    return s.startsWith("http://") || s.startsWith("https://")
}

private fun displayNameOf(context: Context, uri: Uri): String {
    var name = ""
    try {
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0 && cursor.moveToFirst()) name = cursor.getString(idx) ?: ""
        }
    } catch (_: Exception) {
        // 拿不到名字就用默认名，后端会清洗
    }
    return name.ifBlank { "上传文件" }
}

private fun errorText(json: JSONObject?, err: String?): String = when {
    json?.optString("message")?.isNotBlank() == true -> json.optString("message")
    json?.optString("error") == "service_disabled" -> "这个服务未启用，请管理员在设置里勾选"
    json?.optString("error") == "unauthorized" -> "登录已失效，请去设置重新绑定"
    json?.optString("error") == "too_large" -> "文件超过上限"
    json?.optString("error") == "too_many_downloads" -> "同时进行的下载已达上限，请等完成后再试"
    err == "not_bound" -> "还没绑定小主机，去设置绑定"
    err != null -> "连接失败：$err"
    else -> "操作失败"
}

@Composable
fun ServicesScreen(modifier: Modifier = Modifier, bindingVersion: Int = 0) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("butler", Context.MODE_PRIVATE) }
    val api = remember(bindingVersion) {
        ButlerApi(prefs.getString("base_url", "") ?: "", prefs.getString("token", "") ?: "")
    }
    val main = remember { Handler(Looper.getMainLooper()) }
    var isAdmin by remember(bindingVersion) { mutableStateOf(prefs.getString("role", "") == "admin") }

    val sections = listOf(
        "files" to "文件",
        "album" to "相册",
        "media" to "影视",
        "password" to "保险箱",
        "smarthome" to "家居",
        "download" to "下载"
    )
    var section by remember { mutableStateOf("files") }
    var enabled by remember { mutableStateOf<Set<String>?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(bindingVersion) {
        if (!api.isBound) {
            notice = "还没绑定小主机，去「设置」绑定后这里就是家里的 NAS。"
            return@LaunchedEffect
        }
        api.me { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    val me = json.optJSONObject("me")
                    if (me != null) {
                        val role = if (me.optString("role") == "admin") "admin" else "member"
                        isAdmin = role == "admin"
                        prefs.edit()
                            .putString("role", role)
                            .putString("user", me.optString("user"))
                            .putLong("device_id", me.optLong("id"))
                            .apply()
                    }
                }
            }
        }
        api.enabledServices { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    val arr = json.optJSONArray("enabled")
                    enabled = buildSet {
                        if (arr != null) for (i in 0 until arr.length()) add(arr.optString(i))
                    }
                    notice = null
                } else {
                    notice = errorText(json, err)
                }
            }
        }
    }

    Column(modifier.fillMaxSize().padding(16.dp)) {
        Text("家庭服务", fontSize = 26.sp, fontWeight = FontWeight.Bold)
        Text(
            "文件、相册、影视都存在家里设备上，不占手机空间。",
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Spacer(Modifier.height(10.dp))
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            sections.forEach { (key, label) ->
                FilterChip(
                    selected = section == key,
                    onClick = { section = key },
                    label = { Text(label) }
                )
            }
        }
        Spacer(Modifier.height(10.dp))
        notice?.let {
            Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.height(8.dp))
        }
        val enabledSet = enabled
        if (api.isBound && enabledSet != null && section !in enabledSet) {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("这个服务还没启用", fontWeight = FontWeight.SemiBold)
                    Text(
                        if (isAdmin) "去「设置」勾选这个服务并保存，就能用了。"
                        else "请管理员在设置里勾选启用。",
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        } else if (api.isBound) {
            when (section) {
                "files" -> NasFilesSection(api, main, "files", "*/*", "上传文件")
                "album" -> NasFilesSection(api, main, "album", "image/*", "上传照片")
                "media" -> NasFilesSection(api, main, "media", "video/*", "上传视频")
                "password" -> VaultSection(api, main, isAdmin)
                "smarthome" -> SmartHomeSection(api, main, isAdmin)
                "download" -> DownloadsSection(api, main)
            }
        }
    }
}

@Composable
private fun NasFilesSection(
    api: ButlerApi,
    main: Handler,
    category: String,
    mimeFilter: String,
    uploadLabel: String
) {
    val context = LocalContext.current
    var files by remember(category) { mutableStateOf<List<NasFileRow>>(emptyList()) }
    var notice by remember(category) { mutableStateOf<String?>(null) }
    var busy by remember(category) { mutableStateOf(false) }
    var previewFile by remember(category) { mutableStateOf<File?>(null) }
    var previewStreamUrl by remember(category) { mutableStateOf<String?>(null) }
    var previewName by remember(category) { mutableStateOf("") }
    var pendingDelete by remember(category) { mutableStateOf<NasFileRow?>(null) }

    fun closePreview() {
        previewFile?.let { f ->
            if (category == "album") {
                try { f.delete() } catch (_: Exception) {}
            }
        }
        previewFile = null
        previewStreamUrl = null
        previewName = ""
    }

    DisposableEffect(category) {
        onDispose {
            previewFile?.let { f ->
                if (category == "album") {
                    try { f.delete() } catch (_: Exception) {}
                }
            }
        }
    }

    fun reload() {
        api.nasList(category) { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    val arr = json.optJSONArray("files")
                    files = buildList {
                        if (arr != null) for (i in 0 until arr.length()) {
                            add(parseNasFile(arr.getJSONObject(i)))
                        }
                    }
                    notice = if (files.isEmpty()) "还没有内容，点下面按钮上传。" else null
                } else {
                    notice = errorText(json, err)
                }
            }
        }
    }
    LaunchedEffect(category) { reload() }

    val picker = rememberLauncherForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        busy = true
        notice = "上传中…"
        api.nasUpload(context, category, uri, displayNameOf(context, uri)) { json, err ->
            main.post {
                busy = false
                notice = if (err == null && json?.optBoolean("ok") == true) {
                    reload()
                    "上传成功"
                } else errorText(json, err)
            }
        }
    }

    fun openFile(row: NasFileRow) {
        if (category == "media") {
            busy = true
            notice = "正在准备播放…"
            api.nasTicket("media", row.id) { json, err ->
                main.post {
                    busy = false
                    val ticket = json?.optString("ticket").orEmpty()
                    if (err == null && json?.optBoolean("ok") == true && ticket.isNotBlank()) {
                        previewStreamUrl = api.ticketUrl("/api/media/${row.id}/download", ticket)
                        previewName = row.name
                        notice = null
                    } else {
                        notice = errorText(json, err)
                    }
                }
            }
            return
        }
        busy = true
        notice = "下载中…"
        val safeName = row.name.replace(Regex("[\\\\/:*?\"<>|]"), "_")
        val dest = if (category == "files") {
            File(context.getExternalFilesDir(null), safeName)
        } else {
            File(context.cacheDir, "nas-${row.id}-$safeName")
        }
        api.nasDownloadToFile("/api/$category/${row.id}/download", dest) { ok, err ->
            main.post {
                busy = false
                if (ok) {
                    if (category == "files") {
                        notice = "已保存到手机：${dest.absolutePath}"
                        Toast.makeText(context, "已保存到 ${dest.name}", Toast.LENGTH_LONG).show()
                    } else {
                        previewFile = dest
                        previewName = row.name
                        notice = null
                    }
                } else {
                    notice = "下载失败：${err ?: ""}"
                }
            }
        }
    }

    pendingDelete?.let { row ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("确认删除") },
            text = { Text("确定删除「${row.name}」吗？删除后无法恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    api.nasDelete(category, row.id) { json, err ->
                        main.post {
                            notice = if (err == null && json?.optBoolean("ok") == true) {
                                reload()
                                "已删除"
                            } else errorText(json, err)
                        }
                    }
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text("取消") }
            }
        )
    }

    if (previewFile != null || previewStreamUrl != null) {
        AlertDialog(
            onDismissRequest = { closePreview() },
            title = { Text(previewName) },
            text = {
                if (category == "album" && previewFile != null) {
                    val bitmap = remember(previewFile) {
                        try {
                            val opts = BitmapFactory.Options().apply { inSampleSize = 2 }
                            BitmapFactory.decodeFile(previewFile!!.absolutePath, opts)
                        } catch (_: Exception) {
                            null
                        }
                    }
                    if (bitmap != null) {
                        Image(
                            bitmap = bitmap.asImageBitmap(),
                            contentDescription = previewName,
                            modifier = Modifier.fillMaxWidth()
                        )
                    } else {
                        Text("这张图片手机打不开（格式可能不支持预览），文件已在小主机上。")
                    }
                } else if (previewStreamUrl != null) {
                    AndroidView(
                        factory = { ctx ->
                            VideoView(ctx).apply {
                                val controller = MediaController(ctx)
                                controller.setAnchorView(this)
                                setMediaController(controller)
                                setVideoURI(Uri.parse(previewStreamUrl))
                                setOnPreparedListener { it.start() }
                                setOnErrorListener { _, _, _ ->
                                    notice = "视频无法在线播放，可能是格式不支持"
                                    closePreview()
                                    true
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth().height(240.dp)
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = { closePreview() }) { Text("关闭") }
            }
        )
    }

    Column {
        Button(
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
            onClick = { picker.launch(mimeFilter) }
        ) { Text(if (busy) "处理中…" else uploadLabel) }
        Spacer(Modifier.height(8.dp))
        notice?.let {
            Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.height(8.dp))
        }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(files, key = { it.id }) { row ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp)) {
                        Text(row.name, fontWeight = FontWeight.SemiBold)
                        Text(
                            "${formatSize(row.size)} · ${row.ownerName} · " +
                                row.createdAt.replace("T", " ").take(16),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            fontSize = 13.sp
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(enabled = !busy, onClick = { openFile(row) }) {
                                Text(
                                    when (category) {
                                        "album" -> "查看"
                                        "media" -> "播放"
                                        else -> "保存到手机"
                                    }
                                )
                            }
                            TextButton(enabled = !busy, onClick = { pendingDelete = row }) {
                                Text("删除")
                            }
                        }
                    }
                }
            }
        }
    }
}

private data class VaultRow(val id: Long, val title: String, val username: String)

@Composable
private fun VaultSection(api: ButlerApi, main: Handler, isAdmin: Boolean) {
    val clipboard = LocalClipboardManager.current
    var initialized by remember { mutableStateOf<Boolean?>(null) }
    var session by remember { mutableStateOf("") }
    var master by remember { mutableStateOf("") }
    var entries by remember { mutableStateOf<List<VaultRow>>(emptyList()) }
    var notice by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var editingId by remember { mutableStateOf<Long?>(null) }
    var formTitle by remember { mutableStateOf("") }
    var formUser by remember { mutableStateOf("") }
    var formPass by remember { mutableStateOf("") }
    var formUrl by remember { mutableStateOf("") }
    var formNote by remember { mutableStateOf("") }
    var showForm by remember { mutableStateOf(false) }
    var showFormPass by remember { mutableStateOf(false) }
    var viewing by remember { mutableStateOf<JSONObject?>(null) }
    var showViewingPass by remember { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<VaultRow?>(null) }
    var showChangeMaster by remember { mutableStateOf(false) }
    var oldMaster by remember { mutableStateOf("") }
    var newMaster by remember { mutableStateOf("") }

    fun clearSensitive() {
        session = ""
        entries = emptyList()
        viewing = null
        showViewingPass = false
        showForm = false
        showFormPass = false
        editingId = null
        formTitle = ""
        formUser = ""
        formPass = ""
        formUrl = ""
        formNote = ""
        pendingDelete = null
        showChangeMaster = false
        oldMaster = ""
        newMaster = ""
    }

    fun loadEntries() {
        api.vaultEntries(session) { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    val arr = json.optJSONArray("entries")
                    entries = buildList {
                        if (arr != null) for (i in 0 until arr.length()) {
                            val o = arr.getJSONObject(i)
                            add(VaultRow(o.optLong("id"), o.optString("title"), o.optString("username")))
                        }
                    }
                } else if (json?.optString("error") == "vault_locked") {
                    clearSensitive()
                    notice = "保险箱已锁定，请重新输入主密码"
                } else {
                    notice = errorText(json, err)
                }
            }
        }
    }

    LaunchedEffect(Unit) {
        api.vaultStatus("") { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    initialized = json.optBoolean("initialized")
                } else {
                    notice = errorText(json, err)
                }
            }
        }
    }

    LaunchedEffect(showViewingPass, viewing) {
        if (showViewingPass && viewing != null) {
            delay(15_000)
            showViewingPass = false
        }
    }

    pendingDelete?.let { row ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("确认删除") },
            text = { Text("确定删除「${row.title}」吗？删除后无法恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    api.vaultDeleteEntry(session, row.id) { json, err ->
                        main.post {
                            if (err == null && json?.optBoolean("ok") == true) {
                                notice = "已删除"
                                loadEntries()
                            } else if (json?.optString("error") == "vault_locked") {
                                clearSensitive()
                                notice = "保险箱已锁定，请重新输入主密码"
                            } else notice = errorText(json, err)
                        }
                    }
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text("取消") }
            }
        )
    }

    if (showChangeMaster && isAdmin) {
        AlertDialog(
            onDismissRequest = {
                showChangeMaster = false
                oldMaster = ""
                newMaster = ""
            },
            title = { Text("修改主密码") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = oldMaster,
                        onValueChange = { oldMaster = it },
                        label = { Text("当前主密码") },
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = newMaster,
                        onValueChange = { newMaster = it },
                        label = { Text("新主密码（至少 8 位）") },
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !busy && oldMaster.isNotBlank() && newMaster.length >= 8,
                    onClick = {
                        busy = true
                        api.vaultChangeMaster(oldMaster, newMaster) { json, err ->
                            main.post {
                                busy = false
                                if (err == null && json?.optBoolean("ok") == true) {
                                    clearSensitive()
                                    notice = "主密码已修改，请用新主密码重新解锁"
                                } else if (json?.optString("error") == "vault_locked") {
                                    clearSensitive()
                                    notice = "保险箱已锁定，请重新解锁"
                                } else {
                                    notice = errorText(json, err)
                                }
                            }
                        }
                    }
                ) { Text("确认修改") }
            },
            dismissButton = {
                TextButton(onClick = {
                    showChangeMaster = false
                    oldMaster = ""
                    newMaster = ""
                }) { Text("取消") }
            }
        )
    }

    if (viewing != null) {
        val e = viewing!!
        val pw = e.optString("password")
        AlertDialog(
            onDismissRequest = {
                viewing = null
                showViewingPass = false
            },
            title = { Text(e.optString("title")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("账号：${e.optString("username")}")
                    Text("密码：${if (showViewingPass) pw else "••••••••"}")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = { showViewingPass = !showViewingPass }) {
                            Text(if (showViewingPass) "隐藏" else "显示")
                        }
                        TextButton(onClick = {
                            clipboard.setText(AnnotatedString(pw))
                            notice = "密码已复制"
                        }) { Text("复制") }
                    }
                    if (e.optString("url").isNotBlank()) Text("网址：${e.optString("url")}")
                    if (e.optString("note").isNotBlank()) Text("备注：${e.optString("note")}")
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    viewing = null
                    showViewingPass = false
                }) { Text("关闭") }
            }
        )
    }

    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item {
            Text(
                "条目用主密码加密保存在小主机上，主密码忘了无法恢复，请记好。",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        if (initialized == false) {
            item {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("首次设置主密码", fontWeight = FontWeight.SemiBold)
                        if (!isAdmin) {
                            Text("请管理员先在自己的手机上设置主密码。")
                        } else {
                            OutlinedTextField(
                                value = master,
                                onValueChange = { master = it },
                                label = { Text("主密码（至少 8 位）") },
                                visualTransformation = PasswordVisualTransformation(),
                                modifier = Modifier.fillMaxWidth()
                            )
                            Button(enabled = !busy && master.length >= 8, onClick = {
                                busy = true
                                api.vaultInit(master) { json, err ->
                                    main.post {
                                        busy = false
                                        if (err == null && json?.optBoolean("ok") == true) {
                                            initialized = true
                                            session = json.optString("vault_session")
                                            master = ""
                                            notice = "保险箱已设置"
                                            loadEntries()
                                        } else notice = errorText(json, err)
                                    }
                                }
                            }) { Text("设置主密码") }
                        }
                    }
                }
            }
        } else if (session.isBlank()) {
            item {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("输入主密码解锁", fontWeight = FontWeight.SemiBold)
                        OutlinedTextField(
                            value = master,
                            onValueChange = { master = it },
                            label = { Text("主密码") },
                            visualTransformation = PasswordVisualTransformation(),
                            modifier = Modifier.fillMaxWidth()
                        )
                        Button(enabled = !busy && master.isNotBlank(), onClick = {
                            busy = true
                            api.vaultUnlock(master) { json, err ->
                                main.post {
                                    busy = false
                                    if (err == null && json?.optBoolean("ok") == true) {
                                        session = json.optString("vault_session")
                                        master = ""
                                        notice = null
                                        loadEntries()
                                    } else notice = errorText(json, err)
                                }
                            }
                        }) { Text("解锁") }
                    }
                }
            }
        } else {
            item {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = {
                        editingId = null
                        formTitle = ""; formUser = ""; formPass = ""; formUrl = ""; formNote = ""
                        showFormPass = false
                        showForm = true
                    }) { Text("新增条目") }
                    if (isAdmin) {
                        OutlinedButton(onClick = { showChangeMaster = true }) {
                            Text("改主密码")
                        }
                    }
                    OutlinedButton(onClick = {
                        api.vaultLock(session) { _, _ ->
                            main.post {
                                clearSensitive()
                                notice = "已锁定"
                            }
                        }
                    }) { Text("锁定") }
                }
            }
            if (showForm) {
                item {
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                if (editingId == null) "新增条目" else "编辑条目",
                                fontWeight = FontWeight.SemiBold
                            )
                            OutlinedTextField(formTitle, { formTitle = it },
                                label = { Text("名称（如 路由器后台）") },
                                modifier = Modifier.fillMaxWidth())
                            OutlinedTextField(formUser, { formUser = it },
                                label = { Text("账号") }, modifier = Modifier.fillMaxWidth())
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                OutlinedTextField(
                                    value = formPass,
                                    onValueChange = { formPass = it },
                                    label = { Text("密码") },
                                    visualTransformation = if (showFormPass)
                                        VisualTransformation.None else PasswordVisualTransformation(),
                                    modifier = Modifier.weight(1f)
                                )
                                TextButton(onClick = { showFormPass = !showFormPass }) {
                                    Text(if (showFormPass) "隐藏" else "显示")
                                }
                            }
                            OutlinedTextField(formUrl, { formUrl = it },
                                label = { Text("网址（可选）") }, modifier = Modifier.fillMaxWidth())
                            OutlinedTextField(formNote, { formNote = it },
                                label = { Text("备注（可选）") }, modifier = Modifier.fillMaxWidth())
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(enabled = !busy && formTitle.isNotBlank(), onClick = {
                                    busy = true
                                    api.vaultSaveEntry(
                                        session, editingId, formTitle.trim(), formUser.trim(),
                                        formPass, formUrl.trim(), formNote
                                    ) { json, err ->
                                        main.post {
                                            busy = false
                                            if (err == null && json?.optBoolean("ok") == true) {
                                                showForm = false
                                                showFormPass = false
                                                notice = "已保存"
                                                loadEntries()
                                            } else if (json?.optString("error") == "vault_locked") {
                                                clearSensitive()
                                                notice = "保险箱已锁定，请重新输入主密码"
                                            } else notice = errorText(json, err)
                                        }
                                    }
                                }) { Text("保存") }
                                OutlinedButton(onClick = {
                                    showForm = false
                                    showFormPass = false
                                }) { Text("取消") }
                            }
                        }
                    }
                }
            }
            items(entries, key = { it.id }) { row ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp)) {
                        Text(row.title, fontWeight = FontWeight.SemiBold)
                        if (row.username.isNotBlank()) {
                            Text(row.username, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(onClick = {
                                api.vaultEntry(session, row.id) { json, err ->
                                    main.post {
                                        if (err == null && json?.optBoolean("ok") == true) {
                                            showViewingPass = false
                                            viewing = json.optJSONObject("entry")
                                        } else if (json?.optString("error") == "vault_locked") {
                                            clearSensitive()
                                            notice = "保险箱已锁定，请重新输入主密码"
                                        } else notice = errorText(json, err)
                                    }
                                }
                            }) { Text("查看密码") }
                            TextButton(onClick = {
                                api.vaultEntry(session, row.id) { json, err ->
                                    main.post {
                                        val e = json?.optJSONObject("entry")
                                        if (err == null && e != null) {
                                            editingId = row.id
                                            formTitle = e.optString("title")
                                            formUser = e.optString("username")
                                            formPass = e.optString("password")
                                            formUrl = e.optString("url")
                                            formNote = e.optString("note")
                                            showFormPass = false
                                            showForm = true
                                        } else if (json?.optString("error") == "vault_locked") {
                                            clearSensitive()
                                            notice = "保险箱已锁定，请重新输入主密码"
                                        } else notice = errorText(json, err)
                                    }
                                }
                            }) { Text("编辑") }
                            TextButton(onClick = { pendingDelete = row }) { Text("删除") }
                        }
                    }
                }
            }
        }
        notice?.let {
            item { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

private data class SmartRow(
    val id: Long,
    val name: String,
    val kind: String,
    val onUrl: String,
    val offUrl: String,
    val method: String,
    val state: String,
    val lastError: String
)

@Composable
private fun SmartHomeSection(api: ButlerApi, main: Handler, isAdmin: Boolean) {
    var devices by remember { mutableStateOf<List<SmartRow>>(emptyList()) }
    var notice by remember { mutableStateOf<String?>(null) }
    var name by remember { mutableStateOf("") }
    var onUrl by remember { mutableStateOf("") }
    var offUrl by remember { mutableStateOf("") }
    var method by remember { mutableStateOf("GET") }
    var editing by remember { mutableStateOf<SmartRow?>(null) }
    var editName by remember { mutableStateOf("") }
    var editOnUrl by remember { mutableStateOf("") }
    var editOffUrl by remember { mutableStateOf("") }
    var editMethod by remember { mutableStateOf("GET") }
    var pendingDelete by remember { mutableStateOf<SmartRow?>(null) }
    var busy by remember { mutableStateOf(false) }

    fun reload() {
        api.smartDevices { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    val arr = json.optJSONArray("devices")
                    devices = buildList {
                        if (arr != null) for (i in 0 until arr.length()) {
                            val o = arr.getJSONObject(i)
                            add(
                                SmartRow(
                                    o.optLong("id"), o.optString("name"),
                                    o.optString("kind"),
                                    if (o.isNull("on_url")) "" else o.optString("on_url"),
                                    if (o.isNull("off_url")) "" else o.optString("off_url"),
                                    o.optString("method", "GET"),
                                    o.optString("state"),
                                    if (o.isNull("last_error")) "" else o.optString("last_error")
                                )
                            )
                        }
                    }
                } else notice = errorText(json, err)
            }
        }
    }
    LaunchedEffect(Unit) { reload() }

    pendingDelete?.let { row ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("确认删除") },
            text = { Text("确定删除设备「${row.name}」吗？") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    api.smartDeleteDevice(row.id) { json, err ->
                        main.post {
                            if (err == null && json?.optBoolean("ok") == true) {
                                notice = "已删除设备"
                                reload()
                            } else notice = errorText(json, err)
                        }
                    }
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text("取消") }
            }
        )
    }

    editing?.let { row ->
        AlertDialog(
            onDismissRequest = { editing = null },
            title = { Text("编辑设备") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(editName, { editName = it },
                        label = { Text("设备名") }, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(editOnUrl, { editOnUrl = it },
                        label = { Text("打开地址（留空改为演示）") }, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(editOffUrl, { editOffUrl = it },
                        label = { Text("关闭地址（留空改为演示）") }, modifier = Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("请求方式：", color = MaterialTheme.colorScheme.onSurfaceVariant)
                        listOf("GET", "POST").forEach { m ->
                            FilterChip(
                                selected = editMethod == m,
                                onClick = { editMethod = m },
                                label = { Text(m) }
                            )
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(enabled = !busy && editName.isNotBlank(), onClick = {
                    busy = true
                    api.smartUpdateDevice(row.id, editName.trim(), editOnUrl, editOffUrl, editMethod) { json, err ->
                        main.post {
                            busy = false
                            if (err == null && json?.optBoolean("ok") == true) {
                                editing = null
                                notice = "已保存设备设置"
                                reload()
                            } else notice = errorText(json, err)
                        }
                    }
                }) { Text("保存") }
            },
            dismissButton = {
                TextButton(onClick = { editing = null }) { Text("取消") }
            }
        )
    }

    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item {
            Text(
                "管理员添加设备：填局域网开关地址就是真设备，不填是演示设备。",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        if (isAdmin) {
            item {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("添加设备", fontWeight = FontWeight.SemiBold)
                        OutlinedTextField(name, { name = it },
                            label = { Text("设备名（如 客厅灯）") }, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(onUrl, { onUrl = it },
                            label = { Text("打开地址（可选）http://192.168.1.x/on") },
                            modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(offUrl, { offUrl = it },
                            label = { Text("关闭地址（可选）") }, modifier = Modifier.fillMaxWidth())
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("请求方式：", color = MaterialTheme.colorScheme.onSurfaceVariant)
                            listOf("GET", "POST").forEach { m ->
                                FilterChip(
                                    selected = method == m,
                                    onClick = { method = m },
                                    label = { Text(m) }
                                )
                            }
                        }
                        Button(enabled = !busy && name.isNotBlank(), onClick = {
                            busy = true
                            api.smartAddDevice(name.trim(), onUrl, offUrl, method) { json, err ->
                                main.post {
                                    busy = false
                                    if (err == null && json?.optBoolean("ok") == true) {
                                        name = ""; onUrl = ""; offUrl = ""; method = "GET"
                                        notice = "已添加"
                                        reload()
                                    } else notice = errorText(json, err)
                                }
                            }
                        }) { Text("添加") }
                    }
                }
            }
        }
        items(devices, key = { it.id }) { row ->
            Card(Modifier.fillMaxWidth()) {
                Row(
                    Modifier.padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(row.name, fontWeight = FontWeight.SemiBold)
                        Text(
                            (if (row.kind == "http") "局域网设备 (${row.method})" else "演示设备") +
                                when (row.state) {
                                    "on" -> " · 已打开"
                                    "off" -> " · 已关闭"
                                    else -> " · 状态未知"
                                } +
                                if (row.lastError.isNotBlank()) " · ${row.lastError}" else "",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            fontSize = 13.sp
                        )
                        if (isAdmin) {
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                TextButton(onClick = {
                                    editing = row
                                    editName = row.name
                                    editOnUrl = row.onUrl
                                    editOffUrl = row.offUrl
                                    editMethod = if (row.method == "POST") "POST" else "GET"
                                }) { Text("编辑") }
                                TextButton(onClick = { pendingDelete = row }) {
                                    Text("删除设备")
                                }
                            }
                        }
                    }
                    Switch(
                        checked = row.state == "on",
                        enabled = !busy,
                        onCheckedChange = { want ->
                            busy = true
                            api.smartSwitch(row.id, want) { json, err ->
                                main.post {
                                    busy = false
                                    if (err == null && json?.optBoolean("ok") == true) reload()
                                    else {
                                        notice = errorText(json, err)
                                        reload()
                                    }
                                }
                            }
                        }
                    )
                }
            }
        }
        notice?.let {
            item { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

private data class DownloadRow(
    val id: Long,
    val name: String,
    val status: String,
    val received: Long,
    val total: Long,
    val error: String
)

@Composable
private fun DownloadsSection(api: ButlerApi, main: Handler) {
    val context = LocalContext.current
    var downloads by remember { mutableStateOf<List<DownloadRow>>(emptyList()) }
    var notice by remember { mutableStateOf<String?>(null) }
    var url by remember { mutableStateOf("") }
    var pendingDelete by remember { mutableStateOf<DownloadRow?>(null) }
    var busy by remember { mutableStateOf(false) }

    fun reload() {
        api.downloads { json, err ->
            main.post {
                if (err == null && json?.optBoolean("ok") == true) {
                    val arr = json.optJSONArray("downloads")
                    downloads = buildList {
                        if (arr != null) for (i in 0 until arr.length()) {
                            val o = arr.getJSONObject(i)
                            add(
                                DownloadRow(
                                    o.optLong("id"), o.optString("name"),
                                    o.optString("status"), o.optLong("received"),
                                    if (o.isNull("total")) -1 else o.optLong("total"),
                                    if (o.isNull("error")) "" else o.optString("error")
                                )
                            )
                        }
                    }
                } else notice = errorText(json, err)
            }
        }
    }

    LaunchedEffect(Unit) { reload() }

    val hasActive = downloads.any { it.status == "downloading" }
    LaunchedEffect(hasActive) {
        while (hasActive) {
            delay(3000)
            reload()
        }
    }

    pendingDelete?.let { row ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("确认删除") },
            text = { Text("确定删除下载任务「${row.name}」吗？") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    api.downloadDelete(row.id) { json, err ->
                        main.post {
                            if (err == null && json?.optBoolean("ok") == true) reload()
                            else notice = errorText(json, err)
                        }
                    }
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text("取消") }
            }
        )
    }

    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("新建下载", fontWeight = FontWeight.SemiBold)
                    Text(
                        "把链接粘贴进来，小主机在后台下载，不占手机流量。只支持 http/https 直链。",
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    OutlinedTextField(url, { url = it },
                        label = { Text("下载链接") }, modifier = Modifier.fillMaxWidth())
                    Button(enabled = !busy && url.isNotBlank(), onClick = {
                        if (!isHttpUrl(url)) {
                            notice = "请输入以 http:// 或 https:// 开头的直链"
                            return@Button
                        }
                        busy = true
                        api.downloadCreate(url, "") { json, err ->
                            main.post {
                                busy = false
                                if (err == null && json?.optBoolean("ok") == true) {
                                    url = ""
                                    notice = "已开始下载"
                                    reload()
                                } else notice = errorText(json, err)
                            }
                        }
                    }) { Text("开始下载") }
                }
            }
        }
        items(downloads, key = { it.id }) { row ->
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp)) {
                    Text(row.name, fontWeight = FontWeight.SemiBold)
                    val statusText = when (row.status) {
                        "downloading" ->
                            if (row.total > 0) {
                                "下载中 ${formatSize(row.received)} / ${formatSize(row.total)}" +
                                    "（${row.received * 100 / row.total}%）"
                            } else "下载中 ${formatSize(row.received)}"
                        "done" -> "已完成 ${formatSize(row.received)}"
                        "cancelled" -> "已取消"
                        else -> "失败${if (row.error.isNotBlank()) "：${row.error}" else ""}"
                    }
                    Text(statusText, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (row.status == "downloading") {
                            TextButton(onClick = {
                                api.downloadCancel(row.id) { json, err ->
                                    main.post {
                                        if (err == null && json?.optBoolean("ok") == true) reload()
                                        else notice = errorText(json, err)
                                    }
                                }
                            }) { Text("取消") }
                        }
                        if (row.status == "done") {
                            TextButton(onClick = {
                                val safeName = row.name.replace(Regex("[\\\\/:*?\"<>|]"), "_")
                                val dest = File(context.getExternalFilesDir(null), safeName)
                                notice = "保存到手机中…"
                                api.nasDownloadToFile("/api/downloads/${row.id}/file", dest) { ok, err ->
                                    main.post {
                                        notice = if (ok) "已保存到手机：${dest.absolutePath}"
                                        else "保存失败：${err ?: ""}"
                                    }
                                }
                            }) { Text("保存到手机") }
                        }
                        TextButton(onClick = { pendingDelete = row }) { Text("删除") }
                    }
                }
            }
        }
        notice?.let {
            item { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}
