package com.familybutler.app.ui

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.familybutler.app.net.ButlerApi
import org.json.JSONObject
import java.io.ByteArrayInputStream

/**
 * 当前是否有通话界面打开（拨出/接听都算）。
 * MainActivity 的全局来电轮询靠它判断：通话中再进来电直接自动拒接，
 * 不弹窗打断正在进行的通话。
 */
object CallUiState {
    var isOpen by mutableStateOf(false)
}

/**
 * 通话页 JS 桥（window.JtltNative）。
 *
 * 页面 fetch('/api/calls*') 被注入脚本改走 proxyAsync：
 * - shouldInterceptRequest 拿不到请求体，POST 信令（发起/接听/挂断/SDP）
 *   只能靠 JS 桥把 body 带出来；
 * - 必须异步：events 长轮询一次等十几秒，同步桥会冻住页面 JS 线程，
 *   期间点挂断/静音都没反应。异步桥在后台线程转发、完成后回调 resolve。
 * close() 由页面在通话结束时调用（window.__jtltCallClose），
 * JS 桥方法跑在后台线程，关闭动作要切回主线程。
 */
private class CallBridge(
    private val api: ButlerApi,
    private val onCloseRequest: () -> Unit
) {
    @Volatile var webView: WebView? = null
    @Volatile var disposed: Boolean = false
    private val main = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun close() {
        main.post { if (!disposed) onCloseRequest() }
    }

    @JavascriptInterface
    fun proxyAsync(id: String, method: String, path: String, body: String?) {
        Thread {
            val (code, text) = try {
                api.proxyCallApiSync(path, method, body?.ifEmpty { null })
            } catch (_: Exception) {
                502 to JSONObject().put("ok", false).put("error", "network_error").toString()
            }
            val view = webView
            if (!disposed && view != null) {
                view.post {
                    if (!disposed) {
                        view.evaluateJavascript(
                            "window.__jtltResolve && window.__jtltResolve(" +
                                "${JSONObject.quote(id)}, $code, ${JSONObject.quote(text)});",
                            null
                        )
                    }
                }
            }
        }.start()
    }
}

private fun reasonPhrase(code: Int): String = when (code) {
    200 -> "OK"
    201 -> "Created"
    202 -> "Accepted"
    204 -> "No Content"
    400 -> "Bad Request"
    401 -> "Unauthorized"
    403 -> "Forbidden"
    404 -> "Not Found"
    405 -> "Method Not Allowed"
    409 -> "Conflict"
    500 -> "Internal Server Error"
    502 -> "Bad Gateway"
    503 -> "Service Unavailable"
    else -> "Status $code"
}

private fun webResponse(code: Int, mime: String, body: String): WebResourceResponse {
    val safeCode = code.coerceIn(100, 599)
    return WebResourceResponse(
        mime,
        "utf-8",
        safeCode,
        reasonPhrase(safeCode),
        mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))
    )
}

/**
 * 把通话参数与桥脚本注入通话页 HTML（插到 <head> 后，保证页面脚本执行前就绪）。
 * 参数键名与 /api/call.html 的 query 契约一致（mode/peer_id/peer_name/media/call_id），
 * 同时带一份驼峰别名，页面读哪套都能用。
 */
