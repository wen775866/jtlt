/**
 * 独立通话页（GET /api/call.html）：网页 iframe 与 APK WebView 共用。
 * query 参数：mode=outgoing|incoming、peer_id、peer_name、media=audio|video、
 * call_id（incoming 时必填）。token 优先读 localStorage butler_prefs_v1
 * （网页端），没有就不带 Authorization（APK 原生代理注入）。
 * 页面只用相对路径 fetch /api/calls*，peer_name 一律 textContent 赋值防注入。
 * 注意：本文件是模板字符串，页面 JS 里不要用反引号和美元花括号写法。
 */
export const CALL_PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<title>语音/视频通话</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
  html, body { height: 100%; }
  body {
    font-family: -apple-system, "PingFang SC", "MiSans", "Microsoft YaHei", sans-serif;
    background: linear-gradient(180deg, #2a2a2d 0%, #19191b 55%, #111113 100%);
    color: #fff;
    overflow: hidden;
    -webkit-user-select: none;
    user-select: none;
  }
  #stage { position: fixed; inset: 0; }
  #remoteVideo {
    position: absolute; inset: 0; width: 100%; height: 100%;
    object-fit: cover; background: #19191b; display: none;
  }
  #topBar {
    position: absolute; top: 0; left: 0; right: 0; z-index: 5;
    padding: calc(18px + env(safe-area-inset-top)) 20px 36px;
    text-align: center; pointer-events: none;
  }
  body.on-video #topBar {
    background: linear-gradient(180deg, rgba(0,0,0,.62) 0%, rgba(0,0,0,.28) 62%, rgba(0,0,0,0) 100%);
  }
  #peerName {
    font-size: 22px; font-weight: 600; color: #fff;
    text-shadow: 0 1px 6px rgba(0,0,0,.45);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  #status {
    margin-top: 4px; font-size: 14px; color: rgba(255,255,255,.82);
    text-shadow: 0 1px 6px rgba(0,0,0,.45);
  }
  #timer {
    margin-top: 2px; font-size: 15px; font-weight: 500;
    color: rgba(255,255,255,.92); font-variant-numeric: tabular-nums;
    text-shadow: 0 1px 6px rgba(0,0,0,.45);
  }
  #avatarWrap {
    position: absolute; inset: 0; z-index: 2;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 16px; padding-bottom: 96px;
  }
  #avatar {
    width: 104px; height: 104px; border-radius: 18px;
    background: linear-gradient(145deg, #4b5563, #2f3540);
    color: #fff; display: flex; align-items: center; justify-content: center;
    font-size: 46px; font-weight: 600;
    box-shadow: 0 10px 28px rgba(0,0,0,.38);
  }
  #mediaLabel { font-size: 15px; color: rgba(255,255,255,.7); }
  #localVideo {
    position: absolute; z-index: 4; right: 14px;
    top: calc(78px + env(safe-area-inset-top));
    width: 90px; height: 120px; object-fit: cover; border-radius: 12px;
    background: #19191b; border: 1.5px solid rgba(255,255,255,.7);
    box-shadow: 0 8px 24px rgba(0,0,0,.42); display: none;
  }
  #localVideo.mirror { transform: scaleX(-1); }

  /* 微信风格底部控制栏：上排图标圆钮（绝不换行），下排居中挂断/接听大圆钮 */
  #controls {
    position: absolute; z-index: 6; left: 0; right: 0; bottom: 0;
    padding: 36px 16px calc(30px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; align-items: center; gap: 24px;
  }
  body.on-video #controls {
    background: linear-gradient(0deg, rgba(0,0,0,.72) 0%, rgba(0,0,0,.34) 58%, rgba(0,0,0,0) 100%);
  }
  .ctrl-row {
    width: 100%; max-width: 360px;
    display: flex; justify-content: space-evenly; align-items: flex-start; gap: 8px;
  }
  .ctrl-row.is-empty { display: none; }
  .action-row {
    width: 100%; max-width: 360px;
    display: flex; justify-content: center; align-items: flex-start; gap: 72px;
  }
  .ctl {
    border: none; background: transparent; padding: 0; cursor: pointer;
    font-family: inherit; color: #fff;
    display: flex; flex-direction: column; align-items: center; gap: 8px;
    min-width: 66px; flex-shrink: 0;
  }
  .ctl:disabled { opacity: .55; }
  .ctl-icon {
    width: 58px; height: 58px; border-radius: 50%;
    background: rgba(255,255,255,.18);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255,255,255,.12);
    color: #fff;
    display: flex; align-items: center; justify-content: center;
    transition: transform .12s ease, background-color .15s ease, color .15s ease;
  }
  .ctl:active .ctl-icon { transform: scale(.93); }
  .ctl.active .ctl-icon {
    background: #fff; color: #19191b; border-color: #fff;
  }
  .ctl-icon svg { width: 26px; height: 26px; display: block; }
  .ctl-icon.primary {
    width: 68px; height: 68px; border: none;
    backdrop-filter: none; -webkit-backdrop-filter: none;
    box-shadow: 0 8px 22px rgba(0,0,0,.35);
  }
  .ctl-icon.primary svg { width: 30px; height: 30px; }
  .ctl-icon.accept { background: #07C160; color: #fff; }
  .ctl-icon.hangup { background: #FA5151; color: #fff; }
  .ctl-label {
    font-size: 13px; font-weight: 400; color: rgba(255,255,255,.92);
    white-space: nowrap; text-shadow: 0 1px 4px rgba(0,0,0,.45);
  }
  .hidden { display: none !important; }

  #errorPanel {
    position: absolute; inset: 0; z-index: 10; display: none;
    flex-direction: column; align-items: center; justify-content: center;
    gap: 20px; padding: 28px; text-align: center;
    background: linear-gradient(180deg, #2a2a2d 0%, #19191b 100%);
  }
  #errorText { font-size: 16px; line-height: 1.65; color: rgba(255,255,255,.92); max-width: 360px; }
  .err-btn {
    border: none; cursor: pointer; font-family: inherit;
    padding: 12px 24px; border-radius: 999px;
    font-size: 15px; font-weight: 500;
    background: rgba(255,255,255,.16); color: #fff;
  }
  .err-btn:active { transform: scale(.96); }
  .err-btn.accept { background: #07C160; color: #fff; }
</style>
</head>
<body>
<div id="stage">
  <video id="remoteVideo" autoplay playsinline></video>
  <div id="avatarWrap">
    <div id="avatar">家</div>
    <div id="mediaLabel">语音通话</div>
  </div>
  <video id="localVideo" autoplay playsinline muted></video>
  <div id="topBar">
    <div id="peerName">家人</div>
    <div id="status">正在准备…</div>
    <div id="timer"></div>
  </div>
  <div id="controls">
    <div id="toolRow" class="ctrl-row is-empty">
      <button id="muteBtn" class="ctl hidden" type="button" aria-label="静音">
        <span class="ctl-icon">
          <svg id="muteIconOn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
          <svg id="muteIconOff" class="hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" x2="22" y1="2" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
        </span>
        <span id="muteLabel" class="ctl-label">静音</span>
      </button>
      <button id="speakerBtn" class="ctl hidden" type="button" aria-label="免提">
        <span class="ctl-icon">
          <svg id="speakerIconOn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
          <svg id="speakerIconOff" class="hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" x2="17" y1="9" y2="15"/><line x1="17" x2="23" y1="9" y2="15"/></svg>
        </span>
        <span id="speakerLabel" class="ctl-label">免提</span>
      </button>
      <button id="cameraBtn" class="ctl hidden" type="button" aria-label="摄像头">
        <span class="ctl-icon">
          <svg id="cameraIconOn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>
          <svg id="cameraIconOff" class="hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.66 6H14a2 2 0 0 1 2 2v2.5l5.248-3.062A.5.5 0 0 1 22 7.87v8.196"/><path d="M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2"/><line x1="2" x2="22" y1="2" y2="22"/></svg>
        </span>
        <span id="cameraLabel" class="ctl-label">摄像头</span>
      </button>
      <button id="switchBtn" class="ctl hidden" type="button" aria-label="翻转镜头">
        <span class="ctl-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 19H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/><path d="M13 5h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5"/><circle cx="12" cy="12" r="3"/><path d="m18 22-3-3 3-3"/><path d="m6 2 3 3-3 3"/></svg>
        </span>
        <span class="ctl-label">翻转</span>
      </button>
    </div>
    <div class="action-row">
      <button id="hangupBtn" class="ctl" type="button" aria-label="挂断">
        <span class="ctl-icon primary hangup">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="22" x2="2" y1="2" y2="22"/></svg>
        </span>
        <span id="hangupLabel" class="ctl-label">挂断</span>
      </button>
      <button id="acceptBtn" class="ctl hidden" type="button" aria-label="接听">
        <span class="ctl-icon primary accept">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
        </span>
        <span class="ctl-label">接听</span>
      </button>
    </div>
  </div>
  <div id="errorPanel">
    <div id="errorText"></div>
    <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;">
      <button id="fallbackAudioBtn" class="err-btn accept hidden" type="button">改打语音通话</button>
      <button id="closeBtn" class="err-btn" type="button">关闭</button>
    </div>
  </div>
</div>
<script>
(function () {
  "use strict";
  var params = new URLSearchParams(location.search);
  // APK WebView 注入的全局参数优先（query 同名键或驼峰别名），浏览器直开走 query
  var injected = (typeof window.__jtltCallParams === "object" && window.__jtltCallParams) || {};
  function param(name, alias) {
    var v = injected[name] !== undefined ? injected[name] : injected[alias];
    return v !== undefined && v !== null && v !== "" ? String(v) : (params.get(name) || "");
  }
  var mode = param("mode", "mode") === "incoming" ? "incoming" : "outgoing";
  var peerId = parseInt(param("peer_id", "peerId"), 10);
  var peerName = param("peer_name", "peerName") || "家人";
  var media = param("media", "media") === "video" ? "video" : "audio";
  var callId = param("call_id", "callId");

  var el = {};
  ["remoteVideo", "localVideo", "avatarWrap", "avatar", "mediaLabel", "peerName",
   "status", "timer", "toolRow", "muteBtn", "muteLabel", "muteIconOn", "muteIconOff",
   "speakerBtn", "speakerLabel", "speakerIconOn", "speakerIconOff",
   "cameraBtn", "cameraLabel", "cameraIconOn", "cameraIconOff",
   "switchBtn", "acceptBtn", "hangupBtn", "hangupLabel",
   "errorPanel", "errorText", "fallbackAudioBtn", "closeBtn"].forEach(function (id) {
    el[id] = document.getElementById(id);
  });
  el.peerName.textContent = peerName;
  el.avatar.textContent = Array.from(peerName)[0] || "家";
  el.mediaLabel.textContent = media === "video" ? "视频通话" : "语音通话";
  document.title = media === "video" ? "视频通话" : "语音通话";

  var token = "";
  try {
    var prefs = JSON.parse(localStorage.getItem("butler_prefs_v1") || "{}");
    if (prefs && typeof prefs.token === "string") token = prefs.token;
  } catch (e) { token = ""; }

  var pc = null;
  var localStream = null;
  var iceServers = [];
  var sinceSeq = 0;
  var accepted = false;
  var finished = false;
  var closed = false;
  var remoteDescSet = false;
  var pendingOffer = null;
  var pendingIce = [];
  var answeredAtMs = 0;
  var timerInt = null;
  var heartbeatInt = null;
  var pollAbort = null;
  var facing = "user";
  var muted = false;
  var camOff = false;
  var ringCtx = null;
  var ringInt = null;
  var hasNativeSpeaker = Boolean(
    window.JtltNative && typeof window.JtltNative.setSpeaker === "function"
  );
  var speakerOn = true;
  if (hasNativeSpeaker && typeof window.JtltNative.isSpeaker === "function") {
    try { speakerOn = Boolean(window.JtltNative.isSpeaker()); } catch (e) { speakerOn = true; }
  }

  function updateMuteBtn() {
    el.muteLabel.textContent = muted ? "已静音" : "静音";
    el.muteBtn.classList.toggle("active", muted);
    el.muteIconOn.classList.toggle("hidden", muted);
    el.muteIconOff.classList.toggle("hidden", !muted);
  }
  function updateSpeakerBtn() {
    el.speakerLabel.textContent = speakerOn ? "免提" : "听筒";
    el.speakerBtn.classList.toggle("active", speakerOn);
    el.speakerIconOn.classList.toggle("hidden", !speakerOn);
    el.speakerIconOff.classList.toggle("hidden", speakerOn);
  }
  function updateCameraBtn() {
    el.cameraLabel.textContent = camOff ? "已关摄" : "摄像头";
    el.cameraBtn.classList.toggle("active", camOff);
    el.cameraIconOn.classList.toggle("hidden", camOff);
    el.cameraIconOff.classList.toggle("hidden", !camOff);
  }
  updateMuteBtn();
  updateSpeakerBtn();
  updateCameraBtn();

  function setStatus(text) { el.status.textContent = text; }

  function showError(text, allowAudioFallback) {
    el.errorText.textContent = text;
    if (allowAudioFallback && mode === "outgoing" && media === "video" && peerId > 0) {
      el.fallbackAudioBtn.classList.remove("hidden");
    } else {
      el.fallbackAudioBtn.classList.add("hidden");
    }
    el.errorPanel.style.display = "flex";
  }

  function closePage() {
    if (closed) return;
    closed = true;
    cleanup();
    try {
      if (typeof window.__jtltCallClose === "function") window.__jtltCallClose();
    } catch (e) { /* ignore */ }
    try {
      if (window.parent && window.parent !== window) {
        var targetOrigin = window.location.origin && window.location.origin !== "null"
          ? window.location.origin
          : "*";
        window.parent.postMessage({ type: "jtlt-call-close" }, targetOrigin);
      }
    } catch (e) { /* ignore */ }
  }
  el.closeBtn.addEventListener("click", closePage);

  function cleanup() {
    stopRing();
    if (timerInt) { clearInterval(timerInt); timerInt = null; }
    if (heartbeatInt) { clearInterval(heartbeatInt); heartbeatInt = null; }
    if (pollAbort) { try { pollAbort.abort(); } catch (e) { /* ignore */ } pollAbort = null; }
    if (localStream) {
      localStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      localStream = null;
    }
    try { el.localVideo.pause(); el.localVideo.srcObject = null; } catch (e) { /* ignore */ }
    try { el.remoteVideo.pause(); el.remoteVideo.srcObject = null; } catch (e) { /* ignore */ }
    if (pc) { try { pc.close(); } catch (e) { /* ignore */ } pc = null; }
  }
  window.__jtltCleanupMedia = cleanup;

  function finish(message) {
    if (finished) return;
    finished = true;
    stopRing();
    setStatus(message);
    el.acceptBtn.classList.add("hidden");
    cleanup();
    setTimeout(closePage, 1400);
  }

  function api(path, options) {
    options = options || {};
    var headers = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    return fetch(path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
      keepalive: Boolean(options.keepalive)
    }).then(function (resp) {
      return resp.text().then(function (text) {
        var json = {};
        try { json = text ? JSON.parse(text) : {}; } catch (e) { json = {}; }
        if (!resp.ok) {
          var err = new Error(json.message || ("请求失败（" + resp.status + "）"));
          err.status = resp.status;
          err.code = json.error || "";
          throw err;
        }
        return json;
      });
    });
  }

  function beep(freq, durMs, delayMs) {
    try {
      if (!ringCtx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        ringCtx = new AC();
      }
      if (ringCtx.state === "suspended") ringCtx.resume();
      var osc = ringCtx.createOscillator();
      var gain = ringCtx.createGain();
      var start = ringCtx.currentTime + (delayMs || 0) / 1000;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + durMs / 1000);
      osc.connect(gain);
      gain.connect(ringCtx.destination);
      osc.start(start);
      osc.stop(start + durMs / 1000 + 0.05);
    } catch (e) { /* 铃声失败忽略，不影响通话 */ }
  }
  function startRing(incoming) {
    stopRing();
    var pattern = function () {
      if (incoming) { beep(880, 350, 0); beep(880, 350, 450); }
      else { beep(440, 900, 0); }
    };
    pattern();
    ringInt = setInterval(pattern, incoming ? 2200 : 3000);
  }
  function stopRing() {
    if (ringInt) { clearInterval(ringInt); ringInt = null; }
  }

  function startTimer() {
    if (timerInt) return;
    answeredAtMs = Date.now();
    var tick = function () {
      var total = Math.max(0, Math.floor((Date.now() - answeredAtMs) / 1000));
      var mm = String(Math.floor(total / 60) % 60).padStart(2, "0");
      var ss = String(total % 60).padStart(2, "0");
      el.timer.textContent = total >= 3600
        ? Math.floor(total / 3600) + ":" + mm + ":" + ss
        : mm + ":" + ss;
    };
    tick();
    timerInt = setInterval(tick, 500);
  }

  function showCallControls() {
    el.toolRow.classList.remove("is-empty");
    el.muteBtn.classList.remove("hidden");
    if (hasNativeSpeaker) el.speakerBtn.classList.remove("hidden");
    if (media === "video") {
      el.cameraBtn.classList.remove("hidden");
      el.switchBtn.classList.remove("hidden");
    }
    el.acceptBtn.classList.add("hidden");
    el.hangupLabel.textContent = "挂断";
  }

  function mediaErrorText(err) {
    var name = err && err.name ? err.name : "";
    var dev = (err && err.mediaDevice) || (media === "video" ? "both" : "mic");
    var isBusy = name === "NotReadableError" || name === "AbortError";
    var isDenied = name === "NotAllowedError" || name === "SecurityError";
    var isMissing = name === "NotFoundError" || name === "OverconstrainedError";
    if (dev === "cam") {
      if (isDenied) return "麦克风正常，但没有摄像头权限，请在系统或浏览器设置里允许后重试，或改打语音通话";
      if (isMissing) return "麦克风正常，但没找到可用的摄像头设备，或改打语音通话";
      if (isBusy) return "麦克风正常，但摄像头打不开（可能正被其他应用占用，或摄像头开关被关闭），请关掉占用它的应用后重试，或改打语音通话";
      return "麦克风正常，但打开摄像头失败，请检查设备后重试，或改打语音通话";
    }
    if (dev === "mic") {
      if (isDenied) return "没有麦克风权限，请在系统或浏览器设置里允许后重试";
      if (isMissing) return "没找到可用的麦克风设备";
      if (isBusy) return "麦克风打不开，可能被其他应用/标签页占用、被系统禁用或蓝牙耳机异常，请检查后重试";
      return "打开麦克风失败，请检查设备后重试";
    }
    if (isDenied) return "没有麦克风/摄像头权限，请在系统或浏览器设置里允许后重试";
    if (isMissing) return "没找到可用的麦克风或摄像头设备";
    if (isBusy) return "麦克风/摄像头打不开，可能正被其他应用/标签页占用或被系统禁用，请检查后重试";
    return "打开麦克风/摄像头失败，请检查设备后重试";
  }

  function stopTracks(stream) {
    if (!stream) return;
    stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
  }

  function markMediaErr(err, device) {
    if (err && typeof err === "object") {
      err.isMediaError = true;
      if (device) err.mediaDevice = device;
    }
    return err;
  }

  function delayMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function isRetryableMediaErr(err) {
    var name = err && err.name ? err.name : "";
    return name === "NotReadableError" || name === "AbortError" || name === "OverconstrainedError";
  }

  function isMediaCancelled() {
    return finished || closed;
  }

  function finishLocalStream(stream) {
    if (isMediaCancelled()) {
      stopTracks(stream);
      var cancelErr = new Error("通话已取消");
      cancelErr.name = "AbortError";
      throw cancelErr;
    }
    localStream = stream;
    if (media === "video") {
      el.localVideo.srcObject = stream;
      el.localVideo.style.display = "block";
      el.localVideo.classList.add("mirror");
    }
    return stream;
  }

  function tryAudioDeviceList(devices, idx, lastErr) {
    if (isMediaCancelled()) {
      var cancelErr = new Error("通话已取消");
      cancelErr.name = "AbortError";
      return Promise.reject(cancelErr);
    }
    if (idx >= devices.length) return Promise.reject(lastErr);
    var d = devices[idx];
    if (!d || d.kind !== "audioinput" || !d.deviceId || d.deviceId === "default") {
      return tryAudioDeviceList(devices, idx + 1, lastErr);
    }
    return navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: d.deviceId } },
      video: false
    }).catch(function (err) {
      return tryAudioDeviceList(devices, idx + 1, err);
    });
  }

  var AUDIO_PREF = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true
  };

  function openAudio() {
    return navigator.mediaDevices.getUserMedia({ audio: AUDIO_PREF, video: false }).catch(function (err) {
      if (!isRetryableMediaErr(err) || isMediaCancelled()) throw err;
      return delayMs(200).then(function () {
        if (isMediaCancelled()) throw err;
        return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }).catch(function (err2) {
        if (!isRetryableMediaErr(err2) || isMediaCancelled() || !navigator.mediaDevices.enumerateDevices) {
          throw err2;
        }
        return navigator.mediaDevices.enumerateDevices().then(function (devices) {
          return tryAudioDeviceList(devices || [], 0, err2);
        }, function () {
          throw err2;
        });
      });
    });
  }

  function getLocalMedia() {
    if (media !== "video") {
      return openAudio()
        .then(finishLocalStream)
        .catch(function (err) { throw markMediaErr(err, "mic"); });
    }
    // 1) 首选前置摄像头 + 带自动增益的麦克风
    return navigator.mediaDevices.getUserMedia({
      audio: AUDIO_PREF,
      video: { facingMode: "user" }
    }).then(finishLocalStream).catch(function (err) {
      if (isMediaCancelled()) throw err;
      var name = err && err.name ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw markMediaErr(err, "both");
      }
      // 2) 短延迟后放宽视频约束重试（避免上一通刚关、驱动尚未释放）
      return delayMs(250).then(function () {
        if (isMediaCancelled()) throw err;
        return navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      }).then(finishLocalStream).catch(function (err2) {
        if (isMediaCancelled()) throw err2;
        var name2 = err2 && err2.name ? err2.name : "";
        if (name2 === "NotAllowedError" || name2 === "SecurityError") {
          throw markMediaErr(err2, "both");
        }
        // 3) 稍等后分步打开麦克风（含备用设备回退）和摄像头
        return delayMs(200).then(function () {
          if (isMediaCancelled()) throw err2;
          return openAudio();
        })
          .catch(function (micErr) { throw markMediaErr(micErr, "mic"); })
          .then(function (audioStream) {
            if (isMediaCancelled()) {
              stopTracks(audioStream);
              var ce = new Error("通话已取消");
              ce.name = "AbortError";
              throw ce;
            }
            return navigator.mediaDevices.getUserMedia({ audio: false, video: true })
              .then(function (videoStream) {
                if (isMediaCancelled()) {
                  stopTracks(audioStream);
                  stopTracks(videoStream);
                  var ce2 = new Error("通话已取消");
                  ce2.name = "AbortError";
                  throw ce2;
                }
                var tracks = audioStream.getTracks().concat(videoStream.getTracks());
                return finishLocalStream(new MediaStream(tracks));
              })
              .catch(function (camErr) {
                stopTracks(audioStream);
                if (isMediaCancelled()) throw camErr;
                throw markMediaErr(camErr, "cam");
              });
          });
      });
    });
  }

  function loadConfig() {
    return api("/api/calls/config").then(function (json) {
      iceServers = Array.isArray(json.ice_servers) ? json.ice_servers : [];
    });
  }

  function sendSignal(kind, payload) {
    if (!callId) return Promise.resolve();
    return api("/api/calls/" + encodeURIComponent(callId) + "/signal", {
      method: "POST",
      body: { kind: kind, payload: payload }
    }).catch(function () { /* 单条信令失败不中断通话，后续 ICE 仍可达 */ });
  }

  function createPeer() {
    pc = new RTCPeerConnection({ iceServers: iceServers });
    localStream.getTracks().forEach(function (track) { pc.addTrack(track, localStream); });
    pc.onicecandidate = function (ev) {
      var c = ev.candidate;
      sendSignal("ice", c ? {
        candidate: c.candidate,
        sdpMid: c.sdpMid,
        sdpMLineIndex: c.sdpMLineIndex,
        usernameFragment: c.usernameFragment || null
      } : { candidate: null });
    };
    pc.ontrack = function (ev) {
      var stream = ev.streams && ev.streams[0];
      if (!stream) {
        stream = el.remoteVideo.srcObject || new MediaStream();
        stream.addTrack(ev.track);
      }
      el.remoteVideo.srcObject = stream;
      el.remoteVideo.muted = false;
      el.remoteVideo.volume = 1.0;
      el.remoteVideo.style.display = "block";
      if (media === "video") {
        document.body.classList.add("on-video");
        el.avatarWrap.style.display = "none";
      }
      var p = el.remoteVideo.play();
      if (p && p.catch) p.catch(function () { /* 自动播放被拦时等用户点按 */ });
    };
    pc.onconnectionstatechange = function () {
      if (!pc || finished) return;
      if (pc.connectionState === "connected") setStatus("通话中");
      else if (pc.connectionState === "disconnected") setStatus("网络不稳定，正在重连…");
      else if (pc.connectionState === "failed") {
        setStatus("连接失败：可能网络打不通，跨网通话可能需要管理员配置 TURN 中转");
      }
    };
    return pc;
  }

  function applyRemoteIce(payload) {
    if (!pc || !remoteDescSet) { pendingIce.push(payload); return; }
    var init = payload && payload.candidate
      ? {
          candidate: payload.candidate,
          sdpMid: payload.sdpMid != null ? payload.sdpMid : null,
          sdpMLineIndex: payload.sdpMLineIndex != null ? payload.sdpMLineIndex : null,
          usernameFragment: payload.usernameFragment || undefined
        }
      : null;
    pc.addIceCandidate(init).catch(function () { /* 过期候选忽略 */ });
  }

  function flushPendingIce() {
    var queued = pendingIce;
    pendingIce = [];
    queued.forEach(applyRemoteIce);
  }

  function handleOffer(payload) {
    if (!pc) { pendingOffer = payload; return; }
    pc.setRemoteDescription({ type: "offer", sdp: payload.sdp })
      .then(function () {
        remoteDescSet = true;
        flushPendingIce();
        return pc.createAnswer();
      })
      .then(function (answer) { return pc.setLocalDescription(answer); })
      .then(function () {
        return sendSignal("answer", { type: "answer", sdp: pc.localDescription.sdp });
      })
      .catch(function () { setStatus("建立连接失败，请挂断后重试"); });
  }

  function handleAnswer(payload) {
    if (!pc || remoteDescSet) return;
    pc.setRemoteDescription({ type: "answer", sdp: payload.sdp })
      .then(function () {
        remoteDescSet = true;
        flushPendingIce();
      })
      .catch(function () { setStatus("建立连接失败，请挂断后重试"); });
  }

  function handleEvent(ev) {
    if (!ev || !ev.call || ev.call.id !== callId) return;
    if (ev.type === "accepted") {
      if (mode === "outgoing" && !accepted) {
        accepted = true;
        stopRing();
        setStatus("对方已接听，正在连接…");
        startTimer();
        showCallControls();
      }
    } else if (ev.type === "signal" && ev.signal) {
      if (ev.signal.kind === "offer") handleOffer(ev.signal.payload || {});
      else if (ev.signal.kind === "answer") handleAnswer(ev.signal.payload || {});
      else if (ev.signal.kind === "ice") applyRemoteIce(ev.signal.payload || {});
    } else if (ev.type === "rejected") {
      finish(mode === "outgoing" ? "对方已拒绝" : "已拒绝");
    } else if (ev.type === "cancelled") {
      finish(mode === "incoming" ? "对方已取消呼叫" : "通话已取消");
    } else if (ev.type === "timeout") {
      finish(mode === "outgoing" ? "对方没有接听" : "未接来电（等待超时）");
    } else if (ev.type === "ended") {
      var reason = ev.call.end_reason;
      finish(reason === "heartbeat_timeout" ? "对方已断开，通话结束" : "对方已挂断");
    }
  }

  function pollLoop() {
    if (finished || closed) return;
    pollAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    api("/api/calls/events?since_seq=" + sinceSeq + "&wait_ms=20000", {
      signal: pollAbort ? pollAbort.signal : undefined
    }).then(function (json) {
      if (typeof json.next_seq === "number") sinceSeq = json.next_seq;
      (json.events || []).forEach(handleEvent);
      pollLoop();
    }).catch(function (err) {
      if (finished || closed) return;
      if (err && err.name === "AbortError") return;
      if (err && (err.status === 401 || err.status === 403)) {
        finish(err.message || "未绑定或通话服务未启用");
        return;
      }
      setStatus("连接小主机失败，正在重试…");
      setTimeout(pollLoop, 2000);
    });
  }

  function startHeartbeat() {
    if (heartbeatInt) return;
    heartbeatInt = setInterval(function () {
      if (!callId || finished) return;
      api("/api/calls/" + encodeURIComponent(callId) + "/heartbeat", { method: "POST", body: {} })
        .catch(function (err) {
          if (err && err.status === 409) finish("通话已结束");
        });
    }, 10000);
  }

  function postAction(action) {
    if (!callId) return Promise.resolve();
    return api("/api/calls/" + encodeURIComponent(callId) + "/" + action, {
      method: "POST", body: {}
    });
  }

  function hangupOrReject() {
    if (finished) { closePage(); return; }
    var action;
    var message;
    if (mode === "incoming" && !accepted) { action = "reject"; message = "已拒绝"; }
    else if (mode === "outgoing" && !accepted) { action = "cancel"; message = "已取消"; }
    else { action = "hangup"; message = "通话已结束"; }
    finished = true;
    stopRing();
    setStatus(message);
    postAction(action).catch(function () { /* 对方心跳超时也会结束 */ })
      .then(function () { setTimeout(closePage, 600); });
    cleanup();
  }
  el.hangupBtn.addEventListener("click", hangupOrReject);
  window.__jtltHangup = hangupOrReject;

  function onPageLeave() {
    cleanup();
    if (!callId || finished) return;
    finished = true;
    var action = mode === "incoming" && !accepted ? "reject"
      : mode === "outgoing" && !accepted ? "cancel" : "hangup";
    var headers = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    try {
      fetch("/api/calls/" + encodeURIComponent(callId) + "/" + action, {
        method: "POST", headers: headers, body: "{}", keepalive: true
      });
    } catch (e) { /* ignore */ }
  }
  window.addEventListener("pagehide", onPageLeave);
  window.addEventListener("beforeunload", onPageLeave);

  el.muteBtn.addEventListener("click", function () {
    if (!localStream) return;
    muted = !muted;
    localStream.getAudioTracks().forEach(function (t) { t.enabled = !muted; });
    updateMuteBtn();
  });

  el.speakerBtn.addEventListener("click", function () {
    if (!hasNativeSpeaker) return;
    speakerOn = !speakerOn;
    try { window.JtltNative.setSpeaker(speakerOn); } catch (e) { /* ignore */ }
    updateSpeakerBtn();
  });

  el.cameraBtn.addEventListener("click", function () {
    if (!localStream) return;
    camOff = !camOff;
    localStream.getVideoTracks().forEach(function (t) { t.enabled = !camOff; });
    updateCameraBtn();
  });

  el.switchBtn.addEventListener("click", function () {
    if (!localStream || media !== "video") return;
    var prevFacing = facing;
    var nextFacing = prevFacing === "user" ? "environment" : "user";
    function applySwitched(stream, targetFacing) {
      var newTrack = stream.getVideoTracks()[0];
      if (!newTrack) { stopTracks(stream); throw new Error("no track"); }
      newTrack.enabled = !camOff;
      var sender = pc ? pc.getSenders().filter(function (s) {
        return s.track && s.track.kind === "video";
      })[0] : null;
      var replace = sender ? sender.replaceTrack(newTrack) : Promise.resolve();
      return replace.then(function () {
        localStream.getVideoTracks().forEach(function (t) {
          if (t !== newTrack) { localStream.removeTrack(t); t.stop(); }
        });
        localStream.addTrack(newTrack);
        el.localVideo.srcObject = localStream;
        facing = targetFacing;
        el.localVideo.classList.toggle("mirror", facing === "user");
      });
    }
    navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: nextFacing }
    }).then(function (stream) {
      return applySwitched(stream, nextFacing);
    }).catch(function (err) {
      var name = err && err.name ? err.name : "";
      if (name !== "NotReadableError" && name !== "AbortError") throw err;
      // 部分安卓机型不能同时打开前后摄：先停旧摄再等 200ms 重开
      localStream.getVideoTracks().forEach(function (t) {
        localStream.removeTrack(t);
        try { t.stop(); } catch (e) { /* ignore */ }
      });
      return delayMs(200).then(function () {
        return navigator.mediaDevices.getUserMedia({
          audio: false, video: { facingMode: nextFacing }
        });
      }).then(function (stream) {
        return applySwitched(stream, nextFacing);
      }).catch(function (err2) {
        return navigator.mediaDevices.getUserMedia({
          audio: false, video: { facingMode: prevFacing }
        }).then(function (restored) {
          return applySwitched(restored, prevFacing);
        }).catch(function () { /* ignore restore failure */ }).then(function () {
          throw err2;
        });
      });
    }).catch(function () {
      setStatus("切换摄像头失败：此设备可能只有一个摄像头");
    });
  });

  el.fallbackAudioBtn.addEventListener("click", function () {
    if (mode !== "outgoing" || !peerId || peerId <= 0) return;
    media = "audio";
    el.mediaLabel.textContent = "语音通话";
    document.title = "语音通话";
    el.localVideo.style.display = "none";
    el.cameraBtn.classList.add("hidden");
    el.switchBtn.classList.add("hidden");
    el.fallbackAudioBtn.classList.add("hidden");
    el.errorPanel.style.display = "none";
    finished = false;
    callId = "";
    startOutgoing();
  });

  function startOutgoing() {
    if (!peerId || peerId <= 0) {
      showError("呼叫信息不完整：缺少对方设备，请返回私聊重新发起");
      return;
    }
    setStatus("正在准备…");
    // 先拉一次事件拿到 seq 基线，避免把旧事件当成这通电话的
    api("/api/calls/events?since_seq=0&wait_ms=0")
      .then(function (json) {
        if (typeof json.next_seq === "number") sinceSeq = json.next_seq;
        return getLocalMedia();
      })
      .then(function () { return loadConfig(); })
      .then(function () {
        return api("/api/calls", {
          method: "POST", body: { to_device_id: peerId, media: media }
        });
      })
      .then(function (json) {
        callId = json.call.id;
        setStatus("正在呼叫" + peerName + "，等待对方接听…");
        showCallControls();
        el.hangupLabel.textContent = "取消";
        startRing(false);
        startHeartbeat();
        pollLoop();
        createPeer();
        return pc.createOffer();
      })
      .then(function (offer) { return pc.setLocalDescription(offer); })
      .then(function () {
        return sendSignal("offer", { type: "offer", sdp: pc.localDescription.sdp });
      })
      .catch(function (err) {
        if (finished) return;
        if (err && err.isMediaError) {
          showError(mediaErrorText(err), err.mediaDevice === "cam");
          cleanup();
          return;
        }
        if (callId) postAction("cancel").catch(function () { /* ignore */ });
        showError((err && err.message) || "发起通话失败，请稍后再试");
        cleanup();
      });
  }

  function startIncoming() {
    if (!callId) {
      showError("来电信息不完整：缺少通话编号，请让对方重新拨打");
      return;
    }
    setStatus(peerName + "邀请你进行" + (media === "video" ? "视频通话" : "语音通话"));
    el.acceptBtn.classList.remove("hidden");
    el.hangupLabel.textContent = "拒绝";
    startRing(true);
    startHeartbeat();
    pollLoop();
  }

  el.acceptBtn.addEventListener("click", function () {
    if (accepted || finished) return;
    el.acceptBtn.disabled = true;
    setStatus("正在接听…");
    getLocalMedia()
      .then(function () { return loadConfig(); })
      .then(function () { return postAction("accept"); })
      .then(function () {
        accepted = true;
        stopRing();
        setStatus("正在连接…");
        startTimer();
        showCallControls();
        createPeer();
        if (pendingOffer) {
          var offer = pendingOffer;
          pendingOffer = null;
          handleOffer(offer);
        }
      })
      .catch(function (err) {
        el.acceptBtn.disabled = false;
        if (err && err.isMediaError) {
          setStatus(mediaErrorText(err));
          return;
        }
        finish((err && err.message) || "接听失败，通话可能已结束");
      });
  });

  if (!window.isSecureContext || !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia ||
      typeof RTCPeerConnection === "undefined") {
    showError("当前打开方式不支持通话：浏览器里需要 https 或 localhost 安全环境才能用麦克风/摄像头。" +
      "请在 APK 内打开，或改用 https 地址访问小主机，不要用局域网 http 地址在浏览器里打。");
    window.__jtltHangup = closePage;
    return;
  }

  if (mode === "incoming") startIncoming();
  else startOutgoing();
})();
</script>
</body>
</html>
`;
