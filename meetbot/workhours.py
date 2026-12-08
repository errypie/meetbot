"""Рабочее время людей из Outlook (Exchange отдаёт его вместе с занятостью) и расчёты по нему.

Формат рабочего времени — обычный словарь, одинаковый у Exchange и тестового календаря:

    {"periods": [{"days": [0, 1, 2, 3, 4], "start": "09:00", "end": "18:00"}],   # 0 — понедельник
     "tz": {"bias": -180, "standard": {...} | None, "daylight": {...} | None}}

Время в periods — местное время человека. Пояс задан как в Windows: смещение bias в минутах
(UTC = местное + bias, у Москвы -180) и правила перехода на летнее время, а не имя вроде Europe/Moscow.
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import List, Optional, Tuple

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
Interval = Tuple[datetime, datetime]


# --- разбор ответа Exchange -------------------------------------------------------
def from_ews(view) -> Optional[dict]:
    """Рабочее время из FreeBusyView exchangelib или None, если Exchange его не прислал."""
    periods = []
    for p in getattr(view, "working_hours", None) or []:
        days = sorted({(d - 1) % 7 for d in p.weekdays or []})  # exchangelib: понедельник — 1
        if not days or p.start is None or p.end is None:
            continue
        periods.append({"days": days, "start": p.start.strftime("%H:%M"),
                        "end": "24:00" if p.end <= p.start else p.end.strftime("%H:%M")})
    tz = getattr(view, "working_hours_timezone", None)
    if not periods or tz is None:
        return None
    return {"periods": periods, "tz": {"bias": int(tz.bias or 0), "standard": _transition(tz.standard_time),
                                       "daylight": _transition(tz.daylight_time)}}


def _transition(t) -> Optional[dict]:
    if t is None or not t.iso_month:
        return None
    weekday = WEEKDAYS.index(t.weekday) if t.weekday in WEEKDAYS else 6
    return {"bias": int(t.bias or 0), "time": (t.time or time(0)).strftime("%H:%M"),
            "occurrence": int(t.occurrence or 1), "month": int(t.iso_month), "weekday": weekday}


# --- пояс ---------------------------------------------------------------------------
def utc_offset(tz: dict, when: datetime) -> int:
    """Смещение пояса от UTC в минутах (Москва: +180) в момент when."""
    std, dst = tz.get("standard"), tz.get("daylight")
    std_off = -(tz["bias"] + (std["bias"] if std else 0))
    if not std or not dst:
        return std_off
    dst_off = -(tz["bias"] + dst["bias"])
    local = when.astimezone(timezone.utc).replace(tzinfo=None) + timedelta(minutes=std_off)  # по зимнему времени
    start = _transition_at(local.year, dst)                                  # задан по зимнему времени
    end = _transition_at(local.year, std) - timedelta(minutes=dst_off - std_off)  # задан по летнему
    in_dst = start <= local < end if start < end else not end <= local < start   # южное полушарие
    return dst_off if in_dst else std_off


def _transition_at(year: int, t: dict) -> datetime:
    """N-й (5 — последний) день недели месяца в заданное время."""
    first = date(year, t["month"], 1)
    day = first + timedelta(days=(t["weekday"] - first.weekday()) % 7 + 7 * (t["occurrence"] - 1))
    while day.month != t["month"]:
        day -= timedelta(days=7)
    hours, minutes = map(int, t["time"].split(":"))
    return datetime.combine(day, time(hours, minutes))


def _to_utc(tz: dict, local: datetime) -> datetime:
    """Местное время человека (без пояса) в UTC."""
    guess = local.replace(tzinfo=timezone.utc) - timedelta(minutes=-(tz["bias"]))
    return local.replace(tzinfo=timezone.utc) - timedelta(minutes=utc_offset(tz, guess))


# --- рабочие интервалы ----------------------------------------------------------------
def intervals(wh: dict, start: datetime, end: datetime) -> List[Interval]:
    """Рабочие интервалы человека внутри [start, end) в UTC."""
    tz = wh["tz"]
    out: List[Interval] = []
    first = (start.astimezone(timezone.utc) + timedelta(minutes=utc_offset(tz, start))).date() - timedelta(days=1)
    last = (end.astimezone(timezone.utc) + timedelta(minutes=utc_offset(tz, end))).date() + timedelta(days=1)
    day = first
    while day <= last:
        for p in wh["periods"]:
            if day.weekday() not in p["days"]:
                continue
            s = _to_utc(tz, datetime.combine(day, _hm(p["start"])))
            e = _to_utc(tz, datetime.combine(day, time(0)) + timedelta(minutes=_minutes(p["end"])))
            s, e = max(s, start), min(e, end)
            if s < e:
                out.append((s, e))
        day += timedelta(days=1)
    out.sort()
    merged: List[Interval] = []
    for s, e in out:
        if merged and s <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return merged


def off_blocks(wh: dict, start: datetime, end: datetime) -> List[dict]:
    """Нерабочее время как занятые блоки — так поиск окон учитывает рабочие часы каждого участника."""
    out, cursor = [], start
    for s, e in intervals(wh, start, end):
        if s > cursor:
            out.append(_block(cursor, s))
        cursor = max(cursor, e)
    if cursor < end:
        out.append(_block(cursor, end))
    return out


def summary(wh: dict, now: Optional[datetime] = None) -> dict:
    """Для интерфейса: дни и самые ранние начало и позднее окончание, в местном времени человека."""
    periods = wh["periods"]
    return {"days": sorted({d for p in periods for d in p["days"]}),
            "start": min(p["start"] for p in periods), "end": max(p["end"] for p in periods),
            "periods": periods, "utc_offset": utc_offset(wh["tz"], now or datetime.now(timezone.utc))}


def from_settings(s: dict, offset_minutes: int) -> dict:
    """Рабочее время из настроек meetbot в том же формате (пояс — пояс сервиса)."""
    return {"periods": [{"days": list(s["work_days"]), "start": s["work_start"], "end": s["work_end"]}],
            "tz": {"bias": -offset_minutes, "standard": None, "daylight": None}}


def _block(s: datetime, e: datetime) -> dict:
    return {"start": s.astimezone(timezone.utc).isoformat(timespec="seconds"),
            "end": e.astimezone(timezone.utc).isoformat(timespec="seconds"),
            "busy_type": "NonWorking", "subject": "Нерабочее время", "location": ""}


def _minutes(value: str) -> int:
    hours, minutes = map(int, value.split(":"))
    return hours * 60 + minutes


def _hm(value: str) -> time:
    return time(*divmod(_minutes(value), 60)) if value != "24:00" else time(23, 59)
