/** 提醒规则解析器：纯规则，不依赖大模型。时间不明确时反问，绝不瞎猜。 */

const CN: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18,
  十九: 19, 二十: 20, 二十一: 21, 二十二: 22, 二十三: 23, 二十四: 24, 二十五: 25,
  二十六: 26, 二十七: 27, 二十八: 28, 二十九: 29, 三十: 30, 三十一: 31,
};

const MEMBERS = ["妈妈", "爸爸", "奶奶", "爷爷", "孩子", "全家", "我"];
const WEEKDAY: Record<string, number> = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };

export interface ParseResult {
  action: "create" | "postpone" | "cancel" | "ask_time" | "not_reminder";
  target: string;
  matter: string;
  trigger_at: string | null;
  repeat: string | null;
  need_confirm: boolean;
  question: string | null;
  raw: string;
  keyword?: string;
  delay?: Record<string, number>;
}

function toNum(s: string | undefined): number | null {
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);
  return Object.prototype.hasOwnProperty.call(CN, s) ? CN[s] : null;
}

function who(s: string): string {
  return MEMBERS.find((w) => s.includes(w)) ?? "我";
}

function matter(s: string): string {
  let m = s.replace(/.*提醒(妈妈|爸爸|奶奶|爷爷|孩子|全家|我)?/, "");
  m = m.replace(
    /^(明天|后天|今天|今晚|每天|每周.|每月.|下个月.|月底|早上|上午|中午|下午|晚上|凌晨|半小时后|\d+分钟后|\d+小时后)+/,
    "",
  );
  m = m.replace(/^[，。 ]+|[，。 ]+$/g, "");
  return m || s;
}

function adjustHour(period: string | undefined, h: number | null): number | null {
  if (h === null) return null;
  if ((period === "下午" || period === "晚上") && h < 12) return h + 12;
  if (period === "中午" && h < 12) return 12;
  return h;
}

