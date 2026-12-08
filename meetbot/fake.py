"""Тестовый календарь без Exchange: правдоподобные встречи, приглашения, коллеги и переговорные.

Контракт словарей тот же, что у ExchangeCalendar. Данные строятся от текущей недели, так что интерфейс
всегда показывает «живую» картину. Новые приглашения приходят по одному за опрос, пока не кончатся.
"""
from __future__ import annotations

import hashlib
import random
import threading
from datetime import date, datetime, time, timedelta, timezone
from typing import Dict, List, Optional, Sequence

from .exchange import CalendarError
from .slots import local_tz, overlaps, to_iso

ME = "ivanov.ii@sigma.example.ru"
PEOPLE = [
    ("petrova.av@sigma.example.ru", "Петрова Анна"),
    ("sidorov.mk@sigma.example.ru", "Сидоров Максим"),
    ("kuznetsova.eo@sigma.example.ru", "Кузнецова Елена"),
    ("smirnov.da@sigma.example.ru", "Смирнов Дмитрий"),
    ("volkova.ns@omega.example.ru", "Волкова Наталья"),
    ("morozov.pa@sigma.example.ru", "Морозов Павел"),
]
NAMES = dict(PEOPLE + [(ME, "Иванов Иван")])
ROOMS = [
    ("Москва, Кутузовский 32", [("room-k32-301@sigma.example.ru", "К32 · 301 · 8 мест"),
                                ("room-k32-512@sigma.example.ru", "К32 · 512 · 16 мест")]),
    ("Москва, Вавилова 19", [("room-v19-105@sigma.example.ru", "В19 · 105 · 6 мест"),
                             ("room-v19-ag@sigma.example.ru", "В19 · Актовый зал · 120 мест")]),
]
# (день недели, начало, минут, тема, место, организатор, участники, свободно/занято, категории)
WEEKLY = [
    (None, "10:00", 15, "Daily stand-up команды платежей", "Teams", ME, [0, 1, 2, 3], "Busy", ["Команда"]),
    (0, "11:00", 60, "Планирование спринта", "К32 · 512", "petrova.av@sigma.example.ru", [0, 1, 2, 3, 5], "Busy",
     ["Спринт"]),
    (1, "15:00", 30, "1:1 с руководителем", "К32 · 301", "morozov.pa@sigma.example.ru", [5], "Busy", []),
    (2, "13:00", 60, "Обед", "", ME, [], "Free", []),
    (2, "16:00", 90, "Приёмка релиза 24.12 (ПСИ)", "Teams", "sidorov.mk@sigma.example.ru", [1, 2, 4], "Busy",
     ["Релиз"]),
    (3, "12:00", 60, "Архитектурный комитет", "В19 · 105", "smirnov.da@sigma.example.ru", [3, 4], "Tentative", []),
    (4, "17:00", 45, "Ретроспектива спринта", "Teams", "petrova.av@sigma.example.ru", [0, 1, 2, 3], "Busy",
     ["Спринт"]),
]
# Рабочее время в Outlook: (начало, конец, сдвиг пояса от моего в часах). Волкова из Омеги — на два часа восточнее.
WORK_HOURS = {
    ME: ("09:00", "18:00", 0),
    "petrova.av@sigma.example.ru": ("09:00", "18:00", 0),
    "sidorov.mk@sigma.example.ru": ("08:00", "17:00", 0),
    "kuznetsova.eo@sigma.example.ru": ("10:00", "19:00", 0),
    "smirnov.da@sigma.example.ru": ("09:00", "18:00", 0),
    "volkova.ns@omega.example.ru": ("09:00", "18:00", 2),
}
BANK_EVENTS = [  # общебанковские мероприятия: на них встречи не предлагаем
    (3, "10:00", 120, "Встреча лидеров", "В19 · Актовый зал"),
    (1, "17:00", 60, "Общебанковский вебинар по ИБ", "Онлайн"),
]
INVITES = [
    # (через сколько дней, начало, минут, тема, организатор, участники, текст)
    (1, "10:00", 30, "Синк по интеграции с Омегой", "volkova.ns@omega.example.ru", [0, 4],
     "Обсудим контракты API и сроки интеграции. Нужны ответственные от платежей."),
    (2, "16:30", 60, "Разбор инцидента INC-4821", "smirnov.da@sigma.example.ru", [1, 3],
     "Разбор падения платёжного шлюза в пятницу. Протокол прошлого разбора во вложении."),
    (3, "11:00", 60, "Демо фичи «Быстрые переводы»", "kuznetsova.eo@sigma.example.ru", [0, 1, 2],
     "Покажем PAY-1182 и PAY-1190 перед релизом."),
    (4, "09:00", 30, "Завтрак с командой", "morozov.pa@sigma.example.ru", [0, 1, 2, 3, 5],
     "Неформальная встреча. По желанию."),
]
EXTRA_INVITES = [
    (5, "14:00", 60, "Оценка сторей к релизу 15.01", "petrova.av@sigma.example.ru", [0, 1, 2],
     "Оценим PAY-1201..PAY-1215. Список сторей в Jira, фильтр «Релиз 15.01»."),
    (2, "10:00", 45, "Встреча по бюджету 2027", "morozov.pa@sigma.example.ru", [5],
     "Нужны цифры по команде."),
]


