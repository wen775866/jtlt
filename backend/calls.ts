/**
 * 语音/视频通话信令（WebRTC 点对点，后端只转发信令、不转发媒体）。
 * 通话状态只存内存：后端重启即结束所有通话，不进 state.json；
 * 通话结束时由 server.ts 通过 onEnded 回调往私聊写一条 kind:"call" 记录。
 * 事件按设备排队、seq 单调递增，客户端长轮询拉取（见 /api/calls/events）。
 */
import crypto from "node:crypto";
import { nowLocalIso } from "./store.ts";

export type CallMedia = "audio" | "video";
export type CallState = "ringing" | "active" | "ended";
export type CallEventType =
  | "incoming" | "accepted" | "rejected" | "cancelled" | "ended" | "timeout" | "signal";
export type CallSignalKind = "offer" | "answer" | "ice";

export interface CallRecord {
  id: string;
  caller_device_id: number;
  caller_name: string;
  callee_device_id: number;
  callee_name: string;
  media: CallMedia;
  state: CallState;
  created_at: string;
  answered_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
  duration_sec: number | null;
}

export interface CallSignal {
  kind: CallSignalKind;
  payload: Record<string, unknown>;
}

export interface CallEvent {
  seq: number;
  type: CallEventType;
  call: CallRecord;
  from_device_id: number;
  signal?: CallSignal;
}

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface CallConfig {
  ice_servers: IceServer[];
  ring_timeout_sec: number;
  ringTimeoutMs: number;
  heartbeatTimeoutMs: number;
}

export class CallError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const DEFAULT_STUN_URL = "stun:stun.l.google.com:19302";
const ICE_URL_RE = /^(stun|stuns|turn|turns):[^\s]+$/i;

function parseTimeoutMs(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw || "", 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseIceUrls(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => ICE_URL_RE.test(s));
}

/**
 * ICE 配置（env）：
 * - CALL_STUN_URLS：逗号分隔覆盖默认公开 STUN；设为空字符串 = 无 STUN 纯局域网。
 * - CALL_TURN_URL + CALL_TURN_USERNAME + CALL_TURN_CREDENTIAL：可选 TURN 中转
 *   （跨网 NAT 打不通时才需要，默认不提供）。
 * URL scheme 只允许 stun:/stuns:/turn:/turns:，非法的直接丢弃。
 */
