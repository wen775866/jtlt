/**
 * 中国农历（阴历）与公历互转：纯算法、无依赖，覆盖 1900–2100 年。
 *
 * 数据表为通行的农历编码表：每年一个数，低 4 位是闰月月份（0 = 无闰月），
 * 第 16 位起往下 12 位依次表示正月到腊月大小（1 = 大月 30 天，0 = 小月 29 天），
 * 闰月大小看第 16 位（0x10000）。基准日：公历 1900-01-31 = 农历 1900 年正月初一。
 *
 * 约定（与提醒 repeat 的 lunar:MM-DD 一致）：闰月不区分——按农历月日找公历日期时
 * 一律取非闰的那个月；目标日超过当月天数（小月没有三十）时取当月最后一天。
 */

const LUNAR_INFO: number[] = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2,
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970,
  0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557,
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0,
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0,
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6,
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570,
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0,
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5,
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530,
  0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0,
  0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
  0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4,
  0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
  0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160,
  0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252,
  0x0d520,
];

export const LUNAR_MIN_YEAR = 1900;
export const LUNAR_MAX_YEAR = 2100;

const BASE_UTC = Date.UTC(1900, 0, 31); // 公历 1900-01-31 = 农历 1900 正月初一
const DAY_MS = 86_400_000;

function infoOf(year: number): number {
  return LUNAR_INFO[year - LUNAR_MIN_YEAR];
}

/** 该农历年的闰月月份（1–12），无闰月返回 0。 */
export function lunarLeapMonth(year: number): number {
  if (year < LUNAR_MIN_YEAR || year > LUNAR_MAX_YEAR) return 0;
  return infoOf(year) & 0xf;
}

/** 闰月天数（无闰月返回 0）。 */
function lunarLeapDays(year: number): number {
  if (lunarLeapMonth(year) === 0) return 0;
  return infoOf(year) & 0x10000 ? 30 : 29;
}

/** 农历某月（非闰月）天数：大月 30、小月 29。 */
export function lunarMonthDays(year: number, month: number): number {
  if (year < LUNAR_MIN_YEAR || year > LUNAR_MAX_YEAR || month < 1 || month > 12) return 0;
  return infoOf(year) & (0x10000 >> month) ? 30 : 29;
}

/** 农历整年天数（含闰月）。 */
function lunarYearDays(year: number): number {
  let sum = 348; // 12 个小月
  const info = infoOf(year);
  for (let bit = 0x8000; bit > 0x8; bit >>= 1) {
    if (info & bit) sum += 1;
  }
  return sum + lunarLeapDays(year);
}

export interface LunarDate {
  year: number;
  month: number; // 1–12
  day: number; // 1–30
  isLeap: boolean;
}

/**
 * 农历转公历：返回本地时区当天 0 点的 Date。
 * 闰月不区分时传 isLeap=false（默认）取非闰月；day 超过当月天数时
 * 取当月最后一天（小月缺三十取二十九）。年份超出 1900–2100 返回 null。
 */
export function lunarToSolar(
  year: number,
  month: number,
  day: number,
  isLeap = false,
): Date | null {
  if (year < LUNAR_MIN_YEAR || year > LUNAR_MAX_YEAR) return null;
  if (month < 1 || month > 12 || day < 1 || day > 30) return null;
  const leap = lunarLeapMonth(year);
  if (isLeap && leap !== month) return null;
  let offset = 0;
  for (let y = LUNAR_MIN_YEAR; y < year; y++) offset += lunarYearDays(y);
  for (let m = 1; m < month; m++) {
    offset += lunarMonthDays(year, m);
    if (leap === m) offset += lunarLeapDays(year);
  }
  if (isLeap) offset += lunarMonthDays(year, month);
  const monthDays = isLeap ? lunarLeapDays(year) : lunarMonthDays(year, month);
  offset += Math.min(day, monthDays) - 1;
  const utc = new Date(BASE_UTC + offset * DAY_MS);
  return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
}

/** 公历转农历（按本地日期）。超出支持范围返回 null。 */
export function solarToLunar(date: Date): LunarDate | null {
  const utc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  let offset = Math.round((utc - BASE_UTC) / DAY_MS);
  if (offset < 0) return null;
  let year = LUNAR_MIN_YEAR;
  while (year <= LUNAR_MAX_YEAR) {
    const days = lunarYearDays(year);
    if (offset < days) break;
    offset -= days;
    year++;
  }
  if (year > LUNAR_MAX_YEAR) return null;
  const leap = lunarLeapMonth(year);
  let month = 1;
  let isLeap = false;
  for (;;) {
    const days = isLeap ? lunarLeapDays(year) : lunarMonthDays(year, month);
    if (offset < days) break;
    offset -= days;
    if (!isLeap && leap === month) {
      isLeap = true;
    } else {
      isLeap = false;
      month++;
    }
    if (month > 12) return null;
  }
  return { year, month, day: offset + 1, isLeap };
}

/**
 * 下一次农历 month 月 day 日（非闰月、小月缺日取最后一天）在公历的日期，
 * 带上 hour:minute；结果严格晚于 now。超出支持范围返回 null。
 */
export function nextLunarTrigger(
  month: number,
  day: number,
  hour: number,
  minute: number,
  now: Date,
): Date | null {
  const startYear = solarToLunar(now)?.year ?? now.getFullYear();
  for (let y = Math.max(LUNAR_MIN_YEAR, startYear - 1); y <= LUNAR_MAX_YEAR; y++) {
    const d = lunarToSolar(y, month, day);
    if (!d) continue;
    d.setHours(hour, minute, 0, 0);
    if (d > now) return d;
  }
  return null;
}

/**
 * 从某个农历年份之后找下一次农历 month 月 day 日（严格晚于 after，
 * 保留 after 的时分秒），供重复提醒 complete 推进用。
 */
export function lunarTriggerAfterYear(
  afterLunarYear: number,
  month: number,
  day: number,
  after: Date,
): Date | null {
  for (let y = Math.max(LUNAR_MIN_YEAR, afterLunarYear + 1); y <= LUNAR_MAX_YEAR; y++) {
    const d = lunarToSolar(y, month, day);
    if (!d) continue;
    d.setHours(after.getHours(), after.getMinutes(), after.getSeconds(), 0);
    if (d > after) return d;
  }
  return null;
}