def _seed(*parts) -> int:
    return int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:8], 16)


class FakeCalendar:
    def __init__(self, now: Optional[datetime] = None):
        self._lock = threading.Lock()
        self._now = now
        self._extra = list(EXTRA_INVITES)
        self._arrived: List[dict] = []
        self._polls = 0
        self._answers: Dict[str, str] = {}   # calendar_id приглашения -> мой ответ
        self._created: List[dict] = []       # встречи, созданные через create_meeting
        self.sent: List[dict] = []           # «отправленные письма» — для тестов

    def now(self) -> datetime:
        return self._now or datetime.now(timezone.utc)

    # --- проверка -------------------------------------------------------------
    def test(self) -> str:
        return "Тестовый календарь: подключение не нужно"

    def me(self) -> str:
        return ME

    # --- свой календарь -------------------------------------------------------
    def _all_events(self, start: datetime, end: datetime) -> List[dict]:
        tz = local_tz()
        out = []
        day = start.astimezone(tz).date() - timedelta(days=1)
        last = end.astimezone(tz).date() + timedelta(days=1)
        while day <= last:
            if day.weekday() < 5:
                for i, (wd, at, minutes, subject, location, org, people, fb, cats) in enumerate(WEEKLY):
                    if wd is None or wd == day.weekday():
                        out.append(self._event("w{}-{}".format(i, day.isoformat()), day, at, minutes, subject, location,
                                               org, people, fb, cats, recurring=True))
                for i, (wd, at, minutes, subject, location) in enumerate(BANK_EVENTS):
                    if wd == day.weekday():
                        out.append(self._event("b{}-{}".format(i, day.isoformat()), day, at, minutes, subject, location,
                                               "events@sigma.example.ru", [], "Busy", ["Общебанковское"]))
            day += timedelta(days=1)
        # приглашения лежат в календаре предварительно, пока на них не ответили; отклонённые исчезают
        with self._lock:
            answers = dict(self._answers)
            created = list(self._created)
        for inv in self._invite_list():
            answer = answers.get(inv["calendar_id"], "NoResponseReceived")
            if inv["kind"] == "request" and answer != "Decline":
                out.append({"id": inv["calendar_id"], "subject": inv["subject"], "start": inv["start"],
                            "end": inv["end"], "all_day": False, "location": inv["location"],
                            "organizer": inv["organizer"], "organizer_name": inv["organizer_name"],
                            "my_response": answer, "free_busy": "Busy" if answer == "Accept" else "Tentative",
                            "cancelled": False, "is_meeting": True, "type": "Single", "recurring": False,
                            "categories": [], "private": False,
                            "_people": [p["email"] for p in inv["required"] + inv["optional"]]})
        out.extend(dict(e) for e in created)
        return [e for e in out if _hit(e, start, end)]

    def _event(self, eid, day, at, minutes, subject, location, org, people, fb, cats, recurring=False) -> dict:
        s = datetime.combine(day, time(*map(int, at.split(":"))), local_tz())
        e = s + timedelta(minutes=minutes)
        mine = org == ME
        return {"id": "fake-evt-" + eid, "subject": subject, "start": to_iso(s), "end": to_iso(e), "all_day": False,
                "location": location, "organizer": org, "organizer_name": NAMES.get(org, "Мероприятия банка"),
                "my_response": "Organizer" if mine else "Accept", "free_busy": fb, "cancelled": False,
                "is_meeting": bool(people), "type": "Occurrence" if recurring else "Single", "recurring": recurring,
                "categories": cats, "private": False,
                "_people": [PEOPLE[i][0] for i in people]}

    def events(self, start: datetime, end: datetime) -> List[dict]:
        return sorted(({k: v for k, v in e.items() if not k.startswith("_")}
                       for e in self._all_events(start, end)), key=lambda e: e["start"])

    def event(self, event_id: str) -> dict:
        when = self.now()
        for e in self._all_events(when - timedelta(days=60), when + timedelta(days=60)):
            if e["id"] == event_id:
                out = {k: v for k, v in e.items() if not k.startswith("_")}
                out.update(body="Повестка: статус задач, риски, договорённости.",
                           required=[{"email": p, "name": NAMES.get(p, p), "response": "Accept"} for p in e.get("_people", ())],
                           optional=[], rooms=[], series_id="fake-series-" + event_id.split("-")[2]
                           if e["recurring"] else None)
                return out
        raise CalendarError("Встреча не найдена: возможно, её удалили в Outlook")

    # --- приглашения -----------------------------------------------------------
    def _invite(self, idx: int, spec, received: datetime) -> dict:
        days, at, minutes, subject, org, people, body = spec
        day = self.now().astimezone(local_tz()).date() + timedelta(days=days)
        while day.weekday() >= 5:
            day += timedelta(days=1)
        s = datetime.combine(day, time(*map(int, at.split(":"))), local_tz())
        e = s + timedelta(minutes=minutes)
        return {"item_id": "fake-inv-{}".format(idx), "message_id": "<fake-inv-{}@sigma.example.ru>".format(idx),
                "kind": "request", "subject": subject, "sender": org, "sender_name": NAMES[org],
                "received_at": to_iso(received), "body": body, "start": to_iso(s), "end": to_iso(e), "all_day": False,
                "location": "Teams", "organizer": org, "organizer_name": NAMES[org],
                "calendar_id": "fake-cal-{}".format(idx), "my_response": "NoResponseReceived", "allow_new_time": True,
                "required": [{"email": ME, "name": NAMES[ME], "response": ""}] +
                            [{"email": PEOPLE[i][0], "name": PEOPLE[i][1], "response": ""} for i in people],
                "optional": [], "recurring": False}

    def _invite_list(self) -> List[dict]:
        base = [self._invite(i, spec, self.now() - timedelta(hours=6 - i)) for i, spec in enumerate(INVITES, 1)]
        with self._lock:
            return base + list(self._arrived)

    def invites(self, since: datetime, limit: int = 200) -> List[dict]:
        with self._lock:
            self._polls += 1
            if self._polls > 1 and self._extra:  # новое приглашение на каждый следующий опрос
                idx = len(INVITES) + len(self._arrived) + 1
                self._arrived.append(self._invite(idx, self._extra.pop(0), self.now()))
        return [i for i in self._invite_list() if i["received_at"] >= to_iso(since)][:limit]

    # --- ответы и новые встречи ----------------------------------------------------
    def respond(self, item_id, calendar_id, answer, message="", proposed_start=None, proposed_end=None) -> dict:
        inv = next((i for i in self._invite_list() if i["item_id"] == item_id or i["calendar_id"] == calendar_id), None)
        if inv is None or inv["kind"] != "request":
            raise CalendarError("Приглашение не найдено: возможно, его удалили или уже ответили в Outlook")
        my = {"accept": "Accept", "tentative": "Tentative", "decline": "Decline"}[answer]
        with self._lock:
            self._answers[inv["calendar_id"]] = my
            self.sent.append({"to": inv["organizer"], "answer": answer, "message": message,
                              "proposed_start": to_iso(proposed_start) if proposed_start else None,
                              "proposed_end": to_iso(proposed_end) if proposed_end else None})
        return {"my_response": my}

    def create_meeting(self, subject, start, end, required, optional=(), room="", location="", body="") -> dict:
        with self._lock:
            eid = "fake-new-{}".format(len(self._created) + 1)
            event = {"id": eid, "subject": subject, "start": to_iso(start), "end": to_iso(end), "all_day": False,
                     "location": location, "organizer": ME, "organizer_name": NAMES[ME], "my_response": "Organizer",
                     "free_busy": "Busy", "cancelled": False, "is_meeting": True, "type": "Single", "recurring": False,
                     "categories": [], "private": False,
                     "_people": [a.lower() for a in list(required) + list(optional)] + ([room.lower()] if room else [])}
            self._created.append(event)
            self.sent.append({"to": list(required) + list(optional) + ([room] if room else []), "subject": subject})
        return {k: v for k, v in event.items() if not k.startswith("_")}

    # --- другие люди -----------------------------------------------------------
    def free_busy(self, emails: Sequence[str], start: datetime, end: datetime) -> Dict[str, dict]:
        mine = self._all_events(start, end)
        out = {}
        for email in emails:
            email_l = email.lower()
            if email_l == ME:
                out[email] = {"blocks": [_block(e) for e in mine if e["free_busy"] != "Free"],
                              "working_hours": _work_hours(email_l)}
            elif email_l in NAMES or email_l.startswith("room-"):
                blocks = [_block(e) for e in mine if email_l in e.get("_people", ())
                          or (e["categories"] == ["Общебанковское"] and not email_l.startswith("room-"))]
                blocks += self._random_busy(email_l, start, end)
                out[email] = {"blocks": sorted(blocks, key=lambda b: b["start"]), "working_hours": _work_hours(email_l)}
            else:
                out[email] = {"error": "Адрес не найден в адресной книге"}
        return out

    def _random_busy(self, email: str, start: datetime, end: datetime) -> List[dict]:
        tz = local_tz()
        out = []
        day = start.astimezone(tz).date()
        while day <= end.astimezone(tz).date():
            if day.weekday() < 5:
                rnd = random.Random(_seed(email, day))
                for _ in range(rnd.randint(1, 3)):
                    s = datetime.combine(day, time(rnd.randint(9, 17), rnd.choice((0, 30))), tz)
                    e = s + timedelta(minutes=rnd.choice((30, 60, 90)))
                    out.append({"start": to_iso(s), "end": to_iso(e), "busy_type": rnd.choice(("Busy", "Busy", "Tentative")),
                                "subject": rnd.choice(("Встреча", "Синк", "Ревью кода", "")), "location": ""})
            day += timedelta(days=1)
        return [b for b in out if _hit(b, start, end)]

    def shared_events(self, email: str, start: datetime, end: datetime) -> dict:
        info = self.free_busy([email], start, end)[email]
        if "error" in info:
            return {"mode": "none", "events": [], "error": info["error"]}
        return {"mode": "busy", "events": [
            {"id": None, "subject": b["subject"], "location": b["location"], "start": b["start"], "end": b["end"],
             "free_busy": b["busy_type"], "all_day": False, "private": not b["subject"]} for b in info["blocks"]]}

    def rooms(self) -> List[dict]:
        return [{"email": "rooms-{}@sigma.example.ru".format(i), "name": name,
                 "rooms": [{"email": e, "name": n} for e, n in rooms]} for i, (name, rooms) in enumerate(ROOMS, 1)]


def _work_hours(email: str) -> Optional[dict]:
    """Как Exchange: дни, часы и пояс человека. У переговорных и Морозова рабочее время не задано."""
    if email not in WORK_HOURS:
        return None
    start, end, shift = WORK_HOURS[email]
    mine = int(datetime.now(local_tz()).utcoffset().total_seconds() // 60)
    return {"periods": [{"days": [0, 1, 2, 3, 4], "start": start, "end": end}],
            "tz": {"bias": -(mine + shift * 60), "standard": None, "daylight": None}}


def _block(e: dict) -> dict:
    return {"start": e["start"], "end": e["end"], "busy_type": e["free_busy"] or "Busy",
            "subject": e["subject"], "location": e["location"]}


def _hit(e: dict, start: datetime, end: datetime) -> bool:
    return overlaps(e, start, end)