function validTime(hour: number | null, minute: number | null): boolean {
  return hour !== null && hour >= 0 && hour <= 23 && minute !== null && minute >= 0 && minute <= 59;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toLocalIso(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(year, monthIndex0 + 1, 0).getDate();
}

function pyWeekday(d: Date): number {
  return (d.getDay() + 6) % 7; // Monday=0 ... Sunday=6
}

export function parseReminderText(text: string, nowInput?: Date): ParseResult {
  const now = nowInput ? new Date(nowInput.getTime()) : new Date();
  const s = text.trim();
  const base: Omit<ParseResult, "action"> = {
    target: who(s),
    matter: matter(s),
    trigger_at: null,
    repeat: null,
    need_confirm: true,
    question: null,
    raw: s,
  };

  if (s.includes("取消") && s.includes("提醒")) {
    const kw = s.replace(/取消|的?提醒/g, "").trim();
    return { ...base, action: "cancel", keyword: kw, need_confirm: true };
  }

  if (s.includes("推迟") || s.includes("延后")) {
    const m = s.match(/(?:推迟|延后)(半|\d+|[一二两三四五六七八九十]+)(分钟|小时|天)/);
    if (m) {
      const n = m[1] === "半" ? 0.5 : toNum(m[1]);
      if (n === null || n <= 0) {
        return { ...base, action: "ask_time", question: "推迟多久？比如推迟半小时、10分钟或1天。" };
      }
      const unitMap: Record<string, string> = { 分钟: "minutes", 小时: "hours", 天: "days" };
      return { ...base, action: "postpone", delay: { [unitMap[m[2]]]: n } };
    }
    if (s.includes("晚上") || s.includes("今晚")) {
      const t = new Date(now.getTime());
      t.setHours(21, 0, 0, 0);
      if (t <= now) t.setDate(t.getDate() + 1);
      return { ...base, action: "postpone", trigger_at: toLocalIso(t) };
    }
    if (s.includes("明天")) {
      const t = new Date(now.getTime());
      t.setDate(t.getDate() + 1);
      t.setHours(8, 0, 0, 0);
      return { ...base, action: "postpone", trigger_at: toLocalIso(t) };
    }
    return { ...base, action: "ask_time", question: "推迟到什么时候？比如推迟半小时、今晚或明天早上。" };
  }

  if (!s.includes("提醒")) {
    return { ...base, action: "not_reminder", need_confirm: false };
  }

  // 相对时间
  const rel = s.match(/(半|\d+|[一二两三四五六七八九十]+)(分钟|小时)后/);
  if (rel) {
    const n = rel[1] === "半" ? 0.5 : toNum(rel[1]);
    if (n === null || n <= 0) {
      return { ...base, action: "ask_time", question: "多久后提醒？比如半小时后、10分钟后或2小时后。" };
    }
    const ms = rel[2] === "分钟" ? n * 60_000 : n * 3_600_000;
    return { ...base, action: "create", trigger_at: toLocalIso(new Date(now.getTime() + ms)) };
  }

  const timeM = s.match(/(早上|上午|中午|下午|晚上|凌晨)?(\d+|[零一二两三四五六七八九十]+)点(半|(\d+)分)?/);
  let hour: number | null = null;
  let minute: number | null = null;
  if (timeM) {
    const parsedHour = adjustHour(timeM[1], toNum(timeM[2]));
    const parsedMinute = timeM[3] === "半" ? 30 : Number.parseInt(timeM[4] || "0", 10);
    if (!validTime(parsedHour, parsedMinute)) {
      return { ...base, action: "ask_time", question: "这个时间不太对，请再说一次具体几点几分提醒。" };
    }
    hour = parsedHour;
    minute = parsedMinute;
  }

  // 重复：每天 / 每周X / 每月X号
  if (s.includes("每天")) {
    if (hour === null || minute === null) {
      return { ...base, action: "ask_time", question: "每天几点提醒？" };
    }
    const t = new Date(now.getTime());
    t.setHours(hour, minute, 0, 0);
    if (t <= now) t.setDate(t.getDate() + 1);
    return { ...base, action: "create", trigger_at: toLocalIso(t), repeat: "daily" };
  }

  const wk = s.match(/每周([一二三四五六日天])/);
  if (wk) {
    const h = hour ?? 9;
    const min = minute ?? 0;
    const days = (WEEKDAY[wk[1]] - pyWeekday(now) + 7) % 7;
    const t = new Date(now.getTime());
    t.setDate(t.getDate() + days);
    t.setHours(h, min, 0, 0);
    if (t <= now) t.setDate(t.getDate() + 7);
    return { ...base, action: "create", trigger_at: toLocalIso(t), repeat: "weekly" };
  }

  const mo = s.match(/每月(\d+|[一二两三四五六七八九十]+)号/);
  if (mo) {
    const day = toNum(mo[1]);
    if (day === null || day < 1 || day > 31) {
      return { ...base, action: "ask_time", question: "每月几号提醒？（1 到 31 号）" };
    }
    const h = hour ?? 9;
    const min = minute ?? 0;
    let y = now.getFullYear();
    let m0 = now.getMonth();
    let last = daysInMonth(y, m0);
    let t = new Date(y, m0, Math.min(day, last), h, min, 0, 0);
    if (t <= now) {
      m0 += 1;
      if (m0 > 11) {
        m0 = 0;
        y += 1;
      }
      last = daysInMonth(y, m0);
      t = new Date(y, m0, Math.min(day, last), h, min, 0, 0);
    }
    return { ...base, action: "create", trigger_at: toLocalIso(t), repeat: `monthly:${day}` };
  }

  // 日期 + 可选时间
  let dayOffset: number | null = null;
  if (s.includes("后天")) dayOffset = 2;
  else if (s.includes("明天")) dayOffset = 1;
  else if (s.includes("今天") || s.includes("今晚")) dayOffset = 0;

  const nm = s.match(/下个月(\d+|[一二两三四五六七八九十]+)号/);
  if (nm) {
    const day = toNum(nm[1]);
    if (day === null || day < 1 || day > 31) {
      return { ...base, action: "ask_time", question: "下个月几号提醒？（1 到 31 号）" };
    }
    let y = now.getFullYear();
    let m0 = now.getMonth() + 1;
    if (m0 > 11) {
      m0 = 0;
      y += 1;
    }
    const last = daysInMonth(y, m0);
    const t = new Date(y, m0, Math.min(day, last), hour ?? 9, minute ?? 0, 0, 0);
    return { ...base, action: "create", trigger_at: toLocalIso(t) };
  }

  if (s.includes("月底")) {
    return { ...base, action: "ask_time", question: "月底哪一天几点提醒？比如本月最后一天早上九点。" };
  }

  if (dayOffset !== null) {
    let h = hour;
    let min = minute ?? 0;
    if (h === null) {
      if (s.includes("早上") || s.includes("上午")) { h = 8; min = 0; }
      else if (s.includes("晚上") || s.includes("今晚")) { h = 21; min = 0; }
      else if (s.includes("下午")) { h = 15; min = 0; }
      else if (s.includes("中午")) { h = 12; min = 0; }
      else {
        const names: Record<number, string> = { 0: "今天", 1: "明天", 2: "后天" };
        return { ...base, action: "ask_time", question: `${names[dayOffset]}几点提醒？` };
      }
    }
    const t = new Date(now.getTime());
    t.setDate(t.getDate() + dayOffset);
    t.setHours(h, min, 0, 0);
    return { ...base, action: "create", trigger_at: toLocalIso(t) };
  }

  if (hour !== null) {
    const t = new Date(now.getTime());
    t.setHours(hour, minute ?? 0, 0, 0);
    if (t <= now) t.setDate(t.getDate() + 1);
    return { ...base, action: "create", trigger_at: toLocalIso(t) };
  }

  return { ...base, action: "ask_time", question: "什么时候提醒？比如明天早上、半小时后、每天晚上九点。" };
}
