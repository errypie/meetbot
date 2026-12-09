"""Статистика встреч для страницы «Статистика»: время на встречах, категории, дни, часы, люди, серии.

Встреча считается, если на ней есть кто-то кроме меня, она не отменена, не на весь день и занимает время
(«Занят» или «Под вопросом»). Остальное идёт в «не учтено» с причиной: записи, где я один (обед, напоминания,
блоки на работу), встречи на весь день, «Свободен», отменённые и отклонённые.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta
from typing import Dict, List, Optional, Sequence, Tuple

from . import workhours
from .slots import FREE_TYPES, local_tz, parse_iso

PERIODS = ("week", "month")
TREND_WEEKS = 8
FOCUS_MIN = 60   # окно от часа без встреч в рабочее время — фокус-время
BREAK_MIN = 30   # личная запись «Свободен» от получаса (обед) — перерыв, а не фокус
GAP_MIN = 5      # меньше пяти минут между встречами — «подряд без перерыва»
TOP = 8
REASONS = ("solo", "all_day", "free", "cancelled", "declined")
# размер встречи по числу других людей: 1 — один на один, 2–4 — до пяти человек вместе со мной
SIZES = (("1:1", 1, 1), ("3–5", 2, 4), ("6–10", 5, 9), ("11+", 10, 10 ** 6))


# --- какие записи считаются ----------------------------------------------------------
def is_solo(e: dict) -> bool:
    """Запись, где я один. people_count нет у встреч из кэша, записанного до подсчёта участников."""
    n = e.get("people_count")
    return not e.get("is_meeting") if n is None else n == 0


def reason(e: dict) -> Optional[str]:
    """Почему запись не входит в статистику; None — входит."""
    if e.get("cancelled"):
        return "cancelled"
    if e.get("my_response") == "Decline":
        return "declined"
    if e.get("all_day"):
        return "all_day"
    if is_solo(e):
        return "solo"
    if e.get("free_busy") in FREE_TYPES:
        return "free"
    return None


# --- периоды ---------------------------------------------------------------------------
def bounds(period: str, anchor: date) -> Tuple[date, date]:
    """Неделя с понедельника или календарный месяц, в который попадает anchor; конец не включается."""
    if period == "week":
        start = anchor - timedelta(days=anchor.weekday())
        return start, start + timedelta(days=7)
    if period == "month":
        start = anchor.replace(day=1)
        return start, (start + timedelta(days=32)).replace(day=1)
    raise ValueError("period: " + ", ".join(PERIODS))


def _at(d: date) -> datetime:
    return datetime.combine(d, time(0), local_tz())


def _minutes(a: datetime, b: datetime) -> int:
    return max(0, int((b - a).total_seconds() // 60))


def _overlap(a: datetime, b: datetime, c: datetime, d: datetime) -> int:
    return _minutes(max(a, c), min(b, d))


def fetch(worker, start: datetime, end: datetime, max_days: int) -> List[dict]:
    """Встречи за длинный период кусками: Exchange отдаёт за раз не больше max_days."""
    out, seen, cur = [], set(), start
    while cur < end:
        nxt = min(end, cur + timedelta(days=max_days))
        for e in worker.events(cur, nxt):
            key = (e.get("id"), e.get("start"))
            if key not in seen:
                seen.add(key)
                out.append(e)
        cur = nxt
    return out


# --- расчёт за период ------------------------------------------------------------------
def _response(e: dict) -> str:
    r = e.get("my_response") or ""
    return {"Organizer": "organizer", "Accept": "accepted", "Tentative": "tentative"}.get(r, "none")


def _org_key(e: dict) -> str:
    return (e.get("organizer") or e.get("organizer_name") or "").strip().lower()


def _focus(work: Sequence[Tuple[datetime, datetime]], busy: List[Tuple[datetime, datetime]]) -> int:
    """Сумма окон от FOCUS_MIN минут внутри рабочих интервалов, свободных от busy."""
    busy = sorted(busy)
    total = 0
    for ws, we in work:
        cur = ws
        for bs, be in busy:
            if be <= cur or bs >= we:
                continue
            if _minutes(cur, bs) >= FOCUS_MIN:
                total += _minutes(cur, bs)
            cur = max(cur, be)
            if cur >= we:
                break
        if _minutes(cur, we) >= FOCUS_MIN:
            total += _minutes(cur, we)
    return total


def summarize(events: List[dict], start: datetime, end: datetime, wh: dict, now: datetime,
              cats: Sequence[dict] = (), full: bool = True) -> dict:
    """Статистика встреч в [start, end). full=False — только итоги и минуты по категориям (для сравнения и тренда)."""
    tz = local_tz()
    counted, excluded, breaks, days_off = [], [], [], set()
    for e in events:
        try:
            s, en = parse_iso(e["start"]).astimezone(tz), parse_iso(e["end"]).astimezone(tz)
        except (KeyError, TypeError, ValueError):
            continue
        s, en = max(s, start), min(en, end)
        if en <= s:
            continue
        why = reason(e)
        if e.get("all_day") and e.get("free_busy") == "OOF" and why != "cancelled":
            d = s.date()
            while _at(d) < en:
                days_off.add(d)
                d += timedelta(days=1)
        if why is None:
            counted.append((e, s, en))
        else:
            excluded.append((why, e, s, en))
            if why == "solo" and e.get("free_busy") in ("Free", "OOF") and _minutes(s, en) >= BREAK_MIN:
                breaks.append((s, en))
    counted.sort(key=lambda x: (x[1], x[2]))
    work = [(a.astimezone(tz), b.astimezone(tz)) for a, b in workhours.intervals(wh, start, end)]
    work = [(a, b) for a, b in work if a.date() not in days_off]
    work_min = sum(_minutes(a, b) for a, b in work)

    minutes = sum(_minutes(s, en) for _, s, en in counted)
    by_cat: Dict[str, dict] = {}
    for e, s, en in counted:
        c = by_cat.setdefault(e.get("category") or "", {"count": 0, "minutes": 0, "color": e.get("color")})
        c["count"] += 1
        c["minutes"] += _minutes(s, en)
    totals = {
        "count": len(counted), "minutes": minutes, "work_minutes": work_min,
        "load_pct": round(minutes * 100 / work_min) if work_min else None,
        "focus_minutes": _focus(work, [(s, en) for _, s, en in counted] + breaks),
        "avg_minutes": round(minutes / len(counted)) if counted else 0,
    }
    if not full:
        return {"totals": totals, "categories": {k: v["minutes"] for k, v in by_cat.items()}}

    # подряд без перерыва и пересечения — по дням
    b2b = overlaps = 0
    per_day: Dict[date, list] = defaultdict(list)
    for item in counted:
        per_day[item[1].date()].append(item)
    for items in per_day.values():
        last = None
        for _, s, en in items:
            if last is not None:
                gap = (s - last).total_seconds() / 60
                if gap < 0:
                    overlaps += 1
                elif gap <= GAP_MIN:
                    b2b += 1
            last = en if last is None else max(last, en)
    outside = sum(_minutes(s, en) - sum(_overlap(s, en, a, b) for a, b in work) for _, s, en in counted)
    totals.update(
        back_to_back=b2b, overlaps=overlaps, outside_minutes=outside, days_off=len(days_off),
        upcoming_minutes=sum(_minutes(max(s, now), en) for _, s, en in counted if en > now),
        recurring_minutes=sum(_minutes(s, en) for e, s, en in counted if e.get("recurring")),
        organized_minutes=sum(_minutes(s, en) for e, s, en in counted if e.get("my_response") == "Organizer"),
        organized_count=sum(1 for e, _, _ in counted if e.get("my_response") == "Organizer"),
    )

    # категории: порядок и цвет — из настроек, «без категории» — последней
    order = {c["name"]: i for i, c in enumerate(cats)}
    colors = {c["name"]: c.get("color") for c in cats}
    categories = [{"name": k or None, "color": colors.get(k) or v["color"], "count": v["count"], "minutes": v["minutes"],
                   "share_pct": round(v["minutes"] * 100 / minutes) if minutes else 0}
                  for k, v in by_cat.items()]
    categories.sort(key=lambda c: (c["name"] is None, -c["minutes"], order.get(c["name"] or "", 99)))

    # дни: рабочие и те, где были встречи
    work_days = {d for p in wh["periods"] for d in p["days"]}
    day_work: Dict[date, int] = defaultdict(int)
    for a, b in work:
        day_work[a.date()] += _minutes(a, b)
    days = []
    d = start.date()
    while _at(d) < end:
        items = per_day.get(d, [])
        if d.weekday() in work_days or items:
            cat_min: Dict[str, int] = defaultdict(int)
            for e, s, en in items:
                cat_min[e.get("category") or ""] += _minutes(s, en)
            days.append({"date": d.isoformat(), "weekday": d.weekday(), "count": len(items),
                         "minutes": sum(cat_min.values()), "work_minutes": day_work.get(d, 0),
                         "off": d in days_off, "categories": dict(cat_min)})
        d += timedelta(days=1)

    # тепловая карта: день недели × час
    hours = [int(p["start"][:2]) for p in wh["periods"]] + [int(p["end"][:2]) - (p["end"][3:] == "00")
                                                           for p in wh["periods"]]
    heat: Dict[Tuple[int, int], List[int]] = defaultdict(lambda: [0, 0])
    for _, s, en in counted:
        h = s.replace(minute=0, second=0, microsecond=0)
        while h < en:
            m = _overlap(s, en, h, h + timedelta(hours=1))
            if m:
                cell = heat[(s.weekday(), h.hour)]
                cell[0] += m
                cell[1] += 1
                hours.append(h.hour)
            h += timedelta(hours=1)
    lo, hi = (min(hours), max(hours)) if hours else (9, 17)
    weekdays = sorted({wd for wd in range(7) if wd < 5 or any(k[0] == wd for k in heat)})
    heatmap = {"hours": list(range(lo, hi + 1)),
               "rows": [{"weekday": wd, "cells": [{"minutes": heat[(wd, h)][0], "count": heat[(wd, h)][1]}
                                                  if (wd, h) in heat else {"minutes": 0, "count": 0}
                                                  for h in range(lo, hi + 1)]} for wd in weekdays]}

    # с кем: организаторы, кроме меня
    orgs: Dict[str, dict] = {}
    for e, s, en in counted:
        if e.get("my_response") == "Organizer":
            continue
        key = _org_key(e)
        o = orgs.setdefault(key, {"email": e.get("organizer") or "", "name": e.get("organizer_name") or e.get("organizer")
                                  or "Без организатора", "count": 0, "minutes": 0})
        o["count"] += 1
        o["minutes"] += _minutes(s, en)
    organizers = sorted(orgs.values(), key=lambda o: (-o["minutes"], -o["count"], o["name"]))

    # повторяющиеся серии: тема + организатор
    series_map: Dict[Tuple[str, str], dict] = {}
    for e, s, en in counted:
        if not e.get("recurring"):
            continue
        key = (" ".join((e.get("subject") or "").lower().split()), _org_key(e))
        x = series_map.setdefault(key, {"subject": e.get("subject") or "(без темы)", "organizer_name":
                                        e.get("organizer_name") or e.get("organizer") or "",
                                        "mine": e.get("my_response") == "Organizer", "category": e.get("category"),
                                        "color": e.get("color"), "count": 0, "minutes": 0, "people": 0})
        x["count"] += 1
        x["minutes"] += _minutes(s, en)
        x["people"] = max(x["people"], (e.get("people_count") or 0) + 1)
    series = sorted(series_map.values(), key=lambda x: (-x["minutes"], x["subject"]))

    def split(key_of, keys):
        acc = {k: {"key": k, "count": 0, "minutes": 0} for k in keys}
        for e, s, en in counted:
            k = key_of(e)
            if k in acc:
                acc[k]["count"] += 1
                acc[k]["minutes"] += _minutes(s, en)
        return [v for v in acc.values() if v["count"]]

    def size(e):
        n = e.get("people_count")
        return next((label for label, lo_n, hi_n in SIZES if n is not None and lo_n <= n <= hi_n), "?")

    def fmt(e):
        return "online" if e.get("online") else "room" if (e.get("location") or "").strip() else "none"

    reasons: Dict[str, dict] = {}
    for why, e, s, en in excluded:
        r = reasons.setdefault(why, {"count": 0, "minutes": 0, "subjects": Counter()})
        r["count"] += 1
        r["minutes"] += _minutes(s, en)
        r["subjects"][e.get("subject") or "(без темы)"] += 1
    excluded_out = [{"reason": k, "count": reasons[k]["count"], "minutes": reasons[k]["minutes"],
                     "examples": [{"subject": t, "count": n} for t, n in reasons[k]["subjects"].most_common(4)]}
                    for k in REASONS if k in reasons]

    meetings = [{"id": e.get("id"), "subject": e.get("subject") or "(без темы)", "start": s.isoformat(),
                 "end": en.isoformat(), "minutes": _minutes(s, en), "category": e.get("category"),
                 "color": e.get("color"), "organizer": e.get("organizer") or "",
                 "organizer_name": e.get("organizer_name") or e.get("organizer") or "",
                 "mine": e.get("my_response") == "Organizer", "people": e.get("people_count"),
                 "online": bool(e.get("online")), "recurring": bool(e.get("recurring")), "response": _response(e),
                 "size": size(e), "format": fmt(e)}
                for e, s, en in counted]

    return {"totals": totals, "categories": categories, "days": days, "heatmap": heatmap,
            "organizers": organizers[:TOP], "organizers_more": max(0, len(organizers) - TOP),
            "series": series[:TOP], "series_more": max(0, len(series) - TOP),
            "sizes": split(size, [s[0] for s in SIZES] + ["?"]),
            "formats": split(fmt, ["online", "room", "none"]),
            "responses": split(_response, ["organizer", "accepted", "tentative", "none"]),
            "excluded": excluded_out, "meetings": meetings}


# --- страница целиком ------------------------------------------------------------------
def dashboard(worker, period: str, anchor: date, max_days: int) -> dict:
    """Период, сравнение с предыдущим таким же и тренд за TREND_WEEKS недель. Встречи — одним-двумя запросами."""
    tz = local_tz()
    now = datetime.now(tz)
    start, end = bounds(period, anchor)
    prev_start, prev_end = bounds(period, start - timedelta(days=1))
    last_week = end - timedelta(days=1)
    last_week -= timedelta(days=last_week.weekday())
    weeks = [last_week - timedelta(days=7 * i) for i in range(TREND_WEEKS - 1, -1, -1)]
    lo, hi = min(prev_start, weeks[0]), max(end, weeks[-1] + timedelta(days=7))
    events = fetch(worker, _at(lo), _at(hi), max_days)
    wh = worker.my_work_schedule()
    cats = worker.categories()

    cur = summarize(events, _at(start), _at(end), wh, now, cats)
    prev = summarize(events, _at(prev_start), _at(prev_end), wh, now, cats, full=False)
    for c in cur["categories"]:
        c["prev_minutes"] = prev["categories"].pop(c["name"] or "", 0)
    colors = {c["name"]: c.get("color") for c in cats}
    for name, m in prev["categories"].items():  # были в прошлом периоде, в этом — ни одной встречи
        if m:
            cur["categories"].append({"name": name or None, "color": colors.get(name), "count": 0, "minutes": 0,
                                      "share_pct": 0, "prev_minutes": m})
    cur["categories"].sort(key=lambda c: (c["name"] is None, -c["minutes"], -c["prev_minutes"]))

    trend = []
    for w in weeks:
        t = summarize(events, _at(w), _at(w + timedelta(days=7)), wh, now, cats, full=False)["totals"]
        trend.append({"start": w.isoformat(), "count": t["count"], "minutes": t["minutes"],
                      "focus_minutes": t["focus_minutes"], "load_pct": t["load_pct"],
                      "in_period": start <= w + timedelta(days=6) and w < end, "future": w > now.date()})
    summary = workhours.summary(wh)
    return dict(cur, period=period, start=start.isoformat(), end=(end - timedelta(days=1)).isoformat(),
                today=now.date().isoformat(), prev={"start": prev_start.isoformat(),
                                                    "end": (prev_end - timedelta(days=1)).isoformat(),
                                                    "totals": prev["totals"]},
                work={"start": summary["start"], "end": summary["end"], "days": summary["days"]}, trend=trend,
                rules={"focus_min": FOCUS_MIN, "gap_min": GAP_MIN, "break_min": BREAK_MIN})
