"""提醒规则解析器：纯规则，不依赖大模型。时间不明确时反问，绝不瞎猜。"""
import re
from datetime import datetime, timedelta
import calendar

CN = {"零":0,"一":1,"二":2,"两":2,"三":3,"四":4,"五":5,"六":6,"七":7,"八":8,"九":9,"十":10,
      "十一":11,"十二":12,"十三":13,"十四":14,"十五":15,"十六":16,"十七":17,"十八":18,
      "十九":19,"二十":20,"二十一":21,"二十二":22,"二十三":23,"二十四":24,"二十五":25,
      "二十六":26,"二十七":27,"二十八":28,"二十九":29,"三十":30,"三十一":31}
MEMBERS = ["妈妈","爸爸","奶奶","爷爷","孩子","全家","我"]
WEEKDAY = {"一":0,"二":1,"三":2,"四":3,"五":4,"六":5,"日":6,"天":6}

def _num(s):
    if s is None: return None
    return int(s) if s.isdigit() else CN.get(s)

def _who(s):
    return next((w for w in MEMBERS if w in s), "我")

def _matter(s):
    m = re.sub(r".*提醒(妈妈|爸爸|奶奶|爷爷|孩子|全家|我)?", "", s)
    m = re.sub(r"^(明天|后天|今天|今晚|每天|每周.|每月.|下个月.|月底|早上|上午|中午|下午|晚上|凌晨|半小时后|\d+分钟后|\d+小时后)+", "", m)
    return m.strip("，。 ") or s

def _hour(period, h):
    if h is None:
        return None
    if period in ("下午","晚上") and h < 12: h += 12
    if period == "中午" and h < 12: h = 12
    return h

def _valid_time(hour, minute):
    return hour is not None and 0 <= hour <= 23 and minute is not None and 0 <= minute <= 59

