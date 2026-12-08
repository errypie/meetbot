"""Время, занятость и поиск свободных окон. Без Exchange: работает и с тестовым календарём."""
from __future__ import annotations

from datetime import datetime, time, timedelta, timezone
from typing import Dict, Iterable, List, Optional, Sequence

SLOT_STEP = timedelta(minutes=30)
FREE_TYPES = ("Free", "NoData", "WorkingElsewhere")


def local_tz():
    return datetime.now().astimezone().tzinfo


def parse_iso(value: str) -> datetime:
    """ISO-время. «Z» на конце понимаем сами: Python 3.9 его не принимает. Без пояса — местное время сервиса."""
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    return dt if dt.tzinfo else dt.replace(tzinfo=local_tz())


def to_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")


def hhmm(value: str) -> time:
    hours, minutes = value.split(":")
    return time(int(hours), int(minutes))


def is_busy(event: dict, ignore_ids: Sequence[Optional[str]] = ()) -> bool:
    """Занимает ли событие время. Отменённые, отклонённые и «свободно» не занимают."""
    return (event.get("id") not in ignore_ids and not event.get("cancelled")
            and event.get("free_busy") not in FREE_TYPES and event.get("my_response") != "Decline")


def overlaps(block: dict, start: datetime, end: datetime) -> bool:
    return parse_iso(block["start"]) < end and parse_iso(block["end"]) > start


def find_free_slots(busy: Iterable[dict], start_from: datetime, duration: timedelta, work_start: str,
                    work_end: str, count: int, days: int = 14,
                    work_days: Sequence[int] = (0, 1, 2, 3, 4)) -> List[dict]:
    """Ближайшие окна нужной длины в рабочие часы, шагом в полчаса.

    busy — блоки {start, end} в ISO. Возвращает [{start, end}] в UTC.
    """
    tz = local_tz()
    start_from = start_from.astimezone(tz)
    intervals = sorted((parse_iso(b["start"]), parse_iso(b["end"])) for b in busy)
    out: List[dict] = []
    for offset in range(days):
        day = start_from.date() + timedelta(days=offset)
        if day.weekday() not in work_days:
            continue
        cursor = datetime.combine(day, hhmm(work_start), tz)
        day_end = datetime.combine(day, hhmm(work_end), tz)
        if cursor < start_from:  # не раньше текущего момента и с ровной получасовой отметки
            cursor += SLOT_STEP * -(-(start_from - cursor) // SLOT_STEP)
        while cursor + duration <= day_end:
            finish = cursor + duration
            clash = next((b for a, b in intervals if a < finish and b > cursor), None)
            if clash is None:
                out.append({"start": to_iso(cursor), "end": to_iso(finish)})
                if len(out) >= count:
                    return out
                cursor = finish
            else:
                cursor += SLOT_STEP * -(-(clash - cursor) // SLOT_STEP)
    return out


def busy_blocks(free_busy: Dict[str, dict]) -> List[dict]:
    """Все занятые блоки участников одним списком (для поиска общего окна)."""
    return [b for info in free_busy.values() for b in info.get("blocks") or []
            if b.get("busy_type") not in FREE_TYPES]


def conflicts(events: Iterable[dict], start: datetime, end: datetime,
              ignore_ids: Sequence[Optional[str]] = ()) -> List[dict]:
    return [{"id": e.get("id"), "subject": e.get("subject", ""), "start": e["start"], "end": e["end"]}
            for e in events if is_busy(e, ignore_ids) and overlaps(e, start, end)]