private fun injectCallBridge(
    html: String,
    mode: String,
    peerId: Long?,
    peerName: String,
    media: String,
    callId: String?
): String {
    val params = JSONObject()
        .put("mode", mode)
        .put("peer_id", peerId ?: JSONObject.NULL)
        .put("peerId", peerId ?: JSONObject.NULL)
        .put("peer_name", peerName)
        .put("peerName", peerName)
        .put("media", media)
        .put("call_id", callId ?: JSONObject.NULL)
        .put("callId", callId ?: JSONObject.NULL)
        .toString()
        .replace("</", "<\\/")
    val script = """
        <script>
        (function () {
          window.__jtltCallParams = $params;
          window.__jtltCallClose = function () {
            try { JtltNative.close(); } catch (e) {}
          };
          window.addEventListener('message', function (e) {
            var d = e && e.data;
            if (d === 'jtlt-call-close' || (d && d.type === 'jtlt-call-close')) {
              try { JtltNative.close(); } catch (err) {}
            }
          });
          var pending = {};
          var seq = 0;
          window.__jtltResolve = function (id, status, body) {
            var p = pending[id];
            if (!p) return;
            delete pending[id];
            try {
              var noBody = (status === 204 || status === 205 || status === 304);
              p.resolve(new Response(noBody ? null : body, {
                status: status,
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
              }));
            } catch (e) { p.reject(e); }
          };
          var origFetch = window.fetch ? window.fetch.bind(window) : null;
          if (!origFetch) return;
          window.fetch = function (input, init) {
            var urlStr = (typeof input === 'string') ? input : ((input && input.url) || '');
            var u;
            try { u = new URL(urlStr, window.location.href); }
            catch (e) { return origFetch(input, init); }
            var isCall = u.hostname === 'localhost' &&
              (u.pathname === '/api/calls' || u.pathname.indexOf('/api/calls/') === 0);
            if (!isCall) return origFetch(input, init);
            var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            var bodyPromise;
            if (init && typeof init.body === 'string') {
              bodyPromise = Promise.resolve(init.body);
            } else if (init && init.body != null) {
              // 非字符串 body（FormData 等）通话信令用不到，退回原始 fetch 走原生拦截兜底
              return origFetch(input, init);
            } else if (input && typeof input !== 'string' && input.clone) {
              bodyPromise = input.clone().text().catch(function () { return ''; });
            } else {
              bodyPromise = Promise.resolve('');
            }
            var signal = (init && init.signal) || (input && typeof input !== 'string' && input.signal);
            return bodyPromise.then(function (body) {
              return new Promise(function (resolve, reject) {
                var id = 'p' + (++seq);
                pending[id] = { resolve: resolve, reject: reject };
                if (signal) {
                  var onAbort = function () {
                    if (pending[id]) {
                      delete pending[id];
                      reject(new DOMException('Aborted', 'AbortError'));
                    }
                  };
                  if (signal.aborted) { onAbort(); return; }
                  signal.addEventListener('abort', onAbort);
                }
                try {
                  JtltNative.proxyAsync(id, method, u.pathname + u.search, body || '');
                } catch (e) {
                  delete pending[id];
                  reject(e);
                }
              });
            });
          };
        })();
        </script>
    """.trimIndent()
    val headEnd = Regex("(?i)<head[^>]*>").find(html)
    return if (headEnd != null) {
        html.substring(0, headEnd.range.last + 1) + script +
            html.substring(headEnd.range.last + 1)
    } else {
        script + html
    }
}

/**
 * 语音/视频通话覆盖层：原生申请权限 + 拉通话页 HTML，
 * 以 http://localhost/ 为 base URL 在 WebView 里跑通话页
 * （localhost 是安全上下文，getUserMedia 才能用；
 * 小主机的局域网 http 地址不是，摄像头/麦克风会被浏览器拒绝）。
 * mode: outgoing（拨出，callId 为 null，页面负责发起）/
 *       incoming（接听，callId 为来电 id，页面负责接听）。
 * media: audio / video。
 */