export function callConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CallConfig {
  const ringTimeoutMs = parseTimeoutMs(env.CALL_RING_TIMEOUT_MS, 45_000, 100, 600_000);
  const heartbeatTimeoutMs = parseTimeoutMs(env.CALL_HEARTBEAT_TIMEOUT_MS, 60_000, 1_000, 600_000);
  const iceServers: IceServer[] = [];
  const stunUrls = env.CALL_STUN_URLS === undefined
    ? [DEFAULT_STUN_URL]
    : parseIceUrls(env.CALL_STUN_URLS);
  if (stunUrls.length > 0) iceServers.push({ urls: stunUrls });
  const turnUrls = env.CALL_TURN_URL ? parseIceUrls(env.CALL_TURN_URL) : [];
  if (turnUrls.length > 0) {
    const turn: IceServer = { urls: turnUrls };
    if (env.CALL_TURN_USERNAME && env.CALL_TURN_CREDENTIAL) {
      turn.username = env.CALL_TURN_USERNAME;
      turn.credential = env.CALL_TURN_CREDENTIAL;
    }
    iceServers.push(turn);
  }
  return {
    ice_servers: iceServers,
    ring_timeout_sec: ringTimeoutMs / 1000,
    ringTimeoutMs,
    heartbeatTimeoutMs,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 通话记录文案（写进私聊 kind:"call" 消息的 text）。 */
export function callRecordText(call: CallRecord): string {
  const label = call.media === "video" ? "视频通话" : "语音通话";
  if (call.duration_sec !== null) {
    const total = call.duration_sec;
    const mmss = `${pad2(Math.floor(total / 60) % 60)}:${pad2(total % 60)}`;
    const shown = total >= 3600 ? `${Math.floor(total / 3600)}:${mmss}` : mmss;
    return `${label} · 已接通 ${shown}`;
  }
  switch (call.end_reason) {
    case "rejected":
      return `${label} · 对方已拒绝`;
    case "cancelled":
      return `${label} · 已取消`;
    default:
      // timeout / 未接通就挂断等都按未接来电记
      return `${label} · 未接来电`;
  }
}

interface InternalCall extends CallRecord {
  createdMs: number;
  answeredMs: number | null;
  endedMs: number | null;
  heartbeatMs: Map<number, number>;
  recordWritten: boolean;
}

interface StoredEvent extends CallEvent {
  atMs: number;
}

interface DeviceQueue {
  lastSeq: number;
  events: StoredEvent[];
}

const MAX_EVENTS_PER_DEVICE = 200;
const EVENT_RETENTION_MS = 10 * 60_000;
const ENDED_CALL_RETENTION_MS = 10 * 60_000;
const SWEEP_INTERVAL_MS = 250;

function toPublicCall(call: InternalCall): CallRecord {
  return {
    id: call.id,
    caller_device_id: call.caller_device_id,
    caller_name: call.caller_name,
    callee_device_id: call.callee_device_id,
    callee_name: call.callee_name,
    media: call.media,
    state: call.state,
    created_at: call.created_at,
    answered_at: call.answered_at,
    ended_at: call.ended_at,
    end_reason: call.end_reason,
    duration_sec: call.duration_sec,
  };
}

export class CallManager {
  private ringTimeoutMs: number;
  private heartbeatTimeoutMs: number;
  private onEnded?: (call: CallRecord) => void;
  private calls = new Map<string, InternalCall>();
  private queues = new Map<number, DeviceQueue>();
  private waiters = new Map<number, Set<() => void>>();
  private sweepTimer: NodeJS.Timeout;

  constructor(opts: {
    ringTimeoutMs: number;
    heartbeatTimeoutMs: number;
    onEnded?: (call: CallRecord) => void;
  }) {
    this.ringTimeoutMs = opts.ringTimeoutMs;
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs;
    this.onEnded = opts.onEnded;
    // 响铃超时 / 心跳超时 / 过期清理统一扫一遍；unref 不阻塞进程退出
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /** 发起通话：任一方已有 ringing/active 通话则抛 call_busy(409)。 */
  create(
    caller: { id: number; name: string },
    callee: { id: number; name: string },
    media: CallMedia,
  ): CallRecord {
    if (this.activeCallFor(caller.id)) {
      throw new CallError("call_busy", 409, "你已有通话进行中，请先结束当前通话");
    }
    if (this.activeCallFor(callee.id)) {
      throw new CallError("call_busy", 409, "对方正在通话中，请稍后再试");
    }
    const now = Date.now();
    const call: InternalCall = {
      id: crypto.randomUUID(),
      caller_device_id: caller.id,
      caller_name: caller.name,
      callee_device_id: callee.id,
      callee_name: callee.name,
      media,
      state: "ringing",
      created_at: nowLocalIso(),
      answered_at: null,
      ended_at: null,
      end_reason: null,
      duration_sec: null,
      createdMs: now,
      answeredMs: null,
      endedMs: null,
      heartbeatMs: new Map([[caller.id, now], [callee.id, now]]),
      recordWritten: false,
    };
    this.calls.set(call.id, call);
    this.pushEvent(callee.id, "incoming", call, caller.id);
    return toPublicCall(call);
  }

  /** 该设备当前 ringing/active 的通话（无则 null）。 */
  activeCallFor(deviceId: number): CallRecord | null {
    for (const call of this.calls.values()) {
      if (
        call.state !== "ended" &&
        (call.caller_device_id === deviceId || call.callee_device_id === deviceId)
      ) {
        return toPublicCall(call);
      }
    }
    return null;
  }

  accept(callId: string, deviceId: number): CallRecord {
    const call = this.requireParticipant(callId, deviceId);
    if (deviceId !== call.callee_device_id) {
      throw new CallError("forbidden", 403, "只有接听方可以接听这通电话");
    }
    if (call.state !== "ringing") {
      throw new CallError("invalid_call_state", 409, "这通电话已经结束或已接通，不能再接听");
    }
    const now = Date.now();
    call.state = "active";
    call.answeredMs = now;
    call.answered_at = nowLocalIso();
    // 双方心跳都从接通时刻重新起算，避免响铃时间吃掉心跳宽限
    call.heartbeatMs.set(call.caller_device_id, now);
    call.heartbeatMs.set(call.callee_device_id, now);
    this.pushEvent(call.caller_device_id, "accepted", call, deviceId);
    this.pushEvent(call.callee_device_id, "accepted", call, deviceId);
    return toPublicCall(call);
  }

  reject(callId: string, deviceId: number): CallRecord {
    const call = this.requireParticipant(callId, deviceId);
    if (deviceId !== call.callee_device_id) {
      throw new CallError("forbidden", 403, "只有接听方可以拒接这通电话");
    }
    if (call.state !== "ringing") {
      throw new CallError("invalid_call_state", 409, "这通电话已经结束或已接通，不能再拒接");
    }
    this.endCall(call, "rejected", "rejected", deviceId);
    return toPublicCall(call);
  }

  cancel(callId: string, deviceId: number): CallRecord {
    const call = this.requireParticipant(callId, deviceId);
    if (deviceId !== call.caller_device_id) {
      throw new CallError("forbidden", 403, "只有拨打方可以取消这通电话");
    }
    if (call.state !== "ringing") {
      throw new CallError("invalid_call_state", 409, "这通电话已经结束或已接通，不能再取消");
    }
    this.endCall(call, "cancelled", "cancelled", deviceId);
    return toPublicCall(call);
  }

  /** 挂断：ringing 时按取消/拒接记，active 时记 hangup；重复挂断幂等。 */
  hangup(callId: string, deviceId: number): CallRecord {
    const call = this.requireParticipant(callId, deviceId);
    if (call.state === "ended") return toPublicCall(call);
    if (call.state === "ringing") {
      if (deviceId === call.caller_device_id) {
        this.endCall(call, "cancelled", "cancelled", deviceId);
      } else {
        this.endCall(call, "rejected", "rejected", deviceId);
      }
    } else {
      this.endCall(call, "hangup", "ended", deviceId);
    }
    return toPublicCall(call);
  }

  heartbeat(callId: string, deviceId: number): CallRecord {
    const call = this.requireParticipant(callId, deviceId);
    if (call.state === "ended") {
      throw new CallError("invalid_call_state", 409, "这通电话已经结束");
    }
    call.heartbeatMs.set(deviceId, Date.now());
    return toPublicCall(call);
  }

  /** 转发 WebRTC 信令给对方事件队列；from_device_id 由服务端填，防冒充。 */
  signal(
    callId: string,
    deviceId: number,
    kind: CallSignalKind,
    payload: Record<string, unknown>,
  ): void {
    const call = this.requireParticipant(callId, deviceId);
    if (kind === "offer" && deviceId !== call.caller_device_id) {
      throw new CallError("forbidden", 403, "只有拨打方可以发送 offer 信令");
    }
    if (kind === "answer" && deviceId !== call.callee_device_id) {
      throw new CallError("forbidden", 403, "只有接听方可以发送 answer 信令");
    }
    if (call.state === "ended") {
      throw new CallError("invalid_call_state", 409, "这通电话已经结束，不能再发信令");
    }
    if (kind === "answer" && call.state !== "active") {
      throw new CallError("invalid_call_state", 409, "接听后才能发送 answer 信令");
    }
    call.heartbeatMs.set(deviceId, Date.now());
    const peerId = deviceId === call.caller_device_id
      ? call.callee_device_id
      : call.caller_device_id;
    this.pushEvent(peerId, "signal", call, deviceId, { kind, payload });
  }

  /**
   * 拉取事件：since_seq 之后的新事件 + next_seq + 当前通话。
   * since_seq 过旧（已被裁剪）或大于现有最大 seq（后端重启后 seq 归零）时
   * 返回现有全部事件，next_seq 为现有最大 seq，客户端据此续拉不丢不卡。
   * 拉取同时刷新该设备在通话中的心跳。
   */
  eventsSince(
    deviceId: number,
    sinceSeq: number,
  ): { events: CallEvent[]; next_seq: number; active_call: CallRecord | null } {
    this.touchHeartbeat(deviceId);
    const queue = this.queueFor(deviceId);
    this.pruneQueue(queue);
    const stale = sinceSeq > queue.lastSeq;
    const events = queue.events
      .filter((e) => stale || e.seq > sinceSeq)
      .map((e) => {
        const { atMs: _atMs, ...pub } = e;
        return pub;
      });
    return {
      events,
      next_seq: queue.lastSeq,
      active_call: this.activeCallFor(deviceId),
    };
  }

  /**
   * 长轮询：有新事件立即返回，没有就等满 waitMs 返回空。
   * 返回 cancel 供客户端断开时提前结束等待（不泄漏 waiter）。
   */
  waitEvents(
    deviceId: number,
    sinceSeq: number,
    waitMs: number,
  ): {
    promise: Promise<{ events: CallEvent[]; next_seq: number; active_call: CallRecord | null }>;
    cancel: () => void;
  } {
    const immediate = this.eventsSince(deviceId, sinceSeq);
    if (immediate.events.length > 0 || waitMs <= 0) {
      return { promise: Promise.resolve(immediate), cancel: () => {} };
    }
    let resolveWait!: () => void;
    const waited = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    const set = this.waiters.get(deviceId) || new Set<() => void>();
    set.add(resolveWait);
    this.waiters.set(deviceId, set);
    const timer = setTimeout(resolveWait, waitMs);
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      set.delete(resolveWait);
      if (set.size === 0) this.waiters.delete(deviceId);
    };
    return {
      promise: waited.then(() => {
        cleanup();
        return this.eventsSince(deviceId, sinceSeq);
      }),
      cancel: () => {
        cleanup();
        resolveWait();
      },
    };
  }

  private requireParticipant(callId: string, deviceId: number): InternalCall {
    const call = this.calls.get(callId);
    if (!call) {
      throw new CallError("call_not_found", 404, "通话不存在或已经结束太久");
    }
    if (deviceId !== call.caller_device_id && deviceId !== call.callee_device_id) {
      throw new CallError("forbidden", 403, "你不是这通电话的参与者");
    }
    return call;
  }

  private touchHeartbeat(deviceId: number): void {
    for (const call of this.calls.values()) {
      if (
        call.state !== "ended" &&
        (call.caller_device_id === deviceId || call.callee_device_id === deviceId)
      ) {
        call.heartbeatMs.set(deviceId, Date.now());
      }
    }
  }

  private queueFor(deviceId: number): DeviceQueue {
    let queue = this.queues.get(deviceId);
    if (!queue) {
      queue = { lastSeq: 0, events: [] };
      this.queues.set(deviceId, queue);
    }
    return queue;
  }

  private pruneQueue(queue: DeviceQueue, now = Date.now()): void {
    queue.events = queue.events.filter((e) => now - e.atMs < EVENT_RETENTION_MS);
    if (queue.events.length > MAX_EVENTS_PER_DEVICE) {
      queue.events = queue.events.slice(-MAX_EVENTS_PER_DEVICE);
    }
  }

  private pushEvent(
    deviceId: number,
    type: CallEventType,
    call: InternalCall,
    fromDeviceId: number,
    signal?: CallSignal,
  ): void {
    const queue = this.queueFor(deviceId);
    const event: StoredEvent = {
      seq: ++queue.lastSeq,
      type,
      call: toPublicCall(call),
      from_device_id: fromDeviceId,
      atMs: Date.now(),
    };
    if (signal) {
      event.signal = { kind: signal.kind, payload: structuredClone(signal.payload) };
    }
    queue.events.push(event);
    this.pruneQueue(queue);
    const set = this.waiters.get(deviceId);
    if (set) {
      for (const wake of [...set]) wake();
    }
  }

  /** 结束通话：双方事件 + 只写一次通话记录（onEnded 失败不影响信令）。 */
  private endCall(
    call: InternalCall,
    endReason: string,
    eventType: CallEventType,
    fromDeviceId: number,
  ): void {
    if (call.state === "ended") return;
    const now = Date.now();
    call.state = "ended";
    call.endedMs = now;
    call.ended_at = nowLocalIso();
    call.end_reason = endReason;
    call.duration_sec = call.answeredMs !== null
      ? Math.max(0, Math.floor((now - call.answeredMs) / 1000))
      : null;
    this.pushEvent(call.caller_device_id, eventType, call, fromDeviceId);
    this.pushEvent(call.callee_device_id, eventType, call, fromDeviceId);
    if (!call.recordWritten) {
      call.recordWritten = true;
      try {
        this.onEnded?.(toPublicCall(call));
      } catch (err) {
        console.error("[calls] 通话记录写入失败:", err);
      }
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const call of [...this.calls.values()]) {
      if (call.state === "ringing" && now - call.createdMs >= this.ringTimeoutMs) {
        this.endCall(call, "timeout", "timeout", call.caller_device_id);
      } else if (call.state === "active") {
        // 挂着长轮询的设备视为在线，心跳按现在算
        for (const deviceId of [call.caller_device_id, call.callee_device_id]) {
          if (this.waiters.get(deviceId)?.size) {
            call.heartbeatMs.set(deviceId, now);
          }
        }
        for (const deviceId of [call.caller_device_id, call.callee_device_id]) {
          const last = call.heartbeatMs.get(deviceId) ?? call.createdMs;
          if (now - last >= this.heartbeatTimeoutMs) {
            this.endCall(call, "heartbeat_timeout", "ended", deviceId);
            break;
          }
        }
      }
      if (
        call.state === "ended" &&
        call.endedMs !== null &&
        now - call.endedMs >= ENDED_CALL_RETENTION_MS
      ) {
        this.calls.delete(call.id);
      }
    }
    for (const queue of this.queues.values()) this.pruneQueue(queue, now);
  }
}
