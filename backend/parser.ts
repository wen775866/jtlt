/** 提醒规则解析器：纯规则，不依赖大模型。时间不明确或互相冲突时反问，绝不瞎猜。 */
import { nextLunarTrigger } from "./lunar.ts";

const CN: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18,
  十九: 19, 二十: 20, 二十一: 21, 二十二: 22, 二十三: 23, 二十四: 24, 二十五: 25,
  二十六: 26, 二十七: 27, 二十八: 28, 二十九: 29, 三十: 30, 三十一: 31,
  廿一: 21, 廿二: 22, 廿三: 23, 廿四: 24, 廿五: 25, 廿六: 26, 廿七: 27, 廿八: 28, 廿九: 29,
  卅: 30,
};

const MEMBERS = ["妈妈", "爸爸", "奶奶", "爷爷", "孩子", "全家", "我"];
const WEEKDAY: Record<string, number> = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };
const NUM_TOKEN = String.raw`(?:\d+|[零一二两三四五六七八九十廿卅]+)`;
const LUNAR_DAY_TOKEN = String.raw`(?:初[一二三四五六七八九十]|廿[一二三四五六七八九]|\d+|[一二三四五六七八九十]+)`;

export interface ParseResult {
  action: "create" | "postpone" | "cancel" | "ask_time" | "not_reminder";
  target: string;
  matter: string;
  trigger_at: string | null;
  repeat: string | null;
  /** 提前提醒分钟数（「提前X分钟/小时/天」），无则 0。 */
  advance_minutes: number;
  /** 重复截止（「到…为止/截止到…」），本地 ISO（截止日 23:59:59），无则 null。 */
  repeat_until: string | null;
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

/** 农历日：初一–初十、十一–三十、廿一–廿九。 */
function lunarDayNum(s: string | undefined): number | null {
  if (!s) return null;
  if (s.startsWith("初")) {
    const n = toNum(s.slice(1));
    return n !== null && n >= 1 && n <= 10 ? n : null;
  }
  return toNum(s);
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

/**
 * 目标只认紧跟「提醒」后的人名（可带「一下」）：
 * 「提醒我给妈妈打电话」目标是我，不是妈妈；没紧跟人名时默认我。
 */
function targetOf(s: string): string {
  const m = s.match(new RegExp(`提醒(?:一下)?(${MEMBERS.join("|")})`));
  return m ? m[1] : "我";
}

/** 「提前X分钟/小时/天」→ advance_minutes，并从文本里摘掉，避免干扰触发时间解析。 */
function extractAdvance(s: string): { advance: number; cleaned: string } {
  const re = new RegExp(`提前\\s*(半|${NUM_TOKEN})\\s*(分钟|小时|天)`, "g");
  let advance = 0;
  let first = true;
  const cleaned = s.replace(re, (_whole, num: string, unit: string) => {
    if (first) {
      first = false;
      const n = num === "半" ? 0.5 : toNum(num);
      if (n !== null && n > 0) {
        const per = unit === "分钟" ? 1 : unit === "小时" ? 60 : 1440;
        advance = Math.round(n * per);
      }
    }
    return "";
  });
  return { advance, cleaned };
}

/**
 * 「到YYYY年M月D日为止 / 截止到…」→ repeat_until（截止日当天 23:59:59，
 * 当天那一期仍算数），并从文本里摘掉，避免被当成触发日期。
 * 裸「到」必须带「为止」才算截止（「到3月5号提醒我」是触发日期不是截止）。
 */
function extractUntil(
  s: string,
  now: Date,
): { until: string | null; cleaned: string; invalid: boolean } {
  const patterns: Array<{ re: RegExp; hasYear: boolean }> = [
    { re: new RegExp(`(?:截止到|截至)\\s*(\\d{4})年(${NUM_TOKEN})月(${NUM_TOKEN})[日号](?:为止)?`), hasYear: true },
    { re: /(?:截止到|截至)\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:为止)?/, hasYear: true },
    { re: new RegExp(`到\\s*(\\d{4})年(${NUM_TOKEN})月(${NUM_TOKEN})[日号]为止`), hasYear: true },
    { re: /到\s*(\d{4})-(\d{1,2})-(\d{1,2})为止/, hasYear: true },
    { re: new RegExp(`(?:截止到|截至)\\s*(${NUM_TOKEN})月(${NUM_TOKEN})[日号](?:为止)?`), hasYear: false },
    { re: new RegExp(`到\\s*(${NUM_TOKEN})月(${NUM_TOKEN})[日号]为止`), hasYear: false },
  ];
  for (const { re, hasYear } of patterns) {
    const m = s.match(re);
    if (!m) continue;
    const month = toNum(hasYear ? m[2] : m[1]);
    const day = toNum(hasYear ? m[3] : m[2]);
    if (month === null || day === null || month < 1 || month > 12 || day < 1 || day > 31) {
      return { until: null, cleaned: s, invalid: true };
    }
    let year = hasYear ? Number.parseInt(m[1], 10) : now.getFullYear();
    if (day > daysInMonth(year, month - 1)) {
      // 无年份的 2 月 29 日在平年顺延到下一个闰年；带年份的假日期直接反问
      if (hasYear) return { until: null, cleaned: s, invalid: true };
      let ok = false;
      for (let i = 0; i < 4; i++) {
        year += 1;
        if (day <= daysInMonth(year, month - 1)) { ok = true; break; }
      }
      if (!ok) return { until: null, cleaned: s, invalid: true };
    }
    if (!hasYear) {
      const end = new Date(year, month - 1, day, 23, 59, 59);
      if (end < now) year += 1;
    }
    const until = `${year}-${pad2(month)}-${pad2(day)}T23:59:59`;
    return { until, cleaned: s.replace(re, ""), invalid: false };
  }
  return { until: null, cleaned: s, invalid: false };
}

interface Clock {
  hour: number;
  minute: number;
  /** 晚上12点 = 次日 0 点，日期要多加一天。 */
  extraDays: number;
}

/** 时段换算：晚上12点=次日0点、凌晨12点=0点、中午/下午12点=12点。非法返回 null。 */
function adjustClock(
  period: string | undefined,
  h: number,
  minute: number,
): Clock | null {
  if (minute < 0 || minute > 59 || h < 0) return null;
  if (!period) {
    return h <= 23 ? { hour: h, minute, extraDays: 0 } : null;
  }
  if (h > 12) return null;
  switch (period) {
    case "凌晨":
      return { hour: h === 12 ? 0 : h, minute, extraDays: 0 };
    case "早上":
    case "上午":
      return { hour: h, minute, extraDays: 0 };
    case "中午":
      // 中午11点=11、中午12点=12、中午1点=13
      return { hour: h >= 1 && h <= 3 ? h + 12 : h, minute, extraDays: 0 };
    case "下午":
      return { hour: h === 12 ? 12 : h + 12, minute, extraDays: 0 };
    case "晚上":
    case "今晚":
    case "明晚":
      return h === 12
        ? { hour: 0, minute, extraDays: 1 }
        : { hour: h + 12, minute, extraDays: 0 };
    default:
      return null;
  }
}

const CLOCK_RE = new RegExp(
  `(早上|上午|中午|下午|晚上|凌晨|今晚|明晚)?\\s*(${NUM_TOKEN})点(半|一刻|三刻|(${NUM_TOKEN})分?)?`,
  "g",
);
const CLOCK_COLON_RE = /(\d{1,2})[:：](\d{2})/g;

/** 找全部钟点：返回合法钟点列表与是否有非法钟点（25点、下午13点等）。 */
function findClocks(s: string): { clocks: Clock[]; invalid: boolean } {
  const found: Array<{ index: number; clock: Clock | null }> = [];
  for (const m of s.matchAll(CLOCK_RE)) {
    const h = toNum(m[2]);
    let minute: number | null;
    if (m[3] === "半") minute = 30;
    else if (m[3] === "一刻") minute = 15;
    else if (m[3] === "三刻") minute = 45;
    else if (m[4] !== undefined) minute = toNum(m[4]);
    else minute = 0;
    found.push({
      index: m.index,
      clock: h === null || minute === null ? null : adjustClock(m[1], h, minute),
    });
  }
  for (const m of s.matchAll(CLOCK_COLON_RE)) {
    const h = Number.parseInt(m[1], 10);
    const minute = Number.parseInt(m[2], 10);
    found.push({
      index: m.index,
      clock: h <= 23 && minute <= 59 ? { hour: h, minute, extraDays: 0 } : null,
    });
  }
  found.sort((a, b) => a.index - b.index);
  return {
    clocks: found.flatMap((f) => (f.clock ? [f.clock] : [])),
    invalid: found.some((f) => f.clock === null),
  };
}

/** 从事项文本里摘掉时间/重复/提前/截止等指令短语，剩下的就是要提醒的事。 */
function cleanMatter(text: string): string {
  let m = text;
  m = m.replace(new RegExp(`提前\\s*(半|${NUM_TOKEN})\\s*(分钟|小时|天)`, "g"), "");
  m = m.replace(/(?:截止到|截至|到)\s*(?:\d{4}年)?(?:\d+|[零一二两三四五六七八九十]+)月(?:\d+|[零一二两三四五六七八九十]+)[日号](?:为止)?/g, "");
  m = m.replace(/(?:截止到|截至|到)\s*\d{4}-\d{1,2}-\d{1,2}(?:为止)?/g, "");
  m = m.replace(new RegExp(`(?:每年)?农历\\s*${NUM_TOKEN}月\\s*${LUNAR_DAY_TOKEN}[日号]?`, "g"), "");
  m = m.replace(new RegExp(`(?:每年)?(?:正月|腊月|冬月)\\s*${LUNAR_DAY_TOKEN}[日号]?`, "g"), "");
  m = m.replace(new RegExp(`每年\\s*${NUM_TOKEN}月\\s*${NUM_TOKEN}[日号]`, "g"), "");
  m = m.replace(/每(?:天|一天)/g, "");
  m = m.replace(/每(?:周|星期|礼拜)[一二三四五六日天]/g, "");
  m = m.replace(new RegExp(`每月\\s*${NUM_TOKEN}号`, "g"), "");
  m = m.replace(new RegExp(`下个月\\s*${NUM_TOKEN}号`, "g"), "");
  m = m.replace(new RegExp(`\\d{4}年${NUM_TOKEN}月${NUM_TOKEN}[日号]`, "g"), "");
  m = m.replace(new RegExp(`${NUM_TOKEN}月${NUM_TOKEN}[日号]`, "g"), "");
  m = m.replace(/(?:下周|下星期|下礼拜|这周|这星期|本周|周|星期|礼拜)[一二三四五六日天]/g, "");
  m = m.replace(new RegExp(`(半|${NUM_TOKEN})(分钟|小时|天)后`, "g"), "");
  m = m.replace(CLOCK_RE, "");
  m = m.replace(CLOCK_COLON_RE, "");
  // 开头的日期/时段词反复剥掉（「明天早上吃药」→「吃药」）
  let prev = "";
  while (prev !== m) {
    prev = m;
    m = m.replace(/^[，。、：: ]+/, "");
    m = m.replace(/^(大后天|后天|明天|明晚|今天|今晚|早上|上午|中午|下午|晚上|凌晨)/, "");
  }
  // 尾部的日期/时段词也剥掉（「给妈妈打电话明天」→「给妈妈打电话」）
  prev = "";
  while (prev !== m) {
    prev = m;
    m = m.replace(/[，。、：: ]+$/, "");
    m = m.replace(/(大后天|后天|明天|明晚|今天|今晚|早上|上午|中午|下午|晚上|凌晨)$/, "");
  }
  m = m.replace(/^[，。、：: ]+|[，。、：: ]+$/g, "");
  return m;
}

function matterOf(s: string, target: string): string {
  const idx = s.indexOf("提醒");
  if (idx >= 0) {
    let after = s.slice(idx + 2).replace(/^一下/, "");
    if (after.startsWith(target)) after = after.slice(target.length);
    const cleaned = cleanMatter(after).replace(/^的/, "");
    if (cleaned) return cleaned;
  }
  const whole = cleanMatter(s.replace(new RegExp(`提醒(?:一下)?(${MEMBERS.join("|")})?`), ""));
  return whole || s;
}

/** 校验公历月日是否真实存在（2月29日算存在、2月30日/4月31日不存在）。 */
function validMonthDay(month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const maxDay = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= maxDay;
}

export function parseReminderText(text: string, nowInput?: Date): ParseResult {
  const now = nowInput ? new Date(nowInput.getTime()) : new Date();
  const s = text.trim();
  const target = targetOf(s);
  const base: Omit<ParseResult, "action"> = {
    target,
    matter: matterOf(s, target),
    trigger_at: null,
    repeat: null,
    advance_minutes: 0,
    repeat_until: null,
    need_confirm: true,
    question: null,
    raw: s,
  };
  const ask = (question: string): ParseResult => ({ ...base, action: "ask_time", question });
  const create = (trigger: Date, repeat: string | null = null): ParseResult => ({
    ...base,
    action: "create",
    trigger_at: toLocalIso(trigger),
    repeat,
  });

  if (s.includes("取消") && s.includes("提醒")) {
    const kw = s.replace(/取消|的?提醒/g, "").trim();
    return { ...base, action: "cancel", keyword: kw, need_confirm: true };
  }

  if (s.includes("推迟") || s.includes("延后")) {
    const m = s.match(new RegExp(`(?:推迟|延后)(半|${NUM_TOKEN})(分钟|小时|天)`));
    if (m) {
      const n = m[1] === "半" ? 0.5 : toNum(m[1]);
      if (n === null || n <= 0) {
        return ask("推迟多久？比如推迟半小时、10分钟或1天。");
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
    return ask("推迟到什么时候？比如推迟半小时、今晚或明天早上。");
  }

  if (!s.includes("提醒")) {
    return { ...base, action: "not_reminder", need_confirm: false };
  }

  // 先摘掉「提前X」与「截止到…」：它们不是触发时间，留着会干扰钟点/日期识别
  const adv = extractAdvance(s);
  base.advance_minutes = adv.advance;
  const until = extractUntil(adv.cleaned, now);
  if (until.invalid) {
    return ask("截止日期不太对，请再说一次到哪年哪月哪日为止。");
  }
  base.repeat_until = until.until;
  const w = until.cleaned;

  const { clocks, invalid: clockInvalid } = findClocks(w);
  if (clockInvalid) {
    return ask("这个时间不太对，请再说一次具体几点几分提醒。");
  }
  if (clocks.length > 1) {
    return ask("你说了两个时间，到底几点提醒？请只说一个时间。");
  }
  const clock = clocks[0] ?? null;
  const hour = clock?.hour ?? null;
  const minute = clock?.minute ?? null;
  const extraDays = clock?.extraDays ?? 0;

  // 日期词冲突：「明天后天」这类同时说两个日期，反问不瞎猜
  const dayWords: Array<[string, number]> = [
    ["大后天", 3], ["后天", 2], ["明天", 1], ["明晚", 1], ["今天", 0], ["今晚", 0],
  ];
  const offsets = new Set<number>();
  for (const [word, offset] of dayWords) {
    if (w.includes(word)) offsets.add(offset);
  }
  if (offsets.size > 1) {
    return ask("你说了两个日期，到底哪天提醒？请只说一个日期。");
  }
  const dayOffset = offsets.size === 1 ? [...offsets][0] : null;

  // 相对时间
  const rel = w.match(new RegExp(`(半|${NUM_TOKEN})(分钟|小时|天)后`));
  if (rel) {
    if (clock || dayOffset !== null) {
      return ask("你同时说了相对时间和具体时间，到底什么时候提醒？请只说一个。");
    }
    const n = rel[1] === "半" ? 0.5 : toNum(rel[1]);
    if (n === null || n <= 0) {
      return ask("多久后提醒？比如半小时后、10分钟后或2小时后。");
    }
    const per = rel[2] === "分钟" ? 60_000 : rel[2] === "小时" ? 3_600_000 : 86_400_000;
    return create(new Date(now.getTime() + n * per));
  }

  const atTime = (d: Date, h: number, min: number): Date => {
    const t = new Date(d.getTime());
    t.setHours(h, min, 0, 0);
    if (extraDays) t.setDate(t.getDate() + extraDays);
    return t;
  };

  // 农历每年：农历M月D号 / 每年农历… / 正月·腊月·冬月 / M月初一…三十
  const lunarMonthNames: Record<string, number> = { 正月: 1, 冬月: 11, 腊月: 12 };
  const lunarPatterns: Array<{ re: RegExp; monthOf: (m: RegExpMatchArray) => number | null; dayIdx: number }> = [
    {
      re: new RegExp(`(?:每年)?农历\\s*(${NUM_TOKEN})月\\s*(${LUNAR_DAY_TOKEN})[日号]?`),
      monthOf: (m) => toNum(m[1]),
      dayIdx: 2,
    },
    {
      re: new RegExp(`(?:每年)?(正月|冬月|腊月)\\s*(${LUNAR_DAY_TOKEN})[日号]?`),
      monthOf: (m) => lunarMonthNames[m[1]],
      dayIdx: 2,
    },
    {
      re: new RegExp(`(?:每年)?(${NUM_TOKEN})月\\s*(初[一二三四五六七八九十]|廿[一二三四五六七八九])[日号]?`),
      monthOf: (m) => toNum(m[1]),
      dayIdx: 2,
    },
  ];
  for (const { re, monthOf, dayIdx } of lunarPatterns) {
    const m = w.match(re);
    if (!m) continue;
    const month = monthOf(m);
    const day = lunarDayNum(m[dayIdx]);
    if (month === null || day === null || month < 1 || month > 12 || day < 1 || day > 30) {
      return ask("农历日期不太对，请再说一次农历几月几号提醒。");
    }
    const trigger = nextLunarTrigger(month, day, hour ?? 9, minute ?? 0, now);
    if (!trigger) return ask("这个农历日期算不出来，请换个日期再说。");
    if (extraDays) trigger.setDate(trigger.getDate() + extraDays);
    return create(trigger, `lunar:${pad2(month)}-${pad2(day)}`);
  }

  // 每年M月D号（公历）
  const yearly = w.match(new RegExp(`每年\\s*(${NUM_TOKEN})月\\s*(${NUM_TOKEN})[日号]`));
  if (yearly) {
    const month = toNum(yearly[1]);
    const day = toNum(yearly[2]);
    if (month === null || day === null || !validMonthDay(month, day)) {
      return ask("这个日期不太对，每年几月几号提醒？");
    }
    for (let y = now.getFullYear(); y <= now.getFullYear() + 1; y++) {
      const t = atTime(
        new Date(y, month - 1, Math.min(day, daysInMonth(y, month - 1))),
        hour ?? 9, minute ?? 0,
      );
      if (t > now) return create(t, `yearly:${pad2(month)}-${pad2(day)}`);
    }
    return ask("这个日期算不出来，请换个日期再说。");
  }

  // 重复：每天 / 每周X / 每月X号
  if (/每(?:天|一天)/.test(w)) {
    if (hour === null || minute === null) {
      return ask("每天几点提醒？");
    }
    let t = atTime(now, hour, minute);
    if (t <= now) {
      t = new Date(t.getTime());
      t.setDate(t.getDate() + 1);
    }
    return create(t, "daily");
  }

  const wk = w.match(/每(?:周|星期|礼拜)([一二三四五六日天])/);
  if (wk) {
    const days = (WEEKDAY[wk[1]] - pyWeekday(now) + 7) % 7;
    const baseDay = new Date(now.getTime());
    baseDay.setDate(baseDay.getDate() + days);
    let t = atTime(baseDay, hour ?? 9, minute ?? 0);
    if (t <= now) {
      t = new Date(t.getTime());
      t.setDate(t.getDate() + 7);
    }
    return create(t, "weekly");
  }

  const mo = w.match(new RegExp(`每月\\s*(${NUM_TOKEN})号`));
  if (mo) {
    const day = toNum(mo[1]);
    if (day === null || day < 1 || day > 31) {
      return ask("每月几号提醒？（1 到 31 号）");
    }
    let y = now.getFullYear();
    let m0 = now.getMonth();
    let t = atTime(new Date(y, m0, Math.min(day, daysInMonth(y, m0))), hour ?? 9, minute ?? 0);
    if (t <= now) {
      m0 += 1;
      if (m0 > 11) {
        m0 = 0;
        y += 1;
      }
      t = atTime(new Date(y, m0, Math.min(day, daysInMonth(y, m0))), hour ?? 9, minute ?? 0);
    }
    return create(t, `monthly:${day}`);
  }

  // 下个月X号
  const nm = w.match(new RegExp(`下个月\\s*(${NUM_TOKEN})号`));
  if (nm) {
    const day = toNum(nm[1]);
    if (day === null || day < 1 || day > 31) {
      return ask("下个月几号提醒？（1 到 31 号）");
    }
    let y = now.getFullYear();
    let m0 = now.getMonth() + 1;
    if (m0 > 11) {
      m0 = 0;
      y += 1;
    }
    const t = atTime(new Date(y, m0, Math.min(day, daysInMonth(y, m0))), hour ?? 9, minute ?? 0);
    return create(t);
  }

  if (w.includes("月底")) {
    return ask("月底哪一天几点提醒？比如本月最后一天早上九点。");
  }

  // 绝对日期 YYYY年M月D日
  const abs = w.match(new RegExp(`(\\d{4})年(${NUM_TOKEN})月(${NUM_TOKEN})[日号]`));
  if (abs) {
    const y = Number.parseInt(abs[1], 10);
    const month = toNum(abs[2]);
    const day = toNum(abs[3]);
    if (month === null || day === null || !validMonthDay(month, day) ||
      day > daysInMonth(y, month - 1)) {
      return ask("这个日期不太对，请再说一次哪年哪月哪日提醒。");
    }
    return create(atTime(new Date(y, month - 1, day), hour ?? 9, minute ?? 0));
  }

  // M月D号：下一次该日期（今年已过则明年；2月30日这类假日期反问）
  const md = w.match(new RegExp(`(${NUM_TOKEN})月(${NUM_TOKEN})[日号]`));
  if (md) {
    const month = toNum(md[1]);
    const day = toNum(md[2]);
    if (month === null || day === null || !validMonthDay(month, day)) {
      return ask("这个日期不太对，请再说一次几月几号提醒。");
    }
    for (let y = now.getFullYear(); y <= now.getFullYear() + 4; y++) {
      if (day > daysInMonth(y, month - 1)) continue; // 2月29日跳过平年
      const t = atTime(new Date(y, month - 1, day), hour ?? 9, minute ?? 0);
      if (t > now) return create(t);
    }
    return ask("这个日期算不出来，请换个日期再说。");
  }

  // 周三 / 下周三 / 星期三（每周X 已在上面处理）
  const wd = w.match(/(下周|下星期|下礼拜|这周|这星期|本周|周|星期|礼拜)([一二三四五六日天])/);
  if (wd) {
    const targetWd = WEEKDAY[wd[2]];
    const todayWd = pyWeekday(now);
    let days: number;
    if (wd[1].startsWith("下")) {
      days = 7 - todayWd + targetWd; // 下周（周一为一周之始）的那一天
    } else if (wd[1].startsWith("这") || wd[1] === "本周") {
      days = targetWd - todayWd;
    } else {
      days = (targetWd - todayWd + 7) % 7;
    }
    const baseDay = new Date(now.getTime());
    baseDay.setDate(baseDay.getDate() + days);
    let t = atTime(baseDay, hour ?? 9, minute ?? 0);
    if (t <= now) {
      if (wd[1].startsWith("这") || wd[1] === "本周") {
        return ask("这周的这一天已经过了，改到下周同一天还是换个时间？");
      }
      if (!wd[1].startsWith("下")) {
        t = new Date(t.getTime());
        t.setDate(t.getDate() + 7);
      }
    }
    return create(t);
  }

  // 今天/明天/后天 + 可选时间
  if (dayOffset !== null) {
    let h = hour;
    let min = minute ?? 0;
    if (h === null) {
      if (w.includes("早上") || w.includes("上午")) { h = 8; min = 0; }
      else if (w.includes("晚上") || w.includes("今晚") || w.includes("明晚")) { h = 21; min = 0; }
      else if (w.includes("下午")) { h = 15; min = 0; }
      else if (w.includes("中午")) { h = 12; min = 0; }
      else {
        const names: Record<number, string> = { 0: "今天", 1: "明天", 2: "后天", 3: "大后天" };
        return ask(`${names[dayOffset]}几点提醒？`);
      }
    }
    const baseDay = new Date(now.getTime());
    baseDay.setDate(baseDay.getDate() + dayOffset);
    return create(atTime(baseDay, h, min));
  }

  if (hour !== null) {
    let t = atTime(now, hour, minute ?? 0);
    if (t <= now) {
      t = new Date(t.getTime());
      t.setDate(t.getDate() + 1);
    }
    return create(t);
  }

  // 只有时段词（「晚上提醒我吃药」）：今天该时段，已过则明天
  const periodDefaults: Array<[string, number]> = [
    ["早上", 8], ["上午", 8], ["中午", 12], ["下午", 15], ["晚上", 21],
  ];
  for (const [word, h] of periodDefaults) {
    if (!w.includes(word)) continue;
    let t = atTime(now, h, 0);
    if (t <= now) {
      t = new Date(t.getTime());
      t.setDate(t.getDate() + 1);
    }
    return create(t);
  }

  return ask("什么时候提醒？比如明天早上、半小时后、每天晚上九点。");
}