@Composable
fun CallWebViewScreen(
    api: ButlerApi,
    mode: String,
    peerId: Long?,
    peerName: String,
    media: String,
    callId: String?,
    onClose: () -> Unit
) {
    val context = LocalContext.current
    val main = remember { Handler(Looper.getMainLooper()) }
    val isVideo = media == "video"
    val mediaLabel = if (isVideo) "视频通话" else "语音通话"
    val neededPermissions = remember(media) {
        if (isVideo) {
            listOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA)
        } else {
            listOf(Manifest.permission.RECORD_AUDIO)
        }
    }
    fun hasAllPermissions(): Boolean = neededPermissions.all {
        context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
    }

    // pending（申请中）/ granted / denied
    var permissionState by remember(mode, media, callId, peerId) {
        mutableStateOf(if (hasAllPermissions()) "granted" else "pending")
    }
    var pageHtml by remember(mode, media, callId, peerId) { mutableStateOf<String?>(null) }
    var loadError by remember(mode, media, callId, peerId) { mutableStateOf<String?>(null) }
    var webError by remember(mode, media, callId, peerId) { mutableStateOf<String?>(null) }
    var loadAttempt by remember(mode, media, callId, peerId) { mutableIntStateOf(0) }

    val closedState = remember { mutableStateOf(false) }
    val currentOnClose by rememberUpdatedState(onClose)
    fun closeOnce() {
        if (!closedState.value) {
            closedState.value = true
            currentOnClose()
        }
    }
    val bridge = remember(api) { CallBridge(api) { closeOnce() } }
    val webViewState = remember { mutableStateOf<WebView?>(null) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { result ->
        permissionState = if (neededPermissions.all {
                result[it] == true ||
                    context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
            }
        ) "granted" else "denied"
    }

    LaunchedEffect(Unit) {
        if (permissionState == "pending") {
            permissionLauncher.launch(neededPermissions.toTypedArray())
        }
    }

    // 权限齐了再拉通话页（没权限时页面 getUserMedia 也只会失败，先在原生层说清）
    LaunchedEffect(permissionState, loadAttempt) {
        if (permissionState != "granted" || pageHtml != null) return@LaunchedEffect
        loadError = null
        api.fetchCallPage { html, err ->
            main.post {
                if (closedState.value) return@post
                if (html != null) {
                    pageHtml = injectCallBridge(html, mode, peerId, peerName, media, callId)
                } else {
                    loadError = ButlerApi.errorMessage(null, err, "通话页面加载失败")
                }
            }
        }
    }

    DisposableEffect(Unit) {
        CallUiState.isOpen = true
        val window = (context as? Activity)?.window
        window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onDispose {
            CallUiState.isOpen = false
            window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            bridge.disposed = true
            webViewState.value?.apply {
                evaluateJavascript("window.__jtltCleanupMedia && window.__jtltCleanupMedia();", null)
                stopLoading()
                loadUrl("about:blank")
                onPause()
                removeJavascriptInterface("JtltNative")
                destroy()
            }
            webViewState.value = null
            bridge.webView = null
        }
    }

    // 返回键：先让页面挂断（通知对方/后端收尾），稍等一下再关界面；
    // 页面自己也会调 __jtltCallClose，closeOnce 保证只关一次。
    BackHandler {
        val view = webViewState.value
        if (view != null) {
            view.evaluateJavascript(
                "window.__jtltHangup && window.__jtltHangup();", null
            )
            main.postDelayed({ closeOnce() }, 700)
        } else {
            closeOnce()
        }
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        val html = pageHtml
        when {
            permissionState == "denied" -> Column(
                Modifier
                    .fillMaxSize()
                    .padding(24.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    "需要${if (isVideo) "麦克风和摄像头" else "麦克风"}权限才能$mediaLabel",
                    fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "刚才没有允许。如果点了「不再询问」，请去手机系统设置里" +
                        "允许本应用使用${if (isVideo) "麦克风和摄像头" else "麦克风"}，再重新拨打。",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(16.dp))
                Row {
                    Button(onClick = {
                        permissionState = "pending"
                        permissionLauncher.launch(neededPermissions.toTypedArray())
                    }) { Text("重新申请") }
                    TextButton(onClick = { closeOnce() }) { Text("关闭") }
                }
            }
            loadError != null -> Column(
                Modifier
                    .fillMaxSize()
                    .padding(24.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    "通话页面加载失败",
                    fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "$loadError\n请检查小主机连接后重试。",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(16.dp))
                Row {
                    Button(onClick = { loadAttempt++ }) { Text("重试") }
                    TextButton(onClick = { closeOnce() }) { Text("关闭") }
                }
            }
            html != null -> Box(Modifier.fillMaxSize()) {
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        WebView(ctx).apply {
                            layoutParams = ViewGroup.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT
                            )
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            // 对方声音/画面要自动播放，不能等用户手势
                            settings.mediaPlaybackRequiresUserGesture = false
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            settings.setSupportMultipleWindows(false)
                            settings.javaScriptCanOpenWindowsAutomatically = false
                            addJavascriptInterface(bridge, "JtltNative")
                            bridge.webView = this
                            webViewState.value = this
                            webChromeClient = object : WebChromeClient() {
                                override fun onPermissionRequest(request: PermissionRequest?) {
                                    if (request == null) return
                                    // 只放行已拿到运行时权限的采集项，
                                    // 页面不能绕过原生权限申请拿到摄像头/麦克风
                                    val granted = request.resources.filter { resource ->
                                        when (resource) {
                                            PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                                                ctx.checkSelfPermission(
                                                    Manifest.permission.RECORD_AUDIO
                                                ) == PackageManager.PERMISSION_GRANTED
                                            PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                                                ctx.checkSelfPermission(
                                                    Manifest.permission.CAMERA
                                                ) == PackageManager.PERMISSION_GRANTED
                                            else -> false
                                        }
                                    }
                                    if (granted.isNotEmpty()) {
                                        request.grant(granted.toTypedArray())
                                    } else {
                                        request.deny()
                                    }
                                }
                            }
                            webViewClient = object : WebViewClient() {
                                override fun onPageFinished(view: WebView?, url: String?) {
                                    super.onPageFinished(view, url)
                                    if (mode == "incoming") {
                                        // 原生来电弹窗已经点了「接听」，不要让家人
                                        // 在通话页里再点一次；按钮不存在就无操作，
                                        // 用户仍可手动点页面上的接听。
                                        view?.evaluateJavascript(
                                            "var b=document.getElementById('acceptBtn');" +
                                                "if(b&&!b.classList.contains('hidden'))b.click();",
                                            null
                                        )
                                    }
                                }

                                override fun shouldInterceptRequest(
                                    view: WebView?,
                                    request: WebResourceRequest?
                                ): WebResourceResponse? {
                                    val url = request?.url ?: return null
                                    val scheme = url.scheme?.lowercase()
                                    if (scheme == "data" || scheme == "blob" ||
                                        scheme == "about"
                                    ) return null
                                    if (scheme != "http" && scheme != "https") {
                                        return webResponse(403, "text/plain", "blocked")
                                    }
                                    // 通话页只许和 localhost（原生代理）说话，
                                    // 外部地址一律拦截，令牌不会被带出去
                                    if (url.host != "localhost") {
                                        return webResponse(403, "text/plain", "blocked")
                                    }
                                    val path = url.encodedPath ?: "/"
                                    if (path == "/api/calls" || path.startsWith("/api/calls/")) {
                                        // 兜底通道：fetch 已被桥脚本接管（带 body、异步），
                                        // 这里主要接 GET 长轮询和绕过桥的无 body 请求；
                                        // shouldInterceptRequest 本身拿不到请求体。
                                        val pathWithQuery = path +
                                            (url.encodedQuery?.let { "?$it" } ?: "")
                                        val (code, body) = api.proxyCallApiSync(
                                            pathWithQuery, request.method ?: "GET", null
                                        )
                                        return webResponse(code, "application/json", body)
                                    }
                                    return webResponse(404, "text/plain", "not found")
                                }

                                override fun onReceivedError(
                                    view: WebView?,
                                    request: WebResourceRequest?,
                                    error: WebResourceError?
                                ) {
                                    if (request?.isForMainFrame == true) {
                                        main.post { webError = "通话页面出错了" }
                                    }
                                }

                                override fun onReceivedHttpError(
                                    view: WebView?,
                                    request: WebResourceRequest?,
                                    errorResponse: WebResourceResponse?
                                ) {
                                    if (request?.isForMainFrame == true &&
                                        (errorResponse?.statusCode ?: 0) >= 400
                                    ) {
                                        main.post { webError = "通话页面加载失败" }
                                    }
                                }
                            }
                            // base URL 带上与 /api/call.html 相同的 query 参数：
                            // 页面读 location.search 或 __jtltCallParams 都能拿到，
                            // 双保险。源仍是 http://localhost（安全上下文），
                            // 相对路径 /api/calls* 照常被桥/拦截器接管。
                            val baseUrl = "http://localhost/?mode=" +
                                java.net.URLEncoder.encode(mode, "UTF-8") +
                                "&peer_id=" + (peerId?.toString() ?: "") +
                                "&peer_name=" +
                                java.net.URLEncoder.encode(peerName, "UTF-8") +
                                "&media=" + java.net.URLEncoder.encode(media, "UTF-8") +
                                "&call_id=" +
                                java.net.URLEncoder.encode(callId ?: "", "UTF-8")
                            loadDataWithBaseURL(
                                baseUrl, html, "text/html", "utf-8", null
                            )
                        }
                    }
                )
                webError?.let { message ->
                    Surface(
                        Modifier.fillMaxSize(),
                        color = MaterialTheme.colorScheme.background
                    ) {
                        Column(
                            Modifier
                                .fillMaxSize()
                                .padding(24.dp),
                            verticalArrangement = Arrangement.Center,
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Text(message, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                            Spacer(Modifier.height(8.dp))
                            Text(
                                "请关闭后重新拨打；一直不行就检查小主机连接。",
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Spacer(Modifier.height(16.dp))
                            Button(onClick = { closeOnce() }) { Text("关闭") }
                        }
                    }
                }
            }
            else -> Column(
                Modifier
                    .fillMaxSize()
                    .padding(24.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    if (peerName.isNotBlank()) "$peerName · $mediaLabel" else mediaLabel,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Spacer(Modifier.height(16.dp))
                CircularProgressIndicator()
                Spacer(Modifier.height(16.dp))
                Text(
                    if (permissionState == "pending") "正在申请权限…" else "正在连接通话…",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(16.dp))
                TextButton(onClick = { closeOnce() }) { Text("取消") }
            }
        }
    }
}