def parse(text, now=None):
    """返回 dict: action=create/postpone/cancel/ask_time/not_reminder"""
    now = now or datetime.now()
    s = text.strip()
    who = _who(s)
    base = {"target": who, "matter": _matter(s), "trigger_at": None,
            "repeat": None, "need_confirm": True, "question": None, "raw": s}

    if "取消" in s and "提醒" in s:
        kw = re.sub(r"取消|的?提醒", "", s).strip()
        return {**base, "action": "cancel", "keyword": kw, "need_confirm": True}
    if "推迟" in s or "延后" in s:
        m = re.search(r"(?:推迟|延后)(半|\d+|[一二两三四五六七八九十]+)(分钟|小时|天)", s)
        if m:
            n = 0.5 if m.group(1) == "半" else _num(m.group(1))
            if n is None or n <= 0:
                return {**base, "action": "ask_time", "question": "推迟多久？比如推迟半小时、10分钟或1天。"}
            unit = {"分钟":"minutes","小时":"hours","天":"days"}[m.group(2)]
            return {**base, "action": "postpone", "delay": {unit: n}}
        if "晚上" in s or "今晚" in s:
            t = now.replace(hour=21, minute=0, second=0, microsecond=0)
            if t <= now: t += timedelta(days=1)
            return {**base, "action": "postpone", "trigger_at": t.isoformat()}
        if "明天" in s:
            t = (now + timedelta(days=1)).replace(hour=8, minute=0, second=0, microsecond=0)
            return {**base, "action": "postpone", "trigger_at": t.isoformat()}
        return {**base, "action": "ask_time", "question": "推迟到什么时候？比如推迟半小时、今晚或明天早上。"}
    if "提醒" not in s:
        return {**base, "action": "not_reminder", "need_confirm": False}

    # 相对时间
    m = re.search(r"(半|\d+|[一二两三四五六七八九十]+)(分钟|小时)后", s)
    if m:
        n = 0.5 if m.group(1) == "半" else _num(m.group(1))
        if n is None or n <= 0:
            return {**base, "action": "ask_time", "question": "多久后提醒？比如半小时后、10分钟后或2小时后。"}
        delta = timedelta(minutes=n) if m.group(2) == "分钟" else timedelta(hours=n)
        return {**base, "action": "create", "trigger_at": (now + delta).isoformat()}

    time_m = re.search(r"(早上|上午|中午|下午|晚上|凌晨)?(\d+|[零一二两三四五六七八九十]+)点(半|(\d+)分)?", s)
    hour = minute = None
    if time_m:
        parsed_hour = _hour(time_m.group(1), _num(time_m.group(2)))
        parsed_minute = 30 if time_m.group(3) == "半" else int(time_m.group(4) or 0)
        if not _valid_time(parsed_hour, parsed_minute):
            return {**base, "action": "ask_time", "question": "这个时间不太对，请再说一次具体几点几分提醒。"}
        hour, minute = parsed_hour, parsed_minute

    # 重复：每天/每周X/每月X号
    if "每天" in s:
        if hour is None:
            return {**base, "action": "ask_time", "question": "每天几点提醒？"}
        t = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if t <= now: t += timedelta(days=1)
        return {**base, "action": "create", "trigger_at": t.isoformat(), "repeat": "daily"}
    m = re.search(r"每周([一二三四五六日天])", s)
    if m:
        if hour is None: hour, minute = 9, 0
        days = (WEEKDAY[m.group(1)] - now.weekday()) % 7
        t = (now + timedelta(days=days)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        if t <= now: t += timedelta(days=7)
        return {**base, "action": "create", "trigger_at": t.isoformat(), "repeat": "weekly"}
    m = re.search(r"每月(\d+|[一二两三四五六七八九十]+)号", s)
    if m:
        day = _num(m.group(1))
        if day is None or not 1 <= day <= 31:
            return {**base, "action": "ask_time", "question": "每月几号提醒？（1 到 31 号）"}
        if hour is None: hour, minute = 9, 0
        y, mo = now.year, now.month
        last = calendar.monthrange(y, mo)[1]
        t = now.replace(day=min(day, last), hour=hour, minute=minute, second=0, microsecond=0)
        if t <= now:
            mo += 1
            if mo > 12: mo, y = 1, y + 1
            last = calendar.monthrange(y, mo)[1]
            t = t.replace(year=y, month=mo, day=min(day, last))
        return {**base, "action": "create", "trigger_at": t.isoformat(), "repeat": f"monthly:{day}"}

    # 日期 + 可选时间
    day_offset = None
    if "后天" in s: day_offset = 2
    elif "明天" in s: day_offset = 1
    elif "今天" in s or "今晚" in s: day_offset = 0
    m = re.search(r"下个月(\d+|[一二两三四五六七八九十]+)号", s)
    if m:
        day = _num(m.group(1))
        if day is None or not 1 <= day <= 31:
            return {**base, "action": "ask_time", "question": "下个月几号提醒？（1 到 31 号）"}
        y, mo = now.year, now.month + 1
        if mo > 12: mo, y = 1, y + 1
        last = calendar.monthrange(y, mo)[1]
        t = now.replace(year=y, month=mo, day=min(day, last),
                        hour=hour if hour is not None else 9,
                        minute=minute or 0, second=0, microsecond=0)
        return {**base, "action": "create", "trigger_at": t.isoformat()}
    if "月底" in s:
        return {**base, "action": "ask_time", "question": "月底哪一天几点提醒？比如本月最后一天早上九点。"}
    if day_offset is not None:
        if hour is None:
            if "早上" in s or "上午" in s: hour, minute = 8, 0
            elif "晚上" in s or "今晚" in s: hour, minute = 21, 0
            elif "下午" in s: hour, minute = 15, 0
            elif "中午" in s: hour, minute = 12, 0
            else:
                day_name = {0:"今天",1:"明天",2:"后天"}[day_offset]
                return {**base, "action": "ask_time", "question": f"{day_name}几点提醒？"}
        t = (now + timedelta(days=day_offset)).replace(hour=hour, minute=minute or 0, second=0, microsecond=0)
        return {**base, "action": "create", "trigger_at": t.isoformat()}
    if hour is not None:
        t = now.replace(hour=hour, minute=minute or 0, second=0, microsecond=0)
        if t <= now: t += timedelta(days=1)
        return {**base, "action": "create", "trigger_at": t.isoformat()}
    return {**base, "action": "ask_time", "question": "什么时候提醒？比如明天早上、半小时后、每天晚上九点。"}
